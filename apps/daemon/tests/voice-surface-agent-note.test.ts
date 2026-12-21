import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  type Context as AiContext,
} from "@earendil-works/pi-ai";
import { DEFAULT_MAIN_THREAD_ID } from "@alfred/protocol";
import { OWNER_ID, createPiDurableAgentRuntime, openProfileRuntimes } from "../index.ts";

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

describe("A spoken reference's note reaches the Agent only (#230)", { timeout: 20_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("gives the Agent the resolved item ids while the Thread shows only the spoken words", async () => {
    const dir = mkdtempSync(join(tmpdir(), "alfred-voice-surface-note-"));
    dirs.push(dir);
    const faux = fauxProvider({ tokensPerSecond: 10_000 });
    const seen: string[] = [];
    faux.setResponses([
      (context: AiContext) => {
        seen.push(userTexts(context));
        return fauxAssistantMessage("Opened it.");
      },
    ]);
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
    const runtime = await profiles.runtimeFor(OWNER_ID);
    await runtime.submit({
      threadId: DEFAULT_MAIN_THREAD_ID,
      requestId: "voice:note-1",
      text: "Open the second one",
      spoken: true,
      contextNote:
        '[The Profile pointed at the position they named. item "t-2" ("Book the dentist")]',
    });
    await expect.poll(() => seen.length, { timeout: 10_000 }).toBe(1);
    expect(seen[0]).toContain('item "t-2"');
    expect(seen[0]).toContain("Open the second one");
    expect(seen[0]).toContain("voice_summary");

    const thread = await runtime.getSnapshot(DEFAULT_MAIN_THREAD_ID);
    expect(
      thread.messages.filter((message) => message.role === "owner").map((message) => message.text),
    ).toEqual(["Open the second one"]);
    expect(JSON.stringify(thread.messages)).not.toContain('item "t-2"');
    await profiles.close();
  });
});
