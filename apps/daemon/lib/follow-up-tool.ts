import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { FollowUpStore } from "./follow-ups.ts";

export const FOLLOW_UP_TOOL_NAME = "follow_up";

export interface FollowUpToolOptions {
  store: FollowUpStore;
  profileId: string;
  agentId: string;
  defaultThreadId: string;
  threadOf?: (conversationId: string) => string | undefined;
  now: () => number;
}

/**
 * The `follow_up` Tool, available to both Main Agents and Subagents: schedules a one-time
 * unattended continuation of the same Agent in the same Thread with `note` at `when`. Risk level is
 * `read`, so scheduling needs no Approval; any Tool calls the continuation makes are gated as
 * unattended runs.
 */
export function createFollowUpTool(options: FollowUpToolOptions) {
  const followUp = {
    name: FOLLOW_UP_TOOL_NAME,
    description:
      "Schedule a one-time Follow-up for yourself in this same Thread at a future ISO-8601 date and time (`when`) with a `note` reminding you what to check or do. Risk level: read (no Approval needed to schedule; actions you take when it runs still follow Approval rules).",
    parameters: obj({
      when: str({ minLength: 1, maxLength: 64 }),
      note: str({ minLength: 1, maxLength: 4000 }),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: ({ when, note }, api) => {
      const dueAt = Date.parse(when);
      if (Number.isNaN(dueAt)) {
        return Promise.resolve({
          isError: true,
          output: [
            {
              type: "text" as const,
              text: "Invalid `when` timestamp. Pass an ISO-8601 date and time, such as 2026-03-03T09:00:00Z.",
            },
          ],
        });
      }
      const now = options.now();
      if (dueAt <= now) {
        return Promise.resolve({
          isError: true,
          output: [
            {
              type: "text" as const,
              text: "That time is not in the future. Choose a later `when`.",
            },
          ],
        });
      }
      if (note.trim().length === 0) {
        return Promise.resolve({
          isError: true,
          output: [{ type: "text" as const, text: "Write a non-empty `note` for the Follow-up." }],
        });
      }
      const threadId = options.threadOf?.(String(api.conversationId)) ?? options.defaultThreadId;
      const scheduled = options.store.schedule({
        profileId: options.profileId,
        agentId: options.agentId,
        threadId,
        dueAt,
        note,
        at: now,
      });
      return Promise.resolve({
        output: [
          {
            type: "text" as const,
            text: `Scheduled Follow-up ${scheduled.id} for ${scheduled.dueAt}: ${scheduled.note}`,
          },
        ],
      });
    },
  } satisfies ToolRegistration<Schema<{ when: string; note: string }>> & { risk: RiskLevel };

  return defineExtension({ name: "alfred_follow_up", tools: [followUp] });
}
