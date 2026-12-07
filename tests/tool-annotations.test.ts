import { assertToolAnnotations } from "@lidless-labs/effect-operator-kit";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, it } from "vitest";
import { createCortexMcpServer } from "../src/mcp-server.js";

const readOnlyTools = [
  "cortex_get_analyzer",
  "cortex_get_job",
  "cortex_get_job_artifacts",
  "cortex_get_job_report",
  "cortex_get_organization",
  "cortex_get_pending_jobs",
  "cortex_get_status",
  "cortex_get_user",
  "cortex_list_analyzer_definitions",
  "cortex_list_analyzers",
  "cortex_list_jobs",
  "cortex_list_organizations",
  "cortex_list_responder_definitions",
  "cortex_list_responders",
  "cortex_list_users",
  "cortex_wait_and_get_report",
];

const writeTools = [
  "cortex_analyze_observable",
  "cortex_enable_analyzer",
  "cortex_run_analyzer",
  "cortex_run_analyzer_by_name",
  "cortex_run_analyzer_file",
  "cortex_update_analyzer",
];

const approvalRequiredTools = [
  "cortex_cleanup_jobs",
  "cortex_create_organization",
  "cortex_create_user",
  "cortex_enable_responder",
  "cortex_renew_user_key",
  "cortex_run_responder",
];

const idempotentApprovalRequiredTools = [
  "cortex_delete_job",
  "cortex_disable_analyzer",
  "cortex_disable_responder",
  "cortex_update_organization",
];

it("publishes explicit approval annotations for every Cortex tool in tools/list", async () => {
  const server = createCortexMcpServer({ config: {
    url: "https://cortex.example.com",
    apiKey: "example-key",
    mode: "read-only",
    verifySsl: true,
    timeout: 1000,
    allowDestructive: false,
    maxFanout: 10,
  } });
  const client = new Client({ name: "annotation-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools, nextCursor } = await client.listTools();

    assertToolAnnotations(new Map(tools.map(({ name, annotations }) => [name, annotations])));
    expect(nextCursor).toBeUndefined();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      ...readOnlyTools, ...writeTools, ...approvalRequiredTools, ...idempotentApprovalRequiredTools,
    ].sort());

    const expectedGroups = [
      { names: readOnlyTools, readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      { names: writeTools, readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      { names: approvalRequiredTools, readOnlyHint: false, destructiveHint: true, idempotentHint: false },
      { names: idempotentApprovalRequiredTools, readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    ];
    const expectedAnnotations = Object.fromEntries(expectedGroups.flatMap(({ names, ...hints }) =>
      names.map(name => [name, { ...hints, openWorldHint: name !== "cortex_get_pending_jobs" }]),
    ));
    expect(Object.fromEntries(tools.map(({ name, annotations }) => [name, annotations])))
      .toEqual(expectedAnnotations);
  } finally {
    await client.close();
    await server.close();
  }
});
