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
      { id: "col", component: "Column", children: ["row", "div", "md"] },
      { id: "row", component: "Row", children: ["badge", "vdiv", "btn"] },
      { id: "badge", component: "Badge", text: "3 items", tone: "accent" },
      { id: "vdiv", component: "Divider", axis: "vertical" },
      {
        id: "btn",
        component: "Button",
        label: "Details",
        primary: true,
        action: { name: "show_details" },
      },
      { id: "div", component: "Divider" },
      { id: "md", component: "Markdown", text: "**Ready** to review." },
    ],
  };

  it("validates A2uiSurfaceSchema with core v1.0 components", () => {
    const parsed = A2uiSurfaceSchema.parse(sampleSurface);
    expect(parsed.surfaceId).toBe("surf-1");
    expect(parsed.components).toHaveLength(8);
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

  it("validates rich catalog components (Tabs, Accordion, Grid, Table, Chart, Stat, ProgressBar, CodeBlock) and child references", () => {
    const richSurface = A2uiSurfaceSchema.parse({
      surfaceId: "surf-rich",
      root: "tabs",
      dataModel: {
        revenue: "$42k",
        progress: 72,
      },
      components: [
        {
          id: "tabs",
          component: "Tabs",
          initialIndex: 0,
          tabs: [
            { label: "Overview", child: "overview-grid" },
            { label: "Data", child: "data-col" },
          ],
        },
        {
          id: "overview-grid",
          component: "Grid",
          columns: 2,
          gap: 12,
          children: ["stat-rev", "prog-goal", "chart-bar", "chart-donut"],
        },
        {
          id: "stat-rev",
          component: "Stat",
          label: "Monthly Revenue",
          value: { path: "revenue" },
          delta: "+14%",
          tone: "success",
        },
        {
          id: "prog-goal",
          component: "ProgressBar",
          label: "Quarterly Target",
          value: { path: "progress" },
          max: 100,
          showPercentage: true,
        },
        {
          id: "chart-bar",
          component: "Chart",
          chartType: "bar",
          title: "Weekly Spend",
          series: [
            { label: "Mon", value: 120 },
            { label: "Tue", value: 90 },
          ],
        },
        {
          id: "chart-donut",
          component: "Chart",
          chartType: "donut",
          title: "Categories",
          series: [
            { label: "Ops", value: 60 },
            { label: "R&D", value: 40 },
          ],
        },
        {
          id: "data-col",
          component: "Column",
          children: ["tbl", "acc", "code"],
        },
        {
          id: "tbl",
          component: "Table",
          filterable: true,
          columns: [
            { key: "name", label: "Item", sortable: true },
            { key: "cost", label: "Cost", sortable: true },
          ],
          rows: [
            { name: "Hosting", cost: 40 },
            { name: "Storage", cost: 15 },
          ],
        },
        {
          id: "acc",
          component: "Accordion",
          items: [
            {
              title: "Methodology",
              child: "acc-txt",
              initiallyExpanded: true,
            },
          ],
        },
        { id: "acc-txt", component: "Text", text: "Computed daily." },
        {
          id: "code",
          component: "CodeBlock",
          language: "sql",
          code: "SELECT sum(cost) FROM expenses;",
        },
      ],
    });
    expect(richSurface.components).toHaveLength(11);

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-bad-tabs",
        root: "tabs",
        components: [
          {
            id: "tabs",
            component: "Tabs",
            tabs: [{ label: "One", child: "missing-child" }],
          },
        ],
      }),
    ).toThrow(/missing child/i);

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-bad-acc",
        root: "acc",
        components: [
          {
            id: "acc",
            component: "Accordion",
            items: [{ title: "One", child: "missing-child" }],
          },
        ],
      }),
    ).toThrow(/missing child/i);

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-bad-grid",
        root: "grid",
        components: [
          {
            id: "grid",
            component: "Grid",
            children: ["missing-child"],
          },
        ],
      }),
    ).toThrow(/missing child/i);
  });

  it("requires declared tool and summary for write actions and forbids destructive actions", () => {
    const validWrite = A2uiSurfaceSchema.parse({
      surfaceId: "surf-write",
      root: "btn",
      components: [
        {
          id: "btn",
          component: "Button",
          label: "Save note",
          primary: true,
          action: {
            name: "save_draft",
            kind: "write",
            tool: "save_note",
            summary: "Save draft text as a note",
            target: "Notes",
          },
        },
      ],
    });
    expect(validWrite.surfaceId).toBe("surf-write");

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-write-missing-tool",
        root: "btn",
        components: [
          {
            id: "btn",
            component: "Button",
            label: "Save",
            action: { name: "save", kind: "write", summary: "Save note" },
          },
        ],
      }),
    ).toThrow(/tool/i);

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-write-missing-summary",
        root: "btn",
        components: [
          {
            id: "btn",
            component: "Button",
            label: "Save",
            action: { name: "save", kind: "write", tool: "save_note" },
          },
        ],
      }),
    ).toThrow(/summary/i);

    expect(() =>
      A2uiSurfaceSchema.parse({
        surfaceId: "surf-bad-risk",
        root: "btn",
        components: [
          {
            id: "btn",
            component: "Button",
            label: "Delete",
            action: { name: "del", kind: "destructive" },
          },
        ],
      }),
    ).toThrow();
  });
});
