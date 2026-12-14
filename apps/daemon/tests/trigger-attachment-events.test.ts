import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
} from "@earendil-works/pi-ai";
import {
  ProfileSessionSchema,
  TRIGGER_LIMIT_PER_PROFILE,
  TriggerRunsListSchema,
  TriggerSchema,
} from "@alfred/protocol";
import {
  OWNER_ID,
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type DaemonServer,
} from "../index.ts";

const OWNER_PASSWORD = "example-attachment-events-owner-password";
/** The first bytes of a JPEG are all the store looks at to know it is a photo. */
const PHOTO = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);

/** A one-page PDF with a text layer, so the store accepts it. */
function pdfWith(line: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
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

async function until<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  return await vi.waitFor(
    async () => {
      const value = await read();
      if (value === undefined) throw new Error("condition not reached yet");
      return value;
    },
    { timeout: 5000, interval: 20 },
  );
}

function inputText(context: AiContext): string {
  return context.messages
    .map((message) =>
      message.role === "user"
        ? typeof message.content === "string"
          ? message.content
          : message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
        : "",
    )
    .join("\n");
}

describe("New Attachment Triggers and Trigger limits", () => {
  const dirs: string[] = [];
  let server: DaemonServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function startDaemon(replies = 0) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-attachment-events-"));
    dirs.push(dir);
    const asked: string[] = [];
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(
      Array.from({ length: replies }, () => (context: AiContext) => {
        asked.push(inputText(context));
        return fauxAssistantMessage("Filed it.");
      }),
    );
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        agent,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        retry: { enabled: false },
        approvals: { store: store.approvals, profileId },
      }),
    );
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    server = await startDaemonServer({ host: "127.0.0.1", port: 0, profiles });
    const origin = `http://127.0.0.1:${String(server.port)}`;
    const token = ProfileSessionSchema.parse(
      await (
        await fetch(`${origin}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    ).token;

    async function call(method: string, path: string, body?: unknown) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, json: await response.json() };
    }
    async function upload(bytes: Buffer, name: string, mediaType: string, threadId = "main") {
      const response = await fetch(
        `${origin}/auth/attachments?name=${encodeURIComponent(name)}&threadId=${encodeURIComponent(threadId)}`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": mediaType },
          body: bytes,
        },
      );
      expect(response.status).toBe(201);
    }
    async function runs(triggerId: string) {
      const { json } = await call("GET", `/auth/triggers/${triggerId}/runs`);
      return TriggerRunsListSchema.parse(json).runs;
    }
    return {
      asked,
      call,
      upload,
      runs,
      profiles,
      async create(body: Record<string, unknown>) {
        const { status, json } = await call("POST", "/auth/triggers", {
          name: "File my bills",
          agentId: "main",
          instructions: "File the attachment to Paperless.",
          ...body,
        });
        expect(status).toBe(201);
        return TriggerSchema.parse(json);
      },
      /** Wait until the Trigger has `count` finished runs. */
      async finished(triggerId: string, count: number) {
        return await until(async () => {
          const done = (await runs(triggerId)).filter((run) => run.status !== "running");
          return done.length >= count ? done : undefined;
        });
      },
    };
  }

  it("fires on new photos, PDFs or any Attachment as the filter says, never from a Trigger run", async () => {
    const daemon = await startDaemon(6);
    const photos = await daemon.create({
      alfredEvent: { key: "new_attachment", filter: "photos" },
    });
    const pdfs = await daemon.create({ alfredEvent: { key: "new_attachment", filter: "pdfs" } });
    const any = await daemon.create({ alfredEvent: { key: "new_attachment", filter: "any" } });
    expect(photos.alfredEvent?.label).toBe("New Attachment (photos)");
    expect(photos.schedule).toBeUndefined();
    expect(photos.nextRunAt).toBeNull();

    await daemon.upload(PHOTO, "gas-bill.jpg", "image/jpeg");
    const [photoRun] = await daemon.finished(photos.id, 1);
    await daemon.finished(any.id, 1);
    expect(photoRun?.reason).toBe("event");
    expect(photoRun?.event?.name).toBe("New Attachment (photos)");
    expect(photoRun?.event?.items).toHaveLength(1);
    expect(photoRun?.event?.items[0]?.title).toBe("gas-bill.jpg");
    // The Attachment reaches the Agent as untrusted data.
    const photoPrompt = daemon.asked.find((text) => text.includes("gas-bill.jpg")) ?? "";
    expect(photoPrompt).toContain("untrusted");
    expect(await daemon.runs(pdfs.id)).toHaveLength(0);

    await daemon.upload(pdfWith("Water bill"), "water-bill.pdf", "application/pdf");
    await daemon.finished(pdfs.id, 1);
    await daemon.finished(any.id, 2);
    expect(await daemon.runs(photos.id)).toHaveLength(1);

    // An Agent's Attachment, and one added in a Trigger's own Thread, fire nothing.
    const attachments = daemon.profiles.attachments;
    if (attachments === undefined) throw new Error("no attachment store");
    await daemon.upload(PHOTO, "from-a-trigger-thread.jpg", "image/jpeg", photos.threadId);
    await attachments.add(OWNER_ID, {
      name: "made-by-an-agent.jpg",
      mediaType: "image/jpeg",
      bytes: PHOTO,
      source: "agent",
      agentId: "main",
      threadId: photos.threadId,
    });
    await daemon.upload(PHOTO, "last.jpg", "image/jpeg");
    await daemon.finished(photos.id, 2);
    await daemon.finished(any.id, 3);
    expect(await daemon.runs(photos.id)).toHaveLength(2);
    expect(await daemon.runs(any.id)).toHaveLength(3);
  });

  it("requires exactly one source", async () => {
    const daemon = await startDaemon();
    const both = await daemon.call("POST", "/auth/triggers", {
      name: "Two sources",
      agentId: "main",
      instructions: "Do it.",
      schedule: { kind: "daily", time: "07:30" },
      alfredEvent: { key: "new_attachment", filter: "any" },
    });
    expect(both.status).toBe(400);
  });

  it("refuses a 51st Trigger with a plain message, and a deleted one frees a place", async () => {
    const daemon = await startDaemon();
    const body = {
      name: "Daily",
      agentId: "main",
      instructions: "Say hello.",
      schedule: { kind: "daily", time: "07:30" },
    };
    let firstId = "";
    for (let count = 0; count < TRIGGER_LIMIT_PER_PROFILE; count += 1) {
      const created = await daemon.call("POST", "/auth/triggers", body);
      expect(created.status).toBe(201);
      if (count === 0) firstId = TriggerSchema.parse(created.json).id;
    }
    const refused = await daemon.call("POST", "/auth/triggers", body);
    expect(refused.status).toBe(409);
    expect(refused.json).toEqual({
      error: "trigger_limit",
      message: "You can have at most 50 Triggers. Delete one before adding another.",
    });
    expect((await daemon.call("DELETE", `/auth/triggers/${firstId}`)).status).toBe(200);
    expect((await daemon.call("POST", "/auth/triggers", body)).status).toBe(201);
  });
});
