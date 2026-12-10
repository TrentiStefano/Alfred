import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
  type UserMessage,
} from "@earendil-works/pi-ai";
import {
  AttachmentSchema,
  ProfileSessionSchema,
  createHelloMessage,
  createSubmitMessage,
  parseDaemonMessage,
  type DaemonMessage,
  type ThreadSnapshot,
} from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const PASSWORD = "example-attachments-owner-password";
/** The first bytes of a JPEG are all the store looks at to know it is a photo. */
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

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

function threadOf(message: DaemonMessage): ThreadSnapshot {
  if (message.type !== "snapshot") throw new Error(`expected a snapshot, got ${message.type}`);
  return message.thread;
}

const isSnapshot = (m: DaemonMessage) => m.type === "snapshot";
const isFinish = (m: DaemonMessage) =>
  m.type === "delta" && m.event.kind === "turn_finish" && m.event.messageId.startsWith("entry-");

const dirs: string[] = [];
const clients: Client[] = [];
let server: DaemonServer | undefined;

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await server?.close();
  server = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function startDaemon(options: { seesImages?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "alfred-attachments-"));
  dirs.push(dir);
  const main = fauxProvider({
    api: "faux-main",
    provider: "faux-main",
    models: [{ id: "main", input: options.seesImages === false ? ["text"] : ["text", "image"] }],
    tokensPerSecond: 10_000,
  });
  const seen: UserMessage[] = [];
  const answer = (context: AiContext) => {
    const last = context.messages.at(-1);
    if (last?.role === "user") seen.push(last);
    return fauxAssistantMessage("I see it.");
  };
  main.setResponses([answer, answer, answer]);
  const models = createModels();
  models.setProvider(main.provider);
  const mainAgentPath = join(dir, "test-main-agent.md");
  writeFileSync(
    mainAgentPath,
    "---\nname: Alfred\ndescription: The Main Agent.\nmodel: faux-main/main\n---\n\nYou are the Main Agent.\n",
  );
  const profiles = openProfileRuntimes(
    dir,
    (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        retry: { enabled: false },
        approvals: { store: store.approvals, profileId },
      }),
    { mainAgentPath: () => mainAgentPath },
  );
  await profiles.store.bootstrap("owner", PASSWORD);
  server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  const port = server.port;
  const signIn = async (username: string, password: string) =>
    ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        })
      ).json(),
    ).token;
  const ownerToken = await signIn("owner", PASSWORD);

  return {
    seen,
    ownerToken,
    upload(bytes: Buffer, name: string, token = ownerToken, mediaType = "image/jpeg") {
      return fetch(`${origin}/auth/attachments?name=${encodeURIComponent(name)}&threadId=main`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": mediaType },
        body: bytes,
      });
    },
    fetchBytes(id: string, token = ownerToken) {
      return fetch(`${origin}/auth/attachments/${id}`, {
        headers: { authorization: `Bearer ${token}` },
      });
    },
    remove(id: string, token = ownerToken) {
      return fetch(`${origin}/auth/attachments/${id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${token}` },
      });
    },
    preflight() {
      return fetch(`${origin}/auth/attachments/att_example123`, { method: "OPTIONS" });
    },
    list(token = ownerToken) {
      return fetch(`${origin}/auth/attachments`, {
        headers: { authorization: `Bearer ${token}` },
      });
    },
    async device(token = ownerToken) {
      const client = await connect(port, token);
      clients.push(client);
      await client.next(isSnapshot);
      return client;
    },
    async addMember(username = "example-member") {
      await profiles.store.create(ownerToken, username, "a-temporary-member-password");
      const temporary = await signIn(username, "a-temporary-member-password");
      return ProfileSessionSchema.parse(
        await (
          await fetch(`${origin}/auth/password`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${temporary}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ password: "example-member-password" }),
          })
        ).json(),
      ).token;
    },
  };
}

it("sends a photo to the Agent's model and shows it in the Thread on every device", async () => {
  const daemon = await startDaemon();
  const uploaded = await daemon.upload(PHOTO, "folder/receipt.jpg");
  expect(uploaded.status).toBe(201);
  const photo = AttachmentSchema.parse(await uploaded.json());
  expect(photo).toMatchObject({
    name: "receipt.jpg",
    kind: "photo",
    mediaType: "image/jpeg",
    size: PHOTO.length,
    source: "person",
    threadId: "main",
  });

  const device = await daemon.device();
  device.send(
    createSubmitMessage({
      threadId: "main",
      requestId: "req-1",
      text: "What does it say?",
      attachments: [photo.id],
    }),
  );
  await device.next(isFinish);

  expect(daemon.seen[0]?.content).toEqual([
    { type: "text", text: "What does it say?" },
    { type: "image", data: PHOTO.toString("base64"), mimeType: "image/jpeg" },
  ]);

  const other = await connect(server?.port ?? 0, daemon.ownerToken);
  clients.push(other);
  const owner = threadOf(await other.next(isSnapshot)).messages.find((m) => m.role === "owner");
  expect(owner).toMatchObject({
    text: "What does it say?",
    attachments: [
      { id: photo.id, name: "receipt.jpg", kind: "photo", mediaType: "image/jpeg", size: 68 },
    ],
  });

  const bytes = await daemon.fetchBytes(photo.id);
  expect(bytes.headers.get("content-type")).toBe("image/jpeg");
  expect(Buffer.from(await bytes.arrayBuffer())).toEqual(PHOTO);
});

it("sends photos without any text", async () => {
  const daemon = await startDaemon();
  const first = AttachmentSchema.parse(await (await daemon.upload(PHOTO, "a.jpg")).json());
  const second = AttachmentSchema.parse(await (await daemon.upload(PHOTO, "b.jpg")).json());
  const device = await daemon.device();
  device.send(
    createSubmitMessage({
      threadId: "main",
      requestId: "req-1",
      text: "",
      attachments: [first.id, second.id],
    }),
  );
  await device.next(isFinish);
  expect(daemon.seen[0]?.content).toEqual([
    { type: "image", data: PHOTO.toString("base64"), mimeType: "image/jpeg" },
    { type: "image", data: PHOTO.toString("base64"), mimeType: "image/jpeg" },
  ]);
});

it("refuses photos when the Agent's model can't see images, and sends nothing", async () => {
  const daemon = await startDaemon({ seesImages: false });
  const photo = AttachmentSchema.parse(await (await daemon.upload(PHOTO, "a.jpg")).json());
  const device = await daemon.device();
  device.send(
    createSubmitMessage({
      threadId: "main",
      requestId: "req-1",
      text: "Look",
      attachments: [photo.id],
    }),
  );
  const refused = await device.next((m) => m.type === "error");
  expect(refused).toMatchObject({
    code: "attachment_refused",
    message: "This Agent's model can't see images",
    requestId: "req-1",
  });
  expect(daemon.seen).toEqual([]);
});

it("refuses files it can't read and Attachments of another Profile", async () => {
  const daemon = await startDaemon();
  const refused = await daemon.upload(
    Buffer.from("PK\u0003\u0004 archive"),
    "a.zip",
    undefined,
    "application/zip",
  );
  expect(refused.status).toBe(415);
  expect(await refused.json()).toEqual({
    error: "unsupported_type",
    message: "Alfred can't read this kind of file yet.",
  });

  const member = await daemon.addMember();
  const theirs = AttachmentSchema.parse(
    await (await daemon.upload(PHOTO, "theirs.jpg", member)).json(),
  );
  expect((await daemon.fetchBytes(theirs.id)).status).toBe(404);
  expect((await daemon.list()).ok).toBe(true);
  expect(await (await daemon.list()).json()).toEqual({ attachments: [] });

  const device = await daemon.device();
  device.send(
    createSubmitMessage({
      threadId: "main",
      requestId: "req-1",
      text: "Hi",
      attachments: [theirs.id],
    }),
  );
  expect(await device.next((m) => m.type === "error")).toMatchObject({
    code: "attachment_refused",
    message: "An attachment is no longer available.",
  });
  expect((await daemon.fetchBytes(theirs.id, member)).status).toBe(200);
  expect((await daemon.fetchBytes(theirs.id, "")).status).toBe(401);
});

it("removes an Attachment: bytes gone, list drops it, old messages show it removed", async () => {
  const daemon = await startDaemon();
  const photo = AttachmentSchema.parse(await (await daemon.upload(PHOTO, "a.jpg")).json());
  const device = await daemon.device();
  device.send(
    createSubmitMessage({
      threadId: "main",
      requestId: "req-1",
      text: "Look",
      attachments: [photo.id],
    }),
  );
  await device.next(isFinish);

  expect((await daemon.remove(photo.id)).status).toBe(204);
  expect((await daemon.fetchBytes(photo.id)).status).toBe(404);
  expect(await (await daemon.list()).json()).toEqual({ attachments: [] });
  expect((await daemon.remove(photo.id)).status).toBe(404);

  const reconnected = await connect(server?.port ?? 0, daemon.ownerToken);
  clients.push(reconnected);
  const owner = threadOf(await reconnected.next(isSnapshot)).messages.find(
    (m) => m.role === "owner",
  );
  expect(owner?.attachments).toEqual([
    {
      id: photo.id,
      name: "a.jpg",
      kind: "photo",
      mediaType: "image/jpeg",
      size: 68,
      removed: true,
    },
  ]);
});

it("lets a Profile remove only its own Attachments", async () => {
  const daemon = await startDaemon();
  const member = await daemon.addMember();
  const theirs = AttachmentSchema.parse(
    await (await daemon.upload(PHOTO, "theirs.jpg", member)).json(),
  );
  expect((await daemon.remove(theirs.id)).status).toBe(404);
  expect((await daemon.remove(theirs.id, "")).status).toBe(401);
  expect((await daemon.fetchBytes(theirs.id, member)).status).toBe(200);
  expect((await daemon.remove(theirs.id, member)).status).toBe(204);
});

it("allows DELETE in cross-origin preflights", async () => {
  const daemon = await startDaemon();
  const response = await daemon.preflight();
  expect(response.headers.get("access-control-allow-methods")).toContain("DELETE");
});

/** A one-page PDF whose text layer holds `lines`; with none, the page is blank like a scan. */
function pdfWith(lines: readonly string[]): Buffer {
  const text = lines.map((line, i) => `BT /F1 12 Tf 72 ${String(720 - i * 20)} Td (${line}) Tj ET`);
  const stream = text.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${String(i + 1)} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

const FILE_TYPES: [name: string, mediaType: string, content: Buffer][] = [
  ["notes.txt", "text/plain", Buffer.from("Buy oat milk and bread.")],
  ["plan.md", "text/markdown", Buffer.from("# Plan\n\n- one\n- two\n")],
  ["plan.markdown", "text/markdown", Buffer.from("# Plan\n")],
  ["sheet.csv", "text/csv", Buffer.from("item,qty\nmilk,2\n")],
  ["data.json", "application/json", Buffer.from('{"items":["milk"]}')],
  ["paper.pdf", "application/pdf", pdfWith(["The quarterly summary reads well."])],
];

async function submitAndSee(
  daemon: Awaited<ReturnType<typeof startDaemon>>,
  ids: string[],
  text = "Read this",
) {
  const device = await daemon.device();
  device.send(
    createSubmitMessage({ threadId: "main", requestId: "req-1", text, attachments: ids }),
  );
  await device.next(isFinish);
  return daemon.seen[0]?.content;
}

function textOf(block: string | { type: string; text?: string } | undefined): string {
  return typeof block === "object" && block.type === "text" ? (block.text ?? "") : "";
}

it.each(FILE_TYPES)(
  "gives the Agent %s as a labelled text block and shows a chip in the Thread",
  async (name, mediaType, content) => {
    const daemon = await startDaemon();
    const uploaded = await daemon.upload(content, name, undefined, "application/octet-stream");
    expect(uploaded.status).toBe(201);
    const file = AttachmentSchema.parse(await uploaded.json());
    expect(file).toMatchObject({ name, kind: "file", mediaType, size: content.length });

    const blocks = await submitAndSee(daemon, [file.id]);
    expect(blocks).toHaveLength(2);
    expect(blocks?.[0]).toEqual({ type: "text", text: "Read this" });
    const text = textOf(blocks?.[1]);
    expect(text.startsWith(`[Attachment ${file.id}: ${name}]\n`)).toBe(true);
    expect(text).not.toContain("was cut at");
    if (mediaType === "application/pdf") {
      expect(text).toContain("The quarterly summary reads well.");
    } else {
      expect(text).toContain(content.toString("utf8"));
    }

    const bytes = await daemon.fetchBytes(file.id);
    expect(bytes.headers.get("content-type")).toBe(mediaType);
    expect(Buffer.from(await bytes.arrayBuffer())).toEqual(content);
  },
);

it("tells the Agent when a long file's text was cut", async () => {
  const daemon = await startDaemon();
  const long = Buffer.from("a".repeat(100_000) + "TAIL-NEVER-SEEN");
  const file = AttachmentSchema.parse(await (await daemon.upload(long, "long.txt")).json());
  const blocks = await submitAndSee(daemon, [file.id]);
  const text = textOf(blocks?.[1]);
  expect(text).toContain("a".repeat(100_000));
  expect(text).not.toContain("TAIL-NEVER-SEEN");
  expect(text.trimEnd().endsWith("[The text was cut at 100,000 characters.]")).toBe(true);
});

it("refuses files it can't read, by content", async () => {
  const daemon = await startDaemon();
  const cannot = { error: "unsupported_type", message: "Alfred can't read this kind of file yet." };
  for (const [name, bytes] of [
    ["archive.zip", Buffer.from("PK\u0003\u0004 archive")],
    ["notes.rtf", Buffer.from("{\\rtf1 hello}")],
    ["fake.txt", Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x81])],
    ["broken.json", Buffer.from('{"a":')],
    ["fake.pdf", Buffer.from("not really a pdf")],
    ["noext", Buffer.from("plain words")],
  ] as const) {
    const refused = await daemon.upload(bytes, name, undefined, "text/plain");
    expect(refused.status, name).toBe(415);
    expect(await refused.json(), name).toEqual(cannot);
  }
  expect(await (await daemon.list()).json()).toEqual({ attachments: [] });
});

it("refuses a PDF with no text layer, and a file over 10 MB", async () => {
  const daemon = await startDaemon();
  const scanned = await daemon.upload(pdfWith([]), "scan.pdf", undefined, "application/pdf");
  expect(scanned.status).toBe(415);
  expect(await scanned.json()).toEqual({
    error: "no_text",
    message: "This PDF has no text Alfred can read. Scanned PDFs aren't supported yet.",
  });

  const big = await daemon.upload(Buffer.alloc(10 * 1024 * 1024 + 1, 97), "big.txt");
  expect(big.status).toBe(413);
  expect(await big.json()).toMatchObject({ error: "too_large" });
  const ok = await daemon.upload(Buffer.alloc(10 * 1024 * 1024, 97), "exactly.txt");
  expect(ok.status).toBe(201);
});

it("sends a photo and a file together", async () => {
  const daemon = await startDaemon();
  const photo = AttachmentSchema.parse(await (await daemon.upload(PHOTO, "a.jpg")).json());
  const file = AttachmentSchema.parse(
    await (await daemon.upload(Buffer.from("hello"), "hello.txt")).json(),
  );
  const blocks = await submitAndSee(daemon, [file.id, photo.id], "");
  expect(blocks).toEqual([
    { type: "text", text: `[Attachment ${file.id}: hello.txt]\nhello` },
    { type: "image", data: PHOTO.toString("base64"), mimeType: "image/jpeg" },
  ]);
});
