import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { ProfileStore } from "./profiles.ts";

export function createShoppingListTools(store: ProfileStore, profileId: string) {
  const find = {
    name: "shopping_list_find",
    description: "Find Shopping Lists this Profile can edit. Risk level: read.",
    parameters: obj({}),
    risk: "read" as const,
    replay: "safe" as const,
    execute: () =>
      Promise.resolve({
        output: [
          { type: "text" as const, text: JSON.stringify(store.eligibleShoppingLists(profileId)) },
        ],
      }),
  } satisfies ToolRegistration<Schema<Record<string, never>>> & { risk: RiskLevel };
  const addBatch = {
    name: "shopping_list_add_batch",
    description:
      "Add a batch of items to an explicitly identified editable Shopping List. If destination is unclear, ask the Profile. Set review=true to request Approval. Risk level: write.",
    parameters: obj({
      listId: str({ minLength: 1, maxLength: 64 }),
      items: arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 100 }),
      review: opt(bool()),
    }),
    risk: "write" as const,
    replay: "safe" as const,
    execute: ({ listId, items, review }, api) => {
      const requestKey = `${String(api.taskId)}:${api.callId}`;
      const operation = store.submitShoppingListBatch(
        profileId,
        requestKey,
        listId,
        items,
        review === true,
      );
      const message =
        operation === undefined
          ? "This Shopping List is unavailable or not editable. No items were added."
          : operation.status === "pending"
            ? `Approval requested for this batch (request ${operation.id}).`
            : operation.status === "approved"
              ? `Added ${String(items.length)} items to the Shopping List.`
              : `This batch was ${operation.status}. No items were added.`;
      return Promise.resolve({ output: [{ type: "text" as const, text: message }] });
    },
  } satisfies ToolRegistration<Schema<{ listId: string; items: string[]; review?: boolean }>> & {
    risk: RiskLevel;
  };
  const suggestPin = {
    name: "shopping_list_suggest_pin",
    description:
      "Suggest that the active Profile pins the Shopping List Page. The Profile decides whether to apply it. Risk level: write.",
    parameters: obj({}),
    risk: "write" as const,
    replay: "safe" as const,
    execute: () => {
      store.suggestShoppingListPin(profileId);
      return Promise.resolve({
        output: [
          {
            type: "text" as const,
            text: "Suggested pinning the Shopping List Page. The Profile can accept or dismiss it from the Page.",
          },
        ],
      });
    },
  } satisfies ToolRegistration<Schema<Record<string, never>>> & { risk: RiskLevel };
  return defineExtension({ name: "shopping_list", tools: [find, addBatch, suggestPin] });
}
