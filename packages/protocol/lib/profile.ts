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
