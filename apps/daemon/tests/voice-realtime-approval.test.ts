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
  fauxToolCall,
  type Context as AiContext,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import { ProfileSessionSchema, createHelloMessage } from "@alfred/protocol";
import {
  createPiDurableAgentRuntime,
  openProfileRuntimes,
  startDaemonServer,
  type ProfileAccess,
} from "../index.ts";

const OWNER_PASSWORD = "example-realtime-approval-password";

function rawText(data: RawData): string {
  return (
    Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data)
  ).toString("utf8");
}

function toolResultText(context: AiContext, callId: string): string {
  const result = context.messages.find(
    (message) => message.role === "toolResult" && message.toolCallId === callId,
  );
  if (result?.role !== "toolResult") return "";
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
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
    /** The engine heard the Profile finish saying `transcript`. */
    utter(transcript: string, itemId: string) {
      send({
        type: "conversation.item.input_audio_transcription.completed",
        transcript,
        item_id: itemId,
        language: "en",
      });
    },
    /** Exact words the daemon had the engine speak. */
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

/** Each run asks once for `call`, then reports the Tool's result. */
function toolRuns(call: { name: string; arguments: Record<string, unknown> }, runs: number) {
  const steps: FauxResponseStep[] = [];
  for (let run = 1; run <= runs; run += 1) {
    const id = `call-${String(run)}`;
    steps.push(
      fauxAssistantMessage([fauxToolCall(call.name, call.arguments as never, { id })], {
        stopReason: "toolUse",
      }),
      (context: AiContext) => fauxAssistantMessage(`Done: ${toolResultText(context, id)}`),
    );
  }
  return steps;
}

describe("Hands-free Approvals in a realtime call (#229)", { timeout: 30_000 }, () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  function piProfiles(script: FauxResponseStep[]) {
    const dir = mkdtempSync(join(tmpdir(), "alfred-realtime-approval-"));
    cleanups.push(() => {
      rmSync(dir, { recursive: true, force: true });
      return Promise.resolve();
    });
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    faux.setResponses(script);
    const models = createModels();
    models.setProvider(faux.provider);
    return openProfileRuntimes(dir, (sqlitePath, profileId, store, agent) =>
      createPiDurableAgentRuntime({
        sqlitePath,
        models,
        model: { provider: faux.provider.id, modelId: faux.getModel().id },
        agent,
        retry: { enabled: false },
        approvals: { store: store.approvals, notes: store.demoNotes, profileId },
      }),
    );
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
    const windowStates = () => ofType("approval_window").map((frame) => frame.state);

    /** Answers a pending Approval with a tap from another device. */
    const tap = async (approvalId: string, digest: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${String(daemon.port)}/ws`);
      cleanups.push(() => {
        ws.terminate();
        return Promise.resolve();
      });
      await once(ws, "open");
      ws.send(JSON.stringify({ ...createHelloMessage(), sessionToken: owner.token }));
      ws.send(
        JSON.stringify({
          type: "approval_decision",
          requestId: "tap-1",
          approvalId,
          decision: "approve",
          digest,
        }),
      );
    };
    return { frames, ofType, windowStates, voice, tap };
  }

  it("reads the pending call back, approves and remembers it by voice with no tap, and the next matching call runs without asking", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_save_note", arguments: { text: "Buy milk" } }, 2),
    );
    const call = await startCall(profiles, engine);
    // The Owner lets this action be remembered.
    profiles.store.approvals.change(
      { id: "owner", owner: true },
      { kind: "standing_allowed", tool: "alfred_save_note", allowed: true },
    );

    engine.utter("Save a note to buy milk", "u1");
    await expect.poll(() => call.windowStates()).toContain("open");
    const [reading] = call.ofType("approval_window");
    expect(reading).toMatchObject({ state: "reading", toolLabel: "Save a note" });
    // The pending call is read back exactly, with its parameters and the choices.
    const promptText = String(reading?.promptText);
    expect(promptText).toContain("Waiting for your approval.");
    expect(promptText).toContain("text Buy milk");
    expect(promptText).toContain("approve and don't ask again");
    expect(engine.spokenVerbatim()).toContain(promptText);

    engine.utter("Approve and don't ask again", "u2");
    await expect.poll(() => call.ofType("approval_decision").length).toBe(1);
    expect(call.ofType("approval_decision")[0]).toMatchObject({
      accepted: true,
      decision: "approve",
      preference: "remember",
      status: "approved",
    });
    // The words went to the decision alone: the voice model was not asked to answer them.
    expect(call.ofType("transcript_final").at(-1)).toMatchObject({ route: "decision" });
    await expect
      .poll(() =>
        engine.spokenVerbatim().some((said) => said.startsWith("Approved and remembered")),
      )
      .toBe(true);

    // The approved call ran once and its grounded result reached the call.
    await expect.poll(() => call.ofType("work_result").length).toBe(1);
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy milk"]);

    // The remembered rule covers the next matching call: it runs without a decision window.
    engine.utter("Save a note to buy milk", "u3");
    await expect.poll(() => call.ofType("work_result").length).toBe(2);
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy milk", "Buy milk"]);
    expect(call.ofType("approval_window").filter((frame) => frame.state === "open")).toHaveLength(
      1,
    );
  });

  it("keeps an unclear answer pending, stops listening once another device taps, and never decides twice", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_save_note", arguments: { text: "Buy milk" } }, 1),
    );
    const call = await startCall(profiles, engine);

    engine.utter("Save a note to buy milk", "u1");
    await expect.poll(() => call.windowStates()).toContain("open");

    // "Sure" is not a decision: Alfred asks again and the Approval stays pending.
    engine.utter("Sure", "u2");
    await expect.poll(() => call.ofType("approval_decision").length).toBe(1);
    expect(call.ofType("approval_decision")[0]).toMatchObject({ accepted: false, clarify: true });
    expect(call.windowStates().at(-1)).toBe("open");

    // "Stop talking" stops playback, not the decision.
    engine.utter("Stop talking", "u3");
    await expect.poll(() => call.ofType("interrupted").length).toBeGreaterThan(0);
    expect(call.windowStates().at(-1)).toBe("open");

    // Another device taps Approve: the window closes, the call runs once.
    const open = call.ofType("approval_window").find((frame) => frame.state === "open");
    await call.tap(String(open?.approvalId), String(open?.digest));
    await expect.poll(() => call.windowStates().at(-1)).toBe("closed");
    expect(call.ofType("approval_window").at(-1)).toMatchObject({ reason: "decided_elsewhere" });

    // A late spoken "reject" no longer decides anything.
    engine.utter("Reject", "u4");
    await expect.poll(() => call.ofType("transcript_final").at(-1)?.route).not.toBe("decision");
    await expect.poll(() => call.ofType("work_result").length).toBeGreaterThan(0);
    expect(call.ofType("approval_decision")).toHaveLength(1);
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy milk"]);
  });

  it("never opens a window for a destructive call: capture stops for the password and nothing is decided by voice", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_delete_note", arguments: { text: "Old note" } }, 1),
    );
    const call = await startCall(profiles, engine);

    engine.utter("Delete the old note", "u1");
    await expect
      .poll(() => call.ofType("safety_stop").map((frame) => frame.reason))
      .toContain("password_required");
    await expect.poll(() => call.windowStates()).toContain("unavailable");
    expect(
      call.ofType("approval_window").find((frame) => frame.state === "unavailable"),
    ).toMatchObject({ status: "password_required" });
    expect(call.windowStates()).not.toContain("open");
  });

  it("closes the window when the Profile mutes, and a muted microphone decides nothing", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_save_note", arguments: { text: "Buy milk" } }, 1),
    );
    const call = await startCall(profiles, engine);

    engine.utter("Save a note to buy milk", "u1");
    await expect.poll(() => call.windowStates()).toContain("open");
    call.voice.send(JSON.stringify({ type: "mute", muted: true }));
    await expect.poll(() => call.windowStates().at(-1)).toBe("closed");
    expect(call.ofType("approval_window").at(-1)).toMatchObject({ reason: "muted" });
    expect(call.ofType("approval_decision")).toHaveLength(0);
    expect(profiles.store.demoNotes.list("owner")).toEqual([]);
  });

  it("offers the one-time choice when remembering is not allowed, and approves once without a second window", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_save_note", arguments: { text: "Buy milk" } }, 1),
    );
    const call = await startCall(profiles, engine);

    engine.utter("Save a note to buy milk", "u1");
    await expect.poll(() => call.windowStates()).toContain("open");
    engine.utter("Approve it and don't ask me again for this action", "u2");
    await expect.poll(() => call.ofType("approval_decision").length).toBe(1);
    expect(call.ofType("approval_decision")[0]).toMatchObject({
      accepted: false,
      reason: "remember_forbidden",
      clarify: true,
    });
    expect(call.windowStates().at(-1)).toBe("open");

    engine.utter("Approve", "u3");
    await expect.poll(() => call.ofType("approval_decision").length).toBe(2);
    expect(call.ofType("approval_decision")[1]).toMatchObject({
      accepted: true,
      decision: "approve",
    });
    await expect.poll(() => call.ofType("work_result").length).toBe(1);
    expect(profiles.store.demoNotes.list("owner")).toEqual(["Buy milk"]);
    expect(call.ofType("approval_window").filter((frame) => frame.state === "open")).toHaveLength(
      1,
    );
  });

  it("cancels the pending Approval with the work when the Profile says cancel that", async () => {
    const engine = await startFakeRealtime();
    cleanups.push(() => engine.close());
    const profiles = piProfiles(
      toolRuns({ name: "alfred_save_note", arguments: { text: "Buy milk" } }, 1),
    );
    const call = await startCall(profiles, engine);

    engine.utter("Save a note to buy milk", "u1");
    await expect.poll(() => call.windowStates()).toContain("open");
    const open = call.ofType("approval_window").find((frame) => frame.state === "open");
    engine.utter("Cancel that", "u2");
    await expect.poll(() => call.windowStates().at(-1)).toBe("closed");
    expect(call.ofType("approval_window").at(-1)).toMatchObject({ reason: "cancelled" });
    expect(call.ofType("transcript_final").at(-1)).toMatchObject({ route: "control" });
    await expect
      .poll(() => profiles.store.approvals.waiting("owner").map((approval) => approval.id))
      .not.toContain(open?.approvalId);
    expect(call.ofType("approval_decision")).toHaveLength(0);
    expect(profiles.store.demoNotes.list("owner")).toEqual([]);
  });
});
