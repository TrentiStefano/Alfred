import { describe, expect, it } from "vitest";
import validFixture from "../ws-valid.fixture.json" with { type: "json" };
import invalidFixture from "../ws-invalid.fixture.json" with { type: "json" };
import {
  createAckMessage,
  createDeltaMessage,
  createErrorMessage,
  createHelloMessage,
  createRulesChangedMessage,
  createSnapshotMessage,
  createStopMessage,
  createSubmitMessage,
  parseClientMessage,
  parseDaemonMessage,
} from "../index.ts";

describe("WebSocket wire protocol contract", () => {
  it("parses and round-trips every valid client fixture", () => {
    expect(parseClientMessage(validFixture.client.hello)).toEqual(
      createHelloMessage({
        client: { name: "alfred-client", version: "1.0.0", platform: "web" },
      }),
    );
    expect(parseClientMessage(validFixture.client.helloMinimal)).toEqual(createHelloMessage());
    expect(parseClientMessage(validFixture.client.stop)).toEqual(
      createStopMessage({ threadId: "main" }),
    );
    expect(parseClientMessage(validFixture.client.helloDirectThread)).toEqual({
      ...createHelloMessage(),
      threadId: "direct:shopping",
    });
    expect(parseClientMessage(validFixture.client.submit)).toEqual(
      createSubmitMessage({
        threadId: "main",
        requestId: "req-001",
        text: "What is on my schedule today?",
      }),
    );
  });

  it("parses and round-trips every valid daemon fixture", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotEmpty)).toEqual(
      createSnapshotMessage({
        seq: 0,
        thread: {
          id: "main",
          agentName: "Alfred",
          status: "idle",
          messages: [],
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithMessages)).toEqual(
      validFixture.daemon.snapshotWithMessages,
    );
    expect(parseDaemonMessage(validFixture.daemon.snapshotStreaming)).toEqual(
      validFixture.daemon.snapshotStreaming,
    );
    expect(parseDaemonMessage(validFixture.daemon.ack)).toEqual(
      createAckMessage({
        threadId: "main",
        requestId: "req-001",
        submissionId: "sub-001",
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.ackDeduplicated)).toEqual(
      createAckMessage({
        threadId: "main",
        requestId: "req-001",
        submissionId: "sub-001",
        deduplicated: true,
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.errorHandshake)).toEqual(
      createErrorMessage({
        code: "handshake_required",
        message: "Send hello before any other message.",
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.errorUnsupportedVersion)).toEqual(
      createErrorMessage({
        code: "unsupported_protocol_version",
        message: "Unsupported protocol version 99; expected 1.",
        protocolVersion: 99,
        expectedProtocolVersion: 1,
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.errorSubmit)).toEqual(
      createErrorMessage({
        code: "unknown_thread",
        message: "Thread not found.",
        threadId: "missing",
        requestId: "req-404",
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnStartOwner)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 1,
        event: {
          kind: "turn_start",
          messageId: "entry-1",
          role: "owner",
          text: "Hello Alfred",
          requestId: "req-001",
          createdAt: "2026-11-27T12:00:00.000Z",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnStartAgent)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 3,
        event: {
          kind: "turn_start",
          messageId: "live-gen-1",
          role: "agent",
          createdAt: "2026-11-27T12:00:01.000Z",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTextDelta)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 4,
        event: {
          kind: "text_delta",
          messageId: "live-gen-1",
          delta: "Good day.",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnFinish)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 5,
        event: {
          kind: "turn_finish",
          messageId: "live-gen-1",
          status: "complete",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnError)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 6,
        event: {
          kind: "turn_error",
          messageId: "live-gen-2",
          status: "error",
          message: "Model request failed.",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnInterrupted)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 7,
        event: {
          kind: "turn_error",
          messageId: "live-gen-3",
          status: "interrupted",
          message: "Response interrupted.",
        },
      }),
    );
  });

  it("parses Approval decisions, cards and errors", () => {
    expect(parseClientMessage(validFixture.client.approvalDecisionApprove)).toEqual(
      validFixture.client.approvalDecisionApprove,
    );
    expect(parseClientMessage(validFixture.client.approvalDecisionReject)).toEqual(
      validFixture.client.approvalDecisionReject,
    );
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithApproval)).toEqual(
      validFixture.daemon.snapshotWithApproval,
    );
    expect(parseClientMessage(validFixture.client.approvalDecisionDestructive)).toEqual(
      validFixture.client.approvalDecisionDestructive,
    );
    expect(parseClientMessage(validFixture.client.approvalDecisionAllowFromNowOn)).toEqual(
      validFixture.client.approvalDecisionAllowFromNowOn,
    );
    expect(parseClientMessage(validFixture.client.approvalDecisionWithPreference)).toEqual(
      validFixture.client.approvalDecisionWithPreference,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalWithPolicy)).toEqual(
      validFixture.daemon.deltaApprovalWithPolicy,
    );
    expect(parseDaemonMessage(validFixture.daemon.errorStandingUnavailable)).toEqual(
      validFixture.daemon.errorStandingUnavailable,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalRejected)).toEqual(
      validFixture.daemon.deltaApprovalRejected,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalWithAttachments)).toEqual(
      validFixture.daemon.deltaApprovalWithAttachments,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalRouted)).toEqual(
      validFixture.daemon.deltaApprovalRouted,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalCancelled)).toEqual(
      validFixture.daemon.deltaApprovalCancelled,
    );
    expect(parseDaemonMessage(validFixture.daemon.errorApprovalMismatch)).toEqual(
      createErrorMessage({
        code: "approval_mismatch",
        message: "This Approval no longer matches the call that is waiting.",
        requestId: "req-apv-1",
      }),
    );
  });

  it("parses queued Owner messages in snapshots and deltas", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithQueued)).toEqual(
      validFixture.daemon.snapshotWithQueued,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaQueued)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 12,
        event: {
          kind: "queued",
          messages: [
            { id: "queued-7", requestId: "req-007", text: "Also remind me to call the bank" },
            { id: "queued-8", requestId: "req-008", text: "And water the plants" },
          ],
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaQueuedEmpty)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 13,
        event: { kind: "queued", messages: [] },
      }),
    );
  });

  it("parses a Subagent's direct Thread and the Approvals its Agent asks for", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotDirectThread)).toEqual(
      createSnapshotMessage({
        seq: 0,
        thread: {
          id: "direct:shopping",
          agentName: "Shopping",
          agentId: "shopping",
          kind: "direct",
          status: "idle",
          messages: [],
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.snapshotDelegatedThread)).toMatchObject({
      thread: { kind: "delegated", delegatedFrom: "main", id: "delegated:shopping:main" },
    });
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalFromSubagent)).toEqual(
      validFixture.daemon.deltaApprovalFromSubagent,
    );
  });

  it("parses an Agent's activity in a snapshot and as deltas, including a Delegation and its end", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithActivity)).toEqual(
      validFixture.daemon.snapshotWithActivity,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaActivityDelegation)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 5,
        event: {
          kind: "activity",
          activity: {
            agentId: "main",
            label: "Asking Shopping…",
            delegation: { agentId: "shopping", threadId: "delegated:shopping:main" },
          },
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaActivityCleared)).toEqual(
      createDeltaMessage({ threadId: "main", seq: 6, event: { kind: "activity" } }),
    );
  });

  it("parses a delegated call's Approval with the Main Agent Thread that delegated it", () => {
    expect(parseDaemonMessage(validFixture.daemon.deltaApprovalDelegated)).toMatchObject({
      threadId: "main",
      event: {
        approval: { threadId: "delegated:shopping:main", delegatedFrom: "main" },
      },
    });
  });

  it("parses a Handoff suggestion in a snapshot and as a delta", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithHandoff)).toEqual(
      validFixture.daemon.snapshotWithHandoff,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaHandoff)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 9,
        event: {
          kind: "handoff",
          messageId: "entry-7",
          handoff: { agentId: "shopping", brief: "Plan the weekly shop: tea, oats and apples." },
          createdAt: "2026-04-16T09:30:04.000Z",
        },
      }),
    );
  });

  it("parses messages with Attachments, including Attachments alone and removed ones", () => {
    expect(parseClientMessage(validFixture.client.submitWithAttachments)).toEqual(
      createSubmitMessage({
        threadId: "main",
        requestId: "req-att-1",
        text: "What does this receipt say?",
        attachments: ["att_photo0001"],
      }),
    );
    expect(parseClientMessage(validFixture.client.submitAttachmentsOnly)).toEqual(
      validFixture.client.submitAttachmentsOnly,
    );
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithAttachments)).toEqual(
      validFixture.daemon.snapshotWithAttachments,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaTurnStartOwnerWithAttachments)).toEqual(
      validFixture.daemon.deltaTurnStartOwnerWithAttachments,
    );
    expect(parseDaemonMessage(validFixture.daemon.errorAttachmentRefused)).toEqual(
      validFixture.daemon.errorAttachmentRefused,
    );
  });

  it("parses where the Profile stopped listening, in a snapshot and as a delta", () => {
    expect(parseDaemonMessage(validFixture.daemon.snapshotWithInterruption)).toEqual(
      validFixture.daemon.snapshotWithInterruption,
    );
    expect(parseDaemonMessage(validFixture.daemon.deltaInterrupted)).toEqual(
      createDeltaMessage({
        threadId: "main",
        seq: 15,
        event: {
          kind: "interrupted",
          interruption: { requestId: "req-020", afterSentence: -1, offset: 0 },
        },
      }),
    );
  });

  it("parses live Approval rule changes", () => {
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedEveryProfile)).toEqual(
      createRulesChangedMessage({
        change: {
          id: 7,
          at: "2026-12-01T09:30:00.000Z",
          actor: "fixture-owner",
          tool: "alfred_save_note",
          kind: "risk_level",
          profile: null,
          from: null,
          to: "read",
        },
      }),
    );
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedBySystem)).toEqual(
      validFixture.daemon.rulesChangedBySystem,
    );
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedProfileLevel)).toEqual(
      validFixture.daemon.rulesChangedProfileLevel,
    );
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedStandingAllowed)).toEqual(
      validFixture.daemon.rulesChangedStandingAllowed,
    );
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedStandingApproval)).toEqual(
      validFixture.daemon.rulesChangedStandingApproval,
    );
    expect(parseDaemonMessage(validFixture.daemon.rulesChangedActionPreference)).toEqual(
      validFixture.daemon.rulesChangedActionPreference,
    );
  });

  it("rejects every invalid client fixture", () => {
    for (const testCase of invalidFixture.client) {
      expect(() => parseClientMessage(testCase.payload), testCase.name).toThrow();
    }
  });

  it("rejects every invalid daemon fixture", () => {
    for (const testCase of invalidFixture.daemon) {
      expect(() => parseDaemonMessage(testCase.payload), testCase.name).toThrow();
    }
  });
});
