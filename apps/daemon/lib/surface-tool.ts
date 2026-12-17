import {
  defineExtension,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { arr, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { A2uiSurfaceSchema, SurfaceUpdateSchema, type A2uiSurface } from "@alfred/protocol";

export const UI_RENDER_TOOL_NAME = "ui_render";
export const UI_UPDATE_TOOL_NAME = "ui_update";

/** Looks up the latest state of a Surface in the given conversation for `ui_update` merges. */
export type SurfaceResolver = (
  surfaceId: string,
  conversationId: string,
) => Promise<A2uiSurface | undefined> | A2uiSurface | undefined;

/** Extracts a validated A2UI Surface from a `ui_render` or `ui_update` tool result's details. */
export function surfaceOf(details: unknown): A2uiSurface | undefined {
  if (typeof details !== "object" || details === null || !("surface" in details)) {
    return undefined;
  }
  const parsed = A2uiSurfaceSchema.safeParse(details.surface);
  return parsed.success ? parsed.data : undefined;
}

const COMPONENT_OBJECT = obj({}, { open: true });

function toolError(text: string) {
  return {
    isError: true,
    output: [{ type: "text" as const, text }],
  };
}

/**
 * Registers the `ui_render` and `ui_update` Tools (`Risk level: read`) so any Agent can render
 * and update inline A2UI v1.0 Surfaces in its Thread.
 */
export function createSurfaceTool(resolveSurface?: SurfaceResolver) {
  const uiRender = {
    name: UI_RENDER_TOOL_NAME,
    description:
      "Render an interactive A2UI v1.0 Surface inline in the Thread using Column, Row, Grid, Card, Divider, Tabs, Accordion, Text, Markdown, CodeBlock, Badge, Stat, ProgressBar, Table, Chart, Button, TextField, Checkbox, Switch, Select, Slider, DatePicker, and TimePicker components. Buttons with side effects must declare kind: 'write', tool, and visible summary (destructive tools cannot bypass Approval). Risk level: read.",
    parameters: obj({
      surfaceId: str({ minLength: 1, maxLength: 80 }),
      root: str({ minLength: 1, maxLength: 80 }),
      components: arr(COMPONENT_OBJECT, { minItems: 1, maxItems: 100 }),
      dataModel: opt(obj({}, { open: true })),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: (input) => {
      const parsed = A2uiSurfaceSchema.safeParse(input);
      if (!parsed.success) {
        return Promise.resolve(
          toolError(
            `Invalid A2UI surface: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          ),
        );
      }
      return Promise.resolve({
        output: [
          {
            type: "text" as const,
            text: `Rendered A2UI Surface "${parsed.data.surfaceId}" in the Thread.`,
          },
        ],
        details: { surface: parsed.data },
      });
    },
  } satisfies ToolRegistration<
    Schema<{
      surfaceId: string;
      root: string;
      components: Record<string, never>[];
      dataModel?: Record<string, never>;
    }>
  > & { risk: RiskLevel };

  const uiUpdate = {
    name: UI_UPDATE_TOOL_NAME,
    description:
      "Update an existing A2UI Surface in-place in the current Thread by surfaceId without creating a new card. Omit root or components to keep them unchanged; dataModel keys are shallow-merged into the existing dataModel. Risk level: read.",
    parameters: obj({
      surfaceId: str({ minLength: 1, maxLength: 80 }),
      root: opt(str({ minLength: 1, maxLength: 80 })),
      components: opt(arr(COMPONENT_OBJECT, { minItems: 1, maxItems: 100 })),
      dataModel: opt(obj({}, { open: true })),
    }),
    risk: "read" as const,
    replay: "safe" as const,
    execute: async (input, api: ToolExecutionApi) => {
      const parsed = SurfaceUpdateSchema.safeParse(input);
      if (!parsed.success) {
        return toolError(
          `Invalid A2UI surface update: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      const existing = await resolveSurface?.(parsed.data.surfaceId, String(api.conversationId));
      if (existing === undefined) {
        return toolError(
          `Unknown surfaceId "${parsed.data.surfaceId}". Render it first with ${UI_RENDER_TOOL_NAME}.`,
        );
      }
      const merged = A2uiSurfaceSchema.safeParse({
        surfaceId: existing.surfaceId,
        root: parsed.data.root ?? existing.root,
        components: parsed.data.components ?? existing.components,
        dataModel: {
          ...existing.dataModel,
          ...(parsed.data.dataModel ?? {}),
        },
      });
      if (!merged.success) {
        return toolError(
          `Invalid merged A2UI surface: ${merged.error.issues.map((i) => i.message).join("; ")}`,
        );
      }
      return {
        output: [
          {
            type: "text" as const,
            text: `Updated A2UI Surface "${merged.data.surfaceId}" in-place.`,
          },
        ],
        details: { surface: merged.data },
      };
    },
  } satisfies ToolRegistration<
    Schema<{
      surfaceId: string;
      root?: string;
      components?: Record<string, never>[];
      dataModel?: Record<string, never>;
    }>
  > & { risk: RiskLevel };

  return defineExtension({
    name: "alfred-surface",
    tools: [uiRender, uiUpdate],
  });
}
