import {
  defineExtension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";

export const NOTIFY_TOOL_NAME = "notify";

/** The longest `notify` title and text; the push itself is cut again to its own limit. */
export const NOTIFY_TITLE_MAX = 80;
export const NOTIFY_TEXT_MAX = 500;

interface NotifyArgs {
  title: string;
  text?: string;
}

/**
 * The `notify` Tool: lets the Agent of a Trigger run alert its Profile. It is offered only in a
 * Trigger's Thread, never in chat. It writes nothing but a note for the run: the daemon decides
 * whether and how that becomes a notification, from the Trigger's own settings.
 * `record` gets the Thread of the calling conversation and returns whether a run took the note.
 */
export function createNotifyExtension(
  record: (threadId: string, title: string, text: string | undefined) => boolean,
  threadOf: (conversationId: string) => string | undefined,
) {
  const notify = {
    name: NOTIFY_TOOL_NAME,
    description:
      "Alert the Profile that something needs their attention: a short title and, optionally, a short text. Use it only when it matters; whether anything is shown on the lock screen is the Profile's choice. Risk level: read.",
    parameters: obj({
      title: str({ minLength: 1, maxLength: NOTIFY_TITLE_MAX }),
      text: opt(str({ minLength: 1, maxLength: NOTIFY_TEXT_MAX })),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: (args: NotifyArgs, api: ToolExecutionApi) => {
      const threadId = threadOf(String(api.conversationId));
      const taken = threadId !== undefined && record(threadId, args.title, args.text);
      return Promise.resolve({
        output: [
          {
            type: "text" as const,
            text: taken
              ? "The Profile will be notified when this run ends."
              : "There is no Trigger run to notify for.",
          },
        ],
        ...(taken ? {} : { isError: true }),
      });
    },
  } satisfies ToolRegistration<Schema<NotifyArgs>> & { risk: RiskLevel };

  return defineExtension({ name: "alfred_notify", tools: [notify] });
}

export type NotifyExtension = ReturnType<typeof createNotifyExtension>;
