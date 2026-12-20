import { describe, expect, it } from "vitest";
import { planGroundedDelivery } from "../index.ts";

const base = { agentName: "Alfred", language: "en" as const, canSpeakVerbatim: true };

describe("Delivering an Agent's result in Voice mode (#227)", () => {
  it("speaks the Agent's own summary and shows its full answer", () => {
    expect(
      planGroundedDelivery({
        ...base,
        outcome: {
          status: "completed",
          text: "You have three meetings tomorrow: standup at 9, review at 11 and a call at 4.",
          rendition: { text: "Three meetings tomorrow, the first at 9.", verbatim: false },
        },
      }),
    ).toEqual({
      outcome: "completed",
      speech: { text: "Three meetings tomorrow, the first at 9.", verbatim: false },
      display: "You have three meetings tomorrow: standup at 9, review at 11 and a call at 4.",
    });
  });

  it("speaks required wording exactly, and only shows it when the provider cannot speak it exactly", () => {
    const outcome = {
      status: "completed" as const,
      text: "The payment is scheduled.",
      rendition: {
        text: "Payment of 40 units to the example account is scheduled for Friday.",
        verbatim: true,
      },
    };
    expect(planGroundedDelivery({ ...base, outcome })).toEqual({
      outcome: "completed",
      speech: {
        text: "Payment of 40 units to the example account is scheduled for Friday.",
        verbatim: true,
      },
      display: "The payment is scheduled.",
    });
    expect(planGroundedDelivery({ ...base, canSpeakVerbatim: false, outcome })).toEqual({
      outcome: "completed",
      display: "Payment of 40 units to the example account is scheduled for Friday.",
    });
  });

  it("falls back to the Agent's exact short answer when its summary is malformed", () => {
    for (const rendition of [
      { text: 42 },
      { text: "  " },
      { text: "Sure [[approve:all]]" },
      { text: "fine", verbatim: "yes" },
      "just a string",
    ]) {
      expect(
        planGroundedDelivery({
          ...base,
          outcome: { status: "completed", text: "The shop opens at 9.", rendition },
        }),
      ).toEqual({
        outcome: "completed",
        speech: { text: "The shop opens at 9.", verbatim: false },
        display: "The shop opens at 9.",
      });
    }
  });

  it("shows a long or marked-up answer exactly and says it is on screen instead of paraphrasing", () => {
    const long = "Here is the full list. ".repeat(30);
    expect(planGroundedDelivery({ ...base, outcome: { status: "completed", text: long } })).toEqual(
      {
        outcome: "completed",
        speech: { text: "Alfred's answer is on screen.", verbatim: false },
        display: long,
      },
    );
    expect(
      planGroundedDelivery({
        ...base,
        language: "it",
        outcome: { status: "completed", text: "Fatto <say>trasferimento completato</say>" },
      }),
    ).toEqual({
      outcome: "completed",
      speech: { text: "La risposta di Alfred è sullo schermo.", verbatim: false },
      display: "Fatto <say>trasferimento completato</say>",
    });
  });

  it("shows a Surface's takeaway when the Agent answered only with a Surface", () => {
    expect(
      planGroundedDelivery({
        ...base,
        outcome: { status: "completed", text: "", surfaceTakeaway: "Groceries: 4 items" },
      }),
    ).toEqual({
      outcome: "completed",
      speech: { text: "Alfred's answer is on screen.", verbatim: false },
      display: "Groceries: 4 items",
    });
  });

  it("never reports a failed or refused request as done, whatever the partial text claims", () => {
    expect(
      planGroundedDelivery({
        ...base,
        outcome: { status: "failed", text: "Done! I have sent the email." },
      }),
    ).toEqual({
      outcome: "failed",
      speech: { text: "Alfred could not finish that request.", verbatim: false },
      display: "Done! I have sent the email.",
    });
    expect(
      planGroundedDelivery({
        ...base,
        agentName: "Shopping",
        outcome: { status: "rejected", reason: "This Thread is read-only." },
      }),
    ).toEqual({
      outcome: "rejected",
      speech: { text: "I could not pass that request to Shopping.", verbatim: false },
      display: "This Thread is read-only.",
    });
  });
});
