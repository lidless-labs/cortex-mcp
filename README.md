# cortex-mcp

## What it does

cortex-mcp connects a Model Context Protocol (MCP) client to Cortex. It can submit observables to analyzers, collect job reports and artifacts, and run responders on TheHive entities. It also exposes Cortex administration for analyzers, responders, organizations, and users.

## Install

The published package is `thehive-cortex-mcp@2.0.0`. It requires Node.js 20 or later. The source CI matrix covers Node.js 20, 22, 24, and 26. [Package manifest](package.json) · [CI workflow](.github/workflows/ci.yml)

```sh
npm install --global thehive-cortex-mcp@2.0.0
```

Set the variables below and configure your MCP client to launch `cortex-mcp` over stdio. The MCP handshake reports the name `cortex-mcp` and version `2.0.0`. To run the same version without a global install, configure the client to launch this command. [Stdio entry point](src/mcp-bin.ts) · [MCP server](src/mcp-server.ts)

```sh
npm exec --yes --package=thehive-cortex-mcp@2.0.0 -- cortex-mcp
```

`cortexctl` and `cortexctrl` run the same CLI. It can check Cortex status, list analyzers, submit a single observable, or look up a job. Run `cortexctl help` for the command list or `cortexctl mcp` to start the stdio server. [CLI source](src/cli.ts)

### Streamable HTTP

Set `CORTEX_MCP_TRANSPORT=http` to start the same binary over Streamable HTTP.
Configure `CORTEX_MCP_HTTP_TOKEN` with a random token of at least 32 characters,
distinct from both Cortex API keys. Connect to `http://127.0.0.1:3000/mcp`
and send the token in the bearer authorization header. The listener binds to
IPv4 loopback and accepts POST bodies up to 1 MiB. Use stdio for larger file
payloads.

## Configure

Set `CORTEX_URL` and `CORTEX_API_KEY` in the server process environment. Use the Cortex base URL without embedded credentials, a query string, or a fragment. Give the API key the Cortex permissions needed for the operations you use. [Configuration](src/config.ts) · [API client](src/client.ts)

```sh
export CORTEX_URL='https://cortex.example'
export CORTEX_API_KEY='replace-with-api-key'
```

| Variable | Default | Use |
| --- | --- | --- |
| `CORTEX_SUPERADMIN_KEY` | Unset | Enables the organization and user tools with a Cortex superadmin key. The client also uses this key for worker definition requests when configured. |
| `CORTEX_VERIFY_SSL` | `true` | Verifies Cortex TLS certificates. For a private CA, set `NODE_EXTRA_CA_CERTS` to the CA bundle before Node starts. Setting `CORTEX_VERIFY_SSL=false` disables verification for Cortex requests. |
| `CORTEX_TIMEOUT` | `30` | Cortex API request timeout in seconds. Accepts integers from 1 to 300. MCP tool deadlines also apply. |
| `CORTEX_MCP_TRANSPORT` | `stdio` | Set to `http` to start the loopback Streamable HTTP listener. |
| `CORTEX_MCP_HTTP_TOKEN` | Unset | Required for HTTP. Set a bearer token of at least 32 characters, distinct from the Cortex API keys. |
| `CORTEX_MCP_HTTP_PORT` | `3000` | Loopback HTTP listener port. |
| `CORTEX_MCP_STDIO_LONG_WAITS` | `false` | Set to `true` to allow longer requested waits over stdio. |
| `CORTEX_MODE` | `read-only` | Set to `write` to submit analysis or change Cortex state. |
| `CORTEX_ALLOW_DESTRUCTIVE` | Off | Set to `1` to allow responder execution and deletions in write mode. The MCP call also requires confirmation. |
| `CORTEX_FILE_BASE_DIR` | Unset | Base directory for local files submitted through `filePath`. |
| `CORTEX_MAX_FANOUT` | `10` | Maximum analyzer submissions per bulk call. Accepts a positive safe integer. |
| `CORTEX_ALLOW_PRIVATE_TARGETS` | `false` | Set to `true` to permit private, unresolved, or special-purpose observable targets. |
| `CORTEX_ALLOW_INSECURE_REMOTE_HTTP` | `false` | Set to `true` to allow a remote Cortex URL over HTTP. HTTPS is required otherwise. Literal loopback HTTP is allowed. |

## Tools

The server registers **32 tools**. Use `cortex_list_analyzers` to discover enabled analyzers, `cortex_get_job_report` to read a report, and `cortex_get_job_artifacts` to retrieve extracted artifacts. [Tool registration](src/mcp-server.ts)

<details>
<summary>Tool inventory</summary>

| Area | Tools |
| --- | --- |
| Status | `cortex_get_status` |
| Analyzers | `cortex_list_analyzers`, `cortex_get_analyzer`, `cortex_run_analyzer`, `cortex_run_analyzer_by_name`, `cortex_run_analyzer_file` |
| Analyzer configuration | `cortex_list_analyzer_definitions`, `cortex_enable_analyzer`, `cortex_update_analyzer`, `cortex_disable_analyzer` |
| Jobs | `cortex_get_job`, `cortex_get_job_report`, `cortex_wait_and_get_report`, `cortex_list_jobs`, `cortex_get_job_artifacts`, `cortex_delete_job`, `cortex_cleanup_jobs` |
| Responders | `cortex_list_responders`, `cortex_run_responder`, `cortex_list_responder_definitions`, `cortex_enable_responder`, `cortex_disable_responder` |
| Bulk analysis | `cortex_analyze_observable`, `cortex_get_pending_jobs` |
| Organizations | `cortex_list_organizations`, `cortex_get_organization`, `cortex_create_organization`, `cortex_update_organization` |
| Users | `cortex_list_users`, `cortex_get_user`, `cortex_create_user`, `cortex_renew_user_key` |

</details>

### Bulk analysis and report waits

`cortex_analyze_observable` uses the supplied data type or infers it from the observable. It filters the analyzers returned by Cortex to those that support that type. Pass an `analyzers` allowlist of case-insensitive name substrings or set `fanOut=true` to opt in to submissions across applicable analyzers. The allowlist takes precedence when supplied with entries. `maxAnalyzers` can lower the per-call cap below `CORTEX_MAX_FANOUT`. [Bulk handler](src/tools/bulk.ts) · [Analyzer listing](src/client.ts)

```mermaid
flowchart TD
    Type[Use or detect observable type] --> Select[Filter returned analyzers and apply the cap]
    Select --> Submit[Submit to selected analyzers concurrently]
    Submit -->|Successful job IDs| Wait[Wait for reports concurrently]
    Wait --> Summarize[Summarize report taxonomies and job outcomes]
```

By default, MCP tool calls have up to 55 seconds for Cortex requests and
result preparation. The two wait tools have up to 50 seconds. When a job is
still running, the tool returns its ID. Poll with `cortex_get_job` and fetch
completed reports with `cortex_get_job_report`. HTTP applies a separate
55-second deadline to an authorized POST, including body reading.
Cancellation stops supported local I/O. Submitted jobs continue in Cortex.
With `CORTEX_MCP_STDIO_LONG_WAITS=true`, stdio wait tools honor requested
waits of 1 to 3,600 seconds and default to 300 seconds.
[Job tools](src/tools/jobs.ts) · [API client](src/client.ts)

If a bulk result exceeds the output limit, pass its `pendingCursor` to
`cortex_get_pending_jobs` on the same MCP connection within five minutes.
Follow each `nextCursor` until it is null. Join the decoded `chunk` strings
in order, then parse each line as JSON to recover job IDs, analyzer names,
and statuses. A record can span pages.

## Safety

- Read-only mode allows status checks, listings, report reads, and job searches. Analysis submissions, worker configuration changes, and organization and user mutations require `CORTEX_MODE=write`. The CLI uses the same write gate for analysis submissions.
- Running `cortex_run_responder`, deleting jobs, or removing analyzers or responders requires write mode, `CORTEX_ALLOW_DESTRUCTIVE=1`, and `confirm=true`. `cortex_cleanup_jobs` previews by default. Deleting matches requires `dryRun=false` and the same gates.
- Creating a user and locking an organization require `confirm=true` in addition to write mode. `cortex_renew_user_key` also requires confirmation and an operator-configured credential store. The shipped stdio entry point has no store, so rotation stops before contacting Cortex.
- `cortex_run_analyzer_file` accepts `fileBase64` or a path to a regular file within `CORTEX_FILE_BASE_DIR`. Setting the base directory enables path-based reads. Cortex can pass submitted data to third-party analyzer services.
- Cortex responses are capped at 4 MiB. Formatted tool and resource data fits within 64 KiB. The shared kit caps serialized tool results at 90,000 UTF-8 bytes and marks truncated results. JSON request bodies have a 1 MiB limit, file uploads a 10 MiB limit, and incoming stdio message lines a 16 MiB limit.

[API gates](src/client.ts) · [Tool handlers](src/tools/) · [Result formatting and limits](src/safety.ts) · [Stdio limits](src/transport.ts)

## Why not cortex4py or clicking analyzers in the Cortex UI?

| Approach | Multi-analyzer enrichment | Responder safety | Local CLI included |
| --- | --- | --- | --- |
| **cortex-mcp** | Submits an observable across matching analyzers and aggregates one verdict | Responders confirm-gated by default | Yes (`cortexctrl`) |
| `cortex4py` | Python SDK requiring custom polling loops | Caller implements safety checks | No |
| Cortex Web UI | Click each analyzer job manually | Manual review per click | No |

Use `cortex4py` inside custom Python automation pipelines. Use `cortex-mcp` when you want an AI client or terminal operator (`cortexctrl`) to detonate an IP, domain, URL, or hash across your configured Cortex analyzers and return one structured verdict while keeping responders gated.

## FAQ

**Can an AI agent trigger active Cortex responders automatically?**
No. Responder execution is gated behind explicit opt-in and confirmation controls so read-only enrichment stays safe.

**Does `cortex-mcp` require TheHive to run?**
No. It talks directly to your Cortex API (`CORTEX_URL` and `CORTEX_API_KEY`) and also pairs cleanly with `thehive-mcp`.

**Does `cortex-mcp` work with Claude Code, Claude Desktop, Cursor, and Codex?**
Yes. Configure `npx -y thehive-cortex-mcp` over stdio.

## Part of Lidless Labs

`cortex-mcp` is maintained by [Lidless Labs](https://lidless.dev) ([GitHub](https://github.com/lidless-labs)). Related SOC and IR tools:

- [thehive-mcp](https://github.com/lidless-labs/thehive-mcp) - TheHive 5 case management, alerts, and observables over MCP
- [misp-mcp](https://github.com/lidless-labs/misp-mcp) - MISP threat intelligence events and IOC correlation over MCP
- [wazuh-mcp](https://github.com/lidless-labs/wazuh-mcp) - read-only Wazuh SIEM/XDR alerts, agents, and CVE queries over MCP
- [soc-stack](https://github.com/lidless-labs/soc-stack) - one-command Proxmox SOC lab with Wazuh, TheHive, Cortex, MISP, Zeek, and Suricata
- [mitre-mcp](https://github.com/lidless-labs/mitre-mcp) - local MITRE ATT&CK mapping and detection-gap analysis

## Development

Run these commands from a source checkout. The verifier runs type checking, offline tests, and the build. [Verification script](scripts/verify)

```sh
npm ci
./scripts/verify
```

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [MIT License](LICENSE)
