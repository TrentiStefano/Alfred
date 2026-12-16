import { z } from "zod";

export const A2UI_BASIC_CATALOG_ID =
  "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json" as const;

export const SurfaceTextBindingSchema = z.union([
  z.string(),
  z.strictObject({ path: z.string().min(1) }),
]);
export type SurfaceTextBinding = z.infer<typeof SurfaceTextBindingSchema>;

export const SurfaceActionSchema = z.strictObject({
  name: z.string().min(1),
  kind: z.enum(["read", "write"]).exactOptional(),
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
  tone: z.enum(["neutral", "accent", "success", "warning", "danger"]).exactOptional(),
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

export const SurfaceComponentSchema = z.discriminatedUnion("component", [
  SurfaceColumnSchema,
  SurfaceRowSchema,
  SurfaceCardSchema,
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
]);
export type SurfaceComponent = z.infer<typeof SurfaceComponentSchema>;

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
      if (comp.component === "Card" && !ids.has(comp.child)) {
        ctx.addIssue({
          code: "custom",
          message: `Card "${comp.id}" references missing child "${comp.child}"`,
          path: ["components"],
        });
      }
      if (comp.component === "Column" || comp.component === "Row") {
        for (const childId of comp.children) {
          if (!ids.has(childId)) {
            ctx.addIssue({
              code: "custom",
              message: `${comp.component} "${comp.id}" references missing child "${childId}"`,
              path: ["components"],
            });
          }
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
