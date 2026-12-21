import { describe, expect, it } from "vitest";
import { VoiceSurfaceViewFrameSchema } from "../index.ts";

const view = {
  surfaceId: "tasks",
  revision: "abcd",
  lists: [{ componentId: "table", kind: "table", itemIds: ["a", "b"] }],
};

describe("voice surface_view frame", () => {
  it("accepts the shown Surface with defaults and a dismissed view", () => {
    const parsed = VoiceSurfaceViewFrameSchema.parse({ type: "surface_view", seq: 1, shown: view });
    expect(parsed.shown?.tabs).toEqual([]);
    expect(parsed.shown?.lists[0]?.selectedIds).toEqual([]);
    expect(
      VoiceSurfaceViewFrameSchema.parse({ type: "surface_view", seq: 2, shown: null }).shown,
    ).toBeNull();
  });

  it("rejects field values, drafts and unknown keys so private drafts cannot ride along", () => {
    for (const shown of [
      { ...view, dataModel: { note: "private draft" } },
      { ...view, drafts: { note: "private draft" } },
      { ...view, lists: [{ ...view.lists[0], values: { note: "x" } }] },
    ]) {
      expect(
        VoiceSurfaceViewFrameSchema.safeParse({ type: "surface_view", seq: 1, shown }).success,
      ).toBe(false);
    }
  });
});
