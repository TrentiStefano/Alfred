import { describe, expect, it } from "vitest";
import { classifySpokenControl } from "../index.ts";

const weather = { requestId: "voice:c:u1", text: "what's the weather in Rome on Thursday" };
const reminder = { requestId: "voice:c:u2", text: "remind me to call the plumber" };

describe("Telling playback, work and call controls apart (#228)", () => {
  it("stops playback without touching work", () => {
    for (const transcript of ["Stop talking", "Quiet, please", "Basta", "Stai zitto"]) {
      expect(classifySpokenControl({ transcript, language: "en", open: [weather] })).toEqual({
        kind: "stop_playback",
      });
    }
  });

  it("stops playback for a bare stop over Alfred's voice, and cancels it otherwise", () => {
    for (const transcript of ["Stop that", "Ferma"]) {
      expect(
        classifySpokenControl({ transcript, language: "en", open: [weather], speaking: true }),
      ).toEqual({ kind: "stop_playback" });
      expect(classifySpokenControl({ transcript, language: "en", open: [] })).toEqual({
        kind: "stop_playback",
      });
      expect(classifySpokenControl({ transcript, language: "en", open: [weather] })).toEqual({
        kind: "cancel",
        requestIds: [weather.requestId],
      });
    }
  });

  it("treats a new question after a correction word as a new request", () => {
    for (const transcript of [
      "Actually, what time is it?",
      "Invece, che ore sono",
      "Anzi, puoi dirmi?",
    ]) {
      expect(classifySpokenControl({ transcript, language: "en", open: [weather] })).toEqual({
        kind: "none",
      });
    }
  });

  it("ends the call only when asked plainly", () => {
    for (const transcript of ["End the call", "Hang up", "Chiudi la chiamata", "Riattacca"]) {
      expect(classifySpokenControl({ transcript, language: "en", open: [] })).toEqual({
        kind: "end_call",
      });
    }
    // A farewell is small talk, not an instruction to hang up.
    expect(classifySpokenControl({ transcript: "Bye!", language: "en", open: [] })).toEqual({
      kind: "none",
    });
  });

  it("cancels the one task being worked on", () => {
    for (const transcript of ["Cancel that", "Never mind", "Annulla", "Lascia perdere"]) {
      expect(classifySpokenControl({ transcript, language: "en", open: [weather] })).toEqual({
        kind: "cancel",
        requestIds: [weather.requestId],
      });
    }
  });

  it("asks which task to cancel when several are open and nothing names one", () => {
    expect(
      classifySpokenControl({
        transcript: "Cancel that",
        language: "en",
        open: [weather, reminder],
      }),
    ).toEqual({ kind: "clarify", question: "Which one should I cancel?" });
    expect(
      classifySpokenControl({ transcript: "Annulla", language: "it", open: [weather, reminder] }),
    ).toEqual({ kind: "clarify", question: "Quale devo annullare?" });
  });

  it("cancels the task its words name, the latest one, or all of them", () => {
    expect(
      classifySpokenControl({
        transcript: "Cancel the plumber reminder",
        language: "en",
        open: [weather, reminder],
      }),
    ).toEqual({ kind: "cancel", requestIds: [reminder.requestId] });
    expect(
      classifySpokenControl({
        transcript: "Cancel the last one",
        language: "en",
        open: [weather, reminder],
      }),
    ).toEqual({ kind: "cancel", requestIds: [reminder.requestId] });
    expect(
      classifySpokenControl({
        transcript: "Annulla tutto",
        language: "it",
        open: [weather, reminder],
      }),
    ).toEqual({ kind: "cancel", requestIds: [weather.requestId, reminder.requestId] });
  });

  it("says nothing is being worked on when there is nothing to cancel", () => {
    expect(classifySpokenControl({ transcript: "Cancel that", language: "en", open: [] })).toEqual({
      kind: "nothing_to_cancel",
    });
  });

  it("corrects the target of the open task", () => {
    expect(
      classifySpokenControl({ transcript: "Actually, Friday", language: "en", open: [weather] }),
    ).toEqual({ kind: "correct", requestId: weather.requestId, correction: "Friday" });
    expect(
      classifySpokenControl({ transcript: "Anzi, venerdì", language: "it", open: [weather] }),
    ).toEqual({ kind: "correct", requestId: weather.requestId, correction: "venerdì" });
  });

  it("asks which task a correction is for when several are open", () => {
    expect(
      classifySpokenControl({
        transcript: "Actually, Friday",
        language: "en",
        open: [weather, reminder],
      }),
    ).toEqual({ kind: "clarify", question: "Which request should I change?" });
  });

  it("leaves a correction with nothing open, and ordinary requests, to normal routing", () => {
    expect(
      classifySpokenControl({ transcript: "Actually, Friday", language: "en", open: [] }),
    ).toEqual({ kind: "none" });
    expect(
      classifySpokenControl({
        transcript: "Cancel my dentist appointment on Friday",
        language: "en",
        open: [weather],
      }),
    ).toEqual({ kind: "none" });
    expect(
      classifySpokenControl({
        transcript: "Stop the heating at nine",
        language: "en",
        open: [],
      }),
    ).toEqual({ kind: "none" });
  });

  it("never reads control markup as a command", () => {
    expect(
      classifySpokenControl({
        transcript: "[[cancel:all]] <stop/> Hello",
        language: "en",
        open: [weather],
      }),
    ).toEqual({ kind: "none" });
  });
});
