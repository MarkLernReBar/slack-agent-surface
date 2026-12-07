# slack-agent-surface

**Deterministic pre-delivery guards catch Slack's 8 silent Block Kit HTTP 400 traps, absorb mobile double-tap HITL races, recover stale deploy cards, and keep native `agents.sessions.*` streams un-wedged.**
`slack-agent-surface` provides pure TypeScript validation, interaction firewalling, stream title humanization, screen-reader fallback preservation, conversation-bound approval routing, and verified file upload receipts on Node 22+ with zero runtime dependencies.

[![CI](https://github.com/MarkLernReBar/slack-agent-surface/actions/workflows/ci.yml/badge.svg)](https://github.com/MarkLernReBar/slack-agent-surface/actions/workflows/ci.yml)
![Node 22+](https://img.shields.io/badge/node-22%2B-blue)
![Tests: 78 passed](https://img.shields.io/badge/tests-78%20passed-brightgreen)
![Deps: zero runtime deps](https://img.shields.io/badge/deps-zero%20runtime%20deps-informational)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

## Why standard approaches break

Slack rejects malformed Block Kit payloads whole with vague HTTP 400 errors, delivers duplicate button clicks on mobile retries, retains old card attachments on `chat.update`, and leaves agent sessions stuck in `processing` when approval interrupts or stops race with status clears.

| Failure mode | What naive setups do | What slack-agent-surface guarantees mechanically |
| --- | --- | --- |
| Eight silent Block Kit HTTP 400 traps | Send `plan.title` as a text object, mix `plan` with standalone `task_card`, nest `data_table`/`markdown` in `container`, put markdown or links in table cells, post `alert` in messages, omit `dispatch_action: true` on message inputs, pair `hasAccent` with rich blocks, or exceed block/carousel/table/chart caps. Slack drops the entire message. | `validateSlackBlocks` checks all 8 constraints (`C1` through `C8`) plus configurable `forbiddenTerms` before delivery, pointing at the exact failing block path. `clampBlocksForSurface` trims over-limit arrays to `softLimit - 1` plus a summary context block. |
| Mobile double-tap HITL races | Dispatch every incoming Slack action straight to the mutation handler, so a 250ms mobile retry executes an approval or undo twice while a naive global debounce swallows legitimate HITL modal confirmations. | `createInteractionFirewall` isolates configurable `<namespace>.hitl.` and `confirm_write` actions (`hitl_passthrough`), debounces identical `(actor, action, intent)` clicks inside `lockWindowMs`, and lets distinct actors proceed. |
| Stale deploy cards crash handlers | Ephemeral `intent_id` registries clear on deploy or restart, so clicking an older Slack card throws an unhandled error into the workspace. | `createInteractionFirewall` resolves `intent_id` for stateful mutations (`approve`, `edit`, `undo`) and emits one deterministic `stale_intent` recovery response while allowing stateless navigation actions through. |
| Wedged `agents.sessions.*` streams and raw tool leaks | Writing `suspended` inside an interrupt handler gets overwritten by the renderer's final empty composer clear (`active`), and raw snake_case tool names leak into `chat.appendStream` task titles and `:wrench:` rows. | `createSuspendGuard` orders `suspended` strictly after the final clear, `installTaskTitleHumanizer` rewrites `task_update`, `:wrench:`, and composer titles via allowlisted labels, and `makeStopHandler` aborts the exact `<channelId>::<threadTs>` live run. |
| Truncated screen-reader text and ghost attachments | Adapters cut top-level `text` to 150 characters for notifications, hiding table cells from screen readers, and omit `attachments: []` on `chat.update`, leaving old accented cards attached beneath new blocks. | `installSlackAccessibility` binds the full explicit root `fallbackText` (up to Slack's 40,000-char ceiling) per call in `AsyncLocalStorage` and clears `attachments: []` on non-accent block replacements. |

## Verify in 30 seconds

Install dev dependencies, run TypeScript type-checking, execute the 78-test Vitest suite, and run the offline demonstration in under one second with zero Slack tokens:

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm demo
```

Exact output from running `pnpm demo`:

```text
1. EIGHT SILENT BLOCK KIT HTTP 400 TRAPS + CONFIGURABLE LEAK SCANNER
   ok:            false
   error count:   12
   caught codes:  C1_PLAN_TASK_CARD_MIX, C1_PLAN_TITLE_NOT_STRING, C2_CONTAINER_INVALID_CHILD, C3_TABLE_CELL_MARKDOWN_OR_LINK, C4_ALERT_FORBIDDEN_IN_MESSAGE, C5_MESSAGE_INPUT_MISSING_DISPATCH, C6_PLAN_RAW_TOOL_NAME, C6_PLAN_TOO_MANY_MILESTONES, C7_ACCENT_WITH_RICH_BLOCKS, C8_BLOCK_LIMIT_EXCEEDED, FORBIDDEN_TERM_LEAK

2. SURFACE CLAMPING (38 blocks -> 30-block message soft limit)
   input blocks:  38
   output blocks: 30 (valid=true)

3. PRE-SINK INTERACTION FIREWALL (mobile double-tap, HITL isolation, stale deploy)
   first click:        dispatched (executions=1)
   250ms double-tap:   debounced (executions=1)
   HITL action:        hitl_passthrough (handled=false)
   stale deploy card:  stale_intent ("This action expired after a restart or update. Refresh the card to continue.")

demo complete: 8 Block Kit traps, leak scan, clamping, debounce, and stale recovery verified offline
```

Exact test suite summary (`pnpm test`):

```text
 Test Files  8 passed (8)
      Tests  78 passed (78)
```

## Architecture and core mechanics

Incoming Slack actions pass through the interaction firewall and conversation-bound approval guard before reaching the agent runtime. Outgoing blocks, streams, status writes, and file uploads pass through pure wire-boundary wrappers before touching Slack's Web API.

```mermaid
flowchart LR
    IN["Incoming Slack click / stop / feedback"]
    FW["createInteractionFirewall<br/>HITL bypass, 1s debounce, stale intent recovery"]
    APP["prepareApprovalRun + executeGuardedApprovalRun<br/>strip spoofed aliases, hoist principal, bind conversation"]
    RUN["AgentRunRegistry<br/>exact channel::thread live clone tracking"]
    VAL["validateSlackBlocks + clampBlocksForSurface<br/>8 Block Kit constraints + forbiddenTerms scan"]
    UX["installSlackAccessibility + installTaskTitleHumanizer<br/>full fallbackText, attachment clear, tool titles, suspend guard"]
    OUT["Slack Web API<br/>chat.postMessage, chat.update, chat.appendStream, agents.sessions.*"]

    IN --> FW --> APP --> RUN
    RUN --> VAL --> UX --> OUT
```

### TypeScript API example

```ts
import {
	clampBlocksForSurface,
	createInteractionFirewall,
	validateSlackBlocks,
} from "slack-agent-surface";

const check = validateSlackBlocks(blocks, {
	surface: "message",
	hasAccent: false,
	forbiddenTerms: [
		"ProjectOrion",
		{ pattern: /\bARCH-\d+\b/, message: "architecture ticket (ARCH-N)" },
	],
});
const safeBlocks = check.ok ? blocks : clampBlocksForSurface(blocks, "message");

const firewall = createInteractionFirewall({
	namespace: "agent",
	lockWindowMs: 1000,
	resolveIntent: (intentId) => intentStore.get(intentId) ?? null,
	onAction: async (event, payload, storedIntent) => {
		return dispatchAction(event, payload, storedIntent);
	},
});
```

### Module overview

1. **`src/block-validator.ts`.** Validates `C1` through `C8` across `message`, `modal`, and `home` views, scans visible strings against caller-supplied `forbiddenTerms` while ignoring control keys (`block_id`, `action_id`, `task_id`), and clamps oversized arrays with `clampBlocksForSurface`.
2. **`src/interaction-firewall.ts`.** Parameterizes action namespaces (default `agent.*` plus `agent.hitl.` and `confirm_write`), absorbs rapid duplicate clicks on `(actor, action, intent)`, and recovers expired stateful intents cleanly.
3. **`src/slack-experience.ts` and `src/agent-runs.ts`.** Humanizes `chat.appendStream` `task_update` chunks, `:wrench:` status rows, and composer status lines. Orders `agents.sessions.setStatus("suspended")` after the final empty-status clear via `createSuspendGuard`, validates channel IDs and timestamps for `agents.sessions.*`, records fail-closed feedback receipts, and routes `agent_session_stopped` to the exact active `<channelId>::<threadTs>` run.
4. **`src/slack-accessibility.ts`.** Preserves untruncated explicit `fallbackText` (up to 40,000 characters) per concurrent call with `AsyncLocalStorage` and sends `attachments: []` on full non-accent block updates.
5. **`src/step-labels.ts`.** Converts tool calls into plain present/past/failure sentences via caller-configured tool and entity registries without echoing unrecognized entity strings or raw tool names, detects refusal results via `didNotGoThrough`, and generates capped follow-up prompts.
6. **`src/approval-agent.ts`.** Strips caller-spoofed approval keys, hoists `reserved:trusted-principal` out of model-visible `context` into `forwardedProps`, enforces conversation-bound `checkpoint_thread_id` matching, and scopes authenticated clicker and revision grants with `AsyncLocalStorage`.
7. **`src/slack-file-receipts.ts` and `src/sender-context.ts`.** Verifies single-file `filesUploadV2` completions (`F...` ID and HTTPS `*.slack.com/files/<USER>/<ID>` permalink) without double uploads, and formats requesting user attribution context.

## Project layout

```text
src/
  types.ts                 framework-agnostic Slack Web API and adapter interfaces
  agent-runs.ts            live-run registry and <channelId>::<threadTs> key parsers
  block-validator.ts       8 Block Kit constraints, configurable leak scanner, surface clamp
  interaction-firewall.ts  pre-sink HITL isolation, double-tap debounce, stale-intent recovery
  slack-experience.ts      title humanizer, suspend guard, agents.sessions.*, feedback, stop handler
  slack-accessibility.ts   AsyncLocalStorage fallbackText preservation and attachment clearing
  step-labels.ts           configurable step narration, refusal detection, follow-up prompts
  approval-agent.ts        principal hoisting, approval grant scopes, conversation-bound resume
  slack-file-receipts.ts   strict filesUploadV2 receipt validation
  sender-context.ts        platform-neutral requester attribution
  *.test.ts                colocated Vitest suites (8 files, 78 tests)
examples/
  demo.ts                  offline demonstration of all 8 traps, leak scan, clamping, and firewall
```

## Development

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm demo
```

<!-- PORTFOLIO_STACK_START -->
## Part of the Proof-Carrying Agents stack

This repository is one layer of a modular open-source stack for auditable AI agents published under [`MarkLernReBar`](https://github.com/MarkLernReBar).

| Layer | Repository | Mechanical guarantee |
| --- | --- | --- |
| Tool refusals | [tool-refusal-boundary](https://github.com/MarkLernReBar/tool-refusal-boundary) | Blocks secret-shaped tool inputs before parsing and formats validation refusals by type and size only with zero echoed bytes. |
| Slack runtime | [slack-agent-surface](https://github.com/MarkLernReBar/slack-agent-surface) | Catches Slack's 8 silent Block Kit HTTP 400 traps, blocks mobile double-tap HITL races, and manages native `agents.sessions.*` lifecycles. |
| Web evidence | [evidence-web](https://github.com/MarkLernReBar/evidence-web) | Separates "the page said no" from "the page was never read" across SSRF redirects, 200 CAPTCHAs, engine shedding, and unhydrated JS shells. |
| Typed decisions | [decision-spec](https://github.com/MarkLernReBar/decision-spec) | Makes hallucinated citations unrepresentable via selection over generation, probability-mass scoring, abstention, and conformal calibration. |
| Mail identity | [mail-oracle](https://github.com/MarkLernReBar/mail-oracle) | Stops blind email guessing with async RFC 1035 DNS, RFC 7505 Null-MX fail-open, a 4-tier Rosetta Stone lattice, and zero-false-verified receipts. |
| OSINT procedures | [measured-osint-skills](https://github.com/MarkLernReBar/measured-osint-skills) | Encodes holdout-measured website binding, email pattern recovery, identity resolution, and retrieval refusal contracts as portable `SKILL.md` modules. |
| Tool security | [mcp-grant-proxy](https://github.com/MarkLernReBar/mcp-grant-proxy) | Enforces zero-secret stdio MCP isolation with single-use HMAC-SHA256 grants, redacted Run Capsules, and turn byte budgets. |
| Replay audit | [agui-replay-ledger](https://github.com/MarkLernReBar/agui-replay-ledger) | Binds AG-UI streams to tamper-evident hash-chained ledgers, HMAC replay cursors, and strict filesystem permission profiles. |
| Agent evals | [agent-behavior-eval](https://github.com/MarkLernReBar/agent-behavior-eval) | Runs paired A/B workspace evaluations with negative controls, strict metric parsing, and null-replay calibration. |
| Capacity math | [survive-cap](https://github.com/MarkLernReBar/survive-cap) | Projects right-censored Kaplan-Meier survival capacity with fail-closed SHA-256 snapshot commits. |
| Repo invariants | [arch-check](https://github.com/MarkLernReBar/arch-check) | Enforces AST import boundaries, repo-verified YAML claim linting, and silent-exception blocks in CI. |
| Transactional effects | [django-tenant-outbox](https://github.com/MarkLernReBar/django-tenant-outbox) | Guarantees effect-once tenant-scoped side effects with pre-effect authority validators and DLQ reconciliation. |
| Cron gating | [bb-change-gate](https://github.com/MarkLernReBar/bb-change-gate) | Skips unchanged agent cron ticks at zero LLM cost using `flock`-locked SHA-256 hashing and mutation coalescing. |
<!-- PORTFOLIO_STACK_END -->

## License

MIT License. Copyright (c) 2026 Mark Lerner. See [LICENSE](LICENSE).
