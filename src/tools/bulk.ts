import { randomUUID } from "node:crypto";
import { encodeCortexData, formatCortexData, tryFormatCortexResult } from "../safety.js";
import { z } from "zod";
import { waitForToolReport } from "../tool-budget.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CortexClient } from "../client.js";
import type { JobReport, Taxonomy } from "../types.js";

const PENDING_TTL_MS = 5 * 60_000;
// In the wrapped JSON and its serialized MCP envelope, each UTF-16 unit of a
// chunk occupies at most seven bytes. This leaves room for metadata and delimiters.
const PAGE_CHARS = 8192;
const PENDING_TOOL = "cortex_get_pending_jobs";
const CURSOR = /^([0-9a-f-]{36}):([0-9]{1,16}):([0-9]{1,16})$/;

interface PendingSnapshot {
  lines: string[];
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
}

function textResult(text: string, isError: boolean) {
  return { isError, content: [{ type: "text" as const, text }] };
}

function registerPendingRecovery(server: McpServer) {
  // Each HTTP session and stdio connection has its own server instance.
  const snapshots = new Map<string, PendingSnapshot>();
  const remove = (id: string) => {
    clearTimeout(snapshots.get(id)?.timer);
    snapshots.delete(id);
  };
  const clear = () => {
    for (const id of snapshots.keys()) remove(id);
  };

  server.tool(
    PENDING_TOOL,
    "Read the next page of the original pending jobs from this connection's bulk analysis. Does not contact Cortex.",
    { cursor: z.string().max(70).describe("The pendingCursor or nextCursor returned on this connection.") },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ cursor }) => {
      const match = CURSOR.exec(cursor);
      const id = match?.[1] ?? "";
      const snapshot = snapshots.get(id);
      if (snapshot && performance.now() >= snapshot.expiresAt) remove(id);
      let row = Number(match?.[2]);
      let offset = Number(match?.[3]);
      if (!snapshot || !snapshots.has(id) || !Number.isSafeInteger(row) || !Number.isSafeInteger(offset)
        || row >= snapshot.lines.length || offset >= snapshot.lines[row].length) {
        return textResult("Invalid, expired, or foreign pending-jobs cursor. Use a current cursor from this connection.", true);
      }

      let chunk = "";
      while (row < snapshot.lines.length && chunk.length < PAGE_CHARS) {
        const line = snapshot.lines[row];
        const part = line.slice(offset, offset + PAGE_CHARS - chunk.length);
        chunk += part;
        offset += part.length;
        if (offset < line.length) break;
        row++;
        offset = 0;
      }

      return textResult(formatCortexData({
        chunk,
        nextCursor: row < snapshot.lines.length ? `${id}:${row}:${offset}` : null,
      }), false);
    },
  );

  const save = (jobs: ReadonlyArray<{ analyzer: string; jobId: string; status: string }>) => {
    const lines = jobs.map(({ analyzer, jobId, status }) =>
      encodeCortexData({ analyzer, jobId, status, state: "running" }) + "\n");
    const id = randomUUID();
    const expiresAt = performance.now() + PENDING_TTL_MS;
    const timer = setTimeout(() => remove(id), PENDING_TTL_MS);
    timer.unref();
    snapshots.set(id, { lines, expiresAt, timer });
    return `${id}:0:0`;
  };

  return { save, clear };
}

/**
 * Auto-detect the data type of an observable value.
 */
function detectDataType(value: string): string | null {
  const trimmed = value.trim();

  // IPv4
  if (/^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(trimmed)) return "ip";

  // IPv6 (simplified check)
  if (/^[0-9a-fA-F:]{2,39}(\/\d{1,3})?$/.test(trimmed) && trimmed.includes(":")) return "ip";

  // URL
  if (/^https?:\/\//i.test(trimmed)) return "url";

  // Email
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) return "mail";

  // MD5
  if (/^[a-fA-F0-9]{32}$/.test(trimmed)) return "hash";

  // SHA1
  if (/^[a-fA-F0-9]{40}$/.test(trimmed)) return "hash";

  // SHA256
  if (/^[a-fA-F0-9]{64}$/.test(trimmed)) return "hash";

  // SHA512
  if (/^[a-fA-F0-9]{128}$/.test(trimmed)) return "hash";

  // CVE
  if (/^CVE-\d{4}-\d{4,}$/i.test(trimmed)) return "other";

  // Domain/FQDN (has dots, no spaces, no protocol)
  if (/^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/.test(trimmed)) {
    return "domain";
  }

  return null;
}

export function registerBulkTools(
  server: McpServer,
  client: CortexClient,
): () => void {
  const pendingRecovery = registerPendingRecovery(server);
  server.tool(
    "cortex_analyze_observable",
    "Run applicable analyzers against an observable and collect aggregated results with taxonomy summary. Can auto-detect data type. By default only an explicit allowlist of analyzers runs; set fanOut=true to submit to every applicable analyzer (capped by CORTEX_MAX_FANOUT). Fanning out submits the observable to multiple third-party services, so it is opt-in.",
    {
      data: z.string().max(65_536).describe("The observable value (IP, domain, hash, URL, email, etc.)"),
      dataType: z
        .string().max(65_536)
        .optional()
        .describe("The observable data type. If omitted, will be auto-detected from the value."),
      analyzers: z
        .array(z.string().max(65_536)).max(500)
        .optional()
        .describe(
          "Explicit allowlist of analyzer names (substring match, case-insensitive) to run. Required unless fanOut=true. Only matching analyzers that also support the data type are submitted.",
        ),
      fanOut: z
        .boolean()
        .default(false)
        .describe(
          "If true, submit the observable to ALL applicable analyzers (capped by maxAnalyzers / CORTEX_MAX_FANOUT). Default false: you must pass an `analyzers` allowlist.",
        ),
      maxAnalyzers: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe(
          "Hard cap on how many analyzers to run this call. Defaults to and is clamped by the server's CORTEX_MAX_FANOUT (default 10).",
        ),
      tlp: z
        .number()
        .int()
        .min(0)
        .max(3)
        .default(2)
        .describe("Traffic Light Protocol level (0=WHITE, 1=GREEN, 2=AMBER, 3=RED). Default: 2/AMBER"),
      pap: z
        .number()
        .int()
        .min(0)
        .max(3)
        .default(2)
        .describe("Permissible Actions Protocol level (0-3). Default: 2"),
      timeout: z
        .number()
        .int()
        .min(1)
        .max(3600)
        .default(300)
        .describe("Requested report wait in seconds per analyzer (default: 300). The server may return job IDs sooner for polling."),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async ({ data, dataType: explicitType, analyzers: analyzerAllowlist, fanOut, maxAnalyzers, tlp, pap, timeout }, extra) => {
      try {
        // Auto-detect data type if not provided
        let dataType = explicitType;
        let autoDetected = false;
        if (!dataType) {
          const detected = detectDataType(data);
          if (!detected) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: formatCortexData(`Could not auto-detect data type for "${data}". Please specify dataType explicitly (ip, domain, url, hash, mail, fqdn, filename, registry, other).`),
                },
              ],
              isError: true,
            };
          }
          dataType = detected;
          autoDetected = true;
        }

        // Step 1: Find all analyzers that support this data type
        const allAnalyzers = await client.listAnalyzers();
        let applicable = allAnalyzers.filter((a) =>
          a.dataTypeList.includes(dataType!),
        );

        if (applicable.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: formatCortexData(
                  {
                    observable: { dataType, data, autoDetected },
                    analyzersRun: 0,
                    message: `No enabled analyzers support data type "${dataType}". Use cortex_list_analyzer_definitions to find analyzers to enable.`,
                  },
                ),
              },
            ],
          };
        }

        // Step 1b: Decide which analyzers actually run. Default (conservative)
        // requires an explicit allowlist. Auto-fanout to every applicable
        // analyzer must be explicitly opted into via fanOut=true, and is always
        // capped to bound submissions to third-party services.
        const cap = Math.max(
          1,
          Math.min(
            client.settings.maxFanout,
            maxAnalyzers ?? client.settings.maxFanout,
          ),
        );

        if (analyzerAllowlist && analyzerAllowlist.length > 0) {
          const wanted = analyzerAllowlist.map((n) => n.toLowerCase());
          applicable = applicable.filter((a) =>
            wanted.some((w) => a.name.toLowerCase().includes(w)),
          );
          if (applicable.length === 0) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: formatCortexData(
                    {
                      observable: { dataType, data, autoDetected },
                      analyzersRun: 0,
                      message: `None of the requested analyzers (${analyzerAllowlist.join(", ")}) are enabled for data type "${dataType}". Use cortex_list_analyzers to see available analyzers.`,
                    },
                  ),
                },
              ],
            };
          }
        } else if (!fanOut) {
          return {
            content: [
              {
                type: "text" as const,
                text: formatCortexData(
                  {
                    observable: { dataType, data, autoDetected },
                    analyzersRun: 0,
                    applicableAnalyzers: applicable.map((a) => a.name),
                    message: `No analyzers run. Pass an explicit \`analyzers\` allowlist (recommended), or set fanOut=true to run all applicable analyzers (up to ${cap}). Auto-fanout is opt-in because it submits this observable to multiple third-party services.`,
                  },
                ),
              },
            ],
          };
        }

        const capped = applicable.length > cap;
        const selected = applicable.slice(0, cap);

        // Step 2: Submit observable to each selected analyzer. Carry the
        // originating analyzer through Promise.allSettled so names always track
        // the correct analyzer even after filtering rejected results.
        const submissions = await Promise.allSettled(
          selected.map(async (analyzer) => {
            const job = await client.runAnalyzer(analyzer.id, {
              data,
              dataType: dataType!,
              tlp,
              pap,
            });
            return { analyzer: analyzer.name, jobId: job.id };
          }),
        );

        const submitted: Array<{ analyzer: string; jobId: string }> = [];
        const failed: Array<{ analyzer: string; error: string }> = [];
        submissions.forEach((r, i) => {
          if (r.status === "fulfilled") {
            submitted.push(r.value);
          } else {
            failed.push({
              analyzer: selected[i].name,
              error: r.reason instanceof Error ? r.reason.message : String(r.reason),
            });
          }
        });

        // Step 3: Wait for all jobs to complete. Carry the analyzer name
        // through so a rejected wait still attributes to the right analyzer
        // (indexing into `submitted` by position is order-aligned and robust).
        const reports = await Promise.allSettled(
          submitted.map(async ({ analyzer, jobId }) => {
            const report = await waitForToolReport(client, jobId, timeout);
            return { analyzer, jobId, report };
          }),
        );

        // Step 4: Aggregate results
        let analyzersFailed = failed.length;
        const allTaxonomies: Array<Taxonomy & { analyzer: string }> = [];
        const results: Array<{
          analyzer: string;
          jobId: string;
          status: JobReport["status"] | "Error";
          state?: "running";
          message?: string;
          taxonomies: string[];
        }> = [];

        reports.forEach((result, i) => {
          if (result.status === "fulfilled") {
            const { analyzer, jobId, report } = result.value;
            if (!report || report.status === "Waiting" || report.status === "InProgress") {
              results.push({
                jobId, analyzer, status: report?.status ?? "InProgress", state: "running",
                message: "Job is still running. Use cortex_get_job to check its status.",
                taxonomies: [],
              });
              return;
            }
            if (report.status === "Failure" || report.status === "Deleted") {
              analyzersFailed++;
            }
            const taxonomies = report.report?.summary?.taxonomies ?? [];
            taxonomies.forEach((t) =>
              allTaxonomies.push({ ...t, analyzer }),
            );
            results.push({
              analyzer,
              jobId,
              status: report.status,
              taxonomies: taxonomies.map(
                (t) =>
                  `[${t.level}] ${t.namespace}:${t.predicate} = ${t.value}`,
              ),
            });
          } else {
            analyzersFailed++;
            results.push({
              analyzer: submitted[i].analyzer,
              jobId: submitted[i].jobId,
              status: "Error",
              taxonomies: [
                `Error: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`,
              ],
            });
          }
        });

        // Summary by taxonomy level
        const levelCounts = {
          malicious: allTaxonomies.filter((t) => t.level === "malicious").length,
          suspicious: allTaxonomies.filter((t) => t.level === "suspicious").length,
          info: allTaxonomies.filter((t) => t.level === "info").length,
          safe: allTaxonomies.filter((t) => t.level === "safe").length,
        };

        const pending = results.filter((result) => result.state === "running");
        const accounting = {
          analyzersRun: submitted.length,
          analyzersFailed,
          analyzersSkippedByCap: capped ? applicable.length - selected.length : 0,
          cap,
          summary: levelCounts,
        };
        const payload = {
          pendingJobIds: pending.map((result) => result.jobId),
          observable: { dataType, data, autoDetected },
          ...accounting,
          results,
          submissionErrors: failed.length > 0 ? failed : undefined,
        };
        const isError = analyzersFailed === selected.length;
        if (pending.length === 0) return textResult(formatCortexData(payload), isError);

        // The ordinary result repeats polling instructions per pending job.
        // More than 500 such records already exceed the inner formatter's limit.
        if (pending.length <= 500) {
          const ordinary = tryFormatCortexResult(payload, isError);
          if (ordinary) return ordinary;
        }

        // The work deadline may have expired while waiting for reports. Honor
        // connection cancellation, while still returning recovery at that deadline.
        extra.signal.throwIfAborted();
        return textResult(formatCortexData({
          truncated: true,
          state: "running",
          pendingJobs: pending.length,
          pendingCursor: pendingRecovery.save(pending),
          expiresInSeconds: PENDING_TTL_MS / 1000,
          message: `Jobs are still running. Call ${PENDING_TOOL} with pendingCursor on this connection. Join chunk strings in order, then parse each line as JSON. Use cortex_get_job to poll the recovered job IDs.`,
          observable: {
            dataType: dataType.length <= 128 ? dataType : undefined,
            dataBytes: Buffer.byteLength(data),
            autoDetected,
          },
          ...accounting,
        }), isError);
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: formatCortexData(`Error analyzing observable: ${error instanceof Error ? error.message : String(error)}`),
            },
          ],
          isError: true,
        };
      }
    },
  );
  return pendingRecovery.clear;
}
