import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { SecretStore } from "@alfred/plugin-sdk";
import type { TriggerEventItem } from "@alfred/protocol";
import type { EventSink } from "./trigger-events.ts";

/** Where a webhook Trigger is called: one path per Trigger, under the daemon's own address. */
export const WEBHOOK_PATH_PREFIX = "/hooks/triggers/";

export function webhookPathOf(triggerId: string): string {
  return `${WEBHOOK_PATH_PREFIX}${triggerId}`;
}

/** Whether `path` is one of the routes a webhook call may use. */
export function isWebhookPath(path: string): boolean {
  return path.startsWith(WEBHOOK_PATH_PREFIX);
}

/** The most items, and the most characters of one text, a call may bring into a run. */
const MAX_ITEMS = 50;
const MAX_TEXT = 2000;

function secretNameOf(triggerId: string): string {
  return `trigger-webhook-${triggerId}`;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function clip(value: string): string {
  return value.length > MAX_TEXT ? `${value.slice(0, MAX_TEXT)}…` : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * The shape of a Paperless-ngx workflow webhook ("document added → webhook") whose body is the
 * JSON the setup guide gives: the placeholders `doc_url` and `doc_title`, and optionally
 * `doc_id`, `correspondent` and `document_type`. It becomes a "New document" item.
 */
function paperlessDocument(payload: Record<string, unknown>): TriggerEventItem | undefined {
  const url = textOf(payload.doc_url);
  if (url === undefined) return undefined;
  const id = /\/documents\/(\d+)/.exec(url)?.[1] ?? textOf(payload.doc_id) ?? randomUUID();
  const detail = [textOf(payload.correspondent), textOf(payload.document_type)]
    .filter((part): part is string => part !== undefined)
    .join(", ");
  return {
    id: `document-${id}`,
    title: clip(textOf(payload.doc_title) ?? textOf(payload.doc_filename) ?? `Document ${id}`),
    ...(detail === "" ? {} : { detail: clip(detail) }),
  };
}

/** What a call brought: the event's name and its items, whatever the call's shape. */
export function eventOfPayload(payload: unknown): { name: string; items: TriggerEventItem[] } {
  if (isRecord(payload)) {
    const document = paperlessDocument(payload);
    if (document !== undefined) return { name: "New document", items: [document] };
    if (Array.isArray(payload.items)) {
      const items = payload.items.slice(0, MAX_ITEMS).map((entry, index): TriggerEventItem => {
        const record = isRecord(entry) ? entry : {};
        const title = textOf(entry) ?? textOf(record.title) ?? `Item ${String(index + 1)}`;
        const detail = textOf(record.detail) ?? textOf(record.text);
        return {
          id: `webhook-${randomUUID()}`,
          title: clip(title),
          ...(detail === undefined ? {} : { detail: clip(detail) }),
        };
      });
      if (items.length > 0) return { name: "Webhook call", items };
    }
  }
  const title =
    (isRecord(payload) ? (textOf(payload.title) ?? textOf(payload.subject)) : undefined) ??
    "Webhook call";
  const detail = payload === null || payload === undefined ? undefined : JSON.stringify(payload);
  return {
    name: "Webhook call",
    items: [
      {
        id: `webhook-${randomUUID()}`,
        title: clip(title),
        ...(detail === undefined ? {} : { detail: clip(detail) }),
      },
    ],
  };
}

/** How a webhook call ended. */
export type WebhookOutcome = "started" | "unauthorized" | "not_running";

export interface WebhookSourceOptions {
  secrets: SecretStore;
}

/**
 * The webhook source: each webhook Trigger has a random token in the SecretStore, and a call that
 * brings it becomes one run through `sink.emit`. A token is made when the Trigger is created (or
 * regenerated) and handed out once; it is only ever compared, never read back out.
 */
export function createWebhookSource(options: WebhookSourceOptions) {
  let sink: EventSink | undefined;
  return {
    kind: "webhook" as const,

    start(target: EventSink): void {
      sink = target;
    },

    stop(): void {
      sink = undefined;
    },

    /** Make a new token for the Trigger, replacing any before it; the caller shows it once. */
    issue(triggerId: string): string {
      const token = randomBytes(24).toString("hex");
      options.secrets.write(secretNameOf(triggerId), token);
      return token;
    },

    /** Forget the Trigger's token, such as when the Trigger is deleted. */
    forget(triggerId: string): void {
      options.secrets.remove(secretNameOf(triggerId));
    },

    /** Whether `token` is the Trigger's token. A Trigger with none never matches. */
    accepts(triggerId: string, token: string | undefined): boolean {
      const stored = options.secrets.read(secretNameOf(triggerId));
      if (stored === undefined || stored === "" || token === undefined) return false;
      return timingSafeEqual(digest(stored), digest(token));
    },

    /** Run the Trigger for a call that has been authorized, with what the call brought. */
    async receive(triggerId: string, payload: unknown): Promise<WebhookOutcome> {
      if (sink === undefined) return "not_running";
      const { name, items } = eventOfPayload(payload);
      const started = await sink.emit({ triggerId, eventName: name, items, sourceKind: "webhook" });
      return started ? "started" : "not_running";
    },
  };
}

export type TriggerWebhooks = ReturnType<typeof createWebhookSource>;
