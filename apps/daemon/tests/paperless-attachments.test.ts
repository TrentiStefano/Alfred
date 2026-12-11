import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  AttachmentListSchema,
  DEFAULT_MAIN_THREAD_ID,
  PermissionsSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type DaemonMessage,
} from "@alfred/protocol";
import type { JsonValue } from "@earendil-works/pi-ai";
import {
  createPiDurableAgentRuntime,
  createRemoteConnectors,
  createToolCatalog,
  openFileSecretStore,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";
import { startFakeMcpServer, type FakeMcpServer, type FakeMcpTool } from "./fake-mcp-server.ts";

const OWNER_PASSWORD = "example-paperless-owner-password";
const TOKEN = "example-paperless-token-0123456789";

const PAPERLESS_TOOLS: FakeMcpTool[] = [
  { name: "search_documents", title: "Search documents" },
  { name: "upload_document", title: "Upload a document" },
  { name: "download_document", title: "Download a document" },
];

/** A small photo: JPEG magic bytes, then filler. */
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const INVOICE_TEXT = Buffer.from("Invoice 17: example receipt body", "utf8");

interface Client {
  next(match: (message: DaemonMessage) => boolean): Promise<DaemonMessage>;
  send(payload: unknown): void;
  close(): void;
}

async function connect(port: number, token: string): Promise<Client> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws`);
  const inbox: DaemonMessage[] = [];
  const waiters: { match: (m: DaemonMessage) => boolean; resolve: (m: DaemonMessage) => void }[] =
    [];
  ws.on("message", (data: Buffer) => {
    const message = parseDaemonMessage(JSON.parse(data.toString("utf8")));
    const index = waiters.findIndex((waiter) => waiter.match(message));
    if (index >= 0) waiters.splice(index, 1)[0]?.resolve(message);
    else inbox.push(message);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: token }));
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

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

const pendingApproval = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === "pending";

function approvalOf(message: DaemonMessage): Approval {
  if (message.type !== "delta" || message.event.kind !== "approval") {
    throw new Error(`expected an approval delta, got ${message.type}`);
  }
  return message.event.approval;
}

/** What `download_document` answers with: one text holding the document as JSON. */
function downloadAnswer(file: { name: string; bytes: Buffer; sizeBytes?: number }): string {
  return JSON.stringify({
    document_id: 1,
    filename: file.name,
    content_type: file.name.endsWith(".txt") ? "text/plain" : "application/octet-stream",
    requested_version: "archived",
    size_bytes: file.sizeBytes ?? file.bytes.length,
    content_base64: file.bytes.toString("base64"),
  });
}

describe("Paperless and Attachments, both ways", () => {
  const dirs: string[] = [];
  const clients: Client[] = [];
  const fakes: FakeMcpServer[] = [];
  const closers: (() => Promise<void>)[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    for (const client of clients.splice(0)) client.close();
    await server?.close();
    server = undefined;
    for (const close of closers.splice(0)) await close();
    for (const fake of fakes.splice(0)) await fake.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(
    options: {
      serverName?: string;
      download?: { name: string; bytes: Buffer; sizeBytes?: number };
      subagents?: Record<string, string>;
    } = {},
  ) {
    const paperless = await startFakeMcpServer({
      tools: PAPERLESS_TOOLS,
      token: TOKEN,
      serverName: options.serverName ?? "paperless-mcp",
      answer: (call) =>
        call.tool === "download_document" && options.download !== undefined
          ? { text: downloadAnswer(options.download) }
          : { text: `Ran ${call.tool}` },
    });
    fakes.push(paperless);
    const dir = mkdtempSync(join(tmpdir(), "alfred-paperless-attachments-"));
    dirs.push(dir);
    mkdirSync(join(dir, "secrets"), { recursive: true });
    const secrets = openFileSecretStore(join(dir, "secrets"));
    secrets.write("paperless.token", TOKEN);
    const configPath = join(dir, "connectors.yaml");
    writeFileSync(
      configPath,
      [
        "connectors:",
        "  - id: paperless",
        "    name: Paperless",
        `    url: ${paperless.url}`,
        "    secret: paperless.token",
        "",
      ].join("\n"),
    );
    mkdirSync(join(dir, "agents"), { recursive: true });
    for (const [id, text] of Object.entries(options.subagents ?? {})) {
      writeFileSync(join(dir, "agents", `${id}.md`), text);
    }

    const toolResults = new Map<string, string>();
    const waiting = new Map<string, (text: string) => void>();
    /** The text of call `callId`'s result, once the model has been shown it. */
    const finished = (callId: string): Promise<string> => {
      const known = toolResults.get(callId);
      if (known !== undefined) return Promise.resolve(known);
      return new Promise((resolve) => waiting.set(callId, resolve));
    };
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const models = createModels();
    models.setProvider(faux.provider);
    const catalog = createToolCatalog();
    const connectors = createRemoteConnectors({ configPath, secrets, catalog });
    closers.push(() => connectors.close());
    await connectors.start();
    const profiles = openProfileRuntimes(
      dir,
      (sqlitePath, profileId, store, agent, _environment, attachments) =>
        createPiDurableAgentRuntime({
          sqlitePath,
          models,
          agent,
          model: { provider: faux.provider.id, modelId: faux.getModel().id },
          retry: { enabled: false },
          approvals: { store: store.approvals, profileId },
          attachments: { store: attachments, profileId },
        }),
      { toolCatalog: catalog, remoteConnectors: connectors },
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const port = server.port;
    const session = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    );
    const authorization = `Bearer ${session.token}`;

    return {
      paperless,
      finished,
      /** Script the model: each call is made, then its result is noted by call id. */
      script(calls: { tool: string; args: Record<string, JsonValue> }[]) {
        const responses: FauxResponseStep[] = [];
        for (const [index, call] of calls.entries()) {
          const callId = `call-${String(index)}`;
          responses.push(
            () =>
              fauxAssistantMessage(fauxToolCall(call.tool, call.args, { id: callId }), {
                stopReason: "toolUse",
              }),
            (context: AiContext) => {
              const text = toolResultText(context, callId);
              toolResults.set(callId, text);
              waiting.get(callId)?.(text);
              return fauxAssistantMessage("Done.");
            },
          );
        }
        faux.setResponses(responses);
      },
      async upload(name: string, bytes: Buffer): Promise<string> {
        const response = await fetch(
          `${origin}/auth/attachments?name=${encodeURIComponent(name)}`,
          { method: "POST", headers: { authorization }, body: new Uint8Array(bytes) },
        );
        return ((await response.json()) as { id: string }).id;
      },
      async attachments() {
        const response = await fetch(`${origin}/auth/attachments`, { headers: { authorization } });
        return AttachmentListSchema.parse(await response.json()).attachments;
      },
      toolsOf(agentId: string): readonly string[] {
        return profiles.agentsOf("owner").find((agent) => agent.id === agentId)?.tools ?? [];
      },
      async permissions() {
        const response = await fetch(`${origin}/auth/permissions`, { headers: { authorization } });
        return PermissionsSchema.parse(await response.json()).tools;
      },
      async device() {
        const client = await connect(port, session.token);
        clients.push(client);
        await client.next((m) => m.type === "snapshot");
        return client;
      },
    };
  }

  function ask(client: Client, requestId: string, text: string): void {
    client.send(createSubmitMessage({ threadId: DEFAULT_MAIN_THREAD_ID, requestId, text }));
  }

  it("files an Attachment into Paperless after Approval, with the Approval card showing it", async () => {
    const daemon = await startDaemon();
    const id = await daemon.upload("receipt.jpg", PHOTO);
    daemon.script([
      {
        tool: "paperless_save_attachment",
        args: { attachmentId: id, title: "Receipt", tag_names: ["receipts", "2026"] },
      },
    ]);
    const owner = await daemon.device();

    ask(owner, "req-file", "File this receipt");
    const asked = approvalOf(await owner.next(pendingApproval));
    expect(asked).toMatchObject({
      tool: "paperless_save_attachment",
      toolLabel: "Paperless · File an attachment",
      risk: "write",
    });
    expect(asked.attachments?.map((attachment) => attachment.id)).toEqual([id]);
    expect(daemon.paperless.calls.filter((call) => call.tool === "upload_document")).toEqual([]);

    owner.send({
      type: "approval_decision",
      requestId: "req-approve",
      approvalId: asked.id,
      decision: "approve",
      digest: asked.digest,
    });
    const text = await daemon.finished("call-0");

    const uploads = daemon.paperless.calls.filter((call) => call.tool === "upload_document");
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.arguments).toEqual({
      filename: "receipt.jpg",
      content_base64: PHOTO.toString("base64"),
      title: "Receipt",
      tag_names: ["receipts", "2026"],
    });
    expect(uploads[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(text).toContain('<untrusted-data source="Paperless">');
    expect(text).not.toContain(PHOTO.toString("base64"));
  });

  it("refuses to file an Attachment the Profile doesn't have, without calling Paperless", async () => {
    const daemon = await startDaemon();
    daemon.script([
      { tool: "paperless_save_attachment", args: { attachmentId: "att_doesnotexist01" } },
    ]);
    const owner = await daemon.device();

    ask(owner, "req-missing", "File it");
    const asked = approvalOf(await owner.next(pendingApproval));
    owner.send({
      type: "approval_decision",
      requestId: "req-approve",
      approvalId: asked.id,
      decision: "approve",
      digest: asked.digest,
    });

    expect(await daemon.finished("call-0")).toContain("isn't available");
    expect(daemon.paperless.calls.filter((call) => call.tool === "upload_document")).toEqual([]);
  });

  it("brings a Paperless document into the Thread as an Attachment, without asking", async () => {
    const daemon = await startDaemon({ download: { name: "invoice.txt", bytes: INVOICE_TEXT } });
    daemon.script([
      { tool: "paperless_attach_document", args: { document_id: 1, original: true } },
    ]);
    const owner = await daemon.device();

    ask(owner, "req-fetch", "Get document 1");
    const text = await daemon.finished("call-0");

    expect(daemon.paperless.calls.map((call) => [call.tool, call.arguments])).toEqual([
      ["download_document", { document_id: 1, original: true }],
    ]);
    expect(text).toContain("invoice.txt");
    const stored = await daemon.attachments();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      name: "invoice.txt",
      size: INVOICE_TEXT.length,
      source: "agent",
      threadId: DEFAULT_MAIN_THREAD_ID,
    });
    expect(text).not.toContain(INVOICE_TEXT.toString("base64"));
  });

  it("refuses a document over the size limit by the bytes it received, not the size the server claims", async () => {
    const daemon = await startDaemon({
      download: { name: "huge.txt", bytes: Buffer.alloc(11 * 1024 * 1024, 97), sizeBytes: 5 },
    });
    daemon.script([{ tool: "paperless_attach_document", args: { document_id: 1 } }]);
    const owner = await daemon.device();

    ask(owner, "req-lies", "Get document 1");
    const text = await daemon.finished("call-0");

    expect(text).toContain("at most 10 MB");
    expect(await daemon.attachments()).toEqual([]);
  });

  it("refuses a file of a type Alfred can't read with a plain message and stores nothing", async () => {
    const daemon = await startDaemon({
      download: { name: "archive.bin", bytes: Buffer.from([0, 1, 2, 3, 200, 201, 202, 0]) },
    });
    daemon.script([{ tool: "paperless_attach_document", args: { document_id: 1 } }]);
    const owner = await daemon.device();

    ask(owner, "req-type", "Get document 1");
    const text = await daemon.finished("call-0");

    expect(text).toContain("can't read this kind of file");
    expect(await daemon.attachments()).toEqual([]);
  });

  it("classifies the two Tools itself: filing is write, fetching is read, neither unclassified", async () => {
    const daemon = await startDaemon();

    const tools = await daemon.permissions();
    expect(tools.find((tool) => tool.tool === "paperless_save_attachment")).toMatchObject({
      label: "File an attachment",
      builtInRisk: "write",
      unclassified: false,
      available: true,
      source: { kind: "connector", name: "Paperless" },
    });
    expect(tools.find((tool) => tool.tool === "paperless_attach_document")).toMatchObject({
      label: "Fetch a document as an attachment",
      builtInRisk: "read",
      unclassified: false,
    });
    expect(tools.find((tool) => tool.tool === "paperless_search_documents")).toMatchObject({
      unclassified: true,
    });
  });

  it("gives the Tools only to Agents that have the Paperless Connector", async () => {
    const subagent = (name: string, connectors?: string) =>
      `---\nname: ${name}\ndescription: ${name}.\nmodel: example/model\n${
        connectors === undefined ? "" : `connectors: ${connectors}\n`
      }---\n\nYou are ${name}.\n`;
    const daemon = await startDaemon({
      subagents: { clerk: subagent("Clerk", "[paperless]"), bare: subagent("Bare") },
    });

    for (const agent of ["main", "clerk"]) {
      expect(daemon.toolsOf(agent)).toEqual(
        expect.arrayContaining(["paperless_save_attachment", "paperless_attach_document"]),
      );
    }
    const bare = daemon.toolsOf("bare");
    expect(bare).not.toContain("paperless_save_attachment");
    expect(bare).not.toContain("paperless_attach_document");
  });

  it("offers the Tools only for the Paperless MCP server", async () => {
    const daemon = await startDaemon({ serverName: "some-other-server" });

    const tools = (await daemon.permissions()).map((tool) => tool.tool);
    expect(tools).toContain("paperless_search_documents");
    expect(tools).not.toContain("paperless_save_attachment");
    expect(tools).not.toContain("paperless_attach_document");
    expect(daemon.toolsOf("main")).not.toContain("paperless_save_attachment");
  });
});
