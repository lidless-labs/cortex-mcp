import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";

function backendEnv(port: number) {
  const env = Object.fromEntries(Object.entries(process.env).filter(
    (entry): entry is [string, string] => !entry[0].startsWith("CORTEX_") && entry[1] !== undefined,
  ));
  return {
    ...env,
    CORTEX_URL: `http://127.0.0.1:${port}`,
    CORTEX_API_KEY: "example-cortex-key",
  };
}

async function withBackend(handler: RequestListener, run: (port: number) => Promise<void>) {
  const backend = createServer(handler);
  try {
    backend.listen(0, "127.0.0.1");
    await once(backend, "listening");
    const address = backend.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
    await run(address.port);
  } finally {
    const closed = new Promise<void>((resolve) => backend.close(() => resolve()));
    backend.closeAllConnections();
    await closed;
  }
}

function startup(child: ChildProcess): Promise<URL> {
  return new Promise((resolve, reject) => {
    let stderr = "";
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (line) => {
      stderr += line;
      const url = /HTTP listening on (http:\/\/[^\s]+)/.exec(stderr)?.[1];
      if (url) resolve(new URL(url));
    });
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`Cortex MCP exited during startup (${code}): ${stderr}`)));
  });
}

it("serves bearer-authenticated HTTP and aborts a disconnected POST's Cortex request", async () => {
  let notifyWaiting!: (requestedWait: number) => void;
  let notifyClosed!: () => void;
  const waiting = new Promise<number>((resolve) => { notifyWaiting = resolve; });
  const upstreamClosed = new Promise<void>((resolve) => { notifyClosed = resolve; });
  const token = randomBytes(32).toString("hex");
  await withBackend((req, res) => {
    if (req.url?.includes("/waitreport")) {
      res.once("close", notifyClosed);
      notifyWaiting(Number(/atMost=(\d+)second/.exec(req.url)?.[1]));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ versions: { Cortex: "example" }, config: {} }));
  }, async (port) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/mcp-bin.ts"], { env: {
      ...backendEnv(port),
      CORTEX_MCP_TRANSPORT: "http",
      CORTEX_MCP_HTTP_PORT: "0",
      CORTEX_MCP_HTTP_TOKEN: token,
      CORTEX_MCP_STDIO_LONG_WAITS: "true",
    } });
    const exited = once(child, "exit");
    const client = new Client({ name: "http-test", version: "1.0.0" });
    try {
      const url = await startup(child);
      expect(url.hostname).toBe("127.0.0.1");
      const unauthorized = await fetch(url, { method: "POST", body: "{}" });
      expect(unauthorized.status).toBe(401);
      await unauthorized.body?.cancel();

      const headers = { Authorization: `Bearer ${token}` };
      const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers } });
      await client.connect(transport);
      const controller = new AbortController();
      const rpc = fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": transport.sessionId!,
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: "waiting-call", method: "tools/call",
          params: { name: "cortex_wait_and_get_report", arguments: { jobId: "job-example", timeout: 3600 } },
        }),
        signal: controller.signal,
      });
      const disconnected = expect(rpc).rejects.toMatchObject({ name: "AbortError" });
      const requestedWait = await waiting;
      expect(requestedWait).toBeGreaterThan(0);
      expect(requestedWait).toBeLessThanOrEqual(48);
      controller.abort();
      await disconnected;
      await upstreamClosed;

      const result = await client.callTool({ name: "cortex_get_status" });
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining("example") })]);
    } finally {
      await client.close();
      child.kill("SIGTERM");
      const [code, signal] = await exited;
      expect([code, signal]).toEqual([0, null]);
    }
  });
}, 15_000);

it.each([
  ["default", undefined, 47, 48],
  ["explicit long waits", "true", 120, 120],
])("serves stdio with %s", async (_label, setting, minWait, maxWait) => {
  let requestedWait: number | undefined;
  await withBackend((req, res) => {
    requestedWait = Number(/atMost=(\d+)second/.exec(req.url ?? "")?.[1]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "job-example", status: "Success" }));
  }, async (port) => {
    const env = backendEnv(port);
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/mcp-bin.ts"],
      env: setting ? { ...env, CORTEX_MCP_STDIO_LONG_WAITS: setting } : env,
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-test", version: "1.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(32);
      expect(tools.every(({ inputSchema }) => !("$schema" in inputSchema))).toBe(true);
      const result = await client.callTool({
        name: "cortex_wait_and_get_report", arguments: { jobId: "job-example", timeout: 120 },
      });
      expect(requestedWait).toBeGreaterThanOrEqual(minWait);
      expect(requestedWait).toBeLessThanOrEqual(maxWait);
      expect(result.content).toEqual([expect.objectContaining({ text: expect.stringContaining("Success") })]);
    } finally {
      await client.close();
    }
  });
}, 15_000);
