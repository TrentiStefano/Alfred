import { describe, expect, it } from "vitest";
import {
  A2uiSurfaceSchema,
  DeltaMessageSchema,
  PROTOCOL_VERSION,
  ThreadMessageSchema,
} from "../index.ts";

describe("A2UI Surface protocol schemas", () => {
  const sampleSurface = {
    surfaceId: "surf-1",
    catalogId: "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json",
    root: "root-card",
    dataModel: { title: "Summary", count: 3 },
    components: [
      { id: "root-card", component: "Card", title: "Overview", child: "col" },
      { id: "col", component: "Column", children: ["row", "md"] },
      { id: "row", component: "Row", children: ["badge", "btn"] },
      { id: "badge", component: "Badge", text: "3 items", tone: "accent" },
      {
        id: "btn",
        component: "Button",
        label: "Details",
        primary: true,
        action: { name: "show_details" },
      },
      { id: "md", component: "Markdown", text: "**Ready** to review." },
    ],
  };

  it("validates A2uiSurfaceSchema with core v1.0 components", () => {
    const parsed = A2uiSurfaceSchema.parse(sampleSurface);
    expect(parsed.surfaceId).toBe("surf-1");
    expect(parsed.components).toHaveLength(6);
  });

  it("validates ThreadMessageSchema and DeltaMessageSchema carrying a surface", () => {
    const msg = ThreadMessageSchema.parse({
      id: "msg-1",
      role: "agent",
      text: "",
      status: "complete",
      surface: sampleSurface,
      createdAt: "2026-12-16T12:00:00.000Z",
    });
    expect(msg.surface?.surfaceId).toBe("surf-1");

    const delta = DeltaMessageSchema.parse({
      type: "delta",
      protocolVersion: PROTOCOL_VERSION,
      threadId: "main",
      seq: 1,
      event: {
        kind: "surface",
        messageId: "msg-1",
        surface: sampleSurface,
        createdAt: "2026-12-16T12:00:00.000Z",
      },
    });
    expect(delta.event.kind).toBe("surface");
  });
});
