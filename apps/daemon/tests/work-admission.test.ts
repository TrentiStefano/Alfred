import { describe, expect, it } from "vitest";
import { createWorkAdmission } from "../index.ts";

describe("host update work admission", () => {
  it("closes admission before waiting for active submissions to settle", async () => {
    const admission = createWorkAdmission();
    const leave = admission.enter();
    expect(leave).toBeTypeOf("function");

    let drained = false;
    const waiting = admission.drain().then(() => {
      drained = true;
    });
    expect(admission.accepting).toBe(false);
    expect(admission.enter()).toBeUndefined();
    expect(drained).toBe(false);

    leave?.();
    await waiting;
    expect(drained).toBe(true);
    expect(admission.active).toBe(0);

    admission.reopen();
    expect(admission.enter()).toBeTypeOf("function");
  });
});
