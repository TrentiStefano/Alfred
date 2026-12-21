import { describe, expect, it } from "vitest";
import { createVoiceDeliveryQueue } from "../index.ts";

describe("Holding spoken deliveries for a natural pause (#228)", () => {
  it("delivers two overlapping requests in the order they finished, not asked, a decision first", () => {
    // r1 was asked first, but r2 finished first.
    const queue = createVoiceDeliveryQueue<string>();
    queue.enqueue({ requestId: "r2", kind: "result", payload: "Tomorrow is sunny." });
    queue.enqueue({ requestId: "r1", kind: "result", payload: "Reminder set." });
    queue.enqueue({ requestId: "r3", kind: "decision", payload: "Alfred needs your decision." });
    expect([queue.take(), queue.take(), queue.take(), queue.take()]).toEqual([
      { requestId: "r3", kind: "decision", payload: "Alfred needs your decision." },
      { requestId: "r2", kind: "result", payload: "Tomorrow is sunny." },
      { requestId: "r1", kind: "result", payload: "Reminder set." },
      undefined,
    ]);
  });

  it("delivers each request's result once, also when it settles again after a reconnect", () => {
    const queue = createVoiceDeliveryQueue<string>();
    queue.enqueue({ requestId: "r1", kind: "result", payload: "Sunny." });
    queue.enqueue({ requestId: "r1", kind: "result", payload: "Sunny." });
    expect(queue.take()).toMatchObject({ requestId: "r1" });
    queue.enqueue({ requestId: "r1", kind: "result", payload: "Sunny." });
    expect(queue.take()).toBeUndefined();
  });

  it("drops a decision once its request settles, and everything for a suppressed request", () => {
    const queue = createVoiceDeliveryQueue<string>();
    queue.enqueue({ requestId: "r1", kind: "decision", payload: "Decide?" });
    queue.enqueue({ requestId: "r1", kind: "result", payload: "Done." });
    queue.enqueue({ requestId: "r2", kind: "result", payload: "Stale." });
    queue.suppress("r2");
    queue.enqueue({ requestId: "r2", kind: "result", payload: "Stale again." });
    expect([queue.take(), queue.take()]).toEqual([
      { requestId: "r1", kind: "result", payload: "Done." },
      undefined,
    ]);
  });
});
