import { describe, expect, it } from "vitest";
import {
  A2uiSurfaceSchema,
  ClientMessageSchema,
  DeltaMessageSchema,
  PROTOCOL_VERSION,
  SurfaceUpdateSchema,
  ThreadMessageSchema,
  createSurfaceActionMessage,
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

  it("validates interactive input components, SurfaceUpdateSchema, surface_action, and surface_update delta", () => {
    const formSurface = A2uiSurfaceSchema.parse({
      surfaceId: "surf-form",
      root: "col",
      dataModel: {
        query: "",
        urgent: false,
        notify: true,
        category: "work",
        priority: 3,
        dueDate: "2026-12-20",
        dueTime: "09:30",
      },
      components: [
        {
          id: "col",
          component: "Column",
          children: ["tf", "cb", "sw", "sel", "sl", "dp", "tp"],
        },
        {
          id: "tf",
          component: "TextField",
          path: "query",
          label: "Search",
          placeholder: "Type...",
        },
        { id: "cb", component: "Checkbox", path: "urgent", label: "Urgent" },
        { id: "sw", component: "Switch", path: "notify", label: "Notify me" },
        {
          id: "sel",
          component: "Select",
          path: "category",
          label: "Category",
          options: [
            { value: "work", label: "Work" },
            { value: "home", label: "Home" },
          ],
        },
        {
          id: "sl",
          component: "Slider",
          path: "priority",
          label: "Priority",
          min: 1,
          max: 5,
          step: 1,
        },
        { id: "dp", component: "DatePicker", path: "dueDate", label: "Date" },
        { id: "tp", component: "TimePicker", path: "dueTime", label: "Time" },
      ],
    });
    expect(formSurface.components).toHaveLength(8);

    const update = SurfaceUpdateSchema.parse({
      surfaceId: "surf-form",
      dataModel: { priority: 5 },
    });
    expect(update.surfaceId).toBe("surf-form");

    const action = createSurfaceActionMessage({
      threadId: "main",
      requestId: "req-act-1",
      surfaceId: "surf-form",
      actionName: "filter",
      dataModel: { query: "milk", urgent: true },
    });
    expect(ClientMessageSchema.parse(action).type).toBe("surface_action");

    const deltaUpdate = DeltaMessageSchema.parse({
      type: "delta",
      protocolVersion: PROTOCOL_VERSION,
      threadId: "main",
      seq: 2,
      event: {
        kind: "surface_update",
        surface: formSurface,
        updatedAt: "2026-12-16T12:05:00.000Z",
      },
    });
    expect(deltaUpdate.event.kind).toBe("surface_update");
  });
});
