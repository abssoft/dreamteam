---
name: agent-usage
description: Manual-only usage collector for one finished agent launch or the whole current session (working time, exact runtime tokens, cache read/write, steps, and official model-token tariff cost). Invoke only on an explicit request or from a workflow that names this skill; never auto-trigger on ordinary work.
---

# Agent Usage

The bundled collector reads local Codex rollout logs, Claude Code transcripts or Antigravity conversation transcripts. It reports one finished launch, several finished launches as one table when `launches` is passed, or the whole hosting session when both are omitted. Hosting workflows and humans call it; roles never do.

The main report is a request ledger built from runtime usage. Context attribution under `analysis` is a separate inference and never changes exact token totals or `token_cost_usd`.

## Run

One shell call, one JSON line on stdout, always exit 0:

```sh
node <plugin_root>/skills/agent-usage/scripts/agent-usage.mjs '<args JSON>'
```

Resolve `<plugin_root>` from this skill file's installed location.

| Field | Meaning |
| --- | --- |
| `runtime` | Required: `"codex"`, `"claude"` or `"antigravity"`. |
| `sessionId` | Required hosting-session UUID; in Antigravity the conversation id, `$ANTIGRAVITY_CONVERSATION_ID` in the agent's shell. |
| `rootAgentRef` | Codex spawned task path/thread id, Claude Task `agentId`, or the Antigravity conversation id of the launched agent. Omit or pass `null` for the session transcript plus all descendants. |
| `launches` | `[{rootAgentRef, label}, …]` — several finished launches of this session rendered as one table with one «ИТОГО», in array order. Labels and refs must be unique: number a repeated stage («Разработка 2»). Passed instead of `rootAgentRef`. |
| `hostLabel` | Caller-owned name for the hosting session's own row beside `launches` — «Диспетчер» in a Dispatcher run. Valid only with `launches` and unique against their labels. The row is the host thread itself; whatever the session spawned outside `launches` rows after it under its own name, so the table's «ИТОГО» is exactly what the whole session spent. Fail-closed: no session log, no table. |
| `label` | Caller-owned display name. Required for one launch; the `launches` default is «Прогон», the whole-session default «Основная сессия». |
| `analyze` | Optional boolean, default `false`. Use `true` only when the request asks for «анализ» or why the context grew. |
| `full` | Optional boolean, default `false`. Adds the machine-readable fields to stdout. Tests and debugging only — workflows paste rendered strings and never pass it. |

A run's terminal report is one `launches` call over every launch collected in the run — one table, one «ИТОГО» — never a stack of per-launch blocks, and never rows the caller totals itself. Pass `hostLabel` there: the thread that ran the launches spends tokens too, and without its row the «ИТОГО» understates the run. Never add a whole-session report to its own per-launch rows: the session already contains all descendants.

## Exact output contract

`ok: true` carries only what callers paste — ready Markdown/HTML strings:

```js
{
  label,
  rendered: {
    block,           // the complete «Затрачено» table for the call's scope
    table_header,
    rows,            // one line per thread × model × service tier: the launch root, then every subagent it spawned under its own name, launch order
    total_row,       // «ИТОГО»; omitted when the table has a single row
    analysis_block?  // analyze: true only
  },
  comment_html
}
```

`full: true` adds the machine-readable fields: `wall_seconds`, `started_at`, `ended_at`, `agents`, `steps`, `models`, `tokens {input, uncached_input, cache_read_input, cache_write_input, cached_input /* deprecated alias of cache_read_input */, output, total}`, `token_cost_usd: number | null`, `cost_usd` (compatibility alias), `cost_breakdown_usd {uncached_input, cache_read_input, cache_write_input, output, total} | null`, `pricing {status: "priced" | "unpriced", basis: "official_api_model_token_rates", catalog_version, checked_at, sources, service_tiers, long_context_steps, issues, excluded}`, `by_launch`, `by_model`, `unpriced_models`, `source`, `analysis?`.

The token invariants always hold:

```text
input = uncached_input + cache_read_input + cache_write_input
total = input + output
cached_input = cache_read_input
```

`by_launch` is keyed by launch × model × service tier; `by_model` aggregates rows for the same model and lists its `service_tiers`. Both carry the same token and nullable cost fields. `steps` counts distinct model requests, not log notifications.

The Markdown and HTML tables show `Время | Шаги | Токены всего | Токены выход | $`: `Токены всего` is the full input including all cache (writes carry no column and stay in the exact `tokens` fields), `Токены выход` separate — no input+output sum is rendered, because the buckets carry different tariffs. The money column is `$` and holds model-token tariff cost rather than a subscription invoice, truncated to three decimals; exact values stay in the machine cost fields.

## Pricing rules

The script contains a versioned, offline catalog with checked-at dates, official source URLs, explicit model ids/snapshot formats, service-tier rules, cache-write rates, and long-context thresholds. It performs no network request while collecting.

Each request is priced before aggregation using integer nano-USD. Serialization is the first point where values become USD. For OpenAI requests above 272,000 input tokens, the configured long-context multipliers apply to that whole request. Cache write is its own input bucket and is never also counted as uncached input.

Codex tier evidence comes from the latest `thread_settings_applied` before the request. `default` means Standard, and a thread that never records a tier prices as `default` too — user rollouts write `service_tier` explicitly while spawned subagent threads omit the field, so absence is the unset default, not an unknown override. A configured `fast`/`priority` request is unpriced unless the usage event proves the actual tier, because Fast may downgrade to Standard. `model_rerouted` and `model/rerouted` move the next request to the reported target model.

Pricing is fail-closed. If any request lacks a provable model/tier/tariff, or its usage conflicts, the report-level `token_cost_usd`, `cost_usd`, and `cost_breakdown_usd` are `null`; no partial total is emitted. `pricing.issues` contains machine-readable entries whose `code` is one of `unknown_model`, `missing_service_tier`, `actual_service_tier_unknown`, `tariff_not_found`, `usage_mismatch`, or `invalid_token_breakdown`.

`token_cost_usd` is the exact model-token cost under the catalog's frozen official API tariff. It is not proof of the actual ChatGPT/Codex invoice. Subscription billing and separately priced tool calls are listed in `pricing.excluded` and never included.

## Runtime extraction

Codex treats every non-duplicate `token_count` as one request. It uses `last_token_usage` when that value agrees with the cumulative delta, otherwise preserves the cumulative delta and marks the request `usage_mismatch`. Without `last_token_usage`, a valid cumulative delta is accepted. Repeated cumulative notifications add nothing; a counter decrease starts a new segment. The active model comes from `turn_context`, subject to a later reroute.

Antigravity reads `~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript_full.jsonl` in file order — a server restart starts `step_index` at 0 again in the same file. Every `MODEL` row with a `model` is one request: `input_tokens` is the uncached input, `cache_read_tokens` is added on top, and there is no cache write — Gemini caches implicitly. The model id keeps its effort suffix (`-medium`, `-high`) and prices by the base model. A turn runs from a non-`MODEL` row — the user's input or a system message that wakes the agent — to the last `MODEL` row before the next one. A subagent is a conversation of its own, named in the parent's `.system_generated/subagents/<childId>.json` with its `role` and `typeName`: every scope carries its descendants, each rows under its role, and a launch is the launched agent's conversation id. The agent's shell has its own conversation id in `ANTIGRAVITY_CONVERSATION_ID`. `analyze` adds nothing.

Claude deduplicates streaming records by request id, then normalizes `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens` into the same contract. Cache writes are priced only when the log distinguishes the applicable 5-minute/1-hour buckets; otherwise tokens remain exact and the request is unpriced with `tariff_not_found`.

`wall_seconds` is working time, not calendar span: the union of exact Codex task intervals or Claude user-to-last-work intervals. Units without markers use a 30-minute idle-gap fallback. Parallel descendants count once at report level; per-model wall sums may exceed it.

## Inferred analysis

When `analyze: true`, paste `rendered.analysis_block` after `rendered.block`. The two sections answer different questions and are never summed. The raw `analysis` object appears only with `full: true`; default output carries the rendered block alone.

`analysis.accuracy` is `"inferred"`. Its `base`, `resent`, tool attribution, compaction/rebuild interpretation, and blended tariff allocation are heuristic. Money inside this section is named `estimated_cost_usd` and rendered as `≈$`. It never participates in `token_cost_usd`. Only `analysis.cache.read/write` are copied from exact normalized runtime counters and must equal the main `tokens.cache_read_input/cache_write_input` totals.

## Failure output

`ok: false` returns `{code, warning_line}`. Possible codes: `bad_args`, `logs_not_found`, `root_not_found`, `ambiguous_root`, `workflow_run_incomplete`, `timestamps_missing`, `log_limit_exceeded`, `collector_error`.

Paste script-owned renderings verbatim and whole: a launch that spawned subagents (a developer's helpers, a PRD interview's research children) renders each of them as its own row after the launch row, and the «ИТОГО» is the sum of every row printed — a table with rows dropped understates the run. Collection is best-effort: failure never blocks the hosting workflow.
