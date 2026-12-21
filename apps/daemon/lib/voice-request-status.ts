import type { A2uiSurface, Approval, ThreadSnapshot } from "@alfred/protocol";
import { replyText } from "./voice-reply.ts";
import type { SpokenWorkOutcome } from "./voice-grounded-delivery.ts";

const MAX_TAKEAWAY_CHARS = 240;

/** A short, plain takeaway of what a Surface shows: its titles and literal texts, bounded. */
export function surfaceTakeaway(surface: A2uiSurface): string {
  const parts: string[] = [];
  for (const component of surface.components) {
    if (component.component === "Card" && component.title !== undefined) {
      parts.push(component.title);
    } else if (
      (component.component === "Text" || component.component === "Markdown") &&
      typeof component.text === "string"
    ) {
      parts.push(component.text);
    }
  }
  const joined = parts
    .map((part) => part.replace(/\s+/gu, " ").trim())
    .filter((part) => part.length > 0)
    .join(" · ");
  const text = joined.length > 0 ? joined : surface.surfaceId;
  return text.length <= MAX_TAKEAWAY_CHARS
    ? text
    : `${text.slice(0, MAX_TAKEAWAY_CHARS - 1).trimEnd()}…`;
}

/** Where one admitted spoken request stands, as its Thread shows it. */
export type SpokenRequestStatus =
  /** Admitted; the Thread does not show it yet. */
  | { status: "submitted" }
  /** Waiting in the Thread's queue for the Agent. */
  | { status: "queued" }
  /** The Agent is working on it. */
  | { status: "running" }
  /** Its run is parked on these Approvals. */
  | { status: "waiting_for_approval"; approvals: Approval[] }
  /** The Agent picked it up together with the later request `requestId` and answered both. */
  | { status: "answered_with"; requestId: string }
  | { status: "completed"; outcome: Extract<SpokenWorkOutcome, { status: "completed" }> }
  | { status: "failed"; outcome: Extract<SpokenWorkOutcome, { status: "failed" }> };

/** The Profile's later message that the Agent answered together with `requestId`. */
function answeredWith(snapshot: ThreadSnapshot, requestId: string): string | undefined {
  const ownerIndex = snapshot.messages.findLastIndex(
    (message) => message.role === "owner" && message.requestId === requestId,
  );
  if (ownerIndex < 0) return undefined;
  return snapshot.messages
    .slice(ownerIndex + 1)
    .find((message) => message.role === "owner" && message.requestId !== undefined)?.requestId;
}

/** Reads where one spoken request stands from its Thread, following the Thread's queue rules. */
export function spokenRequestStatus(
  snapshot: ThreadSnapshot,
  requestId: string,
): SpokenRequestStatus {
  if (snapshot.queued?.some((message) => message.requestId === requestId) === true) {
    return { status: "queued" };
  }
  const reply = replyText(snapshot, requestId);
  if (reply === "missing") return { status: "submitted" };
  if (reply === "superseded") {
    const later = answeredWith(snapshot, requestId);
    return later === undefined
      ? { status: "submitted" }
      : { status: "answered_with", requestId: later };
  }
  if (reply.failed) return { status: "failed", outcome: { status: "failed", text: reply.text } };
  if (!reply.done) {
    const approvals = (snapshot.approvals ?? []).filter(
      (approval) => approval.status === "pending",
    );
    const latestOwner = snapshot.messages.findLast((message) => message.role === "owner");
    if (approvals.length > 0 && latestOwner?.requestId === requestId) {
      return { status: "waiting_for_approval", approvals };
    }
    return { status: "running" };
  }
  const ownerIndex = snapshot.messages.findLastIndex(
    (message) => message.role === "owner" && message.requestId === requestId,
  );
  const later = snapshot.messages.slice(ownerIndex + 1);
  const nextOwner = later.findIndex((message) => message.role === "owner");
  const surface = (nextOwner < 0 ? later : later.slice(0, nextOwner))
    .flatMap((message) => (message.surface === undefined ? [] : [message.surface]))
    .at(-1);
  return {
    status: "completed",
    outcome: {
      status: "completed",
      text: reply.text,
      ...(surface === undefined ? {} : { surfaceTakeaway: surfaceTakeaway(surface) }),
    },
  };
}
