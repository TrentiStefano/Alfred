import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { SecretStore } from "@alfred/plugin-sdk";
import {
  ConnectorsFileSchema,
  type ConnectorCreateRequest,
  type ConnectorTestRequest,
  type ConnectorTestResult,
  type ConnectorUpdateRequest,
  type RemoteConnectorConfig,
} from "@alfred/protocol";
import type { McpFetch } from "@earendil-works/pi-mcp";
import { Document, parseDocument } from "yaml";
import { probeConnector } from "./connector-probe.ts";
import type { RemoteConnectors } from "./remote-connectors.ts";

/** How a change to `connectors.yaml` ended: it was applied to this Connector, or refused. */
export type ConnectorChange =
  { ok: true; id: string } | { ok: false; status: 400 | 404 | 409; error: string };

export interface ConnectorAdminOptions {
  /** The Connector configuration file the Owner's changes are written to. */
  configPath: string;
  secrets: SecretStore;
  connectors: Pick<RemoteConnectors, "reload" | "configs">;
  /** How the daemon reaches MCP servers when testing; tests may route it. */
  fetch?: McpFetch;
  requestTimeoutMs?: number;
}

/** The Owner's changes to the Connectors, written to `connectors.yaml` and the SecretStore. */
export interface ConnectorAdmin {
  create(request: ConnectorCreateRequest): Promise<ConnectorChange>;
  update(id: string, request: ConnectorUpdateRequest): Promise<ConnectorChange>;
  remove(id: string): Promise<ConnectorChange>;
  /** Try a draft without saving anything. */
  test(request: ConnectorTestRequest): Promise<ConnectorTestResult>;
}

const ID_LIMIT = 32;

/** An id for a new Connector: its name in lowercase letters, digits and dashes, free in `taken`. */
function idFromName(name: string, taken: ReadonlySet<string>): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = (/^[a-z]/.test(slug) ? slug : `connector-${slug}`)
    .slice(0, ID_LIMIT - 4)
    .replace(/-+$/, "");
  const start = base.length === 0 ? "connector" : base;
  if (!taken.has(start)) return start;
  for (let n = 2; ; n += 1) {
    const candidate = `${start}-${String(n)}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Writes the Owner's Connector changes to `connectors.yaml`, keeping its other entries and
 * comments, and the token to its secret file; then applies them with `reload`. Changes run one at a
 * time. A token is only written, never read back or logged. A file that is not valid is left alone.
 */
export function createConnectorAdmin(options: ConnectorAdminOptions): ConnectorAdmin {
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work);
    queue = run.catch(() => undefined);
    return run;
  };

  /** The file as a YAML document with its entries, or `undefined` when it is not valid. */
  function load(): { doc: Document; entries: RemoteConnectorConfig[] } | undefined {
    const doc = existsSync(options.configPath)
      ? parseDocument(readFileSync(options.configPath, "utf8"))
      : new Document({ connectors: [] });
    if (doc.errors.length > 0) return undefined;
    const parsed = ConnectorsFileSchema.safeParse(doc.toJS() ?? {});
    return parsed.success ? { doc, entries: parsed.data.connectors } : undefined;
  }

  function save(doc: Document): void {
    // Written beside the file and renamed over it, so a reader never sees half a file.
    const temporary = join(dirname(options.configPath), `.${basename(options.configPath)}.tmp`);
    writeFileSync(temporary, doc.toString());
    renameSync(temporary, options.configPath);
  }

  function tokenOf(id: string | undefined): string | undefined {
    const secret = options.connectors.configs().find((config) => config.id === id)?.secret;
    return secret === undefined ? undefined : options.secrets.read(secret);
  }

  const invalidFile = { ok: false, status: 409, error: "config_invalid" } as const;
  const notFound = { ok: false, status: 404, error: "not_found" } as const;

  return {
    create: (request) =>
      serialized(async () => {
        const file = load();
        if (file === undefined) return invalidFile;
        const taken = new Set(file.entries.map((entry) => entry.id));
        if (request.id !== undefined && taken.has(request.id)) {
          return { ok: false, status: 409, error: "id_in_use" };
        }
        const id = request.id ?? idFromName(request.name, taken);
        const secret = request.token === undefined ? undefined : `${id}.token`;
        const entry = {
          id,
          name: request.name,
          url: request.url,
          ...(secret === undefined ? {} : { secret }),
          ...(request.profiles.length === 0 ? {} : { profiles: request.profiles }),
        };
        if (secret !== undefined && request.token !== undefined) {
          options.secrets.write(secret, request.token);
        }
        if (file.doc.get("connectors") == null) file.doc.set("connectors", [entry]);
        else file.doc.addIn(["connectors"], entry);
        save(file.doc);
        await options.connectors.reload();
        return { ok: true, id };
      }),

    update: (id, request) =>
      serialized(async () => {
        const file = load();
        if (file === undefined) return invalidFile;
        const index = file.entries.findIndex((entry) => entry.id === id);
        const current = file.entries[index];
        if (current === undefined) return notFound;
        const set = (key: string, value: unknown) => {
          file.doc.setIn(["connectors", index, key], value);
        };
        if (request.name !== undefined) set("name", request.name);
        if (request.url !== undefined) set("url", request.url);
        if (request.profiles !== undefined) {
          if (request.profiles.length === 0) file.doc.deleteIn(["connectors", index, "profiles"]);
          else set("profiles", request.profiles);
        }
        if (request.token !== undefined) {
          const secret = current.secret ?? `${id}.token`;
          options.secrets.write(secret, request.token);
          set("secret", secret);
        }
        save(file.doc);
        // A replaced token changes no entry the reload could see, so every Connector reconnects.
        await options.connectors.reload(request.token === undefined ? {} : { force: true });
        return { ok: true, id };
      }),

    remove: (id) =>
      serialized(async () => {
        const file = load();
        if (file === undefined) return invalidFile;
        const index = file.entries.findIndex((entry) => entry.id === id);
        const current = file.entries[index];
        if (current === undefined) return notFound;
        file.doc.deleteIn(["connectors", index]);
        save(file.doc);
        await options.connectors.reload();
        const shared = file.entries.some(
          (entry) => entry.id !== id && entry.secret === current.secret,
        );
        if (current.secret !== undefined && !shared) options.secrets.remove(current.secret);
        return { ok: true, id };
      }),

    test: (request) =>
      probeConnector({
        url: request.url,
        token: request.token ?? tokenOf(request.id),
        fetch: options.fetch,
        requestTimeoutMs: options.requestTimeoutMs,
      }),
  };
}
