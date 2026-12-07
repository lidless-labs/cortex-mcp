import { annotate } from "@lidless-labs/effect-operator-kit";
import { formatCortexData } from "../safety.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CortexClient } from "../client.js";

export function registerStatusTools(
  server: McpServer,
  client: CortexClient,
): void {
  server.tool(
    "cortex_get_status",
    "Get Cortex instance health status, version info, and configuration",
    {},
    annotate({ readOnly: true, openWorld: true }),
    async () => {
      try {
        const status = await client.getStatus();
        return {
          content: [
            {
              type: "text" as const,
              text: formatCortexData(
                {
                  healthy: true,
                  version: status.versions.Cortex,
                  versions: status.versions,
                  authTypes: status.config.authType,
                  capabilities: status.config.capabilities,
                },
              ),
            },
          ],
        };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: formatCortexData(
                {
                  healthy: false,
                  error:
                    error instanceof Error ? error.message : String(error),
                },
              ),
            },
          ],
          isError: true,
        };
      }
    },
  );
}
