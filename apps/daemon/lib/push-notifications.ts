import type { DatabaseSync } from "node:sqlite";
import {
  DeclarativePushSchema,
  type Approval,
  type DeclarativePush,
  type PushRegistration,
} from "@alfred/protocol";
import type { ApprovalStore } from "./approvals.ts";
import { startDueTimer } from "./due-timer.ts";
import { sendPush, type PushTarget, type VapidKeys } from "./web-push.ts";

interface Row {
  endpoint: string;
  p256dh: string;
  auth: string;
  app_origin: string;
}

/**
 * Each device's push subscription, tied to the sign-in session that enabled it: signing out or
 * switching Profile ends the session and with it the subscription, and only live sessions receive.
 * `sessionKey` maps a session token to how the Profiles database stores it.
 */
export function createPushSubscriptionStore(
  db: DatabaseSync,
  sessionKey: (token: string) => string,
  now: () => number = Date.now,
) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      session TEXT PRIMARY KEY,
      profile_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      app_origin TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  return {
    /**
     * Save this device's subscription for its session. A browser has one subscription per origin:
     * it belongs to whichever session registered it last.
     */
    save(token: string, profileId: string, registration: PushRegistration): void {
      const session = sessionKey(token);
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? OR session = ?").run(
        registration.endpoint,
        session,
      );
      db.prepare("INSERT INTO push_subscriptions VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        session,
        profileId,
        registration.endpoint,
        registration.keys.p256dh,
        registration.keys.auth,
        registration.appOrigin,
        new Date(now()).toISOString(),
      );
    },
    enabled(token: string): boolean {
      return (
        db.prepare("SELECT 1 FROM push_subscriptions WHERE session = ?").get(sessionKey(token)) !==
        undefined
      );
    },

    /** Turn notifications off for this session, including when it signs out. */
    disable(token: string): void {
      db.prepare("DELETE FROM push_subscriptions WHERE session = ?").run(sessionKey(token));
    },

    /** The subscriptions of `profileId`'s live sessions. */
    targets(profileId: string): (PushTarget & { appOrigin: string })[] {
      const rows = db
        .prepare(
          `SELECT p.endpoint, p.p256dh, p.auth, p.app_origin FROM push_subscriptions p
             JOIN profile_sessions s ON s.token = p.session
           WHERE p.profile_id = ? AND s.expires > ?`,
        )
        .all(profileId, now()) as unknown as Row[];
      return rows.map((row) => ({
        endpoint: row.endpoint,
        p256dh: row.p256dh,
        auth: row.auth,
        appOrigin: row.app_origin,
      }));
    },

    /** A push service said this subscription is gone (404/410). */
    forget(endpoint: string): void {
      db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    },

    /** After a key rotation every subscription is invalid. */
    clear(): void {
      db.exec("DELETE FROM push_subscriptions");
    },
  };
}

export type PushSubscriptionStore = ReturnType<typeof createPushSubscriptionStore>;

/** Why a notification is sent: a new Approval, or the one reminder before it expires. */
export type ApprovalNotice = "new" | "reminder";

const TITLES: Record<ApprovalNotice, string> = {
  new: "Alfred needs your Approval",
  reminder: "Alfred still needs your Approval",
};

/**
 * The Declarative Web Push message for an Approval (iOS/iPadOS 18.4+). It names the Agent and the
 * Tool only: no arguments, amounts or names reach Apple or the lock screen. Tapping it opens the
 * Approval in the app, and the app icon shows `badge`, how many Approvals wait.
 */
export function approvalNotification(
  approval: Approval,
  appOrigin: string,
  badge: number,
  notice: ApprovalNotice = "new",
): DeclarativePush {
  const asks = `${approval.agentName} wants to: ${approval.toolLabel}`;
  const body = notice === "reminder" ? `${asks}. It expires in a day.` : asks;
  return DeclarativePushSchema.parse({
    web_push: 8030,
    notification: {
      title: TITLES[notice],
      body: body.length > 240 ? `${body.slice(0, 239)}…` : body,
      navigate: `${appOrigin}/approvals/${encodeURIComponent(approval.id)}`,
      lang: "en",
      dir: "ltr",
      app_badge: String(badge),
    },
  });
}

/** Waits between attempts to deliver one notification; its length bounds the retries. */
const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

export interface ApprovalNotifierOptions {
  approvals: ApprovalStore;
  subscriptions: PushSubscriptionStore;
  keys: () => VapidKeys;
  now?: () => number;
  /** How long to wait before each retry of a failed send. */
  retryDelaysMs?: readonly number[];
  onError?: (error: unknown) => void;
  /** Called once per notice with how many devices it is sent to. */
  onNotified?: (approval: Approval, devices: number, notice: ApprovalNotice) => void;
  /** Called with a push service's final answer, after a gone subscription was forgotten. */
  onSent?: (endpoint: string, status: number) => void;
  /** Called when a device could not be reached after every retry. */
  onGaveUp?: (endpoint: string) => void;
}

/** The push service took it, or will never take it: retrying cannot help. */
function settled(status: number): boolean {
  return status < 500 && status !== 429;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * Notifies every device of the Profile that answers an Approval: when it starts waiting, and once
 * more a day before it expires. A failed send is retried with backoff a few times; a device Apple
 * reports as gone (404/410) is forgotten. Notifications are a courtesy: the inbox stays the source
 * of truth whatever happens to them. Returns `stop`.
 */
export function startApprovalNotifications(options: ApprovalNotifierOptions): () => void {
  const now = options.now ?? Date.now;
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const onError = options.onError ?? (() => undefined);
  let stopped = false;
  // Read through a call: a send awaits, and `stop` may run meanwhile.
  const isStopped = () => stopped;

  async function deliver(
    target: ReturnType<PushSubscriptionStore["targets"]>[number],
    approval: Approval,
    deciderId: string,
    notice: ApprovalNotice,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      let status: number | undefined;
      try {
        // Counted on every attempt: a retry minutes later must not put a stale number on the icon.
        const badge = options.approvals.waitingCount(deciderId);
        status = await sendPush(options.keys(), target, {
          payload: approvalNotification(approval, target.appOrigin, badge, notice),
          ttlSeconds: Math.max(0, (Date.parse(approval.expiresAt) - now()) / 1000),
          urgency: "high",
          topicKey: approval.id,
        });
      } catch (error) {
        onError(error);
      }
      if (status !== undefined && settled(status)) {
        if (status === 404 || status === 410) options.subscriptions.forget(target.endpoint);
        options.onSent?.(target.endpoint, status);
        return;
      }
      if (isStopped()) return;
      const delay = delays[attempt];
      if (delay === undefined) {
        options.onGaveUp?.(target.endpoint);
        return;
      }
      await wait(delay);
      // Nobody needs telling once it was answered or expired.
      if (isStopped() || options.approvals.pendingFor(deciderId, approval.id) === undefined) {
        return;
      }
    }
  }

  function notify(approval: Approval, deciderId: string, notice: ApprovalNotice): void {
    const targets = options.subscriptions.targets(deciderId);
    options.onNotified?.(approval, targets.length, notice);
    for (const target of targets) {
      void deliver(target, approval, deciderId, notice).catch(onError);
    }
  }

  const reminders = startDueTimer({
    next: () => options.approvals.nextReminder(),
    now,
    onError,
    run: () => {
      for (const { approval, deciderId } of options.approvals.claimDueReminders()) {
        notify(approval, deciderId, "reminder");
      }
      return false;
    },
  });
  const unsubscribe = options.approvals.subscribeAll((approval, deciderId) => {
    if (approval.status !== "pending") return;
    notify(approval, deciderId, "new");
    reminders.arm();
  });
  return () => {
    stopped = true;
    reminders.stop();
    unsubscribe();
  };
}
