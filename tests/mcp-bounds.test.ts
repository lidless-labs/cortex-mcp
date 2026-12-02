import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetch as undiciFetch, Response as UndiciResponse } from "undici";
import { createCortexMcpServer } from "../src/mcp-server.js";

vi.mock("undici", async (importOriginal) => ({
  ...await importOriginal<typeof import("undici")>(),
  fetch: vi.fn<typeof undiciFetch>(),
}));

async function withClient(run: (client: Client) => Promise<void>, maxFanout = 10) {
  const server = createCortexMcpServer({ config: {
    url: "https://cortex.example.com",
    apiKey: "example-key",
    mode: "write",
    verifySsl: true,
    timeout: 120_000,
    allowDestructive: true,
    maxFanout,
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

function readBoundedPayload(result: unknown) {
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(90_000);
  const { content } = result as { content: [{ text: string }] };
  const text = content[0].text;
  expect(text).toMatch(/<\/untrusted_cortex_data>$/);
  return JSON.parse(text.split("<untrusted_cortex_data>\n")[1].slice(0, -"\n</untrusted_cortex_data>".length));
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
      expect(readBoundedPayload(await result)).toMatchObject({
        pendingJobIds: ["job-example"],
        observable: { data: "example-observable", dataType: "other", autoDetected: false },
        results: [{ analyzer: "Example", jobId: "job-example", status: "InProgress", state: "running" }],
      });
    });
  });

  it("recovers exact pending records across pages in their originating connection", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const analyzers = Array.from({ length: 7000 }, (_, index) => ({
      id: String(index), name: `Fixture ${index}`, dataTypeList: ["other"],
    }));
    const unusualId = '<&>"\\😀'.repeat(9_000);
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (init.method !== "POST") return Response.json(analyzers);
      const id = new URL(url).pathname.split("/").at(-2)!;
      return Response.json({ id: JSON.parse(init.body as string).data[0] + (id === "0" ? unusualId : id) });
    });
    vi.mocked(undiciFetch).mockImplementation(async () => UndiciResponse.json({ status: "Waiting" }));

    await withClient(async (client) => {
      const analyze = async (prefix: string) => readBoundedPayload(await client.callTool({
        name: "cortex_analyze_observable",
        arguments: { data: prefix + "😀".repeat(32_767), dataType: "other", fanOut: true },
      }));
      const first = await analyze("a");
      const second = await analyze("b");
      expect(first).toMatchObject({ state: "running", pendingJobs: 7000, analyzersRun: 7000 });
      expect(first.message).toContain("cortex_get_job");
      expect(typeof first.pendingCursor).toBe("string");
      expect(first.pendingCursor).not.toEqual(second.pendingCursor);

      const page = (owner: Client, cursor: string) => owner.callTool({
        name: "cortex_get_pending_jobs", arguments: { cursor },
      });
      await withClient(async (other) => {
        expect((await page(other, first.pendingCursor)).isError).toBe(true);
      });

      for (const [initial, prefix] of [[first, "a"], [second, "b"]] as const) {
        let cursor: string | null = initial.pendingCursor;
        const chunks = [];
        while (cursor) {
          const result = readBoundedPayload(await page(client, cursor));
          chunks.push(result.chunk);
          cursor = result.nextCursor;
          expect(chunks.length).toBeLessThan(250);
        }
        expect(chunks.length).toBeGreaterThan(1);
        const jobs = chunks.join("").trimEnd().split("\n").map((line) => JSON.parse(line));
        expect(jobs).toHaveLength(7000);
        expect(jobs.every((job, index) => {
          const { id, name } = analyzers[index];
          return job.analyzer === name && job.jobId === prefix + (id === "0" ? unusualId : id)
            && job.status === "Waiting" && job.state === "running";
        })).toBe(true);
      }

      expect(vi.getTimerCount()).toBe(2);
      vi.spyOn(performance, "now").mockReturnValue(300_000);
      expect((await page(client, first.pendingCursor)).isError).toBe(true);
      expect(vi.getTimerCount()).toBe(1);
    }, Number.MAX_SAFE_INTEGER);
    expect(vi.getTimerCount()).toBe(0);
  }, 15_000);

  it("reports deadline-skipped deletions after a completed batch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const deletions = vi.fn();
    vi.stubGlobal("fetch", (url: string, { method, signal }: RequestInit) => {
      if (method === "DELETE") {
        deletions(url);
        // Resolve after work is stopped, but before the send deadline.
        return Promise.resolve().then(() => {
          vi.spyOn(performance, "now").mockReturnValue(53_500);
          return new Response(null, { status: 204 });
        });
      }
      return respondAfter(1, signal!, Response.json(
        Array.from({ length: 7 }, (_, index) => ({ id: `fixture-${index}` })),
      ));
    });
    await withClient(async (client) => {
      const result = client.callTool({
        name: "cortex_cleanup_jobs",
        arguments: { status: "Failure", dryRun: false, confirm: true },
      });
      await vi.advanceTimersByTimeAsync(1);
      const output = readBoundedPayload(await result);
      expect(deletions).toHaveBeenCalledTimes(5);
      expect(output).toMatchObject({ deleted: 5, failed: 0, notAttempted: 2, total: 7 });
      expect(output.message).toMatch(/2.*not attempted.*deadline/i);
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
