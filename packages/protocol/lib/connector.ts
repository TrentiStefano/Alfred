import { z } from "zod";

/**
 * A remote Connector's id: the prefix of its Tools' names and the key it is configured under.
 * Lowercase letters, digits and dashes, starting with a letter.
 */
export const ConnectorIdSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{0,31}$/,
    "Use lowercase letters, digits and dashes, starting with a letter.",
  );

/** The name a secret is stored under: one file in the daemon's secrets folder. */
export const SecretNameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,63}$/,
    "Use lowercase letters, digits, dots, dashes and underscores.",
  )
  .refine((name) => !name.includes(".."), "A secret name can't contain '..'.");

/** Where a remote Connector's MCP server listens: an http(s) URL. */
export const ConnectorUrlSchema = z.url({ protocol: /^https?$/ });

/**
 * One remote Connector as the Owner configures it: a System of record's MCP server reached over
 * Streamable HTTP. `profiles` names, by username, the Profiles besides the Owner that may use it.
 */
export const RemoteConnectorConfigSchema = z.strictObject({
  id: ConnectorIdSchema,
  name: z.string().trim().min(1).max(60),
  url: ConnectorUrlSchema,
  /** The secret sent as the bearer token, if the server needs one. */
  secret: SecretNameSchema.optional(),
  profiles: z.array(z.string().min(1)).default([]),
});
export type RemoteConnectorConfig = z.infer<typeof RemoteConnectorConfigSchema>;

/** The built-in Connector's name, which no remote Connector may take. */
export const BUILT_IN_CONNECTOR_NAMES: readonly string[] = ["SearXNG"];

/** A Connector name as compared for uniqueness: trimmed, without regard to case. */
export function connectorNameKey(name: string): string {
  return name.trim().toLowerCase();
}

/** The whole Connector configuration file: every remote Connector, each id and name once. */
export const ConnectorsFileSchema = z
  .strictObject({
    connectors: z.array(RemoteConnectorConfigSchema).default([]),
  })
  .superRefine((file, context) => {
    const seen = new Set<string>();
    const names = new Set(BUILT_IN_CONNECTOR_NAMES.map(connectorNameKey));
    for (const [index, connector] of file.connectors.entries()) {
      const nameKey = connectorNameKey(connector.name);
      if (names.has(nameKey)) {
        context.addIssue({
          code: "custom",
          path: ["connectors", index, "name"],
          message: `The Connector name "${connector.name}" is used twice.`,
        });
      }
      names.add(nameKey);
      if (seen.has(connector.id)) {
        context.addIssue({
          code: "custom",
          path: ["connectors", index, "id"],
          message: `The Connector id "${connector.id}" is used twice.`,
        });
      }
      seen.add(connector.id);
    }
  });
export type ConnectorsFile = z.infer<typeof ConnectorsFileSchema>;

/**
 * Whether a Connector can be used now: `connected`, `unreachable` (the server did not answer) or
 * `token_rejected` (it answered 401 or 403). `not_enabled` is for a built-in Connector the daemon
 * does not install.
 */
export const ConnectorStatusSchema = z.enum([
  "connected",
  "unreachable",
  "token_rejected",
  "not_enabled",
]);
export type ConnectorStatus = z.infer<typeof ConnectorStatusSchema>;

/**
 * One Connector on the Settings → Connectors page. Never carries a secret: `hasSecret` only says
 * whether one is set. A built-in Connector has no `url` and can't be edited.
 */
export const ConnectorListingSchema = z.strictObject({
  id: z.string().min(1),
  name: z.string().min(1),
  url: z.string().optional(),
  status: ConnectorStatusSchema,
  builtIn: z.boolean(),
  toolCount: z.number().int().nonnegative(),
  /** Tools with no Owner baseline Risk level yet; they are `destructive` until classified. */
  unclassifiedCount: z.number().int().nonnegative(),
  hasSecret: z.boolean(),
  /** Usernames, besides the Owner, that may use it. */
  profiles: z.array(z.string()),
});
export type ConnectorListing = z.infer<typeof ConnectorListingSchema>;

/**
 * `GET /auth/connectors`: every Connector, built-in ones first, and why the last change to
 * `connectors.yaml` was not applied (`null` when the file is valid). While `configError` is set,
 * the last valid set keeps running.
 */
export const ConnectorsListSchema = z.strictObject({
  connectors: z.array(ConnectorListingSchema),
  configError: z.string().nullable(),
});
export type ConnectorsList = z.infer<typeof ConnectorsListSchema>;

/** What the Owner types for a token: sent once, stored as a secret, never returned. */
const ConnectorTokenSchema = z.string().trim().min(1).max(4096);

/**
 * `POST /auth/connectors`: add a Connector. `id` is derived from the name when absent. Without a
 * token the Connector is reached without a bearer token. `profiles` names the Profiles besides
 * the Owner that may use it; by default none do.
 */
export const ConnectorCreateRequestSchema = z.strictObject({
  id: ConnectorIdSchema.optional(),
  name: RemoteConnectorConfigSchema.shape.name,
  url: ConnectorUrlSchema,
  token: ConnectorTokenSchema.optional(),
  profiles: z.array(z.string().min(1)).default([]),
});
export type ConnectorCreateRequest = z.infer<typeof ConnectorCreateRequestSchema>;

/**
 * `PUT /auth/connectors/:id`: change a Connector. What is absent stays as it was; a token can only
 * be replaced, never read back.
 */
export const ConnectorUpdateRequestSchema = z.strictObject({
  name: RemoteConnectorConfigSchema.shape.name.optional(),
  url: ConnectorUrlSchema.optional(),
  token: ConnectorTokenSchema.optional(),
  profiles: z.array(z.string().min(1)).optional(),
});
export type ConnectorUpdateRequest = z.infer<typeof ConnectorUpdateRequestSchema>;

/**
 * `POST /auth/connectors/test`: try a draft Connector without saving it. With `id` and no `token`,
 * the token already stored for that Connector is used, so an edit can be tested.
 */
export const ConnectorTestRequestSchema = z.strictObject({
  url: ConnectorUrlSchema,
  token: ConnectorTokenSchema.optional(),
  id: ConnectorIdSchema.optional(),
});
export type ConnectorTestRequest = z.infer<typeof ConnectorTestRequestSchema>;

/**
 * How a test connection ended: `ok` (an MCP server answered and listed its Tools), `unreachable`
 * (nothing answered), `token_rejected` (the server answered 401 or 403) or `not_mcp` (something
 * answered, but it is not an MCP server).
 */
export const ConnectorTestResultSchema = z.strictObject({
  result: z.enum(["ok", "unreachable", "token_rejected", "not_mcp"]),
  /** The server's Tool names; empty unless `ok`. */
  tools: z.array(z.string()),
  toolCount: z.number().int().nonnegative(),
});
export type ConnectorTestResult = z.infer<typeof ConnectorTestResultSchema>;
