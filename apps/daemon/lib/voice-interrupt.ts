import type { IncomingMessage, ServerResponse } from "node:http";
import { VoiceInterruptRequestSchema } from "@alfred/protocol";
import type { ProfileAccess } from "./profiles.ts";
import { bearerToken, readJson } from "./profile-http.ts";
import { sentenceEnds, speakableSentences } from "./speakable-text.ts";
import { replyText } from "./voice-reply.ts";

/**
 * POST /voice/interrupt records that the Profile interrupted the spoken reply to `requestId` after
 * sentence `afterSentence` (-1 when none finished). The Thread keeps the marker, so every device
 * shows it, and the Agent is told with the Profile's next turn. Answers 204, also when it was
 * already recorded.
 */
export function createVoiceInterrupt(profiles: ProfileAccess) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("access-control-allow-origin", "*");
    const status = (code: number) => res.writeHead(code).end();
    const account = profiles.store.authenticate(bearerToken(req));
    if (account === undefined || account.temporary !== 0) {
      status(401);
      return;
    }
    const request = VoiceInterruptRequestSchema.safeParse(await readJson(req, 2048));
    if (!request.success) {
      status(400);
      return;
    }
    const { requestId, afterSentence } = request.data;
    const runtime = await profiles.runtimeFor(account.id);
    if (runtime.recordInterruption === undefined) {
      status(501);
      return;
    }
    const thread = await runtime.getSnapshot();
    const reply = replyText(thread, requestId);
    if (reply === "missing") {
      status(404);
      return;
    }
    if (reply === "superseded") {
      status(409);
      return;
    }
    const sentences = speakableSentences(reply.text, reply.done);
    const sentence = afterSentence < 0 ? undefined : sentences[afterSentence];
    if (afterSentence >= 0 && sentence === undefined) {
      status(400);
      return;
    }
    const offset =
      afterSentence < 0 ? 0 : (sentenceEnds(reply.text, sentences)[afterSentence] ?? 0);
    await runtime.recordInterruption({
      threadId: thread.id,
      interruption: { requestId, afterSentence, offset },
      ...(sentence === undefined ? {} : { sentence: sentence.text.slice(0, 300) }),
    });
    status(204);
  };
}
