import type { DatabaseSync } from "node:sqlite";
import type { Approval, PushRegistration } from "@alfred/protocol";
import type { ApprovalStore } from "./approvals.ts";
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

  function save(token: string, profileId: string, registration: PushRegistration): void {
    const session = sessionKey(token);
    // A browser has one subscription per origin: it belongs to whoever registered it last.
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
  }

  return {
    /** Turn notifications on for this device's session. */
    enable(token: string, profileId: string, registration: PushRegistration): void {
      save(token, profileId, registration);
    },

    /**
     * Keep a session's subscription current on launch (iOS can rotate it without telling the page).
     * Only a session that already enabled notifications is updated, so a newly signed-in Profile
     * never inherits a device it did not opt in on.
     */
    refresh(token: string, profileId: string, registration: PushRegistration): boolean {
      if (!this.enabled(token)) return false;
      save(token, profileId, registration);
      return true;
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

/**
 * The Declarative Web Push message for a new Approval (iOS/iPadOS 18.4+). It names the Agent and the
 * Tool only: no arguments, amounts or names reach Apple or the lock screen. Tapping it opens the
 * Approval in the app.
 */
export function approvalNotification(approval: Approval, appOrigin: string): object {
  return {
    web_push: 8030,
    notification: {
      title: "Alfred needs your Approval",
      body: `${approval.agentName} wants to: ${approval.toolLabel}`,
      navigate: `${appOrigin}/approvals/${encodeURIComponent(approval.id)}`,
      lang: "en",
      dir: "ltr",
    },
  };
}

export interface ApprovalNotifierOptions {
  approvals: ApprovalStore;
  subscriptions: PushSubscriptionStore;
  keys: () => VapidKeys;
  now?: () => number;
  onError?: (error: unknown) => void;
  /** Called once per new Approval with how many devices it is sent to. */
  onNotified?: (approval: Approval, devices: number) => void;
  /** Called when a push service answers, after a gone subscription was forgotten. */
  onSent?: (endpoint: string, status: number) => void;
}

/** Notify every device of a Profile when one of its Approvals starts waiting. Returns `stop`. */
export function startApprovalNotifications(options: ApprovalNotifierOptions): () => void {
  const now = options.now ?? Date.now;
  return options.approvals.subscribeAll((approval, profileId) => {
    if (approval.status !== "pending") return;
    const ttlSeconds = Math.max(0, (Date.parse(approval.expiresAt) - now()) / 1000);
    const targets = options.subscriptions.targets(profileId);
    options.onNotified?.(approval, targets.length);
    for (const target of targets) {
      void sendPush(options.keys(), target, {
        payload: approvalNotification(approval, target.appOrigin),
        ttlSeconds,
        urgency: "high",
        topicKey: approval.id,
      })
        .then((status) => {
          if (status === 404 || status === 410) options.subscriptions.forget(target.endpoint);
          options.onSent?.(target.endpoint, status);
        })
        .catch((error: unknown) => options.onError?.(error));
    }
  });
}
