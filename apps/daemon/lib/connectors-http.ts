import type { IncomingMessage } from "node:http";
import {
  ConnectorCreateRequestSchema,
  ConnectorTestRequestSchema,
  ConnectorUpdateRequestSchema,
  type ConnectorsList,
} from "@alfred/protocol";
import type { ConnectorChange, ConnectorDirectory } from "./connectors-config.ts";
import { bearerToken, readJson } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link connectorsHttp} serves. */
export function isConnectorsPath(path: string): boolean {
  return path === "/auth/connectors" || path.startsWith("/auth/connectors/");
}

/**
 * The Owner's Connector routes, never carrying a secret in or out except the token the Owner sends:
 * - `GET /auth/connectors` lists every Connector with its status, Tool counts and the error from
 *   the last read of `connectors.yaml`;
 * - `POST /auth/connectors` adds one, `PUT /auth/connectors/:id` changes one (a token can only be
 *   replaced) and `DELETE /auth/connectors/:id` removes one; each answers with the Connector as
 *   listed afterwards (or `{id}` for a removal);
 * - `POST /auth/connectors/test` tries a draft without saving it.
 *
 * Other Profiles are refused, and so is a daemon without Connectors.
 */
export function connectorsHttp(
  profiles: Pick<ProfileAccess, "store" | "connectors" | "connectorAdmin" | "subagentsNaming">,
) {
  const { store } = profiles;
  const idOf = (path: string): string | undefined => {
    const match = /^\/auth\/connectors\/([^/]+)$/.exec(path);
    return match?.[1] === undefined || match[1] === "test" ? undefined : match[1];
  };

  return async (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
      return;
    }
    if (!identity.owner) {
      reply(403, { error: "forbidden" });
      return;
    }
    const admin = profiles.connectorAdmin;
    const directory: ConnectorDirectory = {
      usernames: () => store.list().map((profile) => profile.username),
      subagentsNaming: (id) => profiles.subagentsNaming?.(id) ?? [],
    };
    const listing = (id: string) => profiles.connectors?.list().connectors.find((c) => c.id === id);
    const answer = (change: ConnectorChange, removed = false) => {
      if (!change.ok) reply(change.status, { error: change.error, ...change.detail });
      else if (removed) reply(200, { id: change.id });
      else reply(200, listing(change.id) ?? { id: change.id });
    };

    if (path === "/auth/connectors" && req.method === "GET") {
      const list: ConnectorsList = profiles.connectors?.list() ?? {
        connectors: [],
        configError: null,
      };
      reply(200, list);
    } else if (admin === undefined) {
      reply(404, { error: "not_found" });
    } else if (path === "/auth/connectors" && req.method === "POST") {
      const request = ConnectorCreateRequestSchema.safeParse(await readJson(req));
      if (request.success) answer(await admin.create(request.data, directory));
      else reply(400, { error: "invalid_connector" });
    } else if (path === "/auth/connectors/test" && req.method === "POST") {
      const request = ConnectorTestRequestSchema.safeParse(await readJson(req));
      if (request.success) reply(200, await admin.test(request.data));
      else reply(400, { error: "invalid_connector" });
    } else if (idOf(path) !== undefined && req.method === "PUT") {
      const request = ConnectorUpdateRequestSchema.safeParse(await readJson(req));
      if (request.success) answer(await admin.update(idOf(path) ?? "", request.data, directory));
      else reply(400, { error: "invalid_connector" });
    } else if (idOf(path) !== undefined && req.method === "DELETE") {
      answer(await admin.remove(idOf(path) ?? "", directory), true);
    } else {
      reply(404, { error: "not_found" });
    }
  };
}
