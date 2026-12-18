import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  DEFAULT_MAIN_THREAD_ID,
  PROTOCOL_VERSION,
  createAckMessage,
  createDeltaMessage,
  createErrorMessage,
  createRulesChangedMessage,
  createSnapshotMessage,
  createThemeChangedMessage,
  isSupportedProtocolVersion,
  parseClientMessage,
  type ApprovalDecisionMessage,
  type AttachmentRef,
  type ClientMessage,
  type DaemonMessage,
  type RuleChange,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  AgentRuntimeError,
  type AgentRuntime,
  type SubmitResult,
  type ThreadDeltaEvent,
} from "./agent-runtime.ts";
import { answerApproval as answerProfileApproval } from "./approval-answers.ts";
import {
  AttachmentRefusalError,
  type AttachmentStore,
  type MessageAttachments,
} from "./attachments.ts";
import { OWNER_ID } from "./agent-config.ts";
import { ApprovalRefusal } from "./approvals.ts";
import type { AgentListing, ProfileAccess } from "./profiles.ts";
import type { createVoiceEndpoint } from "./voice.ts";
import type { VoiceApprovalController } from "./voice-approval.ts";
import type { createVoiceRealtimeEndpoint } from "./voice-realtime-ws.ts";
import { rawDataToUtf8 } from "./ws-data.ts";
import type { WorkAdmission } from "./work-admission.ts";

interface ConnectionState {
  socket: WebSocket;
  handshaked: boolean;
  submittingCount: number;
  pendingSubmitDeltas: ThreadDeltaEvent[];
  unsubscribe: (() => void) | undefined;
  queue: Promise<void>;
  runtime: AgentRuntime;
  sessionToken: string;
  /** The signed-in Profile, once the handshake authenticated it. */
  profileId: string | undefined;
  /** The Agent whose Thread this connection follows, once the handshake found it. */
  agent: AgentListing | undefined;
  /** Whether the Thread snapshot went out, so later messages may follow it. */
  live: boolean;
}

function sendMessage(socket: WebSocket, message: DaemonMessage): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(message));
  }
}

/** A Thread snapshot whose Attachments, removed since they were sent, say so. */
function withRemovedFlags(
  thread: ThreadSnapshot,
  profileId: string | undefined,
  store: AttachmentStore | undefined,
): ThreadSnapshot {
  if (profileId === undefined || store === undefined) return thread;
  const flag = (refs: AttachmentRef[] | undefined): AttachmentRef[] | undefined =>
    refs?.map((ref) =>
      store.get(profileId, ref.id)?.removed === true ? { ...ref, removed: true } : ref,
    );
  return {
    ...thread,
    messages: thread.messages.map((message) => {
      const attachments = flag(message.attachments);
      return attachments === undefined ? message : { ...message, attachments };
    }),
    ...(thread.queued === undefined
      ? {}
      : {
          queued: thread.queued.map((message) => {
            const attachments = flag(message.attachments);
            return attachments === undefined ? message : { ...message, attachments };
          }),
        }),
  };
}

function parseJsonClientMessage(raw: string): ClientMessage {
  const parsedJson: unknown = JSON.parse(raw);
  return parseClientMessage(parsedJson);
}

/** Attach the `/ws` protocol endpoint onto an existing Node HTTP server. */
export function attachWebSocketServer(
  server: Server,
  runtime: AgentRuntime,
  profiles?: ProfileAccess,
  voice?: ReturnType<typeof createVoiceEndpoint>,
  admission?: WorkAdmission,
  voiceApproval?: VoiceApprovalController,
  voiceRealtime?: ReturnType<typeof createVoiceRealtimeEndpoint>,
): { close(): Promise<void> } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  const connections = new Set<ConnectionState>();

  function authorized(conn: ConnectionState): boolean {
    if (conn.socket.readyState !== WebSocket.OPEN) return false;
    if (profiles === undefined) return true;
    const account = profiles.store.authenticate(conn.sessionToken);
    if (account !== undefined && account.temporary === 0) return true;
    conn.socket.close(4001, "session_required");
    return false;
  }

  const checkSessions =
    profiles === undefined
      ? undefined
      : setInterval(() => {
          for (const conn of connections) {
            if (conn.handshaked) authorized(conn);
          }
        }, 1000);
  checkSessions?.unref();

  /** A rule change reaches the Owner and every Profile it applies to; a rule for every Profile reaches all. */
  function sendRuleChange(change: RuleChange, profileId: string | null): void {
    for (const conn of connections) {
      if (!conn.live || conn.profileId === undefined) continue;
      if (profileId !== null && conn.profileId !== profileId && conn.profileId !== OWNER_ID)
        continue;
      if (!authorized(conn)) continue;
      sendMessage(conn.socket, createRulesChangedMessage({ change }));
    }
  }
  const stopRuleChanges = profiles?.store.approvals.subscribeRules(sendRuleChange);

  /** A Profile's theme changed: notify every open client of that Profile so it re-fetches `/auth/theme`. */
  function sendThemeChange(profileId: string): void {
    for (const conn of connections) {
      if (!conn.live || conn.profileId !== profileId) continue;
      if (!authorized(conn)) continue;
      sendMessage(conn.socket, createThemeChangedMessage());
    }
  }
  const stopThemeChanges = profiles?.store.subscribeTheme(sendThemeChange);

  function sendDelta(conn: ConnectionState, delta: ThreadDeltaEvent): void {
    if (!authorized(conn)) return;
    sendMessage(
      conn.socket,
      createDeltaMessage({
        threadId: delta.threadId,
        seq: delta.seq,
        event: delta.event,
      }),
    );
  }

  function flushPendingSubmitDeltas(conn: ConnectionState): void {
    if (conn.submittingCount > 0 || conn.pendingSubmitDeltas.length === 0) {
      return;
    }
    const pending = conn.pendingSubmitDeltas.splice(0);
    for (const delta of pending) {
      sendDelta(conn, delta);
    }
  }

  /** Answer a pending Approval; success arrives as an `approval` delta on the Thread. */
  async function answerApproval(
    conn: ConnectionState,
    message: ApprovalDecisionMessage,
  ): Promise<void> {
    try {
      if (profiles === undefined || conn.profileId === undefined) {
        throw new AgentRuntimeError("approval_unavailable", "This Agent has no Approvals.");
      }
      await answerProfileApproval(profiles, conn.profileId, message);
      voiceApproval?.onApprovalResolved(message.approvalId);
    } catch (error) {
      if (!authorized(conn)) return;
      sendMessage(
        conn.socket,
        createErrorMessage({
          code:
            error instanceof AgentRuntimeError || error instanceof ApprovalRefusal
              ? error.code
              : "runtime_error",
          message: error instanceof Error ? error.message : "Approval failed.",
          requestId: message.requestId,
        }),
      );
    }
  }

  /** Stop the Agent's turn; the Thread's deltas show it ending, so success sends nothing else. */
  async function stopTurn(conn: ConnectionState, threadId: string): Promise<void> {
    try {
      if (conn.runtime.stop === undefined) {
        throw new AgentRuntimeError("invalid_state", "This Agent cannot be stopped.", { threadId });
      }
      await conn.runtime.stop(threadId);
    } catch (error) {
      if (!authorized(conn)) return;
      sendMessage(
        conn.socket,
        createErrorMessage({
          code: error instanceof AgentRuntimeError ? error.code : "runtime_error",
          message: error instanceof Error ? error.message : "Stopping failed.",
          threadId,
        }),
      );
    }
  }

  async function handleClientMessage(conn: ConnectionState, raw: string): Promise<void> {
    let message: ClientMessage;
    try {
      message = parseJsonClientMessage(raw);
    } catch {
      sendMessage(
        conn.socket,
        createErrorMessage({
          code: "invalid_message",
          message: "Invalid WebSocket payload.",
        }),
      );
      return;
    }

    if (!conn.handshaked) {
      if (message.type !== "hello") {
        sendMessage(
          conn.socket,
          createErrorMessage({
            code: "handshake_required",
            message: "Send a hello message before submitting requests.",
          }),
        );
        return;
      }

      if (!isSupportedProtocolVersion(message.protocolVersion)) {
        sendMessage(
          conn.socket,
          createErrorMessage({
            code: "unsupported_protocol_version",
            message: `Unsupported protocol version ${String(message.protocolVersion)}; expected ${String(PROTOCOL_VERSION)}.`,
            protocolVersion: message.protocolVersion,
            expectedProtocolVersion: PROTOCOL_VERSION,
          }),
        );
        conn.socket.close(1008, "unsupported_protocol_version");
        return;
      }

      conn.sessionToken = message.sessionToken ?? "";
      if (!authorized(conn)) return;
      conn.handshaked = true;
      const account = profiles?.store.authenticate(conn.sessionToken);
      const threadId = message.threadId ?? DEFAULT_MAIN_THREAD_ID;
      // The Thread's Agent, among the signed-in Profile's own: another Profile's Thread is unknown.
      let agent: AgentListing | undefined;
      // A delegated Thread: the Main Agent Thread whose questions it holds.
      let delegatedFrom: string | undefined;
      // A Trigger's Thread, which shows its runs and takes no messages.
      let trigger: true | undefined;
      if (profiles !== undefined && account !== undefined) {
        conn.profileId = account.id;
        const found = profiles.agentOfThread(account.id, threadId);
        agent = found?.agent;
        delegatedFrom = found?.delegatedFrom;
        trigger = found?.trigger;
        conn.agent = agent;
        if (agent === undefined) {
          sendMessage(
            conn.socket,
            createErrorMessage({
              code: "unknown_thread",
              message: `Unknown thread "${threadId}".`,
              threadId,
            }),
          );
          conn.socket.close(1008, "unknown_thread");
          return;
        }
        conn.runtime = await profiles.runtimeFor(account.id, agent.id);
        if (!authorized(conn)) return;
      }
      const bufferedDuringSubscribe: ThreadDeltaEvent[] = [];
      let subscribed = false;
      let snapshotSeq = 0;
      const subscription = await conn.runtime.subscribeThread(threadId, (delta) => {
        if (!subscribed) {
          bufferedDuringSubscribe.push(delta);
          return;
        }
        if (delta.seq <= snapshotSeq) {
          return;
        }
        if (conn.submittingCount > 0) {
          conn.pendingSubmitDeltas.push(delta);
          return;
        }
        sendDelta(conn, delta);
      });

      if (!authorized(conn)) {
        subscription.unsubscribe();
        return;
      }

      conn.unsubscribe = () => {
        subscription.unsubscribe();
      };
      snapshotSeq = subscription.seq;
      subscribed = true;
      const thread = withRemovedFlags(subscription.snapshot, account?.id, profiles?.attachments);
      const appearance =
        account === undefined || agent === undefined
          ? undefined
          : profiles?.store.agentAppearance(account.id, agent.id);
      sendMessage(
        conn.socket,
        createSnapshotMessage({
          seq: subscription.seq,
          thread: {
            ...thread,
            agentName: appearance?.name ?? thread.agentName,
            ...(agent === undefined
              ? {}
              : trigger === true
                ? { agentId: agent.id, kind: "trigger" }
                : delegatedFrom !== undefined
                  ? { agentId: agent.id, kind: "delegated", delegatedFrom }
                  : { agentId: agent.id, kind: agent.kind === "main" ? "main" : "direct" }),
          },
        }),
      );
      for (const delta of bufferedDuringSubscribe) {
        if (delta.seq > snapshotSeq) {
          sendDelta(conn, delta);
        }
      }
      bufferedDuringSubscribe.length = 0;
      conn.live = true;
      return;
    }

    if (!authorized(conn)) return;
    if (message.type === "hello") {
      sendMessage(
        conn.socket,
        createErrorMessage({
          code: "invalid_state",
          message: "hello handshake already completed on this connection.",
        }),
      );
      return;
    }

    if (message.type === "approval_decision") {
      await answerApproval(conn, message);
      return;
    }

    if (message.type === "stop") {
      await stopTurn(conn, message.threadId);
      return;
    }

    const leaveWork = admission?.enter();
    if (admission !== undefined && leaveWork === undefined) {
      sendMessage(
        conn.socket,
        createErrorMessage({
          code: "invalid_state",
          message: "Alfred is preparing a host update. Try again shortly.",
          threadId: message.threadId,
          requestId: message.requestId,
        }),
      );
      return;
    }

    conn.submittingCount += 1;
    try {
      let result: SubmitResult;
      if (message.type === "surface_action") {
        if (conn.runtime.submitSurfaceAction === undefined) {
          throw new AgentRuntimeError(
            "invalid_state",
            "Surface actions are not supported by this runtime.",
            { threadId: message.threadId, requestId: message.requestId },
          );
        }
        result = await conn.runtime.submitSurfaceAction({
          threadId: message.threadId,
          requestId: message.requestId,
          surfaceId: message.surfaceId,
          actionName: message.actionName,
          dataModel: message.dataModel,
        });
      } else {
        let attachments: MessageAttachments | undefined;
        if (message.attachments !== undefined) {
          if (profiles?.attachments === undefined || conn.profileId === undefined) {
            throw new AttachmentRefusalError("not_found", "Attachments aren't available here.");
          }
          attachments = profiles.attachments.forMessage(conn.profileId, message.attachments);
        }
        result = await conn.runtime.submit({
          threadId: message.threadId,
          requestId: message.requestId,
          text: message.text,
          ...(attachments !== undefined ? { attachments } : {}),
        });
        // Sent in a Subagent's Thread, and accepted: from now on that Subagent may read them too.
        if (
          message.attachments !== undefined &&
          profiles?.attachments !== undefined &&
          conn.profileId !== undefined &&
          conn.agent?.kind === "sub"
        ) {
          profiles.attachments.grant(conn.profileId, conn.agent.id, message.attachments);
        }
      }
      if (!authorized(conn)) return;
      sendMessage(
        conn.socket,
        createAckMessage({
          threadId: result.threadId,
          requestId: result.requestId,
          submissionId: result.submissionId,
          deduplicated: result.deduplicated,
        }),
      );
    } catch (error) {
      if (!authorized(conn)) return;
      if (error instanceof AttachmentRefusalError) {
        sendMessage(
          conn.socket,
          createErrorMessage({
            code: "attachment_refused",
            message: error.message,
            threadId: message.threadId,
            requestId: message.requestId,
          }),
        );
        return;
      }
      if (error instanceof AgentRuntimeError) {
        sendMessage(
          conn.socket,
          createErrorMessage({
            code: error.code,
            message: error.message,
            threadId: error.threadId ?? message.threadId,
            requestId: error.requestId ?? message.requestId,
          }),
        );
        return;
      }
      sendMessage(
        conn.socket,
        createErrorMessage({
          code: "runtime_error",
          message: error instanceof Error ? error.message : "Agent runtime error.",
          threadId: message.threadId,
          requestId: message.requestId,
        }),
      );
    } finally {
      leaveWork?.();
      conn.submittingCount -= 1;
      flushPendingSubmitDeltas(conn);
    }
  }

  wss.on("connection", (socket: WebSocket) => {
    const conn: ConnectionState = {
      socket,
      handshaked: false,
      submittingCount: 0,
      pendingSubmitDeltas: [],
      unsubscribe: undefined,
      queue: Promise.resolve(),
      runtime,
      sessionToken: "",
      profileId: undefined,
      agent: undefined,
      live: false,
    };
    connections.add(conn);

    socket.on("message", (data: RawData) => {
      const raw = rawDataToUtf8(data);
      conn.queue = conn.queue
        .then(() => handleClientMessage(conn, raw))
        .catch(() => {
          socket.close(1011, "runtime_unavailable");
        });
    });

    socket.on("close", () => {
      conn.unsubscribe?.();
      conn.unsubscribe = undefined;
      connections.delete(conn);
    });
  });

  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (path === "/voice" && voice !== undefined) {
      voice.upgrade(req, socket, head);
      return;
    }
    if (path === "/voice/realtime" && voiceRealtime !== undefined) {
      voiceRealtime.upgrade(req, socket, head);
      return;
    }
    if (path !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      wss.emit("connection", ws, req);
    });
  });

  return {
    close: async () => {
      clearInterval(checkSessions);
      stopRuleChanges?.();
      stopThemeChanges?.();
      for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) {
          client.close(1001, "server_shutdown");
        }
      }
      await new Promise<void>((resolve, reject) => {
        wss.close((err) => {
          if (err !== undefined) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
