import { describe, expect, it } from "vitest";
import {
  VoiceApprovalDecisionRequestSchema,
  VoiceApprovalPromptRequestSchema,
  VoiceInterruptRequestSchema,
  VoiceRuleCommandRequestSchema,
  parseSpokenApprovalDecision,
  parseSpokenRuleCommand,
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
      "approve it and don't ask me again for this action",
      "yes approve and remember",
      "approve and always allow this action",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "approve",
        preference: "remember",
        language: "en",
      });
    }
    for (const utterance of [
      "approva e non chiedere più",
      "approvalo e non chiedermelo più",
      "approva e ricorda",
      "sì, approva e ricorda questa azione",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "approve",
        preference: "remember",
        language: "it",
      });
    }
    for (const utterance of ["approve once", "yes approve it once"]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: true,
        decision: "approve",
        language: "en",
      });
    }
    for (const utterance of [
      "reject and don't ask again",
      "rifiuta e ricorda",
      "approve and don't ask again for all tools",
      "approve and remember for everything",
      "approva e non chiedere più per tutti gli agenti",
      "approve and remember also for triggers",
    ]) {
      expect(parseSpokenApprovalDecision(utterance)).toEqual({
        ok: false,
        reason: "remember_scope_unclear",
      });
    }
  });
});

describe("parseSpokenRuleCommand", () => {
  it("validates rule command requests strictly", () => {
    expect(
      VoiceRuleCommandRequestSchema.parse({
        voiceSessionId: "vs-1",
        transcript: "what is allowed?",
        isFinal: true,
      }),
    ).toMatchObject({ source: "asr_final", language: "auto" });
  });

  it("parses English and Italian inspection, revoke, default, and always-ask commands", () => {
    expect(parseSpokenRuleCommand("What is allowed?")).toEqual({ kind: "list", language: "en" });
    expect(parseSpokenRuleCommand("Cosa è permesso?")).toEqual({ kind: "list", language: "it" });
    expect(parseSpokenRuleCommand("Revoke the rule for Save a note on stamps")).toEqual({
      kind: "revoke",
      query: "Save a note on stamps".toLowerCase(),
      language: "en",
    });
    expect(parseSpokenRuleCommand("Restore default for Save a note")).toEqual({
      kind: "use_default",
      query: "save a note",
      language: "en",
    });
    expect(parseSpokenRuleCommand("Chiedi sempre per Save a note")).toEqual({
      kind: "always_ask",
      query: "save a note",
      language: "it",
    });
    expect(parseSpokenRuleCommand("Revoke alice's rule for Save a note")).toEqual({
      kind: "revoke",
      query: "save a note",
      targetProfile: "alice",
      language: "en",
    });
  });

  it("ignores ordinary agent requests so they still go to the Thread", () => {
    for (const phrase of [
      "Delete the note about stamps",
      "Remove milk from my shopping list",
      "Save a note to buy stamps",
      "Cancella la nota sui francobolli",
    ]) {
      expect(parseSpokenRuleCommand(phrase)).toBeNull();
    }
  });
});
