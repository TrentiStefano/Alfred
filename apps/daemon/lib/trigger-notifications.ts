import { DeclarativePushSchema, type DeclarativePush } from "@alfred/protocol";
import type { PushSubscriptionStore } from "./push-notifications.ts";
import type { TriggerRunEnded, TriggerScheduler } from "./trigger-scheduler.ts";
import type { TriggerStore } from "./triggers.ts";
import { sendPush, type PushTarget, type VapidKeys } from "./web-push.ts";

/** The longest notification body: the one every notification of Alfred is cut to. */
const BODY_LIMIT = 240;

/** Waits between attempts to deliver one notification; its length bounds the retries. */
const DEFAULT_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;

function cut(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > BODY_LIMIT ? `${flat.slice(0, BODY_LIMIT - 1)}…` : flat;
}

/** What a Trigger notification says, or `undefined` when its settings say nothing. */
export function triggerNotificationText(
  ended: TriggerRunEnded,
  notice?: {
    title: string;
    text?: string;
  },
): { title: string; body: string } | undefined {
  const { trigger, run, reply } = ended;
  const title = trigger.name.slice(0, 120);
  if (run.status === "failed") {
    // A failure says why in plain words, whatever the Trigger's settings.
    return { title, body: cut(`${trigger.name} didn't run: ${run.error ?? "it failed."}`) };
  }
  if (trigger.notify === "never") return undefined;
  if (trigger.notify === "agent" && notice === undefined) return undefined;
  const ready = `${trigger.name} is ready`;
  if (notice !== undefined) {
    const shown = trigger.showContent ? (notice.text ?? notice.title) : notice.title;
    return { title, body: cut(shown) };
  }
  const shown = trigger.showContent ? cut(reply) : "";
  return { title, body: shown === "" ? ready : shown };
}

/**
 * The Declarative Web Push message for a Trigger run. Its title is the Trigger's name, and tapping
 * it opens the Trigger's Thread in the app.
 */
export function triggerNotification(
  text: { title: string; body: string },
  triggerId: string,
  appOrigin: string,
): DeclarativePush {
  return DeclarativePushSchema.parse({
    web_push: 8030,
    notification: {
      title: text.title,
      body: text.body,
      navigate: `${appOrigin}/triggers/${encodeURIComponent(triggerId)}`,
      lang: "en",
      dir: "ltr",
    },
  });
}

export interface TriggerNotifierOptions {
  scheduler: Pick<TriggerScheduler, "onRunEnded" | "onRunMissed"> &
    Partial<Pick<TriggerScheduler, "onPaused">>;
  store: Pick<TriggerStore, "noticeOf">;
  subscriptions: PushSubscriptionStore;
  keys: () => VapidKeys;
  retryDelaysMs?: readonly number[];
  onError?: (error: unknown) => void;
  /** Called once per ended run when its notification is settled: sent to every device, or none due. */
  onSettled?: (runId: string) => void;
}

function settled(status: number): boolean {
  return status < 500 && status !== 429;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref();
  });
}

/**
 * Notifies the Profile's devices when a Trigger run ends, as its settings say: a finished run
 * once per `notify` setting, a failed run once whatever the setting. Their topic is the Trigger's
 * own, so they replace each other and nothing of Approvals or chat. A courtesy: the Trigger's
 * Thread stays the source of truth. Returns `stop`.
 */
export function startTriggerNotifications(options: TriggerNotifierOptions): () => void {
  const delays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const onError = options.onError ?? (() => undefined);
  let stopped = false;
  const isStopped = () => stopped;

  async function deliver(
    target: PushTarget & { appOrigin: string },
    payload: DeclarativePush,
    triggerId: string,
  ): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      let status: number | undefined;
      try {
        status = await sendPush(options.keys(), target, {
          payload,
          ttlSeconds: 24 * 60 * 60,
          urgency: "normal",
          topicKey: `trigger:${triggerId}`,
        });
      } catch (error) {
        onError(error);
      }
      if (status !== undefined && settled(status)) {
        if (status === 404 || status === 410) options.subscriptions.forget(target.endpoint);
        return;
      }
      const delay = delays[attempt];
      if (isStopped() || delay === undefined) return;
      await wait(delay);
      if (isStopped()) return;
    }
  }

  const unsubscribe = options.scheduler.onRunEnded((ended) => {
    const notice = options.store.noticeOf(ended.run.id);
    const text = triggerNotificationText(ended, notice);
    if (text === undefined) {
      options.onSettled?.(ended.run.id);
      return;
    }
    void Promise.all(
      options.subscriptions
        .targets(ended.trigger.profileId)
        .map((target) =>
          deliver(
            target,
            triggerNotification(text, ended.trigger.id, target.appOrigin),
            ended.trigger.id,
          ).catch(onError),
        ),
    ).then(() => options.onSettled?.(ended.run.id));
  });
  // A Trigger paused for running too often says so once, its reason being the message.
  const unsubscribePaused = options.scheduler.onPaused?.(({ trigger, reason }) => {
    const text = {
      title: trigger.name.slice(0, 120),
      body: cut(`${trigger.name} was paused. ${reason}`),
    };
    void Promise.all(
      options.subscriptions
        .targets(trigger.profileId)
        .map((target) =>
          deliver(
            target,
            triggerNotification(text, trigger.id, target.appOrigin),
            trigger.id,
          ).catch(onError),
        ),
    );
  });

  // A due time missed while Alfred was off: one notification, sent whatever the Trigger's settings
  // say, like a failed run; its Thread has the card with "Run now" and "Skip".
  const unsubscribeMissed = options.scheduler.onRunMissed((missed) => {
    const text = {
      title: missed.trigger.name.slice(0, 120),
      body: cut(`${missed.text} Open it to run now or skip.`),
    };
    void Promise.all(
      options.subscriptions
        .targets(missed.trigger.profileId)
        .map((target) =>
          deliver(
            target,
            triggerNotification(text, missed.trigger.id, target.appOrigin),
            missed.trigger.id,
          ).catch(onError),
        ),
    ).then(() => options.onSettled?.(missed.run.id));
  });
  return () => {
    stopped = true;
    unsubscribe();
    unsubscribePaused?.();
    unsubscribeMissed();
  };
}
