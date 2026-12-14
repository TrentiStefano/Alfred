import {
  TriggerCreateRequestSchema,
  TriggerUpdateRequestSchema,
  type Trigger,
  type TriggerCreateRequest,
  type TriggerRun,
  type TriggerUpdateRequest,
} from "@alfred/protocol";
import type { ProfileAccess } from "./profiles.ts";
import { webhookPathOf } from "./trigger-webhooks.ts";
import { TriggerLimitError, type StoredTrigger, type StoredTriggerRun } from "./triggers.ts";

/** A change the Triggers refused: the HTTP status and error code, and why in plain words. */
export interface TriggerRefusal {
  ok: false;
  status: number;
  error: string;
  /** What was wrong, when the code alone doesn't say. */
  detail?: string;
}

export type TriggerOutcome<T> = { ok: true; value: T } | TriggerRefusal;

/** A run as its Profile sees it, without the daemon's own bookkeeping. */
export function publicRun(run: StoredTriggerRun): TriggerRun {
  return {
    id: run.id,
    triggerId: run.triggerId,
    reason: run.reason,
    ...(run.scheduledFor === undefined ? {} : { scheduledFor: run.scheduledFor }),
    startedAt: run.startedAt,
    ...(run.finishedAt === undefined ? {} : { finishedAt: run.finishedAt }),
    status: run.status,
    ...(run.error === undefined ? {} : { error: run.error }),
    ...(run.event === undefined ? {} : { event: run.event }),
  };
}

/**
 * The one way a Profile's Triggers are added, changed and removed, shared by the HTTP routes and
 * the Agent's Tools so both apply the same checks. A Profile only ever reaches its own Triggers.
 */
export function createTriggerManager(
  profiles: Pick<
    ProfileAccess,
    "store" | "agentsOf" | "triggers" | "triggerClock" | "triggerEvents" | "triggerWebhooks"
  >,
) {
  const { store } = profiles;
  const now = () => profiles.triggerClock?.now() ?? Date.now();
  const refuse = (status: number, error: string, detail?: string): TriggerRefusal => ({
    ok: false,
    status,
    error,
    ...(detail === undefined ? {} : { detail }),
  });
  const hasAgent = (profileId: string, agentId: string) =>
    profiles.agentsOf(profileId).some((agent) => agent.id === agentId);

  function shown(trigger: StoredTrigger): Trigger {
    const agent = profiles.agentsOf(trigger.profileId).find((a) => a.id === trigger.agentId);
    const appearance = store.agentAppearance(trigger.profileId, trigger.agentId);
    const next = profiles.triggers?.nextRunAt(trigger);
    const lastRun = store.triggers.runs(trigger.id)[0];
    return {
      id: trigger.id,
      name: trigger.name,
      agentId: trigger.agentId,
      agentName: appearance?.name ?? agent?.name ?? trigger.agentId,
      instructions: trigger.instructions,
      ...(trigger.schedule === undefined ? {} : { schedule: trigger.schedule }),
      ...(trigger.event === undefined ? {} : { event: trigger.event }),
      ...(trigger.alfredEvent === undefined ? {} : { alfredEvent: trigger.alfredEvent }),
      ...(trigger.webhook ? { webhook: { path: webhookPathOf(trigger.id) } } : {}),
      paused: trigger.paused,
      ...(trigger.pausedReason === undefined ? {} : { pausedReason: trigger.pausedReason }),
      finished: profiles.triggers?.finished(trigger) ?? false,
      notify: trigger.notify,
      showContent: trigger.showContent,
      postInMainChat: trigger.postInMainChat,
      threadId: trigger.threadId,
      nextRunAt: next === undefined ? null : new Date(next).toISOString(),
      lastRun: lastRun === undefined ? null : publicRun(lastRun),
      createdAt: new Date(trigger.createdAt).toISOString(),
      updatedAt: new Date(trigger.updatedAt).toISOString(),
    };
  }

  function issuesOf(error: { issues: readonly { message: string }[] }): string {
    return error.issues.map((issue) => issue.message).join("; ");
  }

  return {
    shown,

    /** The Profile's own Triggers that are not deleted. */
    list: (profileId: string): Trigger[] => store.triggers.list(profileId).map(shown),

    /** Check a new Trigger's request: its shape, and that its Agent is one of the Profile's. */
    parseCreate(profileId: string, body: unknown): TriggerOutcome<TriggerCreateRequest> {
      const parsed = TriggerCreateRequestSchema.safeParse(body);
      if (!parsed.success) return refuse(400, "invalid_request", issuesOf(parsed.error));
      if (!hasAgent(profileId, parsed.data.agentId)) return refuse(400, "unknown_agent");
      return { ok: true, value: parsed.data };
    },

    /** Add the Trigger a checked request describes. */
    async create(
      profileId: string,
      request: TriggerCreateRequest,
    ): Promise<TriggerOutcome<Trigger & { webhookToken?: string }>> {
      if (request.webhook !== undefined) {
        const webhooks = profiles.triggerWebhooks;
        if (webhooks === undefined) return refuse(501, "webhooks_unavailable");
        try {
          const created = store.triggers.create(profileId, request, now());
          // The one time the token is shown: later reads never carry it.
          return {
            ok: true,
            value: { ...shown(created), webhookToken: webhooks.issue(created.id) },
          };
        } catch (error) {
          if (!(error instanceof TriggerLimitError)) throw error;
          return refuse(409, error.code, error.message);
        }
      }
      if (request.event === undefined) {
        try {
          return { ok: true, value: shown(store.triggers.create(profileId, request, now())) };
        } catch (error) {
          if (!(error instanceof TriggerLimitError)) throw error;
          return refuse(409, error.code, error.message);
        }
      }
      // A Connector event Trigger reaches only Connectors its Agent may use, and only named events.
      const chosen = profiles.triggerEvents?.directory.resolve(
        profileId,
        request.agentId,
        request.event,
      );
      if (chosen === undefined || !chosen.ok) {
        const error = chosen?.error ?? "connector_not_available";
        return refuse(error === "connector_not_available" ? 403 : 400, error);
      }
      let created: StoredTrigger;
      try {
        created = store.triggers.create(profileId, request, now(), chosen.view);
      } catch (error) {
        if (!(error instanceof TriggerLimitError)) throw error;
        return refuse(409, error.code, error.message);
      }
      // What exists now is recorded as seen, so the Trigger only runs for what comes later.
      await profiles.triggerEvents?.baseline(created);
      return { ok: true, value: shown(created) };
    },

    /** Check a change to `trigger`: its shape, its Agent, and that an event Trigger gains no schedule. */
    parseUpdate(
      profileId: string,
      trigger: StoredTrigger,
      body: unknown,
    ): TriggerOutcome<TriggerUpdateRequest> {
      const parsed = TriggerUpdateRequestSchema.safeParse(body);
      // A Connector event Trigger keeps its event: it never gains a schedule.
      if (!parsed.success) return refuse(400, "invalid_request", issuesOf(parsed.error));
      const onEvent =
        trigger.event !== undefined || trigger.alfredEvent !== undefined || trigger.webhook;
      if (onEvent && parsed.data.schedule !== undefined) {
        return refuse(
          400,
          "invalid_request",
          "This Trigger runs on an event, so it cannot be given a schedule.",
        );
      }
      const { agentId } = parsed.data;
      if (agentId !== undefined && !hasAgent(profileId, agentId)) {
        return refuse(400, "unknown_agent");
      }
      return { ok: true, value: parsed.data };
    },

    update(
      profileId: string,
      trigger: StoredTrigger,
      changes: TriggerUpdateRequest,
    ): TriggerOutcome<Trigger> {
      const updated = store.triggers.update(profileId, trigger.id, changes, now());
      return updated === undefined ? refuse(404, "not_found") : { ok: true, value: shown(updated) };
    },

    /** Stop a Trigger for good; its Thread stays. */
    remove(profileId: string, trigger: StoredTrigger): void {
      store.triggers.remove(profileId, trigger.id, now());
      if (trigger.webhook) profiles.triggerWebhooks?.forget(trigger.id);
    },

    /** One of the Profile's Triggers that is not deleted. */
    find(profileId: string, id: string): StoredTrigger | undefined {
      const trigger = store.triggers.get(profileId, id);
      return trigger === undefined || trigger.deleted ? undefined : trigger;
    },

    /** The ids of the Profile's Agents, to offer when a call names one that doesn't exist. */
    agentIds: (profileId: string): string[] => profiles.agentsOf(profileId).map((a) => a.id),

    /** The Profile's Agents' names by id, as it sees them. */
    agentNames: (profileId: string): Map<string, string> =>
      new Map(
        profiles
          .agentsOf(profileId)
          .map((agent) => [
            agent.id,
            store.agentAppearance(profileId, agent.id)?.name ?? agent.name,
          ]),
      ),
  };
}

export type TriggerManager = ReturnType<typeof createTriggerManager>;
