import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { DEFAULT_MAIN_THREAD_ID, ProfileSessionSchema } from "@alfred/protocol";
import {
  OWNER_ID,
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type ProfileAccess,
} from "../index.ts";

const OWNER_PASSWORD = "example-concurrent-voice-password";

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

function userTexts(context: AiContext): string {
  return context.messages
    .filter((message) => message.role === "user")
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    )
    .join("\n");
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
      if (message.type === "response.create") {
        const response = message.response as { metadata?: { text?: string } } | undefined;
        ws.send(
          JSON.stringify({
            type: "response.audio_transcript.delta",
            delta: response?.metadata?.text ?? "",
          }),
        );
        ws.send(JSON.stringify({ type: "response.done" }));
      }
    });
  });
  const send = (event: Record<string, unknown>) => socket?.send(JSON.stringify(event));
  return {
    port: (server.address() as AddressInfo).port,
    received,
    /** The engine heard the Profile finish saying `transcript`. */
    utter(transcript: string, itemId: string) {
      send({
        type: "conversation.item.input_audio_transcription.completed",
        transcript,
        item_id: itemId,
        language: "en",
      });
    },
    /** The Profile started talking; the transcript is not final yet. */
    startTalking(partial: string) {
      send({ type: "conversation.item.input_audio_transcription.delta", delta: partial });
    },
    /** The voice model starts its own reply to small talk, and later finishes it. */
    startReply(text: string, itemId: string) {
      send({ type: "response.audio_transcript.delta", delta: text, item_id: itemId });
      send({
        type: "response.audio.delta",
        delta: Buffer.alloc(320, 1).toString("base64"),
        item_id: itemId,
      });
    },
    finishReply(text: string, itemId: string) {
      send({ type: "response.done", transcript: text, item_id: itemId });
    },
    spokenVerbatim(): string[] {
      return received
        .filter((message) => message.type === "response.create")
        .map(
          (message) =>
            (message.response as { metadata?: { text?: string } } | undefined)?.metadata?.text ??
            "",
        );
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

type FakeRealtime = Awaited<ReturnType<typeof startFakeRealtime>>;

/** Held answers of every test, let go after it so the runtime can close. */
const heldReleases: (() => void)[][] = [];

/** Agent answers that take as long as the test says: each finishes on `release`, or aborts. */
function heldAnswers() {
  const releases: (() => void)[] = [];
  heldReleases.push(releases);
  return {
    /** A model step that answers `text` once released; stopping the run aborts it. */
    answer(text: string, onCall?: (context: AiContext) => void): FauxResponseStep {
      return (context: AiContext, options) => {
        onCall?.(context);
        return new Promise((resolve, reject) => {
          const release = () => {
            resolve(fauxAssistantMessage(text));
          };
          releases.push(release);
          options?.signal?.addEventListener("abort", () => {
            const at = releases.indexOf(release);
            if (at >= 0) releases.splice(at, 1);
            reject(new Error("The run was stopped."));
          });
        });
      };
    },
    /** Lets the oldest held answer finish. */
    release() {
      releases.shift()?.();
    },
    pending: () => releases.length,
  };
}

describe("Concurrent spoken work and delivery at a pause (#228)", { timeout: 30_000 }, () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const releases of heldReleases.splice(0)) {
      for (const release of releases.splice(0)) release();
    }
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  function newDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "alfred-voice-concurrent-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    });
    return dir;
  }

  async function startCall(profiles: ProfileAccess, engine: FakeRealtime) {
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
    const ofType = (type: string) => frames.filter((frame) => frame.type === type);
    const statuses = (requestId: string) =>
      ofType("work_status")
        .filter((frame) => frame.requestId === requestId)
        .map((frame) => frame.status);
    const results = () => ofType("work_result");
    const requestOf = (said: string) =>
      ofType("transcript_final").find((frame) => frame.text === said)?.requestId as string;
    /** The request id the daemon gave the Profile's words, once their transcript frame arrived. */
    const requestFor = async (said: string) => {
      await expect.poll(() => requestOf(said)).toBeDefined();
      return requestOf(said);
    };
    return { frames, ofType, statuses, results, requestFor, voice };
  }

  function piProfiles(dir: string, script: FauxResponseStep[]) {
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(script);
    const models = createModels();
    models.setProvider(faux.provider);
    const profiles = openProfileRuntimes(dir, (sqlitePath, _profileId, _store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        agent,
        retry: { enabled: false },
      }),
    );
    return { faux, profiles };
  }

  it("queues a second request behind the first, holds results while anyone talks, delivers each once at a pause and keeps work after the call ends", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const lookups = heldAnswers();
    const agentSaw: string[] = [];
    const { profiles } = piProfiles(newDir(), [
      lookups.answer("Thursday will be sunny, 21 degrees."),
      lookups.answer("Saturday looks sunny too.", (context) => {
        agentSaw.push(userTexts(context));
      }),
    ]);
    const call = await startCall(profiles, engine);

    engine.utter("What's the weather on Thursday?", "u1");
    await expect.poll(() => lookups.pending()).toBe(1);
    const first = await call.requestFor("What's the weather on Thursday?");
    await expect.poll(() => call.statuses(first)).toContain("running");

    // A second question while the first is worked on waits in the Thread's queue; it stops nothing.
    engine.utter("And on Saturday?", "u2");
    const second = await call.requestFor("And on Saturday?");
    await expect.poll(() => call.statuses(second)).toContain("queued");
    expect(call.statuses(first)).not.toContain("cancelled");

    // The first finishes while the Profile is talking: it is tracked, not said over them.
    engine.startTalking("Thank");
    lookups.release();
    await expect.poll(() => call.statuses(first)).toContain("completed");

    // Small talk: the voice model answers. The result still waits while that reply plays.
    engine.utter("Thank you", "u3");
    engine.startReply("You're welcome!", "reply-u3");
    await expect.poll(() => call.ofType("response_delta").length).toBe(1);

    // The reply ended: a natural pause. The result is shown and said, once, only after it.
    engine.finishReply("You're welcome!", "reply-u3");
    await expect.poll(() => call.results().length).toBe(1);
    const resultAt = call.frames.findIndex((frame) => frame.type === "work_result");
    expect(resultAt).toBeGreaterThan(
      call.frames.findIndex((frame) => frame.type === "response_done"),
    );
    expect(call.results()[0]).toMatchObject({
      requestId: first,
      outcome: "completed",
      display: "Thursday will be sunny, 21 degrees.",
    });
    await expect
      .poll(() => engine.spokenVerbatim())
      .toContain("Thursday will be sunny, 21 degrees.");

    // The queued request runs next, as the Thread's queue rules say.
    await expect.poll(() => lookups.pending()).toBe(1);
    await expect.poll(() => call.statuses(second)).toContain("running");
    expect(agentSaw[0]).toContain("And on Saturday?");

    // The Profile ends the call by voice before the second finishes.
    engine.utter("End the call", "u4");
    await expect.poll(() => call.ofType("call_ended").length).toBe(1);
    await expect.poll(() => call.voice.readyState).toBe(WebSocket.CLOSED);

    // Its admitted work still finishes and stays in the Thread; nothing was said twice.
    lookups.release();
    const runtime = await profiles.runtimeFor(OWNER_ID);
    await expect
      .poll(async () =>
        (await runtime.getSnapshot(DEFAULT_MAIN_THREAD_ID)).messages.map((message) => message.text),
      )
      .toContain("Saturday looks sunny too.");
    expect(call.results()).toHaveLength(1);
    expect(
      engine.spokenVerbatim().filter((text) => text === "Thursday will be sunny, 21 degrees."),
    ).toHaveLength(1);
  });

  it("replaces a pending request with its correction, stopping the old work and never saying its result", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const lookups = heldAnswers();
    const agentSaw: string[] = [];
    const { profiles } = piProfiles(newDir(), [
      lookups.answer("Thursday will be sunny, 21 degrees."),
      (context: AiContext) => {
        agentSaw.push(userTexts(context));
        return fauxAssistantMessage("Friday will be sunny, 21 degrees.");
      },
    ]);
    const call = await startCall(profiles, engine);

    engine.utter("What's the weather on Thursday?", "u1");
    await expect.poll(() => lookups.pending()).toBe(1);
    const first = await call.requestFor("What's the weather on Thursday?");

    engine.utter("Actually, Friday", "u2");
    await call.requestFor("Actually, Friday");
    expect(call.ofType("transcript_final").at(-1)).toMatchObject({
      route: "control",
      control: "correct",
    });
    await expect.poll(() => call.statuses(first)).toContain("superseded");
    expect(
      call.ofType("work_status").find((frame) => frame.requestId === first && frame.cancellation),
    ).toMatchObject({ cancellation: "stopped" });

    // The correction goes to the Agent as a new request that says what it corrects.
    await expect
      .poll(() =>
        call
          .ofType("work_status")
          .some((frame) => frame.status === "submitted" && frame.requestId !== first),
      )
      .toBe(true);
    const corrected = call
      .ofType("work_status")
      .find((frame) => frame.status === "submitted" && frame.requestId !== first)?.requestId;
    await expect.poll(() => call.results().length).toBe(1);
    expect(call.results()[0]).toMatchObject({
      requestId: corrected,
      display: "Friday will be sunny, 21 degrees.",
    });
    expect(agentSaw[0]).toContain(
      'Correction to my earlier request "What\'s the weather on Thursday?": Friday',
    );

    // The stopped answer was aborted, never finished, and nothing about it is said.
    expect(lookups.pending()).toBe(0);
    expect(call.results()).toHaveLength(1);
    expect(JSON.stringify(call.results())).not.toContain("Thursday will");
  });

  it("stops playback on request without cancelling the work, and asks which task to cancel when two are open", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const lookups = heldAnswers();
    const { profiles } = piProfiles(newDir(), [
      lookups.answer("Thursday will be sunny."),
      fauxAssistantMessage("Reminder noted."),
    ]);
    const call = await startCall(profiles, engine);

    engine.utter("What's the weather on Thursday?", "u1");
    await expect.poll(() => lookups.pending()).toBe(1);
    engine.utter("Remind me to water the plants", "u2");
    const first = await call.requestFor("What's the weather on Thursday?");
    const second = await call.requestFor("Remind me to water the plants");
    await expect.poll(() => call.statuses(second)).toContain("queued");

    engine.utter("Cancel that", "u3");
    await expect
      .poll(() => call.ofType("clarify").at(-1))
      .toMatchObject({ question: "Which one should I cancel?" });
    expect(call.statuses(first)).not.toContain("cancelled");
    expect(call.statuses(second)).not.toContain("cancelled");

    engine.utter("Cancel the plants reminder", "u4");
    await expect.poll(() => call.statuses(second)).toContain("cancelled");
    expect(
      call.ofType("work_status").find((frame) => frame.requestId === second && frame.cancellation),
    ).toMatchObject({ cancellation: "withdrawn" });
    await expect.poll(() => engine.spokenVerbatim()).toContain("Cancelled.");

    // "Stop talking" only stops playback: the first request keeps running and its result is
    // said after the Profile's next turn, not straight away.
    engine.utter("Stop talking", "u5");
    await expect.poll(() => call.ofType("interrupted").length).toBeGreaterThan(0);
    lookups.release();
    await expect.poll(() => call.statuses(first)).toContain("completed");
    engine.utter("Thank you", "u6");
    engine.finishReply("", "reply-u6");
    await expect.poll(() => call.results().length).toBe(1);
    // Said only after the Profile's next turn, not while they asked for quiet.
    expect(call.frames.findIndex((frame) => frame.type === "work_result")).toBeGreaterThan(
      call.frames.findIndex(
        (frame) => frame.type === "transcript_final" && frame.text === "Thank you",
      ),
    );
    expect(call.results()[0]).toMatchObject({
      requestId: first,
      display: "Thursday will be sunny.",
    });

    // The cancelled request never ran.
    const runtime = await profiles.runtimeFor(OWNER_ID);
    const thread = await runtime.getSnapshot(DEFAULT_MAIN_THREAD_ID);
    expect(thread.messages.map((message) => message.text)).not.toContain("Reminder noted.");
  });
});
