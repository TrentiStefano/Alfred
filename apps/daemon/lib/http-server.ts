import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createHealthResponse } from "@alfred/protocol";
import { createStubAgentRuntime, type AgentRuntime } from "./agent-runtime.ts";
import { attachWebSocketServer } from "./ws-server.ts";
import { createVoiceEndpoint, type VoiceOptions } from "./voice.ts";
import { createVoiceApproval, type VoiceApprovalOptions } from "./voice-approval.ts";
import { createVoiceReply } from "./voice-reply.ts";
import { createVoiceInterrupt } from "./voice-interrupt.ts";
import {
  createVoiceProviderRegistry,
  voiceProvidersFromEnv,
  type VoiceProviderRegistryOptions,
} from "./voice-providers.ts";
import { isVoiceProviderPath, voiceProvidersHttp } from "./voice-providers-http.ts";
import { createVoiceRealtimeEndpoint } from "./voice-realtime-ws.ts";
import { profileHttp } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import { agentsHttp, isAgentsPath } from "./agents-http.ts";
import { attachmentsHttp, isAttachmentsPath } from "./attachments-http.ts";
import { CORS_HEADERS, sendJson } from "./http-json.ts";
import { startApprovalExpiry } from "./approval-answers.ts";
import { webAppHandler } from "./web-app.ts";
import { pushHttp, type PushEndpointPolicy } from "./push-http.ts";
import { connectorsHttp, isConnectorsPath } from "./connectors-http.ts";
import { isTriggersPath, triggersHttp } from "./triggers-http.ts";
import { isWebhookPath } from "./trigger-webhooks.ts";
import { triggerWebhookHttp } from "./trigger-webhooks-http.ts";
import { followUpsHttp, isFollowUpsPath } from "./follow-ups-http.ts";
import { permissionsHttp } from "./permissions-http.ts";
import { createWorkAdmission } from "./work-admission.ts";
import { hostUpdateHttp } from "./host-update-http.ts";
import { createHostReleaseChecker } from "./host-release-checker.ts";
import { isThemePath, themeHttp } from "./theme-http.ts";

export interface DaemonServerOptions {
  host?: string;
  port?: number;
  agentRuntime?: AgentRuntime;
  voice?: VoiceOptions;
  voiceProviders?: Omit<VoiceProviderRegistryOptions, "store">;
  voiceApproval?: VoiceApprovalOptions;
  profiles?: ProfileAccess;
  /** Directory holding the built web client, served from the daemon's own origin. */
  webRoot?: string;
  /** The VAPID public key devices subscribe with; enables `/auth/push`. */
  pushPublicKey?: () => string;
  /** Where pushes may go; Apple's push service unless a test allows a local endpoint. */
  pushEndpoints?: PushEndpointPolicy;
  releaseVersion?: string;
  releasePublicKey?: string;
}

export interface DaemonServer {
  port: number;
  drainWork(): Promise<void>;
  resumeWork(): void;
  close(): Promise<void>;
}

/** Handles the daemon's own routes. Returns false when the request is not one of them. */
function handleApiRequest(
  method: string,
  path: string,
  res: ServerResponse,
  releaseVersion?: string,
): boolean {
  if (method === "OPTIONS") {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return true;
  }

  if (method === "GET" && path === "/health") {
    sendJson(res, 200, createHealthResponse(true, releaseVersion));
    return true;
  }

  return false;
}

function sendNotFound(res: ServerResponse): void {
  sendJson(res, 404, { error: "not_found" });
}

function sendFailure(res: ServerResponse): void {
  if (!res.headersSent) sendJson(res, 500, { error: "request_failed" });
}

/** Start the daemon HTTP and `/ws` WebSocket server. */
export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<DaemonServer> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  const runtime = options.agentRuntime ?? createStubAgentRuntime();
  const admission = createWorkAdmission();
  const auth = options.profiles === undefined ? undefined : profileHttp(options.profiles.store);
  const agents = options.profiles === undefined ? undefined : agentsHttp(options.profiles);
  const attachments =
    options.profiles?.attachments === undefined
      ? undefined
      : attachmentsHttp(options.profiles.store, options.profiles.attachments);
  const permissions =
    options.profiles === undefined ? undefined : permissionsHttp(options.profiles);
  const connectors = options.profiles === undefined ? undefined : connectorsHttp(options.profiles);
  const triggers = options.profiles === undefined ? undefined : triggersHttp(options.profiles);
  const triggerWebhooks =
    options.profiles?.triggerWebhooks === undefined
      ? undefined
      : triggerWebhookHttp(options.profiles.triggerWebhooks);
  const hostReleaseChecker =
    options.profiles === undefined
      ? undefined
      : createHostReleaseChecker({
          store: options.profiles.store,
          publicKey: options.releasePublicKey,
          installedVersion: options.releaseVersion,
        });
  const hostUpdates =
    options.profiles === undefined || hostReleaseChecker === undefined
      ? undefined
      : hostUpdateHttp(options.profiles.store, hostReleaseChecker);
  const themes = options.profiles === undefined ? undefined : themeHttp(options.profiles.store);
  const webApp = options.webRoot === undefined ? undefined : webAppHandler(options.webRoot);
  const followUps = options.profiles === undefined ? undefined : followUpsHttp(options.profiles);
  const push =
    options.profiles === undefined || options.pushPublicKey === undefined
      ? undefined
      : pushHttp(options.profiles.store, options.pushPublicKey, options.pushEndpoints);
  const voiceApproval =
    options.profiles === undefined
      ? undefined
      : createVoiceApproval(options.profiles, {
          ...(options.voice?.synthesisUrl === undefined
            ? {}
            : { synthesisUrl: options.voice.synthesisUrl }),
          ...options.voiceApproval,
        });
  const voice =
    options.voice === undefined || options.profiles === undefined
      ? undefined
      : createVoiceEndpoint(options.voice, options.profiles.store, voiceApproval);
  const voiceReply =
    options.voice?.synthesisUrl === undefined || options.profiles === undefined
      ? undefined
      : createVoiceReply(options.voice.synthesisUrl, options.profiles);
  const voiceInterrupt =
    voiceReply === undefined || options.profiles === undefined
      ? undefined
      : createVoiceInterrupt(options.profiles);
  const voiceProviderConfigs =
    options.voiceProviders ??
    (options.voice === undefined ? undefined : voiceProvidersFromEnv({}, options.voice));
  const voiceProviderRegistry =
    options.profiles === undefined
      ? undefined
      : createVoiceProviderRegistry({
          ...(voiceProviderConfigs ?? {}),
          store: options.profiles.store,
        });
  const voiceProvidersRoute =
    options.profiles === undefined || voiceProviderRegistry === undefined
      ? undefined
      : voiceProvidersHttp(options.profiles.store, voiceProviderRegistry);
  const voiceRealtime =
    options.profiles === undefined || voiceProviderRegistry === undefined
      ? undefined
      : createVoiceRealtimeEndpoint(voiceProviderRegistry, options.profiles, voiceApproval);
  // The API always answers first; the web app only serves what no API route claims.
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (handleApiRequest(method, path, res, options.releaseVersion)) return;
    if (method === "GET" && path === "/voice/status") {
      const selected = voiceProviderRegistry?.selected();
      const selectedAvailability = selected?.availability();
      const hasReadyRealtime =
        selected !== undefined &&
        selected.kind !== "classic-asr-tts" &&
        selectedAvailability?.available === true;
      sendJson(res, 200, {
        dictation: voice !== undefined,
        conversation: voiceReply !== undefined || hasReadyRealtime,
        realtime: hasReadyRealtime,
        spokenApproval:
          voice !== undefined && voiceReply !== undefined && voiceApproval !== undefined,
        ...(voiceProviderRegistry === undefined
          ? {}
          : {
              selectedProviderId: selected?.id ?? null,
              fallbackAvailable: voiceProviderRegistry.fallback() !== undefined,
            }),
      });
      return;
    }
    if (voiceProvidersRoute !== undefined && isVoiceProviderPath(path)) {
      void voiceProvidersRoute(req, res, path).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/approval/prompt" && voiceApproval !== undefined) {
      void voiceApproval.handlePrompt(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/approval/decide" && voiceApproval !== undefined) {
      void voiceApproval.handleDecide(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/approval/state" && voiceApproval !== undefined) {
      void voiceApproval.handleState(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (
      (method === "GET" || method === "POST") &&
      path === "/voice/approval/policy" &&
      voiceApproval !== undefined
    ) {
      void voiceApproval.handlePolicy(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/approval/rules" && voiceApproval !== undefined) {
      void voiceApproval.handleRules(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/reply" && voiceReply !== undefined) {
      void voiceReply(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (method === "POST" && path === "/voice/interrupt" && voiceInterrupt !== undefined) {
      void voiceInterrupt(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (push !== undefined && (path === "/auth/push" || path.startsWith("/auth/push/"))) {
      void push(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (path === "/auth/host-updates" || path.startsWith("/auth/host-updates/")) {
      if (hostUpdates === undefined) {
        sendNotFound(res);
        return;
      }
      void hostUpdates(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (
      permissions !== undefined &&
      (path === "/auth/permissions" || path.startsWith("/auth/permissions/"))
    ) {
      void permissions(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (themes !== undefined && isThemePath(path)) {
      void themes(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (connectors !== undefined && isConnectorsPath(path)) {
      void connectors(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (isWebhookPath(path)) {
      if (triggerWebhooks === undefined) {
        sendNotFound(res);
        return;
      }
      void triggerWebhooks(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (triggers !== undefined && isTriggersPath(path)) {
      void triggers(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (followUps !== undefined && isFollowUpsPath(path)) {
      const rawQuery = req.url?.includes("?") ? req.url.slice(req.url.indexOf("?") + 1) : "";
      followUps(
        req,
        path,
        (status, payload) => {
          sendJson(res, status, payload);
        },
        rawQuery ? new URLSearchParams(rawQuery) : undefined,
      );
      return;
    }
    if (attachments !== undefined && isAttachmentsPath(path)) {
      void attachments(req, res).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (agents !== undefined && isAgentsPath(path)) {
      void agents(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (path.startsWith("/auth/")) {
      if (auth === undefined) {
        sendNotFound(res);
        return;
      }
      void auth(req, path, (status, payload) => {
        sendJson(res, status, payload);
      }).catch(() => {
        sendFailure(res);
      });
      return;
    }
    if (webApp === undefined) {
      sendNotFound(res);
      return;
    }
    void webApp(method, path, res, req.headers["if-none-match"])
      .then((served) => {
        if (!served) sendNotFound(res);
      })
      .catch(() => {
        sendFailure(res);
      });
  });
  const wsServer = attachWebSocketServer(
    server,
    runtime,
    options.profiles,
    voice,
    admission,
    voiceApproval,
    voiceRealtime,
  );

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // Approvals that came due while the daemon was down expire now; the rest when their time comes.
  const stopExpiry =
    options.profiles === undefined
      ? undefined
      : startApprovalExpiry(options.profiles, (error) => {
          process.stderr.write(
            `alfred-daemon could not expire an Approval: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        });

  // Triggers start once the server takes work, and their runs are admitted like any other.
  options.profiles?.triggers?.start(admission);

  const address = server.address() as AddressInfo;
  const hostUpdateInterval =
    hostReleaseChecker === undefined
      ? undefined
      : setInterval(
          () => {
            if (hostReleaseChecker.settings().enabled) void hostReleaseChecker.check();
          },
          7 * 24 * 60 * 60 * 1000,
        );
  hostUpdateInterval?.unref();
  if (hostReleaseChecker?.settings().enabled === true) void hostReleaseChecker.check();
  return {
    port: address.port,
    drainWork: async () => {
      await admission.drain();
      await runtime.waitForIdle?.();
      await options.profiles?.waitForIdle?.();
    },
    resumeWork: () => {
      admission.reopen();
    },
    close: async () => {
      clearInterval(hostUpdateInterval);
      stopExpiry?.();
      voiceApproval?.close();
      options.profiles?.triggers?.stop();
      await Promise.all([wsServer.close(), voice?.close(), voiceRealtime?.close()]);
      server.closeIdleConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
      await runtime.close?.();
      await options.profiles?.close();
    },
  };
}
