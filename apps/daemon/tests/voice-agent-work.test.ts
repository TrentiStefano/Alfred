import { describe, expect, it } from "vitest";
import type { Approval, ThreadMessage, ThreadSnapshot } from "@alfred/protocol";
import {
  createStubAgentRuntime,
  createVoiceAgentWork,
  type AgentRuntime,
  type RequestCancellation,
  type ThreadDeltaEvent,
} from "../index.ts";

const at = "2026-12-21T09:00:00.000Z";

/**
 * A Thread the test writes itself, behind the Agent runtime's interface, with the Thread's queue
 * rules: a request submitted while the Agent works waits in the queue until the Agent is free.
 */
function scriptedThread() {
  let snapshot: ThreadSnapshot = { id: "main", agentName: "Alfred", status: "idle", messages: [] };
  const listeners = new Set<(delta: ThreadDeltaEvent) => void>();
  const cancelled: string[] = [];
  const failing = { cancel: false };
  let seq = 0;
  const notify = (event: ThreadDeltaEvent["event"]) => {
    seq += 1;
    for (const listener of listeners) listener({ threadId: "main", seq, event });
  };
  const stub = createStubAgentRuntime();
  const runtime: AgentRuntime = {
    ...stub,
    getSnapshot: () => Promise.resolve(snapshot),
    subscribeThread: (_threadId, listener) => {
      listeners.add(listener);
      return Promise.resolve({
        snapshot,
        seq,
        unsubscribe: () => {
          listeners.delete(listener);
        },
      });
    },
    submit: (input) => {
      const owner: ThreadMessage = {
        id: `o-${input.requestId}`,
        role: "owner",
        text: input.text,
        status: "complete",
        requestId: input.requestId,
        createdAt: at,
      };
      snapshot =
        snapshot.status === "streaming"
          ? {
              ...snapshot,
              queued: [
                ...(snapshot.queued ?? []),
                { id: owner.id, requestId: input.requestId, text: input.text },
              ],
            }
          : { ...snapshot, status: "streaming", messages: [...snapshot.messages, owner] };
      return Promise.resolve({
        threadId: "main",
        requestId: input.requestId,
        submissionId: input.requestId,
        deduplicated: false,
      });
    },
    cancelRequest: (_threadId, requestId): Promise<RequestCancellation> => {
      if (failing.cancel) return Promise.reject(new Error("unavailable"));
      cancelled.push(requestId);
      return Promise.resolve("stopped");
    },
    spokenRendition: () => Promise.resolve(undefined),
  };
  /** The Agent finishes its current request with `text` and picks up the next queued one. */
  const answer = (text: string) => {
    const reply: ThreadMessage = {
      id: `a-${String(seq)}`,
      role: "agent",
      text,
      status: "complete",
      createdAt: at,
    };
    const [next, ...rest] = snapshot.queued ?? [];
    const messages = [...snapshot.messages, reply];
    snapshot =
      next === undefined
        ? { ...snapshot, status: "idle", messages, queued: [] }
        : {
            ...snapshot,
            status: "streaming",
            queued: rest,
            messages: [
              ...messages,
              {
                id: next.id,
                role: "owner",
                text: next.text,
                status: "complete",
                requestId: next.requestId,
                createdAt: at,
              },
            ],
          };
    notify({ kind: "turn_finish", messageId: reply.id, status: "complete" });
  };
  const park = (approval: Approval) => {
    snapshot = { ...snapshot, approvals: [approval] };
    notify({ kind: "approval", approval });
  };
  const approve = (approval: Approval) => {
    snapshot = { ...snapshot, approvals: [] };
    notify({ kind: "approval", approval: { ...approval, status: "approved" } });
  };
  return { runtime, answer, park, approve, cancelled, failing };
}

function approval(id: string, toolLabel: string): Approval {
  return {
    id,
    threadId: "main",
    tool: "example_tool",
    toolLabel,
    risk: "write",
    arguments: {},
    digest: "a".repeat(64),
    status: "pending",
    createdAt: at,
    expiresAt: at,
  } as unknown as Approval;
}

function startWork(thread: ReturnType<typeof scriptedThread>, paused: { value: boolean }) {
  const frames: Record<string, unknown>[] = [];
  const spoken: string[] = [];
  const work = createVoiceAgentWork({
    runtime: thread.runtime,
    threadId: "main",
    callId: "c1",
    agentName: "Alfred",
    canSpeakVerbatim: true,
    refreshContext: () => Promise.resolve(),
    send: (frame) => frames.push(frame),
    speak: (text) => {
      spoken.push(text);
      return Promise.resolve();
    },
    isPause: () => paused.value,
  });
  const results = () => frames.filter((frame) => frame.type === "work_result");
  return { work, frames, spoken, results };
}

describe("Tracking spoken requests and delivering them at a pause (#228)", () => {
  it("tracks two overlapping requests through the Thread's queue and delivers each once, only at a pause", async () => {
    const thread = scriptedThread();
    const paused = { value: true };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "What's the weather on Thursday?", "en");
    await call.work.admit("u2", "Remind me to water the plants", "en");
    expect(call.work.open().map((request) => request.requestId)).toEqual([
      "voice:c1:u1",
      "voice:c1:u2",
    ]);
    const statuses = (requestId: string) =>
      call.frames
        .filter((frame) => frame.type === "work_status" && frame.requestId === requestId)
        .map((frame) => frame.status);
    await expect.poll(() => statuses("voice:c1:u2")).toContain("queued");

    // Both finish while the Profile is speaking: nothing is said over them.
    paused.value = false;
    thread.answer("Thursday will be sunny.");
    await expect.poll(() => statuses("voice:c1:u2")).toContain("running");
    thread.answer("Reminder set.");
    await expect.poll(() => call.work.open().length).toBe(0);
    expect(call.results()).toHaveLength(0);

    paused.value = true;
    call.work.pause();
    await expect.poll(() => call.results().length).toBe(2);
    expect(call.results().map((frame) => frame.display)).toEqual([
      "Thursday will be sunny.",
      "Reminder set.",
    ]);
    // Later passes over the same settled Thread say nothing again.
    call.work.pause();
    await call.work.admit("u3", "And on Friday?", "en");
    thread.answer("Friday too.");
    await expect.poll(() => call.results().length).toBe(3);
    expect(call.spoken.filter((text) => text === "Reminder set.")).toHaveLength(1);
    expect(call.spoken.filter((text) => text === "Thursday will be sunny.")).toHaveLength(1);
  });

  it("announces a pending decision before a result that waited for the same pause", async () => {
    const thread = scriptedThread();
    const paused = { value: false };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "What's on my calendar?", "en");
    thread.answer("Two meetings today.");
    await expect.poll(() => call.work.open().length).toBe(0);
    await call.work.admit("u2", "Book the dentist on Friday", "en");
    thread.park(approval("apv-1", "Create a calendar event"));
    await expect
      .poll(() =>
        call.frames.some(
          (frame) => frame.type === "work_status" && frame.status === "waiting_for_approval",
        ),
      )
      .toBe(true);

    paused.value = true;
    call.work.pause();
    await expect.poll(() => call.spoken.length).toBeGreaterThanOrEqual(4);
    const decisionAt = call.spoken.indexOf("Alfred needs your decision: Create a calendar event.");
    const resultAt = call.spoken.indexOf("Two meetings today.");
    expect(decisionAt).toBeGreaterThanOrEqual(0);
    expect(decisionAt).toBeLessThan(resultAt);
  });

  it("cancels running work, never says its result, and discloses an approved effect that cannot be undone", async () => {
    const thread = scriptedThread();
    const paused = { value: true };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "Move my Friday meeting and email the team", "en");
    const calendar = approval("apv-1", "Move a calendar event");
    thread.park(calendar);
    await expect
      .poll(() =>
        call.frames.some(
          (frame) => frame.type === "work_status" && frame.status === "waiting_for_approval",
        ),
      )
      .toBe(true);
    // The Profile approves; the call's change runs before the cancellation.
    thread.approve(calendar);

    await call.work.cancel(["voice:c1:u1"], "en");
    expect(thread.cancelled).toEqual(["voice:c1:u1"]);
    expect(call.spoken.at(-1)).toBe("Already done, and it can't be undone: Move a calendar event.");
    expect(call.work.open()).toEqual([]);

    // The run's late answer is never said; the next request's result is.
    thread.answer("Moved the meeting and emailed the team.");
    await call.work.admit("u2", "What's next today?", "en");
    thread.answer("Nothing else today.");
    await expect.poll(() => call.results().length).toBe(1);
    expect(call.results()[0]).toMatchObject({
      requestId: "voice:c1:u2",
      display: "Nothing else today.",
    });
  });

  it("says a request was already done when it finished before the cancellation", async () => {
    const thread = scriptedThread();
    const paused = { value: false };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "Add oat milk to the list", "en");
    thread.answer("Added oat milk.");
    await expect.poll(() => call.work.open().length).toBe(0);
    paused.value = true;
    await call.work.cancel(["voice:c1:u1"], "en");
    expect(thread.cancelled).toEqual([]);
    expect(call.spoken).toContain("That was already done.");
    // Its result was still waiting: it is said, not lost.
    call.work.pause();
    await expect.poll(() => call.results().length).toBe(1);
  });

  it("keeps the work and its result when the cancellation fails", async () => {
    const thread = scriptedThread();
    const paused = { value: true };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "Book a table for Friday", "en");
    thread.failing.cancel = true;
    await call.work.cancel(["voice:c1:u1"], "en");
    expect(call.spoken.at(-1)).toBe("I can't cancel that from here.");
    expect(call.work.open()).toHaveLength(1);
    thread.answer("Booked for Friday.");
    await expect.poll(() => call.results().length).toBe(1);
  });

  it("still tells the Agent a correction when the earlier request could not be stopped", async () => {
    const thread = scriptedThread();
    const paused = { value: true };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "Book a table for Friday", "en");
    thread.failing.cancel = true;
    await call.work.correct("voice:c1:u1", "Saturday", "u2", "en");
    expect(call.spoken.at(-1)).toBe("I can't cancel that from here. Got it, I've told Alfred.");
    expect(call.work.open().map((request) => request.requestId)).toContain("voice:c1:u2");
  });

  it("discloses an approved change even when it ran before the request's status caught up", async () => {
    const thread = scriptedThread();
    const paused = { value: true };
    const call = startWork(thread, paused);
    await call.work.admit("u1", "Move my Friday meeting", "en");
    const calendar = approval("apv-2", "Move a calendar event");
    thread.approve(calendar);
    await call.work.cancel(["voice:c1:u1"], "en");
    expect(call.spoken.at(-1)).toBe("Already done, and it can't be undone: Move a calendar event.");
  });
});
