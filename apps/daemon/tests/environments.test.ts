import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  DEFAULT_MAIN_THREAD_ID,
  PermissionsSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  createPodmanEnvironmentHost,
  openProfileRuntimes,
  startDaemonServer,
  type AgentEnvironment,
  type DaemonServer,
  type EnvironmentHost,
  type EnvironmentSpec,
} from "../index.ts";

const execFileAsync = promisify(execFile);
const OWNER_PASSWORD = "example-environment-owner-password";
const MEMBER = "example-member";
const MEMBER_PASSWORD = "example-environment-member-password";
const RESEARCH_THREAD = "direct:research";
const SHOPPING_THREAD = "direct:shopping";
const SEARCH = "searxng_web_search";

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string, threadId?: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: {
    match: (message: DaemonMessage) => boolean;
    resolve: (m: DaemonMessage) => void;
  }[] = [];
  ws.on("message", (data: Buffer) => {
    const message = parseDaemonMessage(JSON.parse(data.toString("utf8")));
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1);
      waiter?.resolve(message);
    } else {
      inbox.push(message);
    }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.send(
    JSON.stringify({
      ...createHelloMessage(),
      sessionToken: token,
      ...(threadId === undefined ? {} : { threadId }),
    }),
  );
  return {
    next(match) {
      const index = inbox.findIndex(match);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0] as DaemonMessage);
      return new Promise((resolve) => waiters.push({ match, resolve }));
    },
    send(payload) {
      ws.send(JSON.stringify(payload));
    },
    close() {
      ws.close();
    },
  };
}

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";

/** The text of the Agent's finished reply. */
async function agentReply(client: Client): Promise<string> {
  const started = await client.next(
    (m) => m.type === "delta" && m.event.kind === "turn_start" && m.event.role === "agent",
  );
  const messageId =
    started.type === "delta" && started.event.kind === "turn_start" ? started.event.messageId : "";
  let text = "";
  for (;;) {
    const message = await client.next(
      (m) =>
        m.type === "delta" &&
        (m.event.kind === "text_delta" || m.event.kind === "turn_finish") &&
        m.event.messageId === messageId,
    );
    if (message.type !== "delta") continue;
    if (message.event.kind === "text_delta") text += message.event.delta;
    if (message.event.kind === "turn_finish") return text;
  }
}

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** An Agent's two model steps: search for `query`, then repeat what the search returned. */
function searchesFor(query: string, callId: string): FauxResponseStep[] {
  return [
    fauxAssistantMessage(fauxToolCall(SEARCH, { query }, { id: callId }), {
      stopReason: "toolUse",
    }),
    (context: AiContext) => fauxAssistantMessage(`Search said: ${toolResultText(context, callId)}`),
  ];
}

function agentFile(fields: Record<string, string>, instructions: string): string {
  const frontmatter = Object.entries(fields)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");
  return `---\n${frontmatter}\n---\n\n${instructions}\n`;
}

const RESEARCH_FILE = agentFile(
  {
    name: "Research",
    description: "Searches the web.",
    model: "faux-research/research",
    connectors: "[SearXNG]",
  },
  "You search the web.",
);

const SHOPPING_FILE = agentFile(
  {
    name: "Shopping",
    description: "Keeps the Profile's Shopping Lists.",
    model: "faux-shopping/shopping",
    modules: "[shopping-list]",
  },
  "You keep the Profile's Shopping Lists.",
);

/**
 * A fake Environment host: each Environment answers a Connector's Tool with the name of the
 * container it ran in. An Agent listed in `failing` has an Environment whose container never starts.
 */
function fakeEnvironments(failing: readonly string[] = []) {
  const opened: (EnvironmentSpec & { name: string })[] = [];
  const host: EnvironmentHost = {
    open(requested): AgentEnvironment {
      const spec = { ...requested, name: `fake-${requested.profileId}-${requested.agentId}` };
      opened.push(spec);
      return {
        id: spec.id,
        name: spec.name,
        connectors: spec.connectors,
        callTool({ tool, args }) {
          if (failing.includes(spec.agentId)) {
            return Promise.reject(new Error("Podman is not using a rootless engine."));
          }
          return Promise.resolve({
            isError: false,
            text: `${tool} for "${String(args.query)}" ran in ${spec.name}`,
          });
        },
        close: () => Promise.resolve(),
      };
    },
  };
  return { host, opened };
}

describe("Each Agent's Connectors run in its own Environment", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function newDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "alfred-environments-"));
    dirs.push(dir);
    return dir;
  }

  function writeAgent(agentsDir: string, fileName: string, content: string): void {
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(join(agentsDir, fileName), content);
  }

  /** Start a daemon on `dir` whose Agents answer from their own scripted models. */
  async function startDaemon(
    dir: string,
    setup: {
      /** The Main Agent file's `connectors` value; without it, the file has no such key. */
      mainConnectors?: string;
      environments: EnvironmentHost;
      script?: { main?: FauxResponseStep[]; research?: FauxResponseStep[] };
      shopping?: FauxResponseStep[];
    },
  ) {
    const models = createModels();
    for (const [id, steps] of [
      ["main", setup.script?.main ?? []],
      ["research", setup.script?.research ?? []],
      ["shopping", setup.shopping ?? []],
    ] as const) {
      const faux = fauxProvider({
        api: `faux-${id}`,
        provider: `faux-${id}`,
        models: [{ id }],
        tokensPerSecond: 10_000,
      });
      faux.setResponses([...steps]);
      models.setProvider(faux.provider);
    }
    const mainAgentPath = join(dir, "test-main-agent.md");
    writeFileSync(
      mainAgentPath,
      agentFile(
        {
          name: "Alfred",
          description: "The Main Agent.",
          model: "faux-main/main",
          modules: "[demo-notes]",
          ...(setup.mainConnectors === undefined ? {} : { connectors: setup.mainConnectors }),
        },
        "You are the Main Agent.",
      ),
    );
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store, agent, environment) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          retry: { enabled: false },
          shoppingLists: { store, profileId },
          approvals: { store: store.approvals, notes: store.demoNotes, profileId },
          ...(environment === undefined ? {} : { environment }),
        }),
      {
        mainAgentPath: () => mainAgentPath,
        enabledConnectors: ["SearXNG"],
        environments: setup.environments,
      },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;

    async function request(path: string, token: string, body?: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json: unknown = await response.json();
      return { status: response.status, body: json };
    }

    async function signIn(username: string, password: string): Promise<string> {
      const response = await fetch(`${origin}/auth/sign-in`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      return ProfileSessionSchema.parse(await response.json()).token;
    }

    const ownerToken = await signIn("owner", OWNER_PASSWORD);
    return {
      ownerToken,
      request,
      signIn,
      /** Send `text` in `threadId` and wait for the Agent's reply. */
      async ask(token: string, threadId: string, text: string): Promise<string> {
        const client = await connect(port, token, threadId);
        clients.push(client);
        await client.next(isSnapshot);
        client.send(createSubmitMessage({ threadId, requestId: `req-${text}`, text }));
        return agentReply(client);
      },
    };
  }

  it("gives every Agent with Connectors a container of its own, and none to a Subagent without", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "research.md", RESEARCH_FILE);
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const environments = fakeEnvironments();
    const daemon = await startDaemon(dir, {
      mainConnectors: "[SearXNG]",
      environments: environments.host,
      script: {
        main: [...searchesFor("owner main", "main-1"), ...searchesFor("member main", "main-2")],
        research: searchesFor("research", "research-1"),
      },
      shopping: [fauxAssistantMessage("Shopping answered without a container.")],
    });

    const mainReply = await daemon.ask(daemon.ownerToken, DEFAULT_MAIN_THREAD_ID, "Search");
    const researchReply = await daemon.ask(daemon.ownerToken, RESEARCH_THREAD, "Search");
    expect(await daemon.ask(daemon.ownerToken, SHOPPING_THREAD, "Hi")).toBe(
      "Shopping answered without a container.",
    );

    // Another Profile's Main Agent gets a container of its own too.
    await daemon.request("/auth/profiles", daemon.ownerToken, {
      username: MEMBER,
      password: "a-temporary-member-password",
    });
    const temporary = await daemon.signIn(MEMBER, "a-temporary-member-password");
    const member = (
      await daemon.request("/auth/password", temporary, { password: MEMBER_PASSWORD })
    ).body as { token: string };
    const memberReply = await daemon.ask(member.token, DEFAULT_MAIN_THREAD_ID, "Search");

    const [memberId] = readdirSync(join(dir, "profiles"));
    expect(environments.opened.map((spec) => [spec.profileId, spec.agentId])).toEqual([
      ["owner", "main"],
      ["owner", "research"],
      [memberId, "main"],
    ]);
    const names = environments.opened.map((spec) => spec.name);
    expect(new Set(names).size).toBe(3);
    expect(new Set(environments.opened.map((spec) => spec.id)).size).toBe(3);
    expect(mainReply).toBe(`Search said: ${SEARCH} for "owner main" ran in ${names[0] ?? ""}`);
    expect(researchReply).toBe(`Search said: ${SEARCH} for "research" ran in ${names[1] ?? ""}`);
    expect(memberReply).toBe(`Search said: ${SEARCH} for "member main" ran in ${names[2] ?? ""}`);
  });

  it("gives only the Owner's Main Agent SearXNG when its file names no Connectors", async () => {
    const dir = newDir();
    const environments = fakeEnvironments();
    const daemon = await startDaemon(dir, {
      environments: environments.host,
      script: {
        main: [...searchesFor("owner main", "main-1"), ...searchesFor("member main", "main-2")],
      },
    });

    const ownerReply = await daemon.ask(daemon.ownerToken, DEFAULT_MAIN_THREAD_ID, "Search");
    await daemon.request("/auth/profiles", daemon.ownerToken, {
      username: MEMBER,
      password: "a-temporary-member-password",
    });
    const temporary = await daemon.signIn(MEMBER, "a-temporary-member-password");
    const member = (
      await daemon.request("/auth/password", temporary, { password: MEMBER_PASSWORD })
    ).body as { token: string };

    // The member's Main Agent has no such Tool, so its call fails without reaching a container.
    expect(await daemon.ask(member.token, DEFAULT_MAIN_THREAD_ID, "Search")).not.toContain(
      "ran in",
    );
    expect(ownerReply).toBe(`Search said: ${SEARCH} for "owner main" ran in fake-owner-main`);
    expect(environments.opened.map((spec) => [spec.profileId, spec.agentId])).toEqual([
      ["owner", "main"],
    ]);
  });

  it("runs SearXNG only in the Subagent that has it, and lists that Agent on the Permissions page", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "research.md", RESEARCH_FILE);
    writeAgent(join(dir, "agents"), "shopping.md", SHOPPING_FILE);
    const environments = fakeEnvironments();
    const daemon = await startDaemon(dir, {
      mainConnectors: "[]",
      environments: environments.host,
      script: {
        main: searchesFor("main", "main-1"),
        research: searchesFor("research", "research-1"),
      },
    });

    const mainReply = await daemon.ask(daemon.ownerToken, DEFAULT_MAIN_THREAD_ID, "Search");
    expect(mainReply).toContain("Tool searxng_web_search is not available");
    expect(mainReply).not.toContain(" ran in ");
    const researchReply = await daemon.ask(daemon.ownerToken, RESEARCH_THREAD, "Search");
    expect(researchReply).toContain(`for "research" ran in`);
    expect(environments.opened.map((spec) => spec.agentId)).toEqual(["research"]);

    const { tools } = PermissionsSchema.parse(
      (await daemon.request("/auth/permissions", daemon.ownerToken)).body,
    );
    const agentsOf = (tool: string) => tools.find((rules) => rules.tool === tool)?.agents;
    expect(tools.find((rules) => rules.tool === SEARCH)).toMatchObject({ available: true });
    expect(agentsOf(SEARCH)).toEqual([{ id: "research", name: "Research" }]);
    expect(agentsOf("shopping_list_add_batch")).toEqual([{ id: "shopping", name: "Shopping" }]);
    expect(agentsOf("alfred_save_note")).toEqual([{ id: "main", name: "Alfred" }]);

    // A rule change answers with the Tool's Agents too.
    const changed = await daemon.request("/auth/permissions/rules", daemon.ownerToken, {
      kind: "risk_level",
      tool: "alfred_save_note",
      risk: "destructive",
    });
    expect(changed.body).toMatchObject({ tool: { agents: [{ id: "main", name: "Alfred" }] } });
  });

  it("reports a container that cannot start in that Agent's Thread, while the other Agents work", async () => {
    const dir = newDir();
    writeAgent(join(dir, "agents"), "research.md", RESEARCH_FILE);
    const environments = fakeEnvironments(["research"]);
    const daemon = await startDaemon(dir, {
      mainConnectors: "[SearXNG]",
      environments: environments.host,
      script: {
        main: searchesFor("main", "main-1"),
        research: [
          ...searchesFor("research", "research-1"),
          fauxAssistantMessage("Research can still talk."),
        ],
      },
    });

    const researchReply = await daemon.ask(daemon.ownerToken, RESEARCH_THREAD, "Search");
    expect(researchReply).toContain("could not run in this Agent's Environment");
    expect(researchReply).toContain("Podman is not using a rootless engine.");
    expect(await daemon.ask(daemon.ownerToken, RESEARCH_THREAD, "Talk")).toBe(
      "Research can still talk.",
    );
    expect(await daemon.ask(daemon.ownerToken, DEFAULT_MAIN_THREAD_ID, "Search")).toContain(
      `for "main" ran in`,
    );
  });

  // Opt-in: needs a rootless Podman and the locally built SearXNG Environment image.
  it.skipIf(process.env.ALFRED_SEARXNG_PODMAN !== "1")(
    "starts one real rootless container per Agent with Connectors",
    async () => {
      const image = process.env.ALFRED_SEARXNG_IMAGE;
      if (image === undefined) {
        throw new Error("ALFRED_SEARXNG_IMAGE must identify the locally built pinned image.");
      }
      const podman = process.env.ALFRED_PODMAN_PATH ?? "podman";
      const connection = process.env.ALFRED_PODMAN_CONNECTION;
      const podmanArgs = connection !== undefined ? ["--connection", connection] : [];
      const namePrefix = `alfred-check-${String(process.pid)}`;
      const dir = newDir();
      writeAgent(join(dir, "agents"), "research.md", RESEARCH_FILE);
      const daemon = await startDaemon(dir, {
        mainConnectors: "[SearXNG]",
        environments: createPodmanEnvironmentHost({
          image,
          podmanPath: podman,
          namePrefix,
          ...(connection !== undefined ? { podmanConnection: connection } : {}),
        }),
        script: {
          main: searchesFor("Alfred", "main-1"),
          research: searchesFor("Alfred", "research-1"),
        },
      });

      expect(await daemon.ask(daemon.ownerToken, DEFAULT_MAIN_THREAD_ID, "Search")).toContain(
        "Alfred synthetic search result",
      );
      expect(await daemon.ask(daemon.ownerToken, RESEARCH_THREAD, "Search")).toContain(
        "Alfred synthetic search result",
      );

      const rootless = await execFileAsync(podman, [
        ...podmanArgs,
        "info",
        "--format",
        "{{.Host.Security.Rootless}}",
      ]);
      expect(rootless.stdout.trim()).toBe("true");
      const running = await execFileAsync(podman, [
        ...podmanArgs,
        "ps",
        "--filter",
        `name=^${namePrefix}-`,
        "--format",
        "{{.Names}}|{{.Networks}}",
      ]);
      expect(running.stdout.trim().split("\n").sort()).toEqual([
        `${namePrefix}-owner-main|none`,
        `${namePrefix}-owner-research|none`,
      ]);
      // The Agent's Attachments are mounted, and nothing inside can write to them.
      const container = `${namePrefix}-owner-main`;
      await execFileAsync(podman, [...podmanArgs, "exec", container, "test", "-d", "/attachments"]);
      await expect(
        execFileAsync(podman, [...podmanArgs, "exec", container, "touch", "/attachments/x"]),
      ).rejects.toThrow();
    },
    60_000,
  );
});
