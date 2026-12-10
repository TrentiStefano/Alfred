import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Connection, openProcess, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { McpClient, PipeTransport } from "@earendil-works/pi-mcp";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { AgentConnector } from "./agent-config.ts";
import { ENVIRONMENT_ATTACHMENTS_DIR } from "./attachment-mount.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";

const execFileAsync = promisify(execFile);
const PI_ENV_COMMAND = "/usr/local/bin/pi-env";
const CONTAINER_LABEL = "io.alfred.environment";

/** Whether a container's mounts, as `podman inspect` lists them, hold `dir` read-only at /attachments. */
function hasAttachmentsMount(mounts: string, dir: string | undefined): boolean {
  const attachments = mounts
    .split(";")
    .find((mount) => mount.startsWith(`${ENVIRONMENT_ATTACHMENTS_DIR}=`));
  if (dir === undefined) return attachments === undefined;
  return attachments === `${ENVIRONMENT_ATTACHMENTS_DIR}=${dir}:false`;
}

/** Which Environment to open: one per Agent of a Profile, never shared (ADR 0001). */
export interface EnvironmentSpec {
  /** `environment:<profileId>:<agentId>`, also the Harness's execution environment id. */
  id: string;
  profileId: string;
  agentId: string;
  /** The Connectors that run in it. */
  connectors: readonly AgentConnector[];
  /** A host folder holding the Attachments the Agent may read, mounted read-only at /attachments. */
  attachmentsDir?: string;
}

/** One call to a Tool of a Connector running in the Environment. */
export interface ConnectorCall {
  connector: AgentConnector;
  tool: string;
  args: Record<string, unknown>;
}

/** The text a Connector's Tool answered, and whether it reported an error. */
export interface ConnectorResult {
  isError: boolean;
  text: string;
}

/**
 * An Agent's Environment: the isolated boundary its Connectors run in, holding that Agent's secrets
 * and data. A call starts it if needed; a start failure rejects that call with the reason.
 */
export interface AgentEnvironment {
  readonly id: string;
  /** The name its host gave it, such as its container's. */
  readonly name: string;
  readonly connectors: readonly AgentConnector[];
  callTool(call: ConnectorCall): Promise<ConnectorResult>;
  /** The execution environment the Agent's Harness runs built-in Tools in, when it has one. */
  executionEnv?(): Promise<ExecutionEnv>;
  close(): Promise<void>;
}

/** Opens Agents' Environments; the daemon asks once per Agent with Connectors. */
export interface EnvironmentHost {
  open(spec: EnvironmentSpec): AgentEnvironment;
}

/** The Environment spec of `agentId` of `profileId`. */
export function environmentSpec(
  profileId: string,
  agentId: string,
  connectors: readonly AgentConnector[],
): EnvironmentSpec {
  return { id: `environment:${profileId}:${agentId}`, profileId, agentId, connectors };
}

/** How a Connector's MCP server starts inside the Environment image. */
interface McpServerLaunch {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  /** A Tool the server must advertise, or the image is not the reviewed one. */
  expectedTool: string;
}

/** The SearXNG MCP server's Tool name, shared by its Connector and Environment check. */
export const SEARXNG_MCP_TOOL = "searxng_web_search";

const MCP_SERVERS: Record<AgentConnector, McpServerLaunch> = {
  SearXNG: {
    argv: ["/usr/local/bin/node", "/opt/alfred/node_modules/mcp-searxng/dist/cli.js"],
    cwd: "/opt/alfred",
    env: { SEARXNG_URL: "http://127.0.0.1:8080" },
    expectedTool: SEARXNG_MCP_TOOL,
  },
};

export interface PodmanEnvironmentConfig {
  /** The locally built Environment image, pinned by sha256 digest. */
  image: string | undefined;
  podmanPath?: string;
  podmanConnection?: string;
  /** Container names start with it; `alfred` by default. */
  namePrefix?: string;
  /** Hears an Environment that could not start, besides the Tool call that needed it. */
  onError?: (spec: EnvironmentSpec, error: Error) => void;
}

function validateImage(image: string | undefined): string {
  if (image === undefined || !/(?:@)?sha256:[a-f0-9]{64}$/i.test(image)) {
    throw new Error("The Environment image must be a locally built image pinned by sha256 digest.");
  }
  return image;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Environments as rootless Podman containers of the pinned Environment image, one per Agent, each
 * with no network, a read-only root, no capabilities and only `/tmp` writable. Connectors' MCP
 * servers run inside over pi-env stdio.
 */
export function createPodmanEnvironmentHost(config: PodmanEnvironmentConfig): EnvironmentHost {
  const podman = config.podmanPath ?? "podman";
  const prefix =
    config.podmanConnection !== undefined ? ["--connection", config.podmanConnection] : [];
  const namePrefix = config.namePrefix ?? "alfred";

  return {
    open(requested) {
      // Profile and Agent ids are lowercase letters, digits and dashes: a valid container name.
      const spec = {
        ...requested,
        name: `${namePrefix}-${requested.profileId}-${requested.agentId}`,
      };
      let containerStarted = false;
      let startPromise: Promise<void> | undefined;
      let connection: Connection | undefined;
      let environment: RemoteExecutionEnv | undefined;
      const clients = new Map<AgentConnector, McpClient>();

      async function startContainer(): Promise<void> {
        const image = validateImage(config.image);
        const rootless = await execFileAsync(
          podman,
          [...prefix, "info", "--format", "{{.Host.Security.Rootless}}"],
          { timeout: 15_000 },
        );
        if (rootless.stdout.trim() !== "true") {
          throw new Error("Podman is not using a rootless engine.");
        }
        const configuredImage = await execFileAsync(
          podman,
          [...prefix, "image", "inspect", "--format", "{{.Id}}", image],
          { timeout: 15_000 },
        ).catch((error: unknown) => {
          throw new Error("The configured pinned Environment image is not available locally.", {
            cause: error,
          });
        });
        const configuredImageId = configuredImage.stdout
          .trim()
          .toLowerCase()
          .replace(/^sha256:/, "");
        const inspected = await execFileAsync(
          podman,
          [
            ...prefix,
            "inspect",
            "--type",
            "container",
            "--format",
            `{{.State.Running}}|{{.Image}}|{{.HostConfig.NetworkMode}}|{{index .Config.Labels "${CONTAINER_LABEL}"}}|{{range .Mounts}}{{.Destination}}={{.Source}}:{{.RW}};{{end}}`,
            spec.name,
          ],
          { timeout: 15_000 },
        ).catch(() => undefined);
        if (inspected !== undefined) {
          const [running, actualImageId, networkMode, ownerLabel, mounts = ""] = inspected.stdout
            .trim()
            .split("|");
          if (ownerLabel !== spec.id) {
            throw new Error(`The container name ${spec.name} is already in use.`);
          }
          if (actualImageId?.toLowerCase().replace(/^sha256:/, "") !== configuredImageId) {
            throw new Error(
              `The existing container ${spec.name} uses a different pinned image. Remove it before enabling the configured pin.`,
            );
          }
          if (networkMode !== "none") {
            throw new Error(`The existing container ${spec.name} must use network mode none.`);
          }
          if (hasAttachmentsMount(mounts, spec.attachmentsDir)) {
            if (running !== "true") {
              await execFileAsync(podman, [...prefix, "start", spec.name], { timeout: 30_000 });
            }
            containerStarted = true;
            return;
          }
          // Made before Attachments, or for another folder: it holds nothing worth keeping
          // (read-only root, /tmp in memory), so it is made again with the right mount.
          await execFileAsync(podman, [...prefix, "rm", "-f", spec.name], { timeout: 30_000 });
        }
        try {
          await execFileAsync(
            podman,
            [
              ...prefix,
              "run",
              "--pull=never",
              "--name",
              spec.name,
              "--label",
              `${CONTAINER_LABEL}=${spec.id}`,
              "--network=none",
              "--read-only",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--tmpfs",
              "/tmp:rw,nosuid,nodev",
              ...(spec.attachmentsDir === undefined
                ? []
                : ["--volume", `${spec.attachmentsDir}:${ENVIRONMENT_ATTACHMENTS_DIR}:ro,z`]),
              "-d",
              image,
            ],
            { timeout: 30_000 },
          );
        } catch (error) {
          throw new Error(`Podman could not run the container ${spec.name}.`, { cause: error });
        }
        containerStarted = true;
      }

      /** Start the container once; a failure is reported and retried on the next call. */
      async function ensureContainer(): Promise<void> {
        startPromise ??= startContainer();
        try {
          await startPromise;
        } catch (error) {
          containerStarted = false;
          const reason = sanitizeErrorMessage(messageOf(error), "Podman failed.");
          const failure = new Error(`The Environment ${spec.name} could not start: ${reason}`, {
            cause: error,
          });
          config.onError?.(spec, failure);
          throw failure;
        } finally {
          startPromise = undefined;
        }
      }

      function connectionOf(): Connection {
        connection ??= new Connection({
          command: [podman, ...prefix, "exec", "-i", spec.name, PI_ENV_COMMAND],
        });
        return connection;
      }

      async function discardClients(): Promise<void> {
        const stale = [...clients.values()];
        const staleConnection = connection;
        clients.clear();
        connection = undefined;
        environment = undefined;
        try {
          await Promise.all(stale.map((client) => client.close()));
        } finally {
          staleConnection?.close();
        }
      }

      async function clientFor(connector: AgentConnector): Promise<McpClient> {
        const existing = clients.get(connector);
        if (existing !== undefined && existing.connectionState === "connected") return existing;
        await existing?.close();
        const launch = MCP_SERVERS[connector];
        const active = connectionOf();
        const client = new McpClient({
          name: `alfred-${connector.toLowerCase()}`,
          version: "1.0.0",
        });
        await client.connect(
          new PipeTransport({
            open: (handlers) =>
              openProcess(active, {
                argv: launch.argv,
                cwd: launch.cwd,
                env: launch.env,
                inheritEnv: false,
                onStdout(bytes) {
                  handlers.onStdout(bytes);
                },
                onStderr(bytes) {
                  handlers.onStderr(bytes);
                },
              }),
          }),
        );
        const advertised = await client.listTools();
        if (!advertised.some((tool) => tool.name === launch.expectedTool)) {
          await client.close();
          throw new Error(
            `The pinned ${connector} server did not expose the expected ${launch.expectedTool} Tool.`,
          );
        }
        clients.set(connector, client);
        return client;
      }

      return {
        id: spec.id,
        name: spec.name,
        connectors: spec.connectors,
        async callTool({ connector, tool, args }) {
          if (!spec.connectors.includes(connector)) {
            throw new Error(`${connector} does not run in the Environment ${spec.name}.`);
          }
          await ensureContainer();
          try {
            const client = await clientFor(connector);
            const result = await client.callTool(tool, args);
            return {
              isError: result.isError === true,
              text: result.content
                .map((item) => (item.type === "text" ? item.text : ""))
                .filter((text) => text.length > 0)
                .join("\n"),
            };
          } catch (error) {
            await discardClients();
            throw new Error(
              `The Environment ${spec.name} or its private MCP connection is unavailable.`,
              { cause: error },
            );
          }
        },
        async executionEnv() {
          await ensureContainer();
          environment ??= new RemoteExecutionEnv({
            connection: connectionOf(),
            id: spec.id,
            cwd: "/tmp",
          });
          return environment;
        },
        async close() {
          if (!containerStarted) {
            await discardClients();
            return;
          }
          try {
            await execFileAsync(podman, [...prefix, "stop", "-t", "3", spec.name], {
              timeout: 10_000,
            });
          } finally {
            await discardClients();
            await execFileAsync(podman, [...prefix, "rm", spec.name], { timeout: 10_000 });
          }
        },
      };
    },
  };
}
