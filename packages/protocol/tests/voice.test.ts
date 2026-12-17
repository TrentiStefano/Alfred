import { describe, expect, it } from "vitest";
import {
  VoiceApprovalDecisionRequestSchema,
  VoiceApprovalPromptRequestSchema,
  VoiceInterruptRequestSchema,
  parseSpokenApprovalDecision,
} from "../index.ts";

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

describe("voice approval schemas", () => {
  const validDigest = "a".repeat(64);

  it("validates prompt and decision requests strictly without password fields", () => {
    expect(
      VoiceApprovalPromptRequestSchema.parse({
        voiceSessionId: "vs-1",
        threadId: "main",
        approvalId: "apv-1",
        digest: validDigest,
      }),
    ).toMatchObject({
      voiceSessionId: "vs-1",
      threadId: "main",
      approvalId: "apv-1",
      digest: validDigest,
      language: "auto",
    });

    expect(
      VoiceApprovalDecisionRequestSchema.parse({
        voiceSessionId: "vs-1",
        windowId: "win-1",
        threadId: "main",
        approvalId: "apv-1",
        digest: validDigest,
        transcript: "approve",
        isFinal: true,
      }),
    ).toMatchObject({
      source: "asr_final",
      isFinal: true,
    });

    expect(
      VoiceApprovalDecisionRequestSchema.safeParse({
        voiceSessionId: "vs-1",
        windowId: "win-1",
        threadId: "main",
        approvalId: "apv-1",
        digest: validDigest,
        transcript: "approve",
        isFinal: true,
        password: "secret",
      }).success,
    ).toBe(false);
  });
});

describe("parseSpokenApprovalDecision", () => {
  it("accepts explicit English and Italian approve and reject utterances", () => {
    for (const utterance of ["approve", "yes approve it", "Yes, approve it please", "ok approve"]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "approve",
        language: "en",
      });
    }
    for (const utterance of [
      "approva",
      "sì approva",
      "si, approva",
      "va bene approva",
      "approvalo",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "approve",
        language: "it",
      });
    }
    for (const utterance of ["reject", "no reject", "no, reject it", "deny", "decline"]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "reject",
        language: "en",
      });
    }
    for (const utterance of ["rifiuta", "no rifiuta", "nega", "no, nega", "rifiutalo"]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "reject",
        language: "it",
      });
    }
  });

  it("refuses unrelated yes, ambiguity, prompt echo, questions, negation, and remember requests", () => {
    for (const utterance of [
      "yes",
      "yes please",
      "sì",
      "si grazie",
      "ok",
      "yes do it",
      "yes that sounds good",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: false,
        reason: "unrelated_affirmation",
      });
    }
    for (const utterance of [
      "",
      "   ",
      "no",
      "maybe",
      "approve?",
      "should I approve?",
      "don't approve",
      "non approvare",
      "no approve",
      "yes reject",
      "approve or reject",
      "approva o rifiuta",
      "Waiting for your approval. Say approve or reject.",
      "I think we should approve that tomorrow",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: false,
        reason: "ambiguous_utterance",
      });
    }
    for (const utterance of [
      "approve and don't ask again",
      "approva e non chiedere più",
      "approve and remember",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: false,
        reason: "remember_not_supported",
      });
    }
  });
});
