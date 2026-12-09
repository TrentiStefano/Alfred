import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, str, type Schema } from "@earendil-works/pi-schema";
import type { RiskLevel } from "@alfred/plugin-sdk";
import type { AgentEnvironment } from "./environment.ts";
import { sanitizeErrorMessage } from "./sanitize-error.ts";
import { SEARXNG_SEARCH_TOOL } from "./tool-catalog.ts";

const SEARCH_TOOL_NAME = SEARXNG_SEARCH_TOOL.name;
const MCP_TOOL_NAME = "searxng_web_search";

export interface SearxngConnector {
  extension: ReturnType<typeof defineExtension>;
  searchToolContract: { tool: string; risk: RiskLevel };
}

/**
 * The SearXNG Connector of one Agent. Its MCP server runs in that Agent's Environment, so only that
 * Agent can search through it.
 */
export function createSearxngConnector(environment: AgentEnvironment): SearxngConnector {
  async function search(query: string): Promise<string> {
    let result;
    try {
      result = await environment.callTool({
        connector: "SearXNG",
        tool: MCP_TOOL_NAME,
        args: { query },
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `SearXNG could not run in this Agent's Environment: ${sanitizeErrorMessage(reason, "it failed.")}`,
        { cause: error },
      );
    }
    if (result.isError) {
      throw new Error(
        sanitizeErrorMessage(result.text, "SearXNG search failed in its Environment."),
      );
    }
    if (result.text.length === 0) {
      throw new Error("SearXNG search returned no readable result.");
    }
    return result.text;
  }

  const tool = {
    name: SEARCH_TOOL_NAME,
    description: "Search the configured synthetic SearXNG endpoint. Risk level: read.",
    parameters: obj({ query: str({ minLength: 1, maxLength: 500 }) }),
    risk: "read" as const,
    replay: "unsafe",
    execute: async ({ query }) => ({
      output: [{ type: "text", text: await search(query) }],
    }),
  } satisfies ToolRegistration<Schema<{ query: string }>> & { risk: RiskLevel };

  return {
    extension: defineExtension({ name: "searxng", tools: [tool] }),
    searchToolContract: { tool: tool.name, risk: tool.risk },
  };
}
