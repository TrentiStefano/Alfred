import type { TriggerAlfredEvent } from "@alfred/protocol";
import type { AttachmentStore, StoredAttachment } from "./attachments.ts";
import type { EventSink, EventSource } from "./trigger-events.ts";
import { isTriggerThread, type TriggerStore } from "./triggers.ts";

/** Whether a new Attachment is one the "New Attachment" filter asks for. */
function matches(filter: TriggerAlfredEvent["filter"], attachment: StoredAttachment): boolean {
  if (filter === "photos") return attachment.kind === "photo";
  if (filter === "pdfs") return attachment.mediaType === "application/pdf";
  return true;
}

export interface AttachmentEventSourceOptions {
  attachments: Pick<AttachmentStore, "onAdded">;
  store: Pick<TriggerStore, "active">;
  onError(error: unknown): void;
}

/**
 * Alfred's own "New Attachment" event: when a Profile adds an Attachment, each of its active
 * "New Attachment" Triggers that wants that kind runs with the Attachment as its item. Only an
 * Attachment the person adds counts: one an Agent makes, and one added in a Trigger's Thread,
 * never fires a Trigger, so a Trigger can't feed itself.
 */
export function createAttachmentEventSource(options: AttachmentEventSourceOptions): EventSource {
  let stop: (() => void) | undefined;
  return {
    kind: "stream",
    start(sink: EventSink): void {
      stop = options.attachments.onAdded((profileId, attachment) => {
        if (attachment.source !== "person") return;
        if (attachment.threadId !== undefined && isTriggerThread(attachment.threadId)) return;
        for (const trigger of options.store.active()) {
          const event = trigger.alfredEvent;
          if (trigger.profileId !== profileId || event === undefined) continue;
          if (!matches(event.filter, attachment)) continue;
          sink
            .emit({
              triggerId: trigger.id,
              eventName: event.label,
              items: [
                {
                  id: attachment.id,
                  title: attachment.name,
                  at: attachment.createdAt,
                  detail: `${attachment.kind === "photo" ? "Photo" : "File"}, ${attachment.mediaType}, attachment id ${attachment.id}`,
                },
              ],
              sourceKind: "stream",
            })
            .catch((error: unknown) => {
              options.onError(error);
            });
        }
      });
    },
    stop(): void {
      stop?.();
      stop = undefined;
    },
  };
}
