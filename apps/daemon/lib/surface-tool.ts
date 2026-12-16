import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { arr, obj, opt, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import { A2uiSurfaceSchema, type A2uiSurface } from "@alfred/protocol";

export const UI_RENDER_TOOL_NAME = "ui_render";

/** Extracts a validated A2UI Surface from a `ui_render` tool result's details. */
export function surfaceOf(details: unknown): A2uiSurface | undefined {
  if (typeof details !== "object" || details === null || !("surface" in details)) {
    return undefined;
  }
  const parsed = A2uiSurfaceSchema.safeParse(details.surface);
  return parsed.success ? parsed.data : undefined;
}

const COMPONENT_OBJECT = obj({}, { open: true });

/**
 * Registers the `ui_render` Tool (`Risk level: read`) so any Agent can render an inline
 * A2UI v1.0 Surface in its Thread.
 */
export function createSurfaceTool() {
  const uiRender = {
    name: UI_RENDER_TOOL_NAME,
    description:
      "Render an interactive A2UI v1.0 Surface inline in the Thread using Column, Row, Card, Text, Markdown, Badge, and Button components. Risk level: read.",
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
        return Promise.resolve({
          isError: true,
          output: [
            {
              type: "text" as const,
              text: `Invalid A2UI surface: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
            },
          ],
        });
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

  return defineExtension({
    name: "alfred-surface",
    tools: [uiRender],
  });
}
