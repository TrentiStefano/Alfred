// Adapter for a cascaded local stack: streaming ASR (NeMo-Speech.cpp realtime WebSocket) ->
// OpenAI-compatible chat model (llama.cpp) -> sentence-by-sentence TTS (NeMo-Speech.cpp HTTP).
// Barge-in is supplied locally: recognized speech during a reply cancels it.

import { WebSocket } from "ws";
import { MIC_RATE, toPcm16 } from "./audio.ts";
import { utf8 } from "./realtime-candidate.ts";
import { now, type Candidate, type Language, type VoiceEvent } from "./session.ts";

export interface CascadeOptions {
  id: string;
  recognitionUrl: string;
  synthesisUrl: string;
  chatUrl: string;
  chatModel: string;
  endpointingMs: number;
  instructions: Record<Language, string>;
  settings: Record<string, string | number | boolean>;
}

type Message = { role: "system" | "user" | "assistant"; content: string };

const SENTENCE_END = /[.!?…](\s|$)/;
const MAX_HISTORY = 12;

/** Removes Markdown emphasis, headings and code marks so they are not read aloud, as Voice mode does. */
function speakable(sentence: string): string {
  return sentence
    .replace(/[*_`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function* chatStream(options: CascadeOptions, messages: Message[], signal: AbortSignal) {
  const response = await fetch(`${options.chatUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      model: options.chatModel,
      messages,
      stream: true,
      max_tokens: 160,
      temperature: 0.7,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (!response.ok || response.body === null) throw new Error(`chat ${String(response.status)}`);
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of response.body) {
    pending += decoder.decode(chunk as Uint8Array, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const json = JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string } }[] };
      // With thinking disabled the model still opens and closes an empty reasoning block.
      const piece = json.choices?.[0]?.delta?.content?.replace(/<\/?think>/g, "");
      if (piece) yield piece;
    }
  }
}

export function cascadeCandidate(options: CascadeOptions): Candidate {
  return {
    id: options.id,
    implementation: "real",
    speechStack: "complete",
    settings: {
      ...options.settings,
      endpointingMs: options.endpointingMs,
      chatModel: options.chatModel,
    },
    async open(language) {
      const ws = new WebSocket(options.recognitionUrl, { maxPayload: 1024 * 1024 });
      const listeners: ((event: VoiceEvent) => void)[] = [];
      const emit = (event: VoiceEvent) => {
        for (const listener of listeners) listener(event);
      };
      const history: Message[] = [];
      let context = "";
      let reply: AbortController | undefined;
      let ready: () => void = () => undefined;
      const updated = new Promise<void>((resolve) => {
        ready = resolve;
      });

      const speak = async (sentence: string, signal: AbortSignal, first: { sent: boolean }) => {
        const response = await fetch(options.synthesisUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal,
          body: JSON.stringify({ input: speakable(sentence), language, response_format: "wav" }),
        });
        if (!response.ok || response.body === null)
          throw new Error(`tts ${String(response.status)}`);
        for await (const chunk of response.body) {
          const bytes = (chunk as Uint8Array).length;
          emit({ kind: "reply-audio", atMs: now(), bytes });
          first.sent = true;
        }
      };

      const respond = async (transcript: string) => {
        const controller = new AbortController();
        reply = controller;
        history.push({ role: "user", content: transcript });
        // Bound live context like Voice mode does: the last six exchanges.
        if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
        const system = `${options.instructions[language]}\n\n${context}`.trim();
        let spoken = "";
        let buffer = "";
        const first = { sent: false };
        try {
          for await (const piece of chatStream(
            options,
            [{ role: "system", content: system }, ...history],
            controller.signal,
          )) {
            buffer += piece;
            emit({ kind: "reply-text", atMs: now(), text: piece });
            const end = buffer.search(SENTENCE_END);
            if (end >= 0) {
              const sentence = buffer.slice(0, end + 1).trim();
              buffer = buffer.slice(end + 1);
              if (sentence) await speak(sentence, controller.signal, first);
              spoken += `${sentence} `;
            }
          }
          if (buffer.trim()) {
            await speak(buffer.trim(), controller.signal, first);
            spoken += buffer;
          }
          history.push({ role: "assistant", content: spoken.trim() });
          emit({ kind: "reply-done", atMs: now(), cancelled: false });
        } catch (error) {
          if (controller.signal.aborted) {
            // Only what was spoken before the barge-in. A reply nobody heard leaves no turn,
            // so the model never sees (and imitates) empty answers.
            if (spoken.trim()) history.push({ role: "assistant", content: spoken.trim() });
            emit({ kind: "reply-done", atMs: now(), cancelled: true });
          } else {
            emit({ kind: "error", atMs: now(), message: String(error) });
          }
        } finally {
          if (reply === controller) reply = undefined;
        }
      };

      ws.on("message", (data, binary) => {
        if (binary) return;
        const event = JSON.parse(utf8(data)) as Record<string, unknown>;
        switch (event.type) {
          case "session.created":
            ws.send(
              JSON.stringify({
                type: "session.update",
                session: { language, sample_rate: MIC_RATE, endpointing_ms: options.endpointingMs },
              }),
            );
            break;
          case "session.updated":
            ready();
            break;
          case "conversation.item.input_audio_transcription.delta":
            // NeMo sends a delta for every audio chunk, empty ones included during silence;
            // only recognized words mean the caller is talking.
            if (typeof event.delta !== "string" || event.delta.trim() === "") break;
            emit({ kind: "user-speech-started", atMs: now() });
            reply?.abort();
            break;
          case "conversation.item.input_audio_transcription.completed": {
            const transcript = typeof event.transcript === "string" ? event.transcript.trim() : "";
            if (!transcript) break;
            emit({ kind: "user-transcript", atMs: now(), text: transcript });
            reply?.abort();
            void respond(transcript);
            break;
          }
          case "error":
            emit({ kind: "error", atMs: now(), message: JSON.stringify(event).slice(0, 200) });
            break;
        }
      });
      ws.on("close", () => {
        emit({ kind: "error", atMs: now(), message: "recognizer closed" });
      });
      await updated;
      return {
        sendFrame(frame) {
          if (ws.readyState === WebSocket.OPEN) ws.send(toPcm16(frame), { binary: true });
        },
        setContext(next) {
          context = next;
          return Promise.resolve();
        },
        onEvent(listener) {
          listeners.push(listener);
        },
        async close() {
          reply?.abort();
          ws.removeAllListeners("close");
          ws.close();
          await new Promise((resolve) => setTimeout(resolve, 200));
        },
      };
    },
  };
}
