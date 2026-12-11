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

/** The whole Connector configuration file: every remote Connector, each id once. */
export const ConnectorsFileSchema = z
  .strictObject({
    connectors: z.array(RemoteConnectorConfigSchema).default([]),
  })
  .superRefine((file, context) => {
    const seen = new Set<string>();
    for (const [index, connector] of file.connectors.entries()) {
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
