import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  VoiceApprovalDecisionRequestSchema,
  VoiceApprovalPolicyRequestSchema,
  VoiceApprovalPromptRequestSchema,
  VoiceApprovalStateRequestSchema,
  parseSpokenApprovalDecision,
  type Approval,
  type VoiceApprovalDecisionResponse,
  type VoiceApprovalPromptResponse,
  type VoiceApprovalRefusalCode,
  type VoiceApprovalSentence,
  type VoiceSpokenLanguage,
} from "@alfred/protocol";
import { OWNER_ID } from "./agent-config.ts";
import { answerApproval } from "./approval-answers.ts";
import { ApprovalRefusal } from "./approvals.ts";
import { sendJson } from "./http-json.ts";
import { localServiceUrl } from "./local-service-url.ts";
import { readJson, voiceAccount } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";
import { synthesizeWav } from "./voice-reply.ts";

export const DEFAULT_VOICE_DECISION_WINDOW_MS = 20_000;

export interface VoiceApprovalOptions {
  synthesisUrl?: string;
  /** How long a spoken Approval decision window remains open, in milliseconds. */
  decisionWindowMs?: number;
  /** Optional policy hook controlling whether `tool` may be answered by voice for `profileId`. */
  voiceAllowed?: (tool: string, profileId: string) => boolean;
  /** Clock used for decision window expiry; defaults to the Approval store's clock. */
  now?: () => number;
}

interface DecisionWindow {
  windowId: string;
  voiceSessionId: string;
  profileId: string;
  threadId: string;
  approvalId: string;
  digest: string;
  language: VoiceSpokenLanguage;
  promptText: string;
  createdAt: number;
  expiresAt: number;
  muted: boolean;
  playbackActive: boolean;
  consumed: boolean;
  inFlight: boolean;
}

interface SessionState {
  profileId: string;
  muted: boolean;
  playbackActive: boolean;
  blockedForPassword: boolean;
}

function formatArgValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "none";
  if (Array.isArray(value)) return value.map(formatArgValue).join(", ");
  if (typeof value === "object") return JSON.stringify(value);
  return typeof value === "bigint" ? value.toString() : "";
}

function summarizeParameters(approval: Approval): string {
  const parts: string[] = [];
  for (const key of Object.keys(approval.arguments).sort()) {
    const formatted = formatArgValue(approval.arguments[key]).trim();
    if (formatted.length > 0) {
      parts.push(`${key} ${formatted}`);
    }
  }
  if (approval.attachments !== undefined && approval.attachments.length > 0) {
    const names = approval.attachments.map((attachment) => attachment.name).join(", ");
    parts.push(`attachments ${names}`);
  }
  const joined = parts.join(", ");
  return joined.length > 260 ? `${joined.slice(0, 257)}...` : joined;
}

function buildPromptSentences(
  approval: Approval,
  language: VoiceSpokenLanguage,
): { sentences: string[]; promptText: string } {
  const params = summarizeParameters(approval);
  const sentences =
    language === "it"
      ? [
          `In attesa della tua approvazione. ${approval.agentName} vuole ${approval.toolLabel}.`,
          ...(params.length > 0 ? [`Parametri: ${params}.`] : []),
          "Di' approva o rifiuta.",
        ]
      : [
          `Waiting for your approval. ${approval.agentName} wants to ${approval.toolLabel}.`,
          ...(params.length > 0 ? [`Parameters: ${params}.`] : []),
          "Say approve or reject.",
        ];
  return { sentences, promptText: sentences.join(" ") };
}

function normalizeForEcho(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function refusalMessage(reason: VoiceApprovalRefusalCode, language: VoiceSpokenLanguage): string {
  if (language === "it") {
    switch (reason) {
      case "partial_transcript":
        return "Trascrizione parziale ignorata. Di' approva o rifiuta oppure usa i pulsanti.";
      case "untrusted_source":
        return "Decisione vocale rifiutata perché la sorgente audio non è attendibile.";
      case "ambiguous_utterance":
        return "Non ho capito la decisione. Di' approva o rifiuta, oppure tocca un pulsante.";
      case "unrelated_affirmation":
        return "Per approvare a voce di' esattamente approva, oppure rifiuta.";
      case "remember_not_supported":
        return "Ricordare una regola a voce non è ancora disponibile. Di' solo approva o usa i pulsanti.";
      case "playback_active":
        return "Attendi la fine della lettura prima di rispondere a voce.";
      case "muted":
        return "Il microfono è disattivato. Riattivalo o tocca un pulsante.";
      case "password_required":
        return "Serve la password. Acquisizione vocale fermata; inserisci la password sullo schermo.";
      case "owner_only":
        return "Solo l'Owner può decidere questa azione.";
      case "voice_disabled":
        return "L'approvazione vocale è disabilitata per questa azione. Usa i pulsanti.";
      case "multiple_pending":
        return "Ci sono più approvazioni in sospeso. Seleziona sullo schermo quale rispondere.";
      case "window_expired":
        return "Finestra di decisione vocale scaduta. Usa i pulsanti sullo schermo.";
      case "window_unavailable":
      case "window_consumed":
      case "approval_unavailable":
        return "Questa approvazione non è più disponibile per la risposta vocale.";
      case "approval_mismatch":
        return "L'azione in attesa è cambiata e non corrisponde più al prompt vocale.";
    }
  }
  switch (reason) {
    case "partial_transcript":
      return "Partial speech cannot decide an approval. Say approve or reject, or tap below.";
    case "untrusted_source":
      return "Spoken decision refused because the audio source is not trusted.";
    case "ambiguous_utterance":
      return "Unclear decision. Say approve or reject, or tap a button below.";
    case "unrelated_affirmation":
      return "Please say approve or reject explicitly, or tap a button below.";
    case "remember_not_supported":
      return "Saving approval rules by voice is not enabled here. Say approve once or tap below.";
    case "playback_active":
      return "Wait for the prompt to finish speaking before answering by voice.";
    case "muted":
      return "Microphone is muted. Unmute or tap a button below.";
    case "password_required":
      return "Password required. Voice capture stopped; enter your password on screen.";
    case "owner_only":
      return "Only the Owner can decide this approval.";
    case "voice_disabled":
      return "Voice approval is disabled for this action. Tap a button below.";
    case "multiple_pending":
      return "Multiple approvals are waiting in this Thread. Tap the one you want to answer.";
    case "window_expired":
      return "The spoken decision window expired. Tap a button below.";
    case "window_unavailable":
    case "window_consumed":
    case "approval_unavailable":
      return "This approval is no longer waiting for a spoken decision.";
    case "approval_mismatch":
      return "The pending approval changed and no longer matches the spoken prompt.";
  }
}

/**
 * Coordinates spoken Approval decision windows in ASR + TTS Voice mode, enforcing binding to one
 * authenticated foreground Profile, voiceSessionId, Thread, Approval id, and argument digest.
 */
export function createVoiceApproval(profiles: ProfileAccess, options: VoiceApprovalOptions = {}) {
  const synthesis =
    options.synthesisUrl === undefined
      ? undefined
      : localServiceUrl(options.synthesisUrl, "http:", "The speech synthesizer");
  const decisionWindowMs = options.decisionWindowMs ?? DEFAULT_VOICE_DECISION_WINDOW_MS;
  const now = options.now ?? profiles.store.approvals.now;
  const policyOverrides = new Map<string, boolean>();
  const windows = new Map<string, DecisionWindow>();
  const sessions = new Map<string, SessionState>();
  const stopListeners = new Map<string, Set<() => void>>();
  const inFlightApprovals = new Set<string>();

  function isVoiceAllowed(tool: string, profileId: string): boolean {
    if (policyOverrides.get(tool) === false) return false;
    if (options.voiceAllowed?.(tool, profileId) === false) return false;
    return true;
  }

  function invalidateWindowsForApproval(approvalId: string): void {
    for (const window of windows.values()) {
      if (window.approvalId === approvalId) {
        window.consumed = true;
      }
    }
  }

  function invalidateWindowsForProfile(profileId: string): void {
    for (const window of windows.values()) {
      if (window.profileId === profileId) {
        window.consumed = true;
      }
    }
  }

  function triggerStopCapture(voiceSessionId: string): void {
    const listeners = stopListeners.get(voiceSessionId);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // Closing capture is best-effort per socket.
      }
    }
  }

  function stopCaptureForProfile(profileId: string): void {
    for (const [voiceSessionId, state] of sessions) {
      if (state.profileId === profileId) {
        state.blockedForPassword = true;
        state.playbackActive = false;
        triggerStopCapture(voiceSessionId);
      }
    }
  }

  const unsubscribeApprovals = profiles.store.approvals.subscribeAll((approval, deciderId) => {
    if (approval.status !== "pending") {
      invalidateWindowsForApproval(approval.id);
      return;
    }
    if (approval.risk === "destructive") {
      invalidateWindowsForProfile(deciderId);
      stopCaptureForProfile(deciderId);
    }
  });

  function pendingInForegroundThread(profileId: string, threadId: string): Approval[] {
    return profiles.store.approvals
      .waiting(profileId)
      .map((approval) => profiles.store.approvals.current(approval))
      .filter(
        (approval) =>
          approval.status === "pending" &&
          approval.requestedBy === undefined &&
          (approval.threadId === threadId || approval.delegatedFrom === threadId),
      );
  }

  function isOwnerOnlyBlocked(profileId: string, approvalId: string): boolean {
    if (profileId === OWNER_ID) return false;
    const username = profiles.store.usernameOf(profileId);
    if (username === undefined) return false;
    return profiles.store.approvals
      .waiting(OWNER_ID)
      .some((approval) => approval.id === approvalId && approval.requestedBy === username);
  }

  function hasPendingDestructiveFor(profileId: string): boolean {
    return profiles.store.approvals
      .waiting(profileId)
      .map((approval) => profiles.store.approvals.current(approval))
      .some((approval) => approval.status === "pending" && approval.risk === "destructive");
  }

  function resolveLanguage(
    requested: "auto" | VoiceSpokenLanguage,
    fallback?: VoiceSpokenLanguage,
  ): VoiceSpokenLanguage {
    if (requested === "en" || requested === "it") return requested;
    return fallback ?? "en";
  }

  function canStartCapture(check: {
    profileId: string;
    voiceSessionId?: string;
    windowId?: string;
  }): { allowed: true } | { allowed: false; message: string } {
    if (hasPendingDestructiveFor(check.profileId)) {
      return {
        allowed: false,
        message: "Password required for a pending approval. Voice capture is stopped.",
      };
    }
    if (check.voiceSessionId !== undefined) {
      const state = sessions.get(check.voiceSessionId);
      if (state !== undefined) {
        if (state.profileId !== check.profileId) {
          return { allowed: false, message: "Invalid voice session." };
        }
        if (state.muted) {
          return { allowed: false, message: "Voice mode is muted." };
        }
        if (state.playbackActive) {
          return { allowed: false, message: "Audio playback is still active." };
        }
      }
    }
    if (check.windowId !== undefined) {
      const window = windows.get(check.windowId);
      if (
        window === undefined ||
        window.profileId !== check.profileId ||
        (check.voiceSessionId !== undefined && window.voiceSessionId !== check.voiceSessionId) ||
        window.consumed ||
        window.muted ||
        window.playbackActive ||
        now() >= window.expiresAt
      ) {
        return {
          allowed: false,
          message: "The spoken approval window is no longer active.",
        };
      }
    }
    return { allowed: true };
  }

  function onStopCapture(voiceSessionId: string, listener: () => void): () => void {
    const set = stopListeners.get(voiceSessionId) ?? new Set<() => void>();
    set.add(listener);
    stopListeners.set(voiceSessionId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0 && stopListeners.get(voiceSessionId) === set) {
        stopListeners.delete(voiceSessionId);
      }
    };
  }

  async function handlePrompt(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const signedIn = voiceAccount(profiles.store, req, res);
    if (signedIn === undefined) return;
    const { account, token } = signedIn;

    const parsed = VoiceApprovalPromptRequestSchema.safeParse(await readJson(req, 8192));
    if (!parsed.success) {
      sendJson(res, 400, { error: "invalid_voice_approval_prompt" });
      return;
    }
    const data = parsed.data;
    const threadAgent = profiles.agentOfThread(account.id, data.threadId);
    if (
      threadAgent === undefined ||
      threadAgent.trigger === true ||
      threadAgent.delegatedFrom !== undefined
    ) {
      sendJson(res, 403, { error: "voice_not_allowed_in_thread" });
      return;
    }

    const existingSession = sessions.get(data.voiceSessionId);
    if (existingSession !== undefined && existingSession.profileId !== account.id) {
      sendJson(res, 403, { error: "voice_session_forbidden" });
      return;
    }
    const session: SessionState = existingSession ?? {
      profileId: account.id,
      muted: false,
      playbackActive: false,
      blockedForPassword: false,
    };
    if (data.muted !== undefined) session.muted = data.muted;
    sessions.set(data.voiceSessionId, session);

    const language = resolveLanguage(data.language, data.fallbackLanguage);
    const sendIneligible = (
      status: Exclude<VoiceApprovalPromptResponse["status"], "eligible">,
      reason: VoiceApprovalRefusalCode,
      promptText: string,
    ) => {
      const payload: VoiceApprovalPromptResponse = {
        eligible: false,
        status,
        captureAllowed: false,
        voiceSessionId: data.voiceSessionId,
        approvalId: data.approvalId,
        threadId: data.threadId,
        digest: data.digest,
        language,
        promptText,
        message: refusalMessage(reason, language),
      };
      sendJson(res, 200, payload);
    };

    const rawTarget = profiles.store.approvals.pendingFor(account.id, data.approvalId);
    if (rawTarget === undefined) {
      if (isOwnerOnlyBlocked(account.id, data.approvalId)) {
        sendIneligible("owner_only", "owner_only", refusalMessage("owner_only", language));
        return;
      }
      sendIneligible(
        "unavailable",
        "approval_unavailable",
        refusalMessage("approval_unavailable", language),
      );
      return;
    }

    const target = profiles.store.approvals.current(rawTarget);
    if (
      target.status !== "pending" ||
      target.requestedBy !== undefined ||
      (target.threadId !== data.threadId && target.delegatedFrom !== data.threadId)
    ) {
      sendIneligible(
        "unavailable",
        "approval_unavailable",
        refusalMessage("approval_unavailable", language),
      );
      return;
    }

    if (target.digest !== data.digest) {
      sendIneligible(
        "unavailable",
        "approval_mismatch",
        refusalMessage("approval_mismatch", language),
      );
      return;
    }

    const currentRoute = profiles.store.approvals.route(
      account.id,
      target.tool,
      target.risk,
      false,
    );
    const outdated = profiles.store.approvals.outdatedBy(target.id, currentRoute);
    if (
      target.risk === "destructive" ||
      (outdated && currentRoute.ask && currentRoute.risk === "destructive")
    ) {
      session.blockedForPassword = true;
      triggerStopCapture(data.voiceSessionId);
      sendIneligible(
        "password_required",
        "password_required",
        refusalMessage("password_required", language),
      );
      return;
    }

    if (
      outdated &&
      currentRoute.ask &&
      currentRoute.deciderId === OWNER_ID &&
      account.id !== OWNER_ID
    ) {
      sendIneligible("owner_only", "owner_only", refusalMessage("owner_only", language));
      return;
    }

    const pendingInThread = pendingInForegroundThread(account.id, data.threadId);
    if (pendingInThread.length > 1) {
      sendIneligible(
        "multiple_pending",
        "multiple_pending",
        refusalMessage("multiple_pending", language),
      );
      return;
    }

    if (!isVoiceAllowed(target.tool, account.id)) {
      sendIneligible(
        "voice_disabled",
        "voice_disabled",
        refusalMessage("voice_disabled", language),
      );
      return;
    }

    if (session.muted) {
      triggerStopCapture(data.voiceSessionId);
      sendIneligible("muted", "muted", refusalMessage("muted", language));
      return;
    }

    session.blockedForPassword = false;
    const { sentences: texts, promptText } = buildPromptSentences(target, language);
    const aborted = new AbortController();
    const stop = () => {
      aborted.abort();
    };
    res.once("close", stop);

    const synthesizedSentences: VoiceApprovalSentence[] = [];
    try {
      for (let index = 0; index < texts.length; index++) {
        const text = texts[index];
        if (text === undefined) continue;
        if (data.speak !== false && synthesis !== undefined) {
          const { wav, durationMs } = await synthesizeWav(
            synthesis,
            text,
            language,
            aborted.signal,
          );
          synthesizedSentences.push({
            index,
            text,
            language,
            durationMs,
            audio: wav.toString("base64"),
          });
        } else {
          synthesizedSentences.push({
            index,
            text,
            language,
            durationMs: 0,
            audio: null,
          });
        }
      }
    } catch {
      if (!aborted.signal.aborted && !res.headersSent) {
        sendJson(res, 503, { error: "voice_synthesis_unavailable" });
      }
      return;
    } finally {
      res.off("close", stop);
    }

    if (profiles.store.authenticate(token)?.id !== account.id) {
      res.writeHead(401).end();
      return;
    }

    // Re-check that the Approval is still pending and unchanged after synthesis.
    const latest = profiles.store.approvals.pendingFor(account.id, data.approvalId);
    const latestCurrent =
      latest === undefined ? undefined : profiles.store.approvals.current(latest);
    if (
      latestCurrent === undefined ||
      latestCurrent.status !== "pending" ||
      latestCurrent.digest !== data.digest
    ) {
      sendIneligible(
        "unavailable",
        "approval_unavailable",
        refusalMessage("approval_unavailable", language),
      );
      return;
    }

    // Supersede any prior windows for this session so only the latest prompt is active.
    for (const prior of windows.values()) {
      if (prior.voiceSessionId === data.voiceSessionId) {
        prior.consumed = true;
      }
    }

    const createdAt = now();
    const approvalExpiry = Date.parse(latestCurrent.expiresAt);
    const expiresAt = Math.min(createdAt + decisionWindowMs, approvalExpiry);
    const windowId = `vaw-${randomUUID()}`;
    windows.set(windowId, {
      windowId,
      voiceSessionId: data.voiceSessionId,
      profileId: account.id,
      threadId: data.threadId,
      approvalId: data.approvalId,
      digest: data.digest,
      language,
      promptText,
      createdAt,
      expiresAt,
      muted: session.muted,
      playbackActive: session.playbackActive,
      consumed: false,
      inFlight: false,
    });

    const response: VoiceApprovalPromptResponse = {
      eligible: true,
      status: "eligible",
      captureAllowed: true,
      voiceSessionId: data.voiceSessionId,
      windowId,
      approvalId: data.approvalId,
      threadId: data.threadId,
      digest: data.digest,
      language,
      promptText,
      expiresAt: new Date(expiresAt).toISOString(),
      sentences: synthesizedSentences,
    };
    sendJson(res, 200, response);
  }

  async function handleDecide(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const signedIn = voiceAccount(profiles.store, req, res);
    if (signedIn === undefined) return;
    const { account } = signedIn;

    const parsed = VoiceApprovalDecisionRequestSchema.safeParse(await readJson(req, 8192));
    if (!parsed.success) {
      sendJson(res, 400, { error: "invalid_voice_approval_decision" });
      return;
    }
    const data = parsed.data;
    const fallbackLanguage: VoiceSpokenLanguage = data.language === "it" ? "it" : "en";

    const refuse = (
      httpStatus: 403 | 409,
      reason: VoiceApprovalRefusalCode,
      language: VoiceSpokenLanguage = fallbackLanguage,
      clarify = false,
    ) => {
      const payload: VoiceApprovalDecisionResponse = {
        accepted: false,
        approvalId: data.approvalId,
        reason,
        message: refusalMessage(reason, language),
        ...(clarify ? { clarify: true } : {}),
      };
      sendJson(res, httpStatus, payload);
    };

    if (!data.isFinal) {
      refuse(409, "partial_transcript", fallbackLanguage, true);
      return;
    }
    if (data.source !== "asr_final") {
      refuse(409, "untrusted_source", fallbackLanguage);
      return;
    }

    const window = windows.get(data.windowId);
    if (
      window === undefined ||
      window.profileId !== account.id ||
      window.voiceSessionId !== data.voiceSessionId ||
      window.threadId !== data.threadId ||
      window.approvalId !== data.approvalId
    ) {
      refuse(409, "window_unavailable", fallbackLanguage);
      return;
    }

    const language =
      data.language === "en" || data.language === "it" ? data.language : window.language;
    if (window.consumed) {
      refuse(409, "window_consumed", language);
      return;
    }
    if (window.digest !== data.digest) {
      refuse(409, "approval_mismatch", language);
      return;
    }
    if (now() >= window.expiresAt) {
      window.consumed = true;
      refuse(409, "window_expired", language);
      return;
    }

    const session = sessions.get(data.voiceSessionId);
    if (window.muted || session?.muted === true) {
      refuse(409, "muted", language);
      return;
    }
    if (window.playbackActive || session?.playbackActive === true) {
      refuse(409, "playback_active", language, true);
      return;
    }

    const rawApproval = profiles.store.approvals.pendingFor(account.id, data.approvalId);
    if (rawApproval === undefined) {
      window.consumed = true;
      if (isOwnerOnlyBlocked(account.id, data.approvalId)) {
        refuse(403, "owner_only", language);
        return;
      }
      refuse(409, "approval_unavailable", language);
      return;
    }

    const approval = profiles.store.approvals.current(rawApproval);
    if (
      approval.status !== "pending" ||
      approval.requestedBy !== undefined ||
      (approval.threadId !== data.threadId && approval.delegatedFrom !== data.threadId)
    ) {
      window.consumed = true;
      refuse(409, "approval_unavailable", language);
      return;
    }
    if (approval.digest !== data.digest) {
      window.consumed = true;
      refuse(409, "approval_mismatch", language);
      return;
    }

    const route = profiles.store.approvals.route(account.id, approval.tool, approval.risk, false);
    const outdated = profiles.store.approvals.outdatedBy(approval.id, route);
    if (
      approval.risk === "destructive" ||
      (outdated && route.ask && route.risk === "destructive")
    ) {
      window.consumed = true;
      if (session !== undefined) session.blockedForPassword = true;
      triggerStopCapture(data.voiceSessionId);
      refuse(403, "password_required", language);
      return;
    }
    if (outdated && route.ask && route.deciderId === OWNER_ID && account.id !== OWNER_ID) {
      window.consumed = true;
      refuse(403, "owner_only", language);
      return;
    }
    if (!isVoiceAllowed(approval.tool, account.id)) {
      window.consumed = true;
      refuse(403, "voice_disabled", language);
      return;
    }

    const pendingInThread = pendingInForegroundThread(account.id, data.threadId);
    if (pendingInThread.length > 1) {
      refuse(409, "multiple_pending", language, true);
      return;
    }

    const normalizedTranscript = normalizeForEcho(data.transcript);
    const normalizedPrompt = normalizeForEcho(window.promptText);
    if (
      normalizedTranscript.length > 0 &&
      (normalizedTranscript === normalizedPrompt ||
        (normalizedTranscript.length >= 16 && normalizedPrompt.includes(normalizedTranscript)))
    ) {
      refuse(409, "ambiguous_utterance", language, true);
      return;
    }

    const spokenDecision = parseSpokenApprovalDecision(data.transcript);
    if (!spokenDecision.ok) {
      refuse(409, spokenDecision.reason, language, true);
      return;
    }

    if (window.inFlight || inFlightApprovals.has(data.approvalId)) {
      refuse(409, "window_consumed", language);
      return;
    }

    window.inFlight = true;
    inFlightApprovals.add(data.approvalId);
    try {
      await answerApproval(profiles, account.id, {
        requestId: data.windowId,
        approvalId: data.approvalId,
        digest: data.digest,
        decision: spokenDecision.decision,
      });
      window.consumed = true;
      invalidateWindowsForApproval(data.approvalId);
      const payload: VoiceApprovalDecisionResponse = {
        accepted: true,
        decision: spokenDecision.decision,
        approvalId: data.approvalId,
        status: spokenDecision.decision === "approve" ? "approved" : "rejected",
        message:
          spokenDecision.decision === "approve"
            ? spokenDecision.language === "it"
              ? "Approvato."
              : "Approved."
            : spokenDecision.language === "it"
              ? "Rifiutato."
              : "Rejected.",
      };
      sendJson(res, 200, payload);
    } catch (error) {
      if (error instanceof ApprovalRefusal) {
        if (error.code === "approval_password_required") {
          window.consumed = true;
          refuse(403, "password_required", language);
          return;
        }
        if (error.code === "approval_mismatch") {
          window.consumed = true;
          refuse(409, "approval_mismatch", language);
          return;
        }
        window.consumed = true;
        refuse(409, "approval_unavailable", language);
        return;
      }
      throw error;
    } finally {
      window.inFlight = false;
      inFlightApprovals.delete(data.approvalId);
    }
  }

  async function handleState(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const signedIn = voiceAccount(profiles.store, req, res);
    if (signedIn === undefined) return;
    const { account } = signedIn;

    const parsed = VoiceApprovalStateRequestSchema.safeParse(await readJson(req, 4096));
    if (!parsed.success) {
      sendJson(res, 400, { error: "invalid_voice_approval_state" });
      return;
    }
    const data = parsed.data;
    const existing = sessions.get(data.voiceSessionId);
    if (existing !== undefined && existing.profileId !== account.id) {
      sendJson(res, 403, { error: "voice_session_forbidden" });
      return;
    }
    const session: SessionState = existing ?? {
      profileId: account.id,
      muted: false,
      playbackActive: false,
      blockedForPassword: false,
    };
    if (data.muted !== undefined) session.muted = data.muted;
    if (data.playbackActive !== undefined) session.playbackActive = data.playbackActive;
    sessions.set(data.voiceSessionId, session);

    if (data.muted === true || data.cancelled === true) {
      triggerStopCapture(data.voiceSessionId);
    }

    if (data.windowId !== undefined) {
      const window = windows.get(data.windowId);
      if (
        window !== undefined &&
        window.profileId === account.id &&
        window.voiceSessionId === data.voiceSessionId
      ) {
        if (data.muted !== undefined) window.muted = data.muted;
        if (data.playbackActive !== undefined) window.playbackActive = data.playbackActive;
        if (data.cancelled === true) window.consumed = true;
      }
    } else if (data.cancelled === true) {
      for (const window of windows.values()) {
        if (window.profileId === account.id && window.voiceSessionId === data.voiceSessionId) {
          window.consumed = true;
        }
      }
    }

    sendJson(res, 200, { ok: true });
  }

  async function handlePolicy(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const signedIn = voiceAccount(profiles.store, req, res);
    if (signedIn === undefined) return;
    const { account } = signedIn;

    if (req.method === "GET") {
      const policies = [...policyOverrides.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([tool, voiceAllowed]) => ({ tool, voiceAllowed }));
      sendJson(res, 200, { policies });
      return;
    }
    if (req.method === "POST") {
      if (account.id !== OWNER_ID) {
        sendJson(res, 403, { error: "rule_owner_only" });
        return;
      }
      const parsed = VoiceApprovalPolicyRequestSchema.safeParse(await readJson(req, 4096));
      if (!parsed.success) {
        sendJson(res, 400, { error: "invalid_voice_policy" });
        return;
      }
      policyOverrides.set(parsed.data.tool, parsed.data.voiceAllowed);
      sendJson(res, 200, { tool: parsed.data.tool, voiceAllowed: parsed.data.voiceAllowed });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  }

  return {
    handlePrompt,
    handleDecide,
    handleState,
    handlePolicy,
    canStartCapture,
    onStopCapture,
    onApprovalResolved: invalidateWindowsForApproval,
    setVoiceAllowed(tool: string, allowed: boolean) {
      policyOverrides.set(tool, allowed);
    },
    isVoiceAllowed,
    close() {
      unsubscribeApprovals();
      windows.clear();
      sessions.clear();
      stopListeners.clear();
      inFlightApprovals.clear();
    },
  };
}

export type VoiceApprovalController = ReturnType<typeof createVoiceApproval>;
