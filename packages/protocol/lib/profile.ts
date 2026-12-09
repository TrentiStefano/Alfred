import { z } from "zod";

export const ProfileCredentialsSchema = z.strictObject({
  username: z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/),
  password: z.string().min(1).max(256),
});

export const ProfilePasswordSchema = z.strictObject({
  password: z.string().min(12).max(256),
});

export const ProfileSessionTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const ProfileSchema = z.strictObject({
  username: z.string(),
  owner: z.boolean(),
  passwordChangeRequired: z.boolean(),
});

export const ProfileSessionSchema = z.strictObject({
  profile: ProfileSchema,
  token: ProfileSessionTokenSchema,
});

export type Profile = z.infer<typeof ProfileSchema>;

export const AgentAppearanceSchema = z.strictObject({
  name: z.string().trim().min(1),
  avatarId: z.enum(["solo", "pair-left", "pair-right"]),
  ink: z.enum(["black", "blue", "green", "plum", "rust", "ochre"]),
});

export type AgentAppearance = z.infer<typeof AgentAppearanceSchema>;

/** An Agent id: `main` for the Main Agent, or a Subagent's definition file name. */
export const AgentIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

/** Whether an Agent is a Profile's Main Agent or one of its Subagents. */
export const AgentKindSchema = z.enum(["main", "sub"]);

export type AgentKind = z.infer<typeof AgentKindSchema>;

/** One of a Profile's Agents, as `GET /auth/agents` lists it. */
export const AgentSummarySchema = z.strictObject({
  id: AgentIdSchema,
  kind: AgentKindSchema,
  description: z.string(),
  /** The Agent's Thread with the Profile: the Main Agent Thread, or a Subagent's direct Thread. */
  threadId: z.string().min(1),
  /**
   * A Subagent the Main Agent may delegate to: its read-only Thread of the questions the Main Agent
   * Thread delegated to it.
   */
  delegatedThreadId: z.string().min(1).exactOptional(),
  appearance: AgentAppearanceSchema,
});

export type AgentSummary = z.infer<typeof AgentSummarySchema>;

/** `GET /auth/agents`: the signed-in Profile's Main Agent first, then its Subagents. */
export const AgentListSchema = z.strictObject({
  agents: z.array(AgentSummarySchema),
});

export type AgentList = z.infer<typeof AgentListSchema>;
