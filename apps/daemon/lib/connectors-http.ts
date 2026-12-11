import type { IncomingMessage } from "node:http";
import type { ConnectorsList } from "@alfred/protocol";
import { bearerToken } from "./profile-http.ts";
import type { ProfileAccess } from "./profiles.ts";

type Reply = (status: number, payload: unknown) => void;

/** Whether `path` is one of the routes {@link connectorsHttp} serves. */
export function isConnectorsPath(path: string): boolean {
  return path === "/auth/connectors" || path.startsWith("/auth/connectors/");
}

/**
 * The Owner's Connector routes: `GET /auth/connectors` lists every Connector with its status, Tool
 * counts and the error from the last read of `connectors.yaml`, never a secret. Other Profiles are
 * refused, and so is a daemon without Connectors.
 */
export function connectorsHttp(profiles: Pick<ProfileAccess, "store" | "connectors">) {
  const { store } = profiles;
  return (req: IncomingMessage, path: string, reply: Reply): Promise<void> => {
    const identity = store.identity(bearerToken(req));
    if (identity === undefined) {
      reply(401, { error: "unauthorized" });
    } else if (!identity.owner) {
      reply(403, { error: "forbidden" });
    } else if (path === "/auth/connectors" && req.method === "GET") {
      const list: ConnectorsList = profiles.connectors?.list() ?? {
        connectors: [],
        configError: null,
      };
      reply(200, list);
    } else {
      reply(404, { error: "not_found" });
    }
    return Promise.resolve();
  };
}
