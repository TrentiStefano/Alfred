import { z } from "zod";

export const A2UI_BASIC_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json" as const;

export const SurfaceTextBindingSchema = z.union([
  z.string(),
  z.strictObject({ path: z.string().min(1) }),
]);
export type SurfaceTextBinding = z.infer<typeof SurfaceTextBindingSchema>;

export const SurfaceToneSchema = z.enum(["neutral", "accent", "success", "warning", "danger"]);

export const SurfaceActionSchema = z
  .strictObject({
    name: z.string().min(1),
    kind: z.enum(["read", "write"]).exactOptional(),
    tool: z.string().min(1).exactOptional(),
    summary: z.string().min(1).exactOptional(),
    target: z.string().min(1).exactOptional(),
  })
  .superRefine((action, ctx) => {
    if (action.kind === "write") {
      if (action.tool === undefined) {
        ctx.addIssue({
          code: "custom",
          message: 'Action with kind "write" must declare a tool name.',
          path: ["tool"],
        });
      }
      if (action.summary === undefined) {
        ctx.addIssue({
          code: "custom",
          message: 'Action with kind "write" must declare a visible summary.',
          path: ["summary"],
        });
      }
    }
  });
export type SurfaceAction = z.infer<typeof SurfaceActionSchema>;

export const SurfaceColumnSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Column"),
  children: z.array(z.string().min(1)),
  gap: z.number().nonnegative().exactOptional(),
});

export const SurfaceRowSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Row"),
  children: z.array(z.string().min(1)),
  gap: z.number().nonnegative().exactOptional(),
});

export const SurfaceCardSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Card"),
  child: z.string().min(1),
  title: z.string().exactOptional(),
});

export const SurfaceDividerSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Divider"),
  axis: z.enum(["horizontal", "vertical"]).exactOptional(),
});

export const SurfaceTextSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Text"),
  text: SurfaceTextBindingSchema,
  variant: z.enum(["headline", "title", "body", "caption"]).exactOptional(),
});

export const SurfaceMarkdownSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Markdown"),
  text: SurfaceTextBindingSchema,
});

export const SurfaceBadgeSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Badge"),
  text: SurfaceTextBindingSchema,
  tone: SurfaceToneSchema.exactOptional(),
});

export const SurfaceButtonSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Button"),
  label: SurfaceTextBindingSchema,
  action: SurfaceActionSchema,
  primary: z.boolean().exactOptional(),
});

export const SurfaceTextFieldSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("TextField"),
  path: z.string().min(1),
  label: z.string().exactOptional(),
  placeholder: z.string().exactOptional(),
  multiline: z.boolean().exactOptional(),
});

export const SurfaceCheckboxSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Checkbox"),
  path: z.string().min(1),
  label: z.string(),
});

export const SurfaceSwitchSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Switch"),
  path: z.string().min(1),
  label: z.string(),
});

export const SurfaceSelectOptionSchema = z.strictObject({
  value: z.string(),
  label: z.string(),
});

export const SurfaceSelectSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Select"),
  path: z.string().min(1),
  label: z.string().exactOptional(),
  options: z.array(SurfaceSelectOptionSchema).min(1),
});

export const SurfaceSliderSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Slider"),
  path: z.string().min(1),
  label: z.string().exactOptional(),
  min: z.number(),
  max: z.number(),
  step: z.number().positive().exactOptional(),
});

export const SurfaceDatePickerSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("DatePicker"),
  path: z.string().min(1),
  label: z.string().exactOptional(),
});

export const SurfaceTimePickerSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("TimePicker"),
  path: z.string().min(1),
  label: z.string().exactOptional(),
});

export const SurfaceTabItemSchema = z.strictObject({
  label: z.string().min(1),
  child: z.string().min(1),
});

export const SurfaceTabsSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Tabs"),
  tabs: z.array(SurfaceTabItemSchema).min(1),
  initialIndex: z.number().int().nonnegative().exactOptional(),
});

export const SurfaceAccordionItemSchema = z.strictObject({
  title: z.string().min(1),
  child: z.string().min(1),
  initiallyExpanded: z.boolean().exactOptional(),
});

export const SurfaceAccordionSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Accordion"),
  items: z.array(SurfaceAccordionItemSchema).min(1),
});

export const SurfaceGridSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Grid"),
  children: z.array(z.string().min(1)),
  columns: z.number().int().min(1).max(4).exactOptional(),
  minChildWidth: z.number().positive().exactOptional(),
  gap: z.number().nonnegative().exactOptional(),
});

export const SurfaceTableColumnSchema = z.strictObject({
  key: z.string().min(1),
  label: z.string().min(1),
  sortable: z.boolean().exactOptional(),
});

export const SurfaceTableSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Table"),
  columns: z.array(SurfaceTableColumnSchema).min(1),
  rows: z.array(z.record(z.string(), z.json())).default([]),
  rowsPath: z.string().min(1).exactOptional(),
  filterable: z.boolean().exactOptional(),
  filterPlaceholder: z.string().exactOptional(),
  emptyText: z.string().exactOptional(),
});

export const SurfaceChartPointSchema = z.strictObject({
  label: z.string().min(1),
  value: z.number(),
});

export const SurfaceChartSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Chart"),
  chartType: z.enum(["bar", "line", "pie", "donut"]),
  title: z.string().exactOptional(),
  valueSuffix: z.string().exactOptional(),
  series: z.array(SurfaceChartPointSchema).min(1),
});

export const SurfaceStatSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("Stat"),
  label: SurfaceTextBindingSchema,
  value: z.union([z.string(), z.number(), z.strictObject({ path: z.string().min(1) })]),
  delta: SurfaceTextBindingSchema.exactOptional(),
  tone: SurfaceToneSchema.exactOptional(),
});

export const SurfaceProgressBarSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("ProgressBar"),
  label: SurfaceTextBindingSchema.exactOptional(),
  value: z.union([z.number(), z.strictObject({ path: z.string().min(1) })]),
  max: z.number().positive().exactOptional(),
  showPercentage: z.boolean().exactOptional(),
});

export const SurfaceCodeBlockSchema = z.strictObject({
  id: z.string().min(1),
  component: z.literal("CodeBlock"),
  code: SurfaceTextBindingSchema,
  language: z.string().exactOptional(),
});

export const SurfaceComponentSchema = z.discriminatedUnion("component", [
  SurfaceColumnSchema,
  SurfaceRowSchema,
  SurfaceCardSchema,
  SurfaceDividerSchema,
  SurfaceTextSchema,
  SurfaceMarkdownSchema,
  SurfaceBadgeSchema,
  SurfaceButtonSchema,
  SurfaceTextFieldSchema,
  SurfaceCheckboxSchema,
  SurfaceSwitchSchema,
  SurfaceSelectSchema,
  SurfaceSliderSchema,
  SurfaceDatePickerSchema,
  SurfaceTimePickerSchema,
  SurfaceTabsSchema,
  SurfaceAccordionSchema,
  SurfaceGridSchema,
  SurfaceTableSchema,
  SurfaceChartSchema,
  SurfaceStatSchema,
  SurfaceProgressBarSchema,
  SurfaceCodeBlockSchema,
]);
export type SurfaceComponent = z.infer<typeof SurfaceComponentSchema>;

function childIdsOf(comp: SurfaceComponent): string[] {
  switch (comp.component) {
    case "Card":
      return [comp.child];
    case "Column":
    case "Row":
    case "Grid":
      return comp.children;
    case "Tabs":
      return comp.tabs.map((tab) => tab.child);
    case "Accordion":
      return comp.items.map((item) => item.child);
    default:
      return [];
  }
}

/** Declarative A2UI v1.0 Surface rendered inline (or expanded) inside a Thread. */
export const A2uiSurfaceSchema = z
  .strictObject({
    surfaceId: z.string().min(1),
    catalogId: z.literal(A2UI_BASIC_CATALOG_ID).default(A2UI_BASIC_CATALOG_ID),
    root: z.string().min(1),
    components: z.array(SurfaceComponentSchema).min(1),
    dataModel: z.record(z.string(), z.json()).default({}),
  })
  .superRefine((surface, ctx) => {
    const ids = new Set<string>();
    for (const comp of surface.components) {
      if (ids.has(comp.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate component id: "${comp.id}"`,
          path: ["components"],
        });
      }
      ids.add(comp.id);
    }
    if (!ids.has(surface.root)) {
      ctx.addIssue({
        code: "custom",
        message: `Root component "${surface.root}" is not in components`,
        path: ["root"],
      });
    }
    for (const comp of surface.components) {
      for (const childId of childIdsOf(comp)) {
        if (!ids.has(childId)) {
          ctx.addIssue({
            code: "custom",
            message: `${comp.component} "${comp.id}" references missing child "${childId}"`,
            path: ["components"],
          });
        }
      }
    }
  });
export type A2uiSurface = z.infer<typeof A2uiSurfaceSchema>;

/** Partial or full update applied in-place to an existing Surface by `surfaceId`. */
export const SurfaceUpdateSchema = z.strictObject({
  surfaceId: z.string().min(1),
  root: z.string().min(1).exactOptional(),
  components: z.array(SurfaceComponentSchema).min(1).exactOptional(),
  dataModel: z.record(z.string(), z.json()).exactOptional(),
});
export type SurfaceUpdate = z.infer<typeof SurfaceUpdateSchema>;
