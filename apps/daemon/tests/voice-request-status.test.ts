import { describe, expect, it } from "vitest";
import type { Approval, ThreadMessage, ThreadSnapshot } from "@alfred/protocol";
import { spokenRequestStatus } from "../index.ts";

const at = "2026-12-21T09:00:00.000Z";

function owner(requestId: string, text: string): ThreadMessage {
  return {
    id: `o-${requestId}`,
    role: "owner",
    text,
    status: "complete",
    requestId,
    createdAt: at,
  };
}

function agent(
  id: string,
  text: string,
  status: ThreadMessage["status"] = "complete",
): ThreadMessage {
  return { id, role: "agent", text, status, createdAt: at };
}

function thread(parts: Partial<ThreadSnapshot>): ThreadSnapshot {
  return { id: "main", agentName: "Alfred", status: "idle", messages: [], ...parts };
}

const pendingApproval = {
  id: "apv-1",
  threadId: "main",
  tool: "calendar_create",
  toolLabel: "Create a calendar event",
  risk: "write",
  arguments: {},
  digest: "a".repeat(64),
  status: "pending",
  createdAt: at,
  expiresAt: at,
} as unknown as Approval;

describe("Reading a spoken request's status from its Thread (#228)", () => {
  it("is submitted until the Thread shows it, and queued while the Agent has not picked it up", () => {
    expect(spokenRequestStatus(thread({}), "r1")).toEqual({ status: "submitted" });
    expect(
      spokenRequestStatus(
        thread({ status: "streaming", queued: [{ id: "q1", requestId: "r1", text: "Weather?" }] }),
        "r1",
      ),
    ).toEqual({ status: "queued" });
  });

  it("is running while the Agent answers it, and waiting for Approval while its call is parked", () => {
    const running = thread({
      status: "streaming",
      messages: [owner("r1", "Book Friday"), agent("a1", "Let me", "streaming")],
    });
    expect(spokenRequestStatus(running, "r1")).toEqual({ status: "running" });
    expect(spokenRequestStatus({ ...running, approvals: [pendingApproval] }, "r1")).toEqual({
      status: "waiting_for_approval",
      approvals: [pendingApproval],
    });
  });

  it("is completed or failed once the Agent's reply settles", () => {
    expect(
      spokenRequestStatus(
        thread({ messages: [owner("r1", "Weather?"), agent("a1", "Sunny.")] }),
        "r1",
      ),
    ).toEqual({ status: "completed", outcome: { status: "completed", text: "Sunny." } });
    expect(
      spokenRequestStatus(
        thread({ messages: [owner("r1", "Weather?"), agent("a1", "Oops", "error")] }),
        "r1",
      ),
    ).toEqual({ status: "failed", outcome: { status: "failed", text: "Oops" } });
  });

  it("is answered together with a later request the Agent picked up in the same turn", () => {
    expect(
      spokenRequestStatus(
        thread({
          messages: [
            owner("r1", "Weather?"),
            owner("r2", "And tomorrow?"),
            agent("a1", "Sunny both days."),
          ],
        }),
        "r1",
      ),
    ).toEqual({ status: "answered_with", requestId: "r2" });
  });
});
