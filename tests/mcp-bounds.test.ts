import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch as undiciFetch, Response as UndiciResponse } from "undici";
import { createCortexMcpServer } from "../src/mcp-server.js";

vi.mock("undici", async (importOriginal) => ({
  ...await importOriginal<typeof import("undici")>(),
  fetch: vi.fn<typeof undiciFetch>(),
}));

async function withClient(run: (client: Client) => Promise<void>) {
  const server = createCortexMcpServer({ config: {
    url: "https://cortex.example.com",
    apiKey: "example-key",
    mode: "write",
    verifySsl: true,
    timeout: 120_000,
    allowDestructive: false,
    maxFanout: 10,
  } });
  const client = new Client({ name: "bounds-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function respondAfter<T>(ms: number, signal: AbortSignal, response: T): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(response);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Cortex MCP bounds", () => {
  it("shares one budget across sequential Cortex requests", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.stubGlobal("fetch", (url: string, { signal }: RequestInit) => {
      const first = new URL(url).pathname.endsWith("/type/other");
      const response = first
        ? new Response(null, { status: 404 })
        : Response.json([{ name: "Example", dataTypeList: ["other"] }]);
      return respondAfter(30_000, signal!, response);
    });

    await withClient(async (client) => {
      const result = client.callTool({ name: "cortex_list_analyzers", arguments: { dataType: "other" } });
      const settled = vi.fn();
      void result.then(settled, settled);
      await vi.advanceTimersByTimeAsync(55_000);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ isError: true }));
      await result;
    });
  });

  it("includes result preparation in the tool deadline", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const response = Response.json({
      id: "job-example",
      report: { full: { text: "ordinary fixture" } },
    });
    vi.stubGlobal("fetch", async () => response);
    const clock = vi.spyOn(performance, "now");
    const realStringify = JSON.stringify;
    await withClient(async (client) => {
      const spy = vi.spyOn(JSON, "stringify").mockImplementation((value, ...args: []) => {
        // Simulate elapsed synchronous preparation without blocking the test runner.
        if (value?.report?.full?.text === "ordinary fixture") clock.mockReturnValue(56_000);
        return realStringify(value, ...args);
      });
      try {
        const result = await client.callTool({
          name: "cortex_get_job_report", arguments: { jobId: "job-example" },
        });
        expect(result.isError).toBe(true);
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("returns a pending job ID when Cortex cannot finish the wait in time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.mocked(undiciFetch).mockImplementation((_url, init) =>
      respondAfter(55_000, init!.signal!, UndiciResponse.json({ id: "job-example", status: "Success" })));
    await withClient(async (client) => {
      const result = client.callTool({
        name: "cortex_wait_and_get_report", arguments: { jobId: "job-example", timeout: 3600 },
      });
      const settled = vi.fn();
      void result.then(settled, settled);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        content: [expect.objectContaining({ text: expect.stringMatching(/job-example.*still running/i) })],
      }));
      expect((await result).isError ?? false).toBe(false);
    });
  });

  it("returns bulk job IDs when discovery and submission consume the wait budget", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.stubGlobal("fetch", (_url: string, { method, signal }: RequestInit) => {
      const data = method === "POST"
        ? { id: "job-example" }
        : [{ id: "example-analyzer", name: "Example", dataTypeList: ["other"] }];
      return respondAfter(23_500, signal!, Response.json(data));
    });
    vi.mocked(undiciFetch).mockImplementation((_url, init) =>
      respondAfter(30_000, init!.signal!, UndiciResponse.json({ id: "job-example", status: "Success" })));

    await withClient(async (client) => {
      const result = client.callTool({
        name: "cortex_analyze_observable",
        arguments: { data: "example-observable", dataType: "other", analyzers: ["Example"] },
      });
      const settled = vi.fn();
      void result.then(settled, settled);
      await vi.advanceTimersByTimeAsync(50_000);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        content: [expect.objectContaining({ text: expect.stringMatching(/job-example.*still running/i) })],
      }));
      expect((await result).isError).toBe(false);
    });
  });

  it("caps serialized tool output including JSON escaping", async () => {
    vi.stubGlobal("fetch", async () => Response.json({
      versions: { Cortex: "example", Other: "\\".repeat(26_000) },
      config: {},
    }));
    await withClient(async (client) => {
      const result = await client.callTool({ name: "cortex_get_status" });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(90_000);
      expect(result.structuredContent).toMatchObject({ truncated: true });
      expect(result.content).toEqual([expect.objectContaining({
        text: expect.stringMatching(/<\/untrusted_cortex_data>$/),
      })]);
    });
  });
});
