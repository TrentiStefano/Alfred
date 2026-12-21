import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  A2uiSurfaceSchema,
  ProfileSessionSchema,
  type A2uiSurface,
  type DeltaEvent,
} from "@alfred/protocol";
import {
  OWNER_ID,
  createStubAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  surfaceRevision,
  type AgentRuntime,
  type SubmitInput,
  type ThreadDeltaEvent,
} from "../index.ts";

const OWNER_PASSWORD = "example-voice-surface-password";
const PRIVATE_DRAFT = "agent-prefilled draft text";

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

function tasksSurface(dueOfSecond = "Monday"): A2uiSurface {
  return A2uiSurfaceSchema.parse({
    surfaceId: "tasks",
    root: "root",
    components: [
      { id: "root", component: "Column", children: ["table", "note"] },
      {
        id: "table",
        component: "Table",
        columns: [
          { key: "title", label: "Title" },
          { key: "due", label: "Due" },
        ],
        rows: [
          { id: "t-1", title: "Pay the invoice", due: "Friday" },
          { id: "t-2", title: "Book the dentist", due: dueOfSecond },
          { id: "t-3", title: "Renew the passport", due: "March" },
        ],
      },
      { id: "note", component: "TextField", path: "draft" },
    ],
    dataModel: { draft: PRIVATE_DRAFT },
  });
}

/** A local realtime voice engine speaking the OpenAI Realtime-compatible protocol. */
async function startFakeRealtime() {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const received: Record<string, unknown>[] = [];
  let socket: WebSocket | undefined;
  server.on("connection", (ws) => {
    socket = ws;
    ws.send(JSON.stringify({ type: "session.created" }));
    ws.on("message", (raw) => {
      const message = JSON.parse(rawText(raw)) as Record<string, unknown>;
      received.push(message);
      if (message.type === "session.update") ws.send(JSON.stringify({ type: "session.updated" }));
    });
  });
  return {
    port: (server.address() as AddressInfo).port,
    received,
    partial(text: string) {
      socket?.send(
        JSON.stringify({ type: "conversation.item.input_audio_transcription.delta", delta: text }),
      );
    },
    final(transcript: string, itemId: string) {
      socket?.send(
        JSON.stringify({
          type: "conversation.item.input_audio_transcription.completed",
          transcript,
          item_id: itemId,
          language: "en",
        }),
      );
    },
    spoken(): string[] {
      return received
        .filter((message) => message.type === "response.create")
        .map(
          (message) =>
            (message.response as { metadata?: { text?: string } } | undefined)?.metadata?.text ??
            "",
        );
    },
    /** The live context the engine holds now: the last update it received. */
    latestContext(): string {
      const updates = received.filter((message) => message.type === "session.update");
      return JSON.stringify(updates.at(-1) ?? {});
    },
    contexts(): string {
      return received
        .filter((message) => message.type === "session.update")
        .map((message) => JSON.stringify(message))
        .join("\n");
    },
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}

/** An Agent runtime whose Thread holds one Surface the test can edit, and which records requests. */
function surfaceRuntime(initial: A2uiSurface) {
  const stub = createStubAgentRuntime();
  let surface = initial;
  const listeners = new Set<(delta: ThreadDeltaEvent) => void>();
  const submits: SubmitInput[] = [];
  let surfaceActions = 0;
  let seq = 0;
  const runtime: AgentRuntime = {
    ...stub,
    async getSnapshot(threadId) {
      const base = await stub.getSnapshot(threadId);
      return {
        ...base,
        messages: [
          {
            id: "surface-message",
            role: "agent",
            text: "Here are your tasks.",
            status: "complete",
            createdAt: "2026-01-01T00:00:00.000Z",
            surface,
          },
          ...base.messages,
        ],
      };
    },
    submit(input) {
      submits.push(input);
      return stub.submit(input);
    },
    submitSurfaceAction(input) {
      surfaceActions += 1;
      return stub.submit({ threadId: input.threadId, requestId: input.requestId, text: "tap" });
    },
    async subscribeThread(threadId, listener) {
      const inner = await stub.subscribeThread(threadId, listener);
      listeners.add(listener);
      return {
        ...inner,
        unsubscribe: () => {
          listeners.delete(listener);
          inner.unsubscribe();
        },
      };
    },
  };
  return {
    runtime,
    submits,
    surfaceActions: () => surfaceActions,
    edit(next: A2uiSurface) {
      surface = next;
      const event: DeltaEvent = {
        kind: "surface_update",
        surface: next,
        updatedAt: "2026-01-01T00:00:01.000Z",
      };
      for (const listener of listeners) listener({ threadId: "main", seq: (seq += 1), event });
    },
  };
}

describe("Spoken references to the visible Surface (#230)", { timeout: 30_000 }, () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function startCall(surfaces: ReturnType<typeof surfaceRuntime>) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-voice-surface-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    });
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = openProfileRuntimes(dir, () => Promise.resolve(surfaces.runtime));
    await profiles.store.bootstrap("owner", OWNER_PASSWORD);
    const daemon = await startDaemonServer({
      profiles,
      voiceProviders: {
        configs: [
          {
            id: "openai-realtime",
            label: "Local Realtime",
            kind: "openai-realtime",
            endpointUrl: `ws://127.0.0.1:${String(engine.port)}/realtime`,
          },
        ],
        defaultProviderId: "openai-realtime",
      },
    });
    cleanups.push(() => daemon.close());
    const owner = ProfileSessionSchema.parse(
      await (
        await fetch(`http://127.0.0.1:${String(daemon.port)}/auth/sign-in`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username: "owner", password: OWNER_PASSWORD }),
        })
      ).json(),
    );
    const voice = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/voice/realtime`);
    cleanups.push(() => {
      voice.terminate();
      return Promise.resolve();
    });
    const frames: Record<string, unknown>[] = [];
    voice.on("message", (data) =>
      frames.push(JSON.parse(rawText(data)) as Record<string, unknown>),
    );
    await once(voice, "open");
    voice.send(
      JSON.stringify({ type: "start", token: owner.token, language: "en", jitterBufferMs: 0 }),
    );
    await expect.poll(() => frames.some((frame) => frame.type === "ready")).toBe(true);
    let seq = 0;
    return {
      engine,
      profiles,
      /** The Profile begins speaking; resolves once the call has heard it. */
      async startSpeaking(text: string) {
        const heard = frames.filter((frame) => frame.type === "transcript_partial").length;
        engine.partial(text);
        await expect
          .poll(() => frames.filter((frame) => frame.type === "transcript_partial").length)
          .toBe(heard + 1);
      },
      ofType: (type: string) => frames.filter((frame) => frame.type === type),
      /** The device reports what it shows. */
      show(
        surface: A2uiSurface | null,
        itemIds: string[] = [],
        extra: Record<string, unknown> = {},
      ) {
        voice.send(
          JSON.stringify({
            type: "surface_view",
            seq: (seq += 1),
            shown:
              surface === null
                ? null
                : {
                    surfaceId: surface.surfaceId,
                    revision: surfaceRevision(surface),
                    lists: [{ componentId: "table", kind: "table", itemIds, ...extra }],
                  },
          }),
        );
      },
    };
  }

  it("brings the visible order into the call's context without private drafts", async () => {
    const surfaces = surfaceRuntime(tasksSurface());
    const call = await startCall(surfaces);
    call.show(tasksSurface(), ["t-3", "t-1", "t-2"], {
      sort: { key: "due", ascending: false },
      selectedIds: ["t-1"],
    });
    await expect.poll(() => call.engine.contexts()).toContain("Renew the passport - March");
    const context = call.engine.contexts();
    expect(context).toContain("sorted by due descending");
    expect(context).toContain('selected: \\"Pay the invoice - Friday\\"');
    expect(context).not.toContain(PRIVATE_DRAFT);
  });

  it("resolves the second one against the order on screen and tells only the Agent which item", async () => {
    const surfaces = surfaceRuntime(tasksSurface());
    const call = await startCall(surfaces);
    call.show(tasksSurface(), ["t-3", "t-1", "t-2"], { sort: { key: "due", ascending: false } });
    await expect.poll(() => call.engine.contexts()).toContain("sorted by due");

    call.engine.partial("Open the sec");
    call.engine.final("Open the second one", "u1");
    await expect.poll(() => surfaces.submits.length).toBe(1);

    const submitted = surfaces.submits[0];
    expect(submitted?.text).toBe("Open the second one");
    expect(submitted?.spoken).toBe(true);
    expect(submitted?.contextNote).toContain('item "t-1"');
    expect(submitted?.contextNote).toContain("Pay the invoice - Friday");
    expect(submitted?.contextNote).not.toContain(PRIVATE_DRAFT);
    await expect
      .poll(() => call.ofType("transcript_final").at(-1))
      .toMatchObject({ route: "agent" });

    // The Thread shows only what the Profile said; the note and the view are not in it.
    const runtime = await call.profiles.runtimeFor(OWNER_ID);
    const thread = JSON.stringify(await runtime.getSnapshot());
    expect(thread).not.toContain('item \\"t-1\\"');
    expect(thread).not.toContain("surface_view");
    // Voice never synthesizes a tap: no Surface action was dispatched.
    expect(surfaces.surfaceActions()).toBe(0);
  });

  it("asks and submits nothing when the order changes after the Profile began speaking", async () => {
    const surfaces = surfaceRuntime(tasksSurface());
    const call = await startCall(surfaces);
    call.show(tasksSurface(), ["t-1", "t-2", "t-3"]);
    await expect.poll(() => call.engine.contexts()).toContain("Pay the invoice");

    await call.startSpeaking("Open the second");
    call.show(tasksSurface(), ["t-3", "t-2", "t-1"], { sort: { key: "due", ascending: false } });
    await expect.poll(() => call.engine.contexts()).toContain("sorted by due");
    call.engine.final("Open the second one", "u1");

    await expect
      .poll(() => call.ofType("clarify").at(0))
      .toMatchObject({ question: expect.stringContaining("order on screen changed") as unknown });
    expect(call.ofType("transcript_final").at(-1)).toMatchObject({ route: "clarify" });
    await expect
      .poll(() => call.engine.spoken())
      .toContain((call.ofType("clarify")[0] as { question: string }).question);
    expect(surfaces.submits).toHaveLength(0);
  });

  it("asks after the Profile switches or dismisses the Surface, or it is edited or removed", async () => {
    const surfaces = surfaceRuntime(tasksSurface());
    const call = await startCall(surfaces);

    // Dismissed before speaking: nothing to point at.
    call.show(null);
    await expect.poll(() => call.engine.contexts()).toContain("no Surface open");
    call.engine.final("Open the second one", "u1");
    await expect.poll(() => call.ofType("clarify")).toHaveLength(1);

    // Dismissed after speaking began.
    call.show(tasksSurface(), ["t-1", "t-2", "t-3"]);
    await expect.poll(() => call.engine.latestContext()).toContain("Pay the invoice");
    await call.startSpeaking("Open the second");
    call.show(null);
    await expect.poll(() => call.engine.latestContext()).toContain("no Surface open");
    call.engine.final("Open the second one", "u2");
    await expect.poll(() => call.ofType("clarify")).toHaveLength(2);
    expect(call.ofType("clarify")[1]).toMatchObject({
      question: expect.stringContaining("closed that view") as unknown,
    });

    // A concurrent edit by the Agent between speech and execution.
    call.show(tasksSurface(), ["t-1", "t-2", "t-3"]);
    await expect.poll(() => call.engine.latestContext()).toContain("Pay the invoice");
    await call.startSpeaking("Open the second");
    surfaces.edit(tasksSurface("Tuesday"));
    // The confirmed edit reaches the live context before any follow-up.
    await expect.poll(() => call.engine.latestContext()).toContain("edited since this device");
    call.engine.final("Open the second one", "u3");
    await expect.poll(() => call.ofType("clarify")).toHaveLength(3);
    expect(surfaces.submits).toHaveLength(0);
  });

  it("keeps normal work for the Agent when the device reports no view or the words point at nothing", async () => {
    const surfaces = surfaceRuntime(tasksSurface());
    const call = await startCall(surfaces);
    // No view reported yet: the words go to the Agent as before, with no note.
    call.engine.final("Open the second one", "u1");
    await expect.poll(() => surfaces.submits.length).toBe(1);
    expect(surfaces.submits[0]?.contextNote).toBeUndefined();

    call.show(tasksSurface(), ["t-1", "t-2", "t-3"]);
    call.engine.final("What is on my calendar tomorrow?", "u2");
    await expect.poll(() => surfaces.submits.length).toBe(2);
    expect(surfaces.submits[1]?.contextNote).toBeUndefined();

    call.engine.final("Summarize those emails from the team", "u3");
    await expect.poll(() => surfaces.submits.length).toBe(3);
    expect(surfaces.submits[2]?.contextNote).toBeUndefined();
  });
});
