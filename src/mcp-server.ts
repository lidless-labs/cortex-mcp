import packageJson from "../package.json";
import { boundResult, DEFAULT_MAX_OUTPUT_BYTES, utf8ByteLength } from "@lidless-labs/effect-operator-kit";
import { getStreamableHttpPostBudget, runStreamableHttpServer } from "@lidless-labs/effect-operator-kit/streamable-http";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BoundedStdioServerTransport } from "./transport.js";
import { getConfig, type CortexConfig } from "./config.js";
import { CortexClient } from "./client.js";
import { runToolWithinBudget, TOOL_DEADLINE_MS } from "./tool-budget.js";
import { CORTEX_DATA_END } from "./safety.js";
import { safeCaughtErrorMessage } from "./safe-error.js";
import { registerAnalyzerTools } from "./tools/analyzers.js";
import { registerAnalyzerDefinitionTools } from "./tools/analyzer-definitions.js";
import { registerJobTools } from "./tools/jobs.js";
import { registerResponderTools } from "./tools/responders.js";
import { registerResponderDefinitionTools } from "./tools/responder-definitions.js";
import { registerBulkTools } from "./tools/bulk.js";
import { registerStatusTools } from "./tools/status.js";
import { registerOrganizationTools } from "./tools/organizations.js";
import { registerUserTools } from "./tools/users.js";
import { registerResources } from "./resources.js";
import { registerPrompts } from "./prompts.js";

interface CortexServerDeps {
  config?: CortexConfig;
  client?: CortexClient;
}

export function createCortexMcpServer(deps: CortexServerDeps = {}): McpServer {
  return buildServer(deps, false);
}

function isTextBlock(value: unknown): value is { type: "text"; text: string } {
  return typeof value === "object" && value !== null
    && "type" in value && value.type === "text"
    && "text" in value && typeof value.text === "string";
}

function installToolBounds(server: McpServer, allowLongStdioWaits: boolean): void {
  const register = server.server.setRequestHandler.bind(server.server);
  server.server.setRequestHandler = (schema, handler) => {
    if (!Object.is(schema, CallToolRequestSchema)) return register(schema, handler);

    // Wrap the SDK handler as a whole so validation and result preparation are in scope.
    register(schema, async (request, extra) => {
      const { params: { name } } = request as (typeof CallToolRequestSchema)["_output"];
      const post = getStreamableHttpPostBudget();
      const lifetime = post ? AbortSignal.any([extra.signal, post.signal]) : extra.signal;
      try {
        return await runToolWithinBudget(name, lifetime, post?.remainingMs(), allowLongStdioWaits, async () => {
          const result = await handler(request, extra);
          // All registered Cortex tools produce text blocks, including SDK validation errors.
          const content = "content" in result ? result.content : undefined;
          if (!Array.isArray(content) || !content.every(isTextBlock)) return result;
          const textResult = { ...result, content };
          if (content.length !== 1 || !content[0].text.endsWith(CORTEX_DATA_END)) {
            return boundResult(textResult);
          }
          // Leave room for the closing data delimiter when the kit retains only a prefix.
          const delimiterBytes = utf8ByteLength(JSON.stringify(CORTEX_DATA_END)) - 2;
          const bounded = boundResult(textResult, DEFAULT_MAX_OUTPUT_BYTES - delimiterBytes);
          if (bounded === textResult) return textResult;
          const text = bounded.content[0].text + CORTEX_DATA_END;
          return {
            ...bounded,
            content: [{ type: "text" as const, text }],
            structuredContent: { ...("structuredContent" in bounded ? bounded.structuredContent : {}),
              returnedBytes: utf8ByteLength(text) },
          };
        });
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "TimeoutError") throw error;
        return { isError: true, content: [{ type: "text", text: "Cortex tool deadline exceeded" }] };
      }
    });
  };
}

function buildServer(deps: CortexServerDeps, allowLongStdioWaits: boolean): McpServer {
  const server = new McpServer({
    name: "cortex-mcp",
    version: packageJson.version,
    description:
      "MCP server for Cortex - observable analysis and active response engine by StrangeBee/TheHive Project",
  });

  installToolBounds(server, allowLongStdioWaits);
  const client = deps.client ?? new CortexClient(deps.config ?? getConfig());

  // Core analysis tools
  registerAnalyzerTools(server, client);
  registerJobTools(server, client);
  registerResponderTools(server, client);
  const clearPendingJobs = registerBulkTools(server, client);
  const onclose = server.server.onclose;
  server.server.onclose = () => {
    clearPendingJobs();
    onclose?.();
  };

  // Administration tools
  registerAnalyzerDefinitionTools(server, client);
  registerResponderDefinitionTools(server, client);
  registerStatusTools(server, client);
  registerOrganizationTools(server, client);
  registerUserTools(server, client);

  // Resources and prompts
  registerResources(server, client);
  registerPrompts(server);

  return server;
}

export async function serveMcp(): Promise<void> {
  const transportMode = process.env.CORTEX_MCP_TRANSPORT ?? "stdio";
  if (transportMode !== "stdio" && transportMode !== "http") {
    throw new Error("CORTEX_MCP_TRANSPORT must be stdio or http");
  }
  const allowLongWaits = process.env.CORTEX_MCP_STDIO_LONG_WAITS ?? "false";
  if (allowLongWaits !== "true" && allowLongWaits !== "false") {
    throw new Error("CORTEX_MCP_STDIO_LONG_WAITS must be true or false");
  }
  const config = getConfig();
  if (transportMode === "http") {
    await runStreamableHttpServer({
      name: "cortex-mcp",
      envPrefix: "CORTEX_MCP_HTTP",
      host: "127.0.0.1",
      requestProfile: "strict",
      distinctFrom: [config.apiKey, config.superadminKey ?? config.apiKey],
      postTimeoutMs: TOOL_DEADLINE_MS,
      createServer: () => {
        const client = new CortexClient(config);
        return { server: createCortexMcpServer({ client }), dispose: () => client.close() };
      },
    });
    return;
  }

  const server = buildServer({ config }, allowLongWaits === "true");
  const transport = new BoundedStdioServerTransport();
  // Strip the draft-07 `$schema` the MCP SDK stamps on tool schemas; Anthropic
  // rejects it ("must match JSON Schema draft 2020-12") when the full tool set
  // is sent, e.g. on subagent spawns. Intercept tools/list output here.
  const __send = transport.send.bind(transport);
  (transport as any).send = (message: any) => {
    const tools = message?.result?.tools;
    if (Array.isArray(tools)) {
      for (const t of tools) {
        if (t?.inputSchema) delete t.inputSchema.$schema;
        if (t?.outputSchema) delete t.outputSchema.$schema;
      }
    }
    return __send(message);
  };
  await server.connect(transport);
}

export function startMcp(): void {
  void serveMcp().catch((error: unknown) => {
    console.error("Fatal error:", safeCaughtErrorMessage(error, "Cortex MCP startup failed"));
    process.exitCode = 1;
  });
}
