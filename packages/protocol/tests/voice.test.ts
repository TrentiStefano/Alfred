import { describe, expect, it } from "vitest";
import { VoiceInterruptRequestSchema } from "../index.ts";

describe("POST /voice/interrupt request", () => {
  it("accepts the last finished sentence, or -1 when none finished", () => {
    expect(VoiceInterruptRequestSchema.parse({ requestId: "turn-1", afterSentence: 2 })).toEqual({
      requestId: "turn-1",
      afterSentence: 2,
    });
    expect(VoiceInterruptRequestSchema.parse({ requestId: "turn-1", afterSentence: -1 })).toEqual({
      requestId: "turn-1",
      afterSentence: -1,
    });
  });

  it("rejects a blank request id, a fractional index and extra keys", () => {
    for (const body of [
      { requestId: "", afterSentence: 0 },
      { requestId: "turn-1", afterSentence: 0.5 },
      { requestId: "turn-1", afterSentence: -2 },
      { requestId: "turn-1", afterSentence: 0, extra: true },
    ]) {
      expect(VoiceInterruptRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});
