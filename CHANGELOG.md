# Changelog

All notable changes to cortex-mcp are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project aims
to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-12-02

MCP and CLI writes require `CORTEX_MODE=write`. Destructive deletions also
require `CORTEX_ALLOW_DESTRUCTIVE=1`. Administration and cleanup tools that
require confirmation check it before making changes. Key rotation uses a
credential store adapter and returns only a store reference and fingerprint.

### Added

- Added `cortex_update_analyzer` to update an enabled analyzer's name,
  configuration, rate limits, and job cache. Configuration updates preserve
  existing settings and the tool reports changed keys without returning values.
- Analyzer type filtering now uses Cortex's server-side endpoint, with a local
  fallback for older Cortex versions. Analyzer, user and organization lists
  support paging with `limit` and `offset`.

### Fixed

- The npm package retains the published command names and TypeScript
  declarations. The MCP executable uses its dedicated entry point.
- Updated the locked `cross-spawn` resolution to 7.1.2.
- Restored the published `cortexctrl` and `cortexctl` commands for status, analyzer
  listing, single-analyzer submission, job lookup and MCP stdio. Analyzer
  submission requires `CORTEX_MODE=write` and uses the MCP target policy.
- The CLI and MCP server now report the version from the package manifest.
- Preserve the published library exports and both MCP launch paths.
- Fixed the npm quickstart for packages with multiple commands.
- Excluded jobs with unknown timestamps from age-based cleanup.
- Fixed HTTP requests using a custom dispatcher on Node 26.
- Classified HTTP URLs before email addresses and counted failed analyzer jobs in bulk results.
- Buffered complete stdio frames and accepted CRLF at the message size limit.
- State-changing requests now require `CORTEX_MODE=write`. Destructive deletion
  paths require destructive permission, and additional administration and cleanup
  actions require explicit confirmation.
- Key retrieval has been removed. Key rotation requires an approved credential
  store adapter and returns only a store reference and fingerprint.
- External data is framed and bounded, upstream error bodies are omitted, and
  request, response and upload sizes are limited.
- Network observable submissions validate destinations with bounded DNS checks.
  Worker network policy remains necessary for redirects and later DNS changes.
- Installer credentials use silent input, stdin transfer and systemd credentials.
  CI actions are pinned and tag publishing uses OIDC with provenance.
- Invalid timeout, base URL, SSL-verification and fanout settings fail at startup
  with the variable name in the error. Existing defaults are unchanged.
- Job searches send pagination and sorting in URL query parameters. Unfiltered
  job listing, cleanup previews and the recent-jobs resource use an empty query.
- CLI analysis accepts supported observable types and decimal TLP and PAP values.
  CLI text arguments use the same length limit as MCP tools.
- `cortex_wait_and_get_report` and the report wait in `cortex_analyze_observable`
  now wait for the requested `timeout` instead of failing after `CORTEX_TIMEOUT`
  (30 seconds by default). The wait-report request allows the requested wait plus
  10 seconds, and waits of 300 seconds or more are no longer cut off by the HTTP
  client's built-in 300-second header and body timeouts.
- CI now fails when `npm test` fails. The test step no longer sets
  `continue-on-error`, so a failing suite blocks the tag-triggered npm publish
  job, which depends on the test job.

### Added

- Maintainer-health docs: `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`,
  GitHub issue forms (`bug`, `feature`, `config`), and a pull request template
  with a no-PII / safety-gate checklist.
- This changelog.

### Changed

- Rewrote the README to lead with what the server is, why it exists, and how it
  differs; added a copy-paste MCP client config using `npx -y thehive-cortex-mcp`,
  a prominent website link, and "Why not something else?" / "What cortex-mcp is
  not" sections. Documentation only; no change to the server, tools, or behavior.

## [1.2.0]

### Added

- 31 MCP tools spanning the Cortex API: status, analyzers, analyzer definitions,
  jobs, responders, responder definitions, bulk analysis, and superadmin
  organization/user management.
- 4 MCP resources and 4 guided prompts (analyze-observable, investigate-ioc,
  setup-cortex, triage-alert).
- Observable data-type auto-detection and capped analyzer fan-out
  (`CORTEX_MAX_FANOUT`).
- Safety gates: confirmation-required destructive tools, responder execution
  behind `CORTEX_ALLOW_DESTRUCTIVE`, `CORTEX_FILE_BASE_DIR`-confined file reads,
  and scoped SSL verification.

[Unreleased]: https://github.com/lidless-labs/cortex-mcp/compare/v2.0.0...HEAD
[2.0.0]: https://github.com/lidless-labs/cortex-mcp/compare/v1.3.3...v2.0.0
[1.2.0]: https://github.com/lidless-labs/cortex-mcp/releases/tag/v1.2.0
