import { DeclarativePushSchema, type DeclarativePush } from "@alfred/protocol";
import type { ConnectorClock, RemoteConnectors } from "./remote-connectors.ts";
import type { PushSubscriptionStore } from "./push-notifications.ts";
import { sendPush, type VapidKeys } from "./web-push.ts";

/** How long a Connector must stay down before the Owner is told. */
export const OUTAGE_PUSH_AFTER_MS = 10 * 60_000;

export interface ConnectorOutageNotifierOptions {
  connectors: Pick<RemoteConnectors, "states" | "onStatusChange">;
  subscriptions: PushSubscriptionStore;
  ownerId: string;
  keys: () => VapidKeys;
  /** The clock the 10 minutes run on; tests move it by hand. */
  clock?: ConnectorClock;
  /** How long a Connector must stay down first (default 10 minutes). */
  afterMs?: number;
  onError?: (error: unknown) => void;
}

/** The message for an outage: it names the Connector only, never data from it. */
export function outageNotification(
  connectorName: string,
  rejected: boolean,
  appOrigin: string,
): DeclarativePush {
  const body = rejected
    ? `${connectorName} has refused Alfred's token for 10 minutes. Replace it in Settings.`
    : `${connectorName} has been unreachable for 10 minutes.`;
  return DeclarativePushSchema.parse({
    web_push: 8030,
    notification: {
      title: "A Connector is down",
      body: body.length > 240 ? `${body.slice(0, 239)}…` : body,
      navigate: `${appOrigin}/`,
      lang: "en",
      dir: "ltr",
    },
  });
}

interface Outage {
  rejected: boolean;
  timer: unknown;
  /** Whether the Owner has been told about this outage already. */
  notified: boolean;
}

const REAL_CLOCK: ConnectorClock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

/**
 * Tells the Owner once when a Connector has been unreachable (or has refused its token) for 10
 * minutes without a break. It says nothing more until the Connector has recovered and failed again.
 * Notifications are a courtesy: the Connectors page stays the source of truth. Returns `stop`.
 */
export function startConnectorOutageNotifications(
  options: ConnectorOutageNotifierOptions,
): () => void {
  const clock = options.clock ?? REAL_CLOCK;
  const afterMs = options.afterMs ?? OUTAGE_PUSH_AFTER_MS;
  const onError = options.onError ?? (() => undefined);
  const outages = new Map<string, Outage>();
  let stopped = false;

  async function tell(name: string, rejected: boolean): Promise<void> {
    for (const target of options.subscriptions.targets(options.ownerId)) {
      try {
        const status = await sendPush(options.keys(), target, {
          payload: outageNotification(name, rejected, target.appOrigin),
          ttlSeconds: 60 * 60,
          urgency: "normal",
          topicKey: `connector-outage:${name}`,
        });
        if (status === 404 || status === 410) options.subscriptions.forget(target.endpoint);
      } catch (error) {
        onError(error);
      }
    }
  }

  function down(id: string, name: string, rejected: boolean): void {
    const current = outages.get(id);
    if (current !== undefined) {
      current.rejected = rejected;
      return;
    }
    const outage: Outage = { rejected, notified: false, timer: undefined };
    outage.timer = clock.setTimeout(() => {
      if (stopped || outage.notified) return;
      outage.notified = true;
      void tell(name, outage.rejected).catch(onError);
    }, afterMs);
    outages.set(id, outage);
  }

  function up(id: string): void {
    const outage = outages.get(id);
    if (outage === undefined) return;
    clock.clearTimeout(outage.timer);
    outages.delete(id);
  }

  const apply = (id: string, name: string, status: string): void => {
    if (status === "unreachable" || status === "token_rejected") {
      down(id, name, status === "token_rejected");
    } else {
      up(id);
    }
  };

  for (const state of options.connectors.states()) {
    apply(state.config.id, state.config.name, state.status);
  }
  const unsubscribe = options.connectors.onStatusChange((change) => {
    apply(change.id, change.name, change.status);
  });
  return () => {
    stopped = true;
    unsubscribe();
    for (const outage of outages.values()) clock.clearTimeout(outage.timer);
    outages.clear();
  };
}
