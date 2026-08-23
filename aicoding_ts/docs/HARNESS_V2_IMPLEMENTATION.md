# Harness Platform V2 implementation status

This repository now contains an executable V2 foundation rather than a mock API surface.

## Available now

- `HarnessRunSpec` and `HarnessEventV1` protocol definitions with a JSON Schema 2020-12 source.
- SQLite/WAL event ledger with monotonic per-run sequences, UUIDv7 event IDs and resumable SSE.
- Run create/get/events/inbox/cancel/resume/fork/rewind routes under `/api/v2/harness`.
- The Run GET projection now returns terminal `result`/`output`, usage, workspace provenance and the last event sequence,
  including backward-compatible projection of ledgers written before normalized V2 payloads were introduced.
- Native Agent events are emitted with normalized V2 fields (`payload.text`, `payload.tool`, `payload.result`,
  `payload.usage`) while retaining `legacyEvent` during the V2.0 migration window.
- Persistent approval records and an approval resolution route.
- Approval timeout/expiry, live-waiter validation and startup recovery that fails orphaned queued/running runs.
- Plugin setup/dispose lifecycle and immutable run configuration hashes.
- `native` and `claude-code` profiles. `claude-sdk` fails loudly until the official SDK provider is installed.
- Claude project discovery for memory, rules, settings, skills, legacy commands, agents and MCP. The compatibility
  report distinguishes executable translations from scan-only unsupported features.
- Compatibility report and hash-bound workspace trust APIs.
- Enforced deny/ask/allow permission merging for ordinary tools, plan/dontAsk/auto/bypass mode guardrails, project
  skill trust gating, and fail-closed Run-level `tools`/MCP declarations.
- Steering/context/follow-up inbox messages are injected at the next model boundary; interrupt propagates through
  the existing abort signal.
- Automatic pre-run code/conversation checkpoints. Rewind warns that external side effects are not reversible.
- Path containment and symlink/junction escape protection, read-before-write version checks, safe session IDs,
  strict command confirmation, process-tree timeout cleanup, SSRF checks and optional bearer-token RBAC.
- A native evaluation `harness_v2` adapter that creates one Run/Attempt/Session per sample, requires a terminal
  event, preserves provenance and does not duplicate streamed/final text. Failed samples now fail the evaluation Run.
- stdio MCP requires explicit trusted-local opt-in, uses one stdout listener per process, and is terminated when the
  server is removed. MCP UI values are escaped before HTML rendering.

## Runtime configuration

- `HARNESS_API_TOKEN`: administrator bearer token. Required when `NODE_ENV=production`.
- `HARNESS_READONLY_TOKEN`: optional GET-only bearer token.
- `ALLOW_PRIVATE_MCP_NETWORK=true`: development-only override for private/loopback HTTP MCP servers.
- `ALLOW_STDIO_MCP=true`: enables trusted local stdio MCP commands. It is disabled by default.
- DeepSeek V4 Flash: put `DEEPSEEK_API_KEY` in the ignored `aicoding_ts/.env`; `LLM_PROVIDER=deepseek`
  defaults to `deepseek-v4-flash` at `https://api.deepseek.com`. Run `npm run check:model` before startup.
- The existing model provider variables must resolve to a real model. Harness V2 rejects `mock` as success.
- RunSpec configuration objects reject raw API keys, tokens, passwords and authorization values; use `secretRef`.
  Until per-Run providers are implemented, a requested model/provider must match the active runtime exactly so A/B
  provenance cannot claim a model that was not actually executed.

## Deliberately not claimed as complete

- The official Claude Agent SDK package/provider is not vendored. Selecting `claude-sdk` returns an explicit error.
- Rootless OCI isolation, PostgreSQL, Redis/Celery, OIDC, distributed crash recovery and secret-manager-backed
  `secretRef` resolution require deployment infrastructure that is not present in this repository.
- Full Agent Teams, worktree-isolated write subagents, ACP/plugin marketplace and the complete V2 Workbench remain
  later feature-flagged product work. The current runtime records unsupported/dangerous compatibility fields instead
  of silently ignoring or pretending to execute them.
- Claude Hooks, `.claude/agents`, `.mcp.json` execution, the `auto` model classifier, context compaction and official
  Claude SDK behavior are not implemented. They are reported as unsupported or remain deterministic-safe fallbacks.
- Evaluation Runs can request `workspace.isolation=copy`. The runtime creates a bounded independent Attempt copy,
  independent ToolGateway/AgentCore/Skills and checkpoint storage, and records the retained artifact path. Sessions
  and the event database remain process-scoped; production still needs worktree/container isolation and artifact GC.

## Review-driven delivery plan

### P0.5 — make Attempts truly isolated

1. Replace the remaining module-level session/event singletons with a `ProjectRuntimeContext` keyed by canonical root.
2. Upgrade the implemented bounded Attempt copy to Git worktrees/rootless containers, add ArtifactManifest export and
   recoverable retention/garbage collection.
3. Add `secretRef` resolution and outbound allowlists to evaluation HTTP adapters; never persist resolved secrets in
   RunSpec, events or result snapshots.
4. Add an approval listing endpoint and explicit recovery policy. Unknown side effects remain failed, never retried.

### P1 — Claude Code behavioral compatibility

1. Implement the trusted Hook pipeline in documented order, with command/HTTP/prompt/agent budgets, timeouts and
   recursion limits. Until then Hooks remain scan-only.
2. Add managed/user/session settings sources and a provenance-aware permission explanation API.
3. Apply active Skill tool restrictions at execution time and implement the `auto` classifier only for `ask` results.
4. Add artifact-first context cleanup and complete-turn compaction with invariant tests for tool-call/result pairing.

### P2 — Subagents and Claude SDK differential testing

1. Add fresh-context subagents with parent budget/cancellation propagation and optional write worktrees.
2. Integrate the official Claude Agent SDK as an optional provider that fails loudly when unavailable.
3. Run deterministic differential fixtures across `native`, `claude-code` and `claude-sdk` for permissions, hook
   order, terminal state, checkpoint lineage and tool-result ordering.

### P3 — evaluation and Workbench GA

1. Generate TS/Python protocol types from the JSON Schema and validate every ingress/egress payload.
2. Persist dataset/image/price/git/config hashes and retry lineage as first-class Attempts; add paired confidence
   intervals, pass@k, patch correctness, intervention, safety, stability and cost/latency metrics.
3. Build the unified Workbench views for compatibility, permissions, hooks, checkpoints, subagents, replay and A/B
   provenance, then move production storage/workers to PostgreSQL + Redis/Celery + rootless OCI.

## Verification

The DeepSeek-backed smoke story has been exercised end to end: model discovery succeeded for
`deepseek-v4-flash`, a `native` Run used `read_file`, completed a 14-event ledger, returned usage, and removed its
non-retained Attempt copy. The Python `HarnessV2Adapter` independently created another Run/Attempt/Session, consumed
the resumable SSE ledger and recovered the exact answer, tool call, token usage, profile/config hash and workspace
provenance.

```text
cd aicoding_ts
npm test
npm run typecheck
npm run build:web

cd step2_2/backend
python -m unittest discover -s tests -v

cd step2_2/frontend
npm run build
```
