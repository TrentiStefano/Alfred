/** Something Alfred has to say about one spoken request. */
export interface VoiceDelivery<T> {
  requestId: string;
  /** A pending decision goes before results; a result replaces its request's decision. */
  kind: "decision" | "result";
  payload: T;
}

/**
 * Holds what Alfred has to say about spoken requests until the conversation pauses. A pending
 * decision is delivered first, then results in the order they settled. Each request's result is
 * delivered at most once, and nothing is delivered for a request whose work was cancelled or
 * replaced.
 */
export function createVoiceDeliveryQueue<T>() {
  const waiting: VoiceDelivery<T>[] = [];
  const delivered = new Set<string>();
  const suppressed = new Set<string>();
  const key = (item: Pick<VoiceDelivery<T>, "requestId" | "kind">) =>
    `${item.kind}:${item.requestId}`;

  const drop = (keep: (item: VoiceDelivery<T>) => boolean) => {
    for (let index = waiting.length - 1; index >= 0; index -= 1) {
      const item = waiting[index];
      if (item !== undefined && !keep(item)) waiting.splice(index, 1);
    }
  };

  return {
    enqueue(item: VoiceDelivery<T>): void {
      if (suppressed.has(item.requestId) || delivered.has(key(item))) return;
      if (waiting.some((queued) => key(queued) === key(item))) return;
      if (item.kind === "result") {
        // A settled request no longer needs its decision.
        drop((queued) => !(queued.requestId === item.requestId && queued.kind === "decision"));
      } else if (delivered.has(key({ requestId: item.requestId, kind: "result" }))) {
        return;
      }
      waiting.push(item);
    },

    /** The next delivery at a pause: a pending decision first, then the oldest result. */
    take(): VoiceDelivery<T> | undefined {
      const index = waiting.findIndex((item) => item.kind === "decision");
      const [next] = waiting.splice(index >= 0 ? index : 0, 1);
      if (next !== undefined) delivered.add(key(next));
      return next;
    },

    /** Nothing more is said about `requestId`: its work was cancelled or replaced. */
    suppress(requestId: string): void {
      suppressed.add(requestId);
      drop((item) => item.requestId !== requestId);
    },

    /** How many deliveries wait for a pause. */
    size(): number {
      return waiting.length;
    },
  };
}

export type VoiceDeliveryQueue<T> = ReturnType<typeof createVoiceDeliveryQueue<T>>;
