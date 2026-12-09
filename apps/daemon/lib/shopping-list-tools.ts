import {
  defineExtension,
  type ToolExecutionResult,
  type ToolPark,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, bool, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { MAIN_AGENT_ID } from "./agent-config.ts";
import { ApprovalAnswered } from "./approval-gate.ts";
import { shoppingBatchCallKey } from "./approvals.ts";
import { delegatedFromOf } from "./delegation.ts";
import type { AgentOrigin, ProfileStore } from "./profiles.ts";

/**
 * Identifies one Tool call's Shopping List batch or draft across reruns. Task ids repeat between the
 * Harnesses of a Profile's Agents, so a Subagent's keys include its id; the Main Agent's keep the
 * shape they had before Subagents.
 */
export function shoppingRequestKey(agentId: string, taskId: unknown, callId: string): string {
  return agentId === MAIN_AGENT_ID
    ? `${String(taskId)}:${callId}`
    : `${agentId}:${String(taskId)}:${callId}`;
}

/**
 * The Shopping List Tools for `profileId`'s Agent `origin`, whose batches' Approvals name it. Without
 * an origin they act for the Main Agent in its Thread. `threadOf` names the Thread a call's
 * conversation serves when it is not the Agent's own, such as a Subagent's delegated Thread.
 */
export function createShoppingListTools(
  store: ProfileStore,
  profileId: string,
  origin?: AgentOrigin,
  threadOf?: (conversationId: string) => string | undefined,
) {
  const agentId = origin?.agentId ?? MAIN_AGENT_ID;
  const originOf = (api: { conversationId: unknown }): AgentOrigin | undefined => {
    const threadId = threadOf?.(String(api.conversationId));
    return origin === undefined || threadId === undefined ? origin : { ...origin, threadId };
  };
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
      items: arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 100 }),
      review: opt(bool()),
      listId: opt(str({ minLength: 1, maxLength: 64 })),
    }),
    risk: "write" as const,
    replay: "safe" as const,
    execute: ({ listId, items, review }, api): Promise<ToolExecutionResult | ToolPark> => {
      if (review === true) {
        const draft = store.createShoppingListDraft(
          profileId,
          shoppingRequestKey(agentId, api.taskId, api.callId),
          items,
          listId,
          true,
          originOf(api),
        );
        const text =
          draft === undefined
            ? "This Shopping List is unavailable or not editable. No items were added."
            : `An editable Shopping List draft is ready in this Thread (surface ${draft.id}). No items were added yet.`;
        return Promise.resolve({ output: [{ type: "text" as const, text }] });
      }
      if (listId === undefined) {
        return Promise.resolve({
          output: [
            {
              type: "text" as const,
              text: "Ask the Profile to choose a Shopping List before adding items. No items were added.",
            },
          ],
        });
      }
      const requestKey = shoppingRequestKey(agentId, api.taskId, api.callId);
      const callOrigin = originOf(api);
      // In a delegated Thread the call waits for the batch's Approval, like other gated Tools, so the
      // Main Agent hears the outcome. Elsewhere it returns at once and the Profile answers later.
      const parks =
        callOrigin !== undefined && delegatedFromOf(agentId, callOrigin.threadId) !== undefined;
      const operation = store.submitShoppingListBatch(
        profileId,
        requestKey,
        listId,
        items,
        false,
        callOrigin,
        parks ? Number(api.taskId) : undefined,
      );
      if (parks && operation?.status === "pending") {
        const approval = store.approvals.forCall(shoppingBatchCallKey(operation.id));
        if (approval !== undefined) {
          return Promise.resolve({
            kind: "sleep" as const,
            signals: [ApprovalAnswered.key(approval.id)],
          });
        }
      }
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
  } satisfies ToolRegistration<Schema<{ listId?: string; items: string[]; review?: boolean }>> & {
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
  const proposeBatch = {
    name: "shopping_list_propose_batch",
    description:
      "Create an editable Shopping List draft in the active Thread when the destination is ambiguous or the Profile should review a batch. This does not select a destination or add items until the Profile submits it. Risk level: write.",
    parameters: obj({
      items: arr(str({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 100 }),
      listId: opt(str({ minLength: 1, maxLength: 64 })),
    }),
    risk: "write" as const,
    replay: "safe" as const,
    execute: ({ items, listId }, api) => {
      const requestKey = shoppingRequestKey(agentId, api.taskId, api.callId);
      const draft = store.createShoppingListDraft(
        profileId,
        requestKey,
        items,
        listId,
        false,
        originOf(api),
      );
      const text =
        draft === undefined
          ? "No editable Shopping Lists are available. No items were added."
          : draft.status === "picker" || draft.status === "draft"
            ? `An editable Shopping List draft is ready in this Thread (surface ${draft.id}). No items were added yet.`
            : "This Shopping List draft was already resolved. No items were added again.";
      return Promise.resolve({ output: [{ type: "text" as const, text }] });
    },
  } satisfies ToolRegistration<Schema<{ items: string[]; listId?: string }>> & { risk: RiskLevel };
  return defineExtension({
    name: "shopping_list",
    tools: [find, addBatch, proposeBatch, suggestPin],
  });
}
