import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  AttachmentSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type Approval,
  type Attachment,
  type DaemonMessage,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const PASSWORD = "example-attachment-approvals-owner-password";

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

const approvalWithStatus =
  (status: Approval["status"]) =>
  (m: DaemonMessage): boolean =>
    m.type === "delta" && m.event.kind === "approval" && m.event.approval.status === status;

function approvalOf(message: DaemonMessage): Approval {
  if (message.type !== "delta" || message.event.kind !== "approval") {
    throw new Error(`expected an approval delta, got ${message.type}`);
  }
  return message.event.approval;
}

const dirs: string[] = [];
const clients: Client[] = [];
let server: DaemonServer | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A Main Agent that saves a note whose text is built from the Attachments uploaded so far. */
async function startDaemon(noteText: (ids: string[]) => string) {
  const dir = mkdtempSync(join(tmpdir(), "alfred-attachment-approvals-"));
  dirs.push(dir);
  mkdirSync(join(dir, "agents"), { recursive: true });
  writeFileSync(
    join(dir, "main.md"),
    "---\nname: Alfred\ndescription: Main.\nmodel: faux-main/main\n---\n\nYou are the Main Agent.\n",
  );
  const main = fauxProvider({
    api: "faux-main",
    provider: "faux-main",
    models: [{ id: "main" }],
    tokensPerSecond: 10_000,
  });
  const ids: string[] = [];
  const script: FauxResponseStep[] = [
    () =>
      fauxAssistantMessage(
        fauxToolCall("alfred_save_note", { text: noteText(ids) }, { id: "n1" }),
        {
          stopReason: "toolUse",
        },
      ),
    fauxAssistantMessage("Saved."),
  ];
  main.setResponses(script);
  const models = createModels();
  models.setProvider(main.provider);
  const profiles = openProfileRuntimes(
    dir,
    (sqlitePath, profileId, store, agent, _environment, attachments) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
        attachments: { store: attachments, profileId },
      }),
    { mainAgentPath: () => join(dir, "main.md") },
  );
  await profiles.store.bootstrap("owner", PASSWORD);
  server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  const signIn = await fetch(`${origin}/auth/sign-in`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password: PASSWORD }),
  });
  const token = ProfileSessionSchema.parse(await signIn.json()).token;
  const client = await connect(server.port, token);
  clients.push(client);
  await client.next((m) => m.type === "snapshot");
  return {
    client,
    notes: () => profiles.store.demoNotes.list("owner"),
    async upload(bytes: Buffer, name: string): Promise<Attachment> {
      const response = await fetch(
        `${origin}/auth/attachments?name=${encodeURIComponent(name)}&threadId=main`,
        { method: "POST", headers: { authorization: `Bearer ${token}` }, body: bytes },
      );
      expect(response.status).toBe(201);
      const attachment = AttachmentSchema.parse(await response.json());
      ids.push(attachment.id);
      return attachment;
    },
    async remove(id: string) {
      const response = await fetch(`${origin}/auth/attachments/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(204);
    },
    submit(requestId: string) {
      client.send(createSubmitMessage({ threadId: "main", requestId, text: "Save a note" }));
    },
  };
}

const isSaidSaved = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "text_delta" && m.event.delta.includes("Saved.");

it("shows the Attachments an Approval's call refers to, by id or by Environment path", async () => {
  const daemon = await startDaemon(
    (ids) => `see /attachments/${ids[1] ?? ""}/list.txt and ${ids[0] ?? ""}`,
  );
  const photo = await daemon.upload(
    Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32, 3)]),
    "beach.jpg",
  );
  const list = await daemon.upload(Buffer.from("tea\n"), "list.txt");
  daemon.submit("req-1");

  const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));

  expect(approval.attachments?.map((ref) => ref.id).sort()).toEqual([photo.id, list.id].sort());
  expect(approval.attachments).toContainEqual(
    expect.objectContaining({ id: list.id, name: "list.txt", kind: "file" }),
  );
});

it("shows no Attachments for a call that refers to none", async () => {
  const daemon = await startDaemon(() => "Buy stamps");
  daemon.submit("req-1");

  const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));

  expect(approval.attachments).toBeUndefined();
});

it("runs the call when its Attachment is unchanged since the Approval was shown", async () => {
  const daemon = await startDaemon((ids) => `read ${ids[0] ?? ""}`);
  const list = await daemon.upload(Buffer.from("tea\n"), "list.txt");
  daemon.submit("req-1");
  const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));

  daemon.client.send({
    type: "approval_decision",
    requestId: "req-decide",
    approvalId: approval.id,
    decision: "approve",
    digest: approval.digest,
  });
  await daemon.client.next(isSaidSaved);

  expect(daemon.notes()).toEqual([`read ${list.id}`]);
});

it("refuses an approved call whose Attachment changed after the Approval was shown", async () => {
  const daemon = await startDaemon((ids) => `read ${ids[0] ?? ""}`);
  const list = await daemon.upload(Buffer.from("tea\n"), "list.txt");
  daemon.submit("req-1");
  const approval = approvalOf(await daemon.client.next(approvalWithStatus("pending")));

  await daemon.remove(list.id);
  daemon.client.send({
    type: "approval_decision",
    requestId: "req-decide",
    approvalId: approval.id,
    decision: "approve",
    digest: approval.digest,
  });
  await daemon.client.next(isSaidSaved);

  expect(daemon.notes()).toEqual([]);
});
