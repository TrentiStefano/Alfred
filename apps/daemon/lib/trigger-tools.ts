import {
  defineExtension,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  arr,
  bool,
  int,
  lit,
  obj,
  oneOf,
  opt,
  str,
  union,
  type Schema,
} from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { Json } from "./approvals.ts";
import { describeEventSource, describeSchedule } from "./trigger-describe.ts";
import type { TriggerManager, TriggerRefusal } from "./trigger-manage.ts";
import type { StoredTrigger } from "./triggers.ts";
import {
  TRIGGER_CREATE_TOOL,
  TRIGGER_DELETE_TOOL,
  TRIGGER_LIST_TOOL,
  TRIGGER_PAUSE_TOOL,
  TRIGGER_UPDATE_TOOL,
} from "./tool-catalog.ts";

/** The Tools a Main Agent manages its Profile's Triggers with. */
export const TRIGGER_TOOL_NAMES: readonly string[] = [
  TRIGGER_LIST_TOOL,
  TRIGGER_CREATE_TOOL,
  TRIGGER_UPDATE_TOOL,
  TRIGGER_PAUSE_TOOL,
  TRIGGER_DELETE_TOOL,
].map((tool) => tool.name);

interface ScheduleArgs {
  kind: "daily" | "weekdays" | "monthly" | "yearly" | "once";
  time: string;
  days?: number[];
  months?: number[];
  day?: number | "last";
  month?: number;
  date?: string;
}

interface EventArgs {
  connectorId: string;
  key: string;
  minutes?: number;
  intervalMinutes: number;
}

type Notify = "always" | "agent" | "never";

interface CreateArgs {
  name: string;
  agentId: string;
  instructions: string;
  schedule?: ScheduleArgs;
  event?: EventArgs;
  notify?: Notify;
  showContent?: boolean;
  postInMainChat?: boolean;
}

interface UpdateArgs {
  id: string;
  name?: string;
  agentId?: string;
  instructions?: string;
  schedule?: ScheduleArgs;
  notify?: Notify;
  showContent?: boolean;
  postInMainChat?: boolean;
}

interface PauseArgs {
  id: string;
  paused?: boolean;
}

interface DeleteArgs {
  id: string;
}

const scheduleSchema = obj({
  kind: oneOf(["daily", "weekdays", "monthly", "yearly", "once"] as const),
  time: str({ minLength: 5, maxLength: 5 }),
  days: opt(arr(int({ minimum: 1, maximum: 7 }), { minItems: 1, maxItems: 7 })),
  months: opt(arr(int({ minimum: 1, maximum: 12 }), { minItems: 1, maxItems: 12 })),
  day: opt(union([int({ minimum: 1, maximum: 31 }), lit("last")])),
  month: opt(int({ minimum: 1, maximum: 12 })),
  date: opt(str({ minLength: 10, maxLength: 10 })),
});

const SCHEDULE_HELP =
  'A schedule is { kind, time } with `time` as 24-hour HH:MM in the host\'s time zone, and: kind `daily` (nothing more); `weekdays` with `days` (1 Monday to 7 Sunday); `monthly` with `months` (1 to 12) and `day` (1 to 31 or "last"); `yearly` with `month` and `day`; `once` with `date` as YYYY-MM-DD.';

const notifySchema = oneOf(["always", "agent", "never"] as const);

const eventSchema = obj({
  connectorId: str({ minLength: 1 }),
  key: str({ minLength: 1, maxLength: 80 }),
  minutes: opt(int({ minimum: 1, maximum: 10080 })),
  intervalMinutes: int({ minimum: 5, maximum: 1440 }),
});

function text(value: string, isError = false): ToolExecutionResult {
  return {
    output: [{ type: "text" as const, text: value }],
    ...(isError ? { isError: true } : {}),
  };
}

/** A refusal as a plain sentence the Agent can act on; never a code or a stack. */
export function refusalText(refusal: TriggerRefusal, agentIds: readonly string[]): string {
  switch (refusal.error) {
    case "unknown_agent":
      return `That Agent does not exist in this Profile. Use one of: ${agentIds.join(", ")}.`;
    case "invalid_request":
      return `The Trigger is not valid${refusal.detail === undefined ? "" : `: ${refusal.detail}`}. ${SCHEDULE_HELP}`;
    case "not_found":
      return "There is no such Trigger. Call trigger_list to see the Triggers.";
    case "connector_not_available":
      return "That Connector is not available to this Agent.";
    default:
      return `The Trigger was not saved (${refusal.error})${refusal.detail === undefined ? "" : `: ${refusal.detail}`}.`;
  }
}

function sourceOf(trigger: StoredTrigger): string {
  if (trigger.schedule !== undefined) return describeSchedule(trigger.schedule);
  return trigger.event === undefined
    ? "No schedule"
    : `${trigger.event.connectorName}: ${trigger.event.label}`;
}

/** The Trigger as a Tool result shows it to the Agent. */
function summary(trigger: ReturnType<TriggerManager["shown"]>): Record<string, Json> {
  return {
    id: trigger.id,
    name: trigger.name,
    agentId: trigger.agentId,
    agentName: trigger.agentName,
    when:
      trigger.schedule !== undefined
        ? describeSchedule(trigger.schedule)
        : trigger.event === undefined
          ? "none"
          : `${trigger.event.connectorName}: ${trigger.event.label}`,
    instructions: trigger.instructions,
    paused: trigger.paused,
    finished: trigger.finished,
    notify: trigger.notify,
    showContent: trigger.showContent,
    postInMainChat: trigger.postInMainChat,
    nextRunAt: trigger.nextRunAt,
  };
}

/**
 * The Tools with which a Main Agent manages its Profile's own Triggers; a Subagent never gets them.
 * They apply the same checks as the Triggers' HTTP routes, through the shared `manager`.
 */
export function createTriggerTools(manager: TriggerManager, profileId: string) {
  const list = {
    name: TRIGGER_LIST_TOOL.name,
    description:
      "List this Profile's Triggers (name, Agent, schedule or event, instructions, output settings, whether paused, next run). Risk level: read.",
    parameters: obj({}),
    risk: TRIGGER_LIST_TOOL.risk,
    replay: "safe" as const,
    execute: () => {
      const triggers = manager.list(profileId).map(summary);
      return Promise.resolve(
        text(triggers.length === 0 ? "There are no Triggers." : JSON.stringify(triggers)),
      );
    },
  } satisfies ToolRegistration<Schema<Record<string, never>>> & { risk: RiskLevel };

  const create = {
    name: TRIGGER_CREATE_TOOL.name,
    description: `Create a Trigger: instructions an Agent runs on a schedule or on a Connector event, unattended, in its own Thread. Give either a \`schedule\` or an \`event\`. ${SCHEDULE_HELP} \`notify\` is always (default), agent (only when the Agent calls notify) or never; \`showContent\` puts the reply in the notification; \`postInMainChat\` also posts each result in the Main Agent Thread. Waits for the Profile's Approval. Risk level: write.`,
    parameters: obj({
      name: str({ minLength: 1, maxLength: 80 }),
      agentId: str({ minLength: 1, maxLength: 80 }),
      instructions: str({ minLength: 1, maxLength: 4000 }),
      schedule: opt(scheduleSchema),
      event: opt(eventSchema),
      notify: opt(notifySchema),
      showContent: opt(bool()),
      postInMainChat: opt(bool()),
    }),
    risk: TRIGGER_CREATE_TOOL.risk,
    replay: "unsafe" as const,
    execute: async (args: CreateArgs) => {
      const checked = manager.parseCreate(profileId, args);
      if (!checked.ok) return text(refusalText(checked, manager.agentIds(profileId)), true);
      const created = await manager.create(profileId, checked.value);
      if (!created.ok) return text(refusalText(created, manager.agentIds(profileId)), true);
      return text(`Created the Trigger: ${JSON.stringify(summary(created.value))}`);
    },
  } satisfies ToolRegistration<Schema<CreateArgs>> & { risk: RiskLevel };

  const update = {
    name: TRIGGER_UPDATE_TOOL.name,
    description: `Change fields of one of this Profile's Triggers, by \`id\` from trigger_list. Give only what changes. A Connector event Trigger cannot be given a schedule. ${SCHEDULE_HELP} Waits for the Profile's Approval, which shows each change. Risk level: write.`,
    parameters: obj({
      id: str({ minLength: 1, maxLength: 80 }),
      name: opt(str({ minLength: 1, maxLength: 80 })),
      agentId: opt(str({ minLength: 1, maxLength: 80 })),
      instructions: opt(str({ minLength: 1, maxLength: 4000 })),
      schedule: opt(scheduleSchema),
      notify: opt(notifySchema),
      showContent: opt(bool()),
      postInMainChat: opt(bool()),
    }),
    risk: TRIGGER_UPDATE_TOOL.risk,
    replay: "safe" as const,
    execute: ({ id, ...changes }: UpdateArgs) => {
      const trigger = manager.find(profileId, id);
      if (trigger === undefined) return Promise.resolve(text(refusalText(notFound, []), true));
      const checked = manager.parseUpdate(profileId, trigger, changes);
      if (!checked.ok) {
        return Promise.resolve(text(refusalText(checked, manager.agentIds(profileId)), true));
      }
      const updated = manager.update(profileId, trigger, checked.value);
      if (!updated.ok) {
        return Promise.resolve(text(refusalText(updated, manager.agentIds(profileId)), true));
      }
      return Promise.resolve(
        text(`Updated the Trigger: ${JSON.stringify(summary(updated.value))}`),
      );
    },
  } satisfies ToolRegistration<Schema<UpdateArgs>> & { risk: RiskLevel };

  const pause = {
    name: TRIGGER_PAUSE_TOOL.name,
    description:
      "Pause one of this Profile's Triggers by `id` (it never runs until resumed), or resume it with `paused` false. Waits for the Profile's Approval. Risk level: write.",
    parameters: obj({ id: str({ minLength: 1, maxLength: 80 }), paused: opt(bool()) }),
    risk: TRIGGER_PAUSE_TOOL.risk,
    replay: "safe" as const,
    execute: ({ id, paused }: PauseArgs) => {
      const trigger = manager.find(profileId, id);
      if (trigger === undefined) return Promise.resolve(text(refusalText(notFound, []), true));
      const updated = manager.update(profileId, trigger, { paused: paused ?? true });
      if (!updated.ok) {
        return Promise.resolve(text(refusalText(updated, manager.agentIds(profileId)), true));
      }
      return Promise.resolve(
        text(`${updated.value.paused ? "Paused" : "Resumed"} the Trigger "${updated.value.name}".`),
      );
    },
  } satisfies ToolRegistration<Schema<PauseArgs>> & { risk: RiskLevel };

  const remove = {
    name: TRIGGER_DELETE_TOOL.name,
    description:
      "Delete one of this Profile's Triggers by `id`: it never runs again, but its Thread and past runs stay readable. Waits for the Profile's Approval. Risk level: write.",
    parameters: obj({ id: str({ minLength: 1, maxLength: 80 }) }),
    risk: TRIGGER_DELETE_TOOL.risk,
    replay: "unsafe" as const,
    execute: ({ id }: DeleteArgs) => {
      const trigger = manager.find(profileId, id);
      if (trigger === undefined) return Promise.resolve(text(refusalText(notFound, []), true));
      manager.remove(profileId, trigger);
      return Promise.resolve(
        text(`Deleted the Trigger "${trigger.name}". Its Thread and runs stay.`),
      );
    },
  } satisfies ToolRegistration<Schema<DeleteArgs>> & { risk: RiskLevel };

  return defineExtension({
    name: "alfred_triggers",
    tools: [list, create, update, pause, remove],
  });
}

const notFound: TriggerRefusal = { ok: false, status: 404, error: "not_found" };

/** What an Approval shows for a call, or the plain reason the call can't run at all. */
export type Presented = { arguments: Record<string, Json> } | { block: string };

function change(from: Json, to: Json): Json {
  return { from, to };
}

/**
 * What a Trigger Tool call will do, written out for its Approval: every field a new Trigger gets
 * (defaults included) and, for a change, each field as before → after. Returns `undefined` for a
 * call that needs no Approval card of its own, and a `block` for one that can't run, so the Agent
 * gets a plain error instead of a pointless Approval. The shown values are recomputed whenever the
 * gate runs, so a Trigger changed after the Approval was asked for makes the Approval void.
 */
export function presentTriggerCall(
  manager: TriggerManager,
  profileId: string,
  tool: string,
  args: Record<string, unknown>,
): Presented | undefined {
  if (!TRIGGER_TOOL_NAMES.includes(tool)) return undefined;
  const agentName = (agentId: string): string => {
    const agent = manager.agentNames(profileId).get(agentId);
    return agent === undefined ? agentId : `${agent} (${agentId})`;
  };
  const refused = (refusal: TriggerRefusal): Presented => ({
    block: refusalText(refusal, manager.agentIds(profileId)),
  });

  if (tool === TRIGGER_CREATE_TOOL.name) {
    const checked = manager.parseCreate(profileId, args);
    if (!checked.ok) return refused(checked);
    const request = checked.value;
    return {
      arguments: {
        name: request.name,
        agent: agentName(request.agentId),
        ...(request.schedule === undefined ? {} : { schedule: describeSchedule(request.schedule) }),
        ...(request.event === undefined ? {} : { event: describeEventSource(request.event) }),
        instructions: request.instructions,
        notify: request.notify ?? "always",
        showContent: request.showContent ?? false,
        postInMainChat: request.postInMainChat ?? false,
      },
    };
  }

  const id = typeof args.id === "string" ? args.id : "";
  const trigger = manager.find(profileId, id);
  if (trigger === undefined) return refused(notFound);
  const label = `${trigger.name} (${sourceOf(trigger)})`;

  if (tool === TRIGGER_DELETE_TOOL.name) {
    return {
      arguments: {
        trigger: label,
        id: trigger.id,
        effect: "The Trigger never runs again. Its Thread and past runs stay readable.",
      },
    };
  }
  if (tool === TRIGGER_PAUSE_TOOL.name) {
    const paused = typeof args.paused === "boolean" ? args.paused : true;
    return {
      arguments: { trigger: label, id: trigger.id, paused: change(trigger.paused, paused) },
    };
  }
  if (tool === TRIGGER_UPDATE_TOOL.name) {
    const changes = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "id"));
    const checked = manager.parseUpdate(profileId, trigger, changes);
    if (!checked.ok) return refused(checked);
    const next = checked.value;
    const shown: Record<string, Json> = {};
    if (next.name !== undefined) shown.name = change(trigger.name, next.name);
    if (next.agentId !== undefined) {
      shown.agent = change(agentName(trigger.agentId), agentName(next.agentId));
    }
    if (next.schedule !== undefined) {
      shown.schedule = change(sourceOf(trigger), describeSchedule(next.schedule));
    }
    if (next.instructions !== undefined) {
      shown.instructions = change(trigger.instructions, next.instructions);
    }
    if (next.notify !== undefined) shown.notify = change(trigger.notify, next.notify);
    if (next.showContent !== undefined) {
      shown.showContent = change(trigger.showContent, next.showContent);
    }
    if (next.postInMainChat !== undefined) {
      shown.postInMainChat = change(trigger.postInMainChat, next.postInMainChat);
    }
    if (next.paused !== undefined) shown.paused = change(trigger.paused, next.paused);
    return { arguments: { trigger: label, id: trigger.id, changes: shown } };
  }
  return undefined;
}
