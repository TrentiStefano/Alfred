import { describe, expect, it } from "vitest";
import type { NormalizedVoiceEvent } from "@alfred/protocol";
import { createReplyGate } from "../index.ts";

const delta = (text: string): NormalizedVoiceEvent => ({ type: "response_delta", text });
const audio: NormalizedVoiceEvent = {
  type: "audio_out",
  pcm16Base64: "AAAA",
  sampleRateHz: 16_000,
};
const done = (text: string): NormalizedVoiceEvent => ({
  type: "response_done",
  text,
  completed: true,
});
const cancelled: NormalizedVoiceEvent = { type: "response_done", text: "", completed: false };
const providerInterrupted: NormalizedVoiceEvent = { type: "interrupted" };
const bargeIn: NormalizedVoiceEvent = { type: "interrupted", reason: "barge_in" };

function gate() {
  let cancels = 0;
  const replyGate = createReplyGate({
    cancel: () => {
      cancels += 1;
    },
  });
  return { replyGate, cancels: () => cancels };
}

describe("Withholding the voice model's reply to routed turns (#227)", () => {
  it("passes small talk through and cancels a reply to a routed turn once it starts", () => {
    const { replyGate, cancels } = gate();
    expect(replyGate.routed("conversation")).toEqual([]);
    expect(replyGate.admit(delta("Hi!"))).toBe("pass");
    expect(replyGate.admit(done("Hi!"))).toBe("pass");

    expect(replyGate.routed("agent")).toEqual([]);
    expect(cancels()).toBe(0);
    expect(replyGate.admit(delta("You won"))).toBe("drop");
    expect(replyGate.admit(audio)).toBe("drop");
    expect(cancels()).toBe(1);
    expect(replyGate.admit(providerInterrupted)).toBe("drop");
    expect(replyGate.admit(cancelled)).toBe("drop");
    // The cancellation's own late "interrupted" is not the Profile's.
    expect(replyGate.admit(providerInterrupted)).toBe("drop");
    expect(replyGate.admit(delta("Next small talk"))).toBe("pass");
  });

  it("holds a reply that starts before the transcript is final, then replays or drops it", () => {
    const { replyGate, cancels } = gate();
    replyGate.speechHeard();
    expect(replyGate.admit(delta("Hello "))).toBe("hold");
    expect(replyGate.admit(done("Hello there"))).toBe("hold");
    expect(replyGate.routed("conversation")).toEqual([delta("Hello "), done("Hello there")]);

    replyGate.speechHeard();
    expect(replyGate.admit(delta("Your balance is"))).toBe("hold");
    expect(replyGate.routed("agent")).toEqual([]);
    expect(cancels()).toBe(1);
    expect(replyGate.admit(delta(" huge"))).toBe("drop");
    expect(replyGate.admit(cancelled)).toBe("drop");
    expect(replyGate.admit(delta("Fine"))).toBe("pass");
  });

  it("keeps withholding a cancelled reply when the next turn is small talk, and never swallows a barge-in", () => {
    const { replyGate } = gate();
    replyGate.routed("agent");
    expect(replyGate.admit(delta("Invented"))).toBe("drop");
    replyGate.routed("conversation");
    expect(replyGate.admit(delta(" answer"))).toBe("drop");
    expect(replyGate.admit(bargeIn)).toBe("pass");
    expect(replyGate.admit(cancelled)).toBe("drop");
    expect(replyGate.admit(delta("Hello again"))).toBe("pass");
  });

  it("drops a reply that already finished before it could be cancelled", () => {
    const { replyGate, cancels } = gate();
    replyGate.routed("clarify");
    expect(replyGate.admit(done("Sure, done."))).toBe("drop");
    expect(cancels()).toBe(0);
    expect(replyGate.admit(delta("Next"))).toBe("pass");
  });
});
