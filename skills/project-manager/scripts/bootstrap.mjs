#!/usr/bin/env node
// DreamTeam's half of the one-call startup probe: a dispatcher's own
// bootstrap runs it after its tracker probe and merges the two JSON lines
// into the one the project-manager role reads. Read-only: no network, no
// tracker, no Git mutation, no writes but the run directory.
// Input: single CLI arg — JSON:
//   {runtime:"codex"|"claude"|"antigravity", projectRoot, repo?, key?, model?, modelsCachePath?,
//    defaults?: {base?, delivery?, returns?}, tracker?: {kind, label?}}
// `model` is the per-run override from the `модель <значение>` token — on
// Codex a slug or an alias (astra | sol | terra), optionally followed by an
// effort (see `codexOverride()`);
// `defaults` are the adapter's policy defaults; `tracker` names the dispatcher
// for the profile's tracker check; `modelsCachePath` overrides the Codex
// models cache location (diagnostics/tests only).
// Output: one JSON line; always exit 0. A missing or invalid profile is data;
// the role decides to block.
//
// `models` — the resolved launch table, one {model, effort} pair per row
// (research, research_xs … research_xl, research_ultra, developer_xs …
// developer_xl, developer_ultra, reviewer_depth_1 … reviewer_depth_5,
// reviewer_ultra). Default models per row (ROW_MODELS: Claude — sonnet up to
// size M, opus above and for `ультра`, opus for research, sonnet then opus up
// the review depth; Codex — gpt-6.2-sol for developer XS/S, gpt-6.3-astra above
// and for `ультра`, gpt-6.1-sol for research, gpt-6.1-terra for review but
// depth 5, gpt-6.3-astra; Antigravity — the invoke_subagent Model tier, which
// names no model: flash (Hydrogen High) for developer XS/S, research XS/S and
// review depth 1–2, pro (Hydrogen XHigh) for M–XL, research M–XL and depth
// 3–4, inherit — the session's own model — at depth 5 and on every `*_ultra`
// row; the `*_ultra` rows are the
// only ones at the top effort, chosen by the `ультра` token alone); an
// override fills every row: verbatim on Claude and Antigravity, on Codex with
// the alias resolved and its effort, when named, replacing the row's.
// `spawn_args` — the ready launcher
// parameters per launch row (every row but research, which the PRD skill
// launches itself): Codex {fork_turns: "none", model, reasoning_effort} with
// `model` absent when inherited; Claude {model} — its effort is a prompt
// phrase, not a launcher parameter, and stays in `models`; Antigravity
// {Model} — the tier carries the thinking level, so `effort` is null. Codex pairs are
// checked against ~/.codex/models_cache.json: efforts clamp to the model's
// supported levels; a default absent from a readable cache degrades to
// model: null (= inherit the session model) with warning_reason
// "ceiling_not_in_models_cache"; an absent override keeps the value with
// "override_not_in_models_cache"; an unreadable cache keeps constants as-is.
// Model and effort are launcher parameters — a request, never a launch gate.
//
// `run_dir`, `workflow` — the item's workflow directory and this run's
// directory inside it (see `workflow()` below).
//
// `profile` — the project profile gate (contracts/validate-profile.mjs through
// lib/profile.mjs): presence, blocks, machine settings, git-ignore checks, the
// first blocker; `profile.checks` — the QA gate is declared in the primary
// checkout or on the task branch <key>. `policy` — base, delivery, returns
// resolved profile → adapter defaults → DreamTeam defaults, `base` falling
// back to the repository's default branch. `tracker` — the profile's tracker
// block against the dispatcher and the key, problems in the words the role
// prints. `references` — the terminology document as an absolute path when
// the profile names one and the file exists.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkItems, profileProblems, resolvePolicy, trackerProblems } from "../../../contracts/validate-profile.mjs";
import { LOCAL_DIR, ignored, loadEnvironment } from "./lib/profile.mjs";

const ROLES = ["product-technologist", "software-developer", "qa-engineer", "code-reviewer", "project-manager"];

// Role-model policy: one default model per launch row. Development runs at the
// task size: Codex gpt-6.2-sol then gpt-6.3-astra, Claude sonnet then opus, the thinking
// level rising with the size; the top effort is reserved for the `*_ultra`
// rows. The PRD research children (rows `research` for an unsettled size —
// medium — and `research_<size>`) run on that coding model — a weaker rung
// fabricated paths in practice. Review runs at the depth review-pack --check
// reports: 1 buys the cheapest pair, 5 the priciest; Codex reaches gpt-6.3-astra
// only at 5. Fable stays off the Claude table deliberately: an unproven
// upgrade over opus for this work.
const ROW_MODELS = Object.freeze({
  claude: Object.freeze({
    research: "opus",
    research_xs: "opus",
    research_s: "opus",
    research_m: "opus",
    research_l: "opus",
    research_xl: "opus",
    research_ultra: "opus",
    developer_xs: "sonnet",
    developer_s: "sonnet",
    developer_m: "sonnet",
    developer_l: "opus",
    developer_xl: "opus",
    developer_ultra: "opus",
    reviewer_depth_1: "sonnet",
    reviewer_depth_2: "sonnet",
    reviewer_depth_3: "opus",
    reviewer_depth_4: "opus",
    reviewer_depth_5: "opus",
    reviewer_ultra: "opus",
  }),
  codex: Object.freeze({
    research: "gpt-6.2-sol",
    research_xs: "gpt-6.2-sol",
    research_s: "gpt-6.2-sol",
    research_m: "gpt-6.2-sol",
    research_l: "gpt-6.2-sol",
    research_xl: "gpt-6.2-sol",
    research_ultra: "gpt-6.2-sol",
    developer_xs: "gpt-6.2-sol",
    developer_s: "gpt-6.2-sol",
    developer_m: "gpt-6.3-astra",
    developer_l: "gpt-6.3-astra",
    developer_xl: "gpt-6.3-astra",
    developer_ultra: "gpt-6.3-astra",
    reviewer_depth_1: "gpt-6.1-terra",
    reviewer_depth_2: "gpt-6.1-terra",
    reviewer_depth_3: "gpt-6.1-terra",
    reviewer_depth_4: "gpt-6.1-terra",
    reviewer_depth_5: "gpt-6.3-astra",
    reviewer_ultra: "gpt-6.3-astra",
  }),
  // invoke_subagent takes a tier, not a model id: flash_lite is Gemini 3.5
  // Flash-Lite, flash and pro are Hydrogen at High and XHigh thinking, and
  // inherit is the model the user chose for the session — the only way to
  // Neon or Carbon.
  antigravity: Object.freeze({
    research: "pro",
    research_xs: "flash",
    research_s: "flash",
    research_m: "pro",
    research_l: "pro",
    research_xl: "pro",
    research_ultra: "inherit",
    developer_xs: "flash",
    developer_s: "flash",
    developer_m: "pro",
    developer_l: "pro",
    developer_xl: "pro",
    developer_ultra: "inherit",
    reviewer_depth_1: "flash",
    reviewer_depth_2: "flash",
    reviewer_depth_3: "pro",
    reviewer_depth_4: "pro",
    reviewer_depth_5: "inherit",
    reviewer_ultra: "inherit",
  }),
});

// Requested efforts per row; Claude values are prompt phrases (null: no
// phrase), Codex values are spawn reasoning levels.
const EFFORTS = Object.freeze({
  claude: Object.freeze({
    research: "think",
    research_xs: "think",
    research_s: "think",
    research_m: "think hard",
    research_l: "think hard",
    research_xl: "think harder",
    research_ultra: "ultrathink",
    developer_xs: null,
    developer_s: "think",
    developer_m: "think hard",
    developer_l: "think hard",
    developer_xl: "think harder",
    developer_ultra: "ultracode",
    reviewer_depth_1: null,
    reviewer_depth_2: "think hard",
    reviewer_depth_3: null,
    reviewer_depth_4: "think hard",
    reviewer_depth_5: "think harder",
    reviewer_ultra: "ultrathink",
  }),
  codex: Object.freeze({
    research: "medium",
    research_xs: "medium",
    research_s: "medium",
    research_m: "high",
    research_l: "xhigh",
    research_xl: "xhigh",
    research_ultra: "ultra",
    developer_xs: "medium",
    developer_s: "high",
    developer_m: "medium",
    developer_l: "high",
    developer_xl: "xhigh",
    developer_ultra: "ultra",
    reviewer_depth_1: "medium",
    reviewer_depth_2: "high",
    reviewer_depth_3: "xhigh",
    reviewer_depth_4: "xhigh",
    reviewer_depth_5: "xhigh",
    reviewer_ultra: "ultra",
  }),
  // The tier already fixes the thinking level.
  antigravity: Object.freeze(Object.fromEntries(Object.keys(ROW_MODELS.antigravity).map((row) => [row, null]))),
});

const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

function readCodexCache(cachePath) {
  try {
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (!Array.isArray(parsed?.models)) return null;
    const supported = new Map();
    const hidden = new Set();
    for (const entry of parsed.models) {
      if (typeof entry?.slug !== "string") continue;
      const levels = (entry.supported_reasoning_levels ?? [])
        .map((level) => level?.effort)
        .filter((effort) => EFFORT_ORDER.includes(effort));
      supported.set(entry.slug, levels);
      if (entry.visibility === "hide") hidden.add(entry.slug);
    }
    return { supported, hidden };
  } catch {
    return null;
  }
}

function clampEffort(requested, supportedLevels) {
  if (supportedLevels.includes(requested)) return requested;
  const requestedRank = EFFORT_ORDER.indexOf(requested);
  const below = supportedLevels
    .filter((level) => EFFORT_ORDER.indexOf(level) < requestedRank)
    .sort((a, b) => EFFORT_ORDER.indexOf(b) - EFFORT_ORDER.indexOf(a));
  return below[0] ?? supportedLevels[0] ?? requested;
}

// Family aliases of the Codex override, each with its Cyrillic spelling;
// `cол` with a Latin c is the usual keyboard-layout slip.
const CODEX_ALIASES = Object.freeze({
  astra: "astra", "астра": "astra",
  sol: "sol", "сол": "sol", "cол": "sol",
  terra: "terra", "терра": "terra",
});
const EFFORT_ALIASES = Object.freeze({ mid: "medium" });

// The newest `gpt-<version>-<family>` among the slugs, by numeric version.
function newestOfFamily(slugs, family) {
  const version = (slug) => slug.match(/^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/);
  return slugs
    .filter((slug) => version(slug)?.[2] === family)
    .sort((a, b) => version(b)[1].localeCompare(version(a)[1], "en", { numeric: true }))[0] ?? null;
}

// `<slug|alias> [effort]` → {model, effort}. An alias means the newest model
// of its family the cache lists as selectable; without one there, the newest
// the launch table names.
function codexOverride(value, cache) {
  const words = value.trim().split(/\s+/);
  const last = words.at(-1).toLowerCase();
  const named = EFFORT_ALIASES[last] ?? last;
  const effort = words.length > 1 && EFFORT_ORDER.includes(named) ? named : null;
  const name = (effort ? words.slice(0, -1) : words).join(" ");
  const family = CODEX_ALIASES[name.toLowerCase()];
  if (!family) return { model: name, effort };
  const selectable = cache ? [...cache.supported.keys()].filter((slug) => !cache.hidden.has(slug)) : [];
  return { model: newestOfFamily(selectable, family) ?? newestOfFamily(Object.values(ROW_MODELS.codex), family), effort };
}

export function resolveModels(runtime, override, modelsCachePath) {
  const source = override ? "override" : "default_ceiling";
  const efforts = EFFORTS[runtime];
  const catalog = runtime === "codex"
    ? readCodexCache(modelsCachePath ?? join(homedir(), ".codex", "models_cache.json"))
    : null;
  const cache = catalog?.supported ?? null;
  const chosen = override && runtime === "codex" ? codexOverride(override, catalog) : { model: override, effort: null };
  let warning = null;
  const rows = {};

  for (const [row, rowEffort] of Object.entries(efforts)) {
    const requested = chosen.effort ?? rowEffort;
    let model = chosen.model ?? ROW_MODELS[runtime][row];
    let levels = null;
    if (cache !== null && cache.has(model)) {
      levels = cache.get(model);
    } else if (cache !== null && override) {
      warning = "override_not_in_models_cache";
    } else if (cache !== null) {
      // The default is missing from the cache: inherit the session model.
      if (!row.startsWith("research")) warning = "ceiling_not_in_models_cache";
      model = null;
    }
    rows[row] = { model, effort: levels ? clampEffort(requested, levels) : requested };
  }
  return { source, warning_reason: warning, ...rows };
}

// The launcher parameters the role passes verbatim, one object per row it
// launches itself — copying a ready object leaves nothing to omit. An
// inherited model (null) is an absent key, never `model: null`.
export function spawnArgs(runtime, models) {
  const args = {};
  for (const row of Object.keys(EFFORTS[runtime])) {
    if (row.startsWith("research")) continue;
    const { model, effort } = models[row];
    const withModel = model === null ? {} : { model };
    args[row] = runtime === "codex"
      ? { fork_turns: "none", ...withModel, reasoning_effort: effort }
      : runtime === "antigravity" ? { Model: model ?? "inherit" } : withModel;
  }
  return args;
}

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}

function git(cwd, args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch {
    return null;
  }
}

// The task branch may already carry the gate a developer declared in it
// (modifier `гейт`) before the primary checkout does.
function branchDeclaresChecks(toplevel, key) {
  if (typeof key !== "string" || key === "") return false;
  const text = git(toplevel, ["show", `refs/heads/${key}:dreamteam.json`]);
  if (text === null) return false;
  try {
    const raw = JSON.parse(text);
    return raw?.checks !== undefined && profileProblems(raw).length === 0 && checkItems(raw).length > 0;
  } catch {
    return false;
  }
}

// The repository's own default branch: origin/HEAD, else main, else master,
// else the current branch.
function defaultBranch(toplevel) {
  const head = git(toplevel, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (head) return head.replace(/^origin\//, "");
  for (const name of ["main", "master"]) if (git(toplevel, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]) !== null) return name;
  return git(toplevel, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

function profileReport(toplevel, key) {
  if (toplevel === null) return { gate: null, report: { present: false, worktree: false, stage: false, checks: false, local_config: false, ignored: null, error: null, tracker: null, references: { terminology: null } } };
  const gate = loadEnvironment(toplevel);
  return {
    gate,
    report: {
      present: gate.present,
      worktree: Boolean(gate.profile?.worktree),
      stage: Boolean(gate.profile?.stage),
      checks: Boolean(gate.profile?.checks?.length) || branchDeclaresChecks(toplevel, key),
      local_config: gate.local_config,
      ignored: gate.ignored,
      error: gate.error,
      tracker: gate.profile?.tracker ?? null,
      references: gate.profile?.references ?? { terminology: null },
    },
  };
}

// The item's workflow directory — `journal.md` plus one `runs/<stamp>`
// directory per run holding the resolution's files, the packets and the role
// Results. It lives in the primary checkout under `.dreamteam/workflow/<KEY>`
// when that checkout git-ignores `.dreamteam/`: the one place that survives
// worktree removal, reboots and temp cleanup, so the journal and the Results
// of earlier runs are there for the next chat. Otherwise (no repository, or
// `.dreamteam/` not ignored — the directory could be staged) it falls back to
// the OS temp dir with the same layout. Only `run_dir` is created here; the
// role appends the journal.
function workflow(primary, key) {
  const item = typeof key === "string" && key !== "" ? key : null;
  const repository = primary !== null && item !== null && ignored(primary, `${LOCAL_DIR}/`);
  const root = repository ? join(primary, LOCAL_DIR, "workflow") : join(tmpdir(), "dream-team");
  const dir = join(root, item ?? "no-key");
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  const runDir = join(dir, "runs", stamp);
  mkdirSync(runDir, { recursive: true });
  return {
    run_dir: runDir,
    workflow: { root, placement: repository ? "repository" : "temp", dir: item ? dir : null, journal: item ? join(dir, "journal.md") : null },
  };
}

const optional = (path) => (existsSync(path) ? path : null);

const USAGE = `bootstrap.mjs — DreamTeam's half of the one-call startup probe. Read-only.
Arg: single JSON:
 {runtime:"codex"|"claude", projectRoot, repo?, key?, model?, modelsCachePath?,
  defaults?: {base?, delivery?, returns?}, tracker?: {kind, label?}}
model — the per-run override from the "модель <значение>" token; on codex
"<slug | astra | sol | terra> [low | mid | high | xhigh | max | ultra]": an alias
is the newest model of its family, the effort clamps to the model's levels; defaults —
the adapter's policy defaults; tracker — the dispatcher's kind and label.
Output: one JSON line {ok, version, plugin_root, roles{present, missing},
scripts{prepare_worktree, stage, tidy, deliver, assignment, validate_profile,
validate_adapter, validate_assignment, review_pack, mockup_render, agent_usage},
run_dir (<workflow.dir>/runs/<stamp>), workflow{root, placement: "repository" (the
primary checkout's .dreamteam/workflow, when it git-ignores .dreamteam/) | "temp"
(the OS temp dir), dir (<root>/<KEY>), journal (<dir>/journal.md — the item's
append-only journal across runs; null without a key)},
repo{toplevel, current_branch, default_branch}, profile{present, worktree,
stage, checks, local_config, ignored, error{code, key, detail}|null, tracker, references},
policy{base, delivery, returns, source}, tracker{declared, kind, prefix, problems[]},
references{terminology}, references_missing[], models (launch table {model, effort}
per row: research, research_xs … research_xl, research_ultra, developer_xs …
developer_xl, developer_ultra, reviewer_depth_1 … reviewer_depth_5, reviewer_ultra),
spawn_args (ready launcher parameters per launch row, passed verbatim: codex
{fork_turns, model?, reasoning_effort} — model absent = inherit the session model;
claude {model}, the effort phrase stays in models; antigravity {Model} — the
invoke_subagent tier flash | pro | inherit, effort null)}.
ok:false codes: bad_args | bootstrap_error.
`;

function main() {
  if (["--usage", "--help", "-h"].includes(process.argv[2])) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  let args;
  try {
    args = JSON.parse(process.argv[2] ?? "");
  } catch {
    out({ ok: false, code: "bad_args" });
  }
  const { runtime, projectRoot, repo, model, modelsCachePath, key, defaults, tracker } = args ?? {};
  if (!["codex", "claude", "antigravity"].includes(runtime) || typeof projectRoot !== "string" || projectRoot === "") {
    out({ ok: false, code: "bad_args" });
  }
  const repoPath = typeof repo === "string" && repo !== "" ? repo : projectRoot;
  const modelOverride = typeof model === "string" && model !== "" ? model : null;
  const cachePathOverride = typeof modelsCachePath === "string" && modelsCachePath !== "" ? modelsCachePath : null;

  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const pluginRoot = resolve(scriptsDir, "..", "..", "..");
  // Claude Code and Codex keep the manifest in .claude-plugin/; Antigravity
  // installs the plugin with a plugin.json at its root.
  let version = null;
  for (const manifest of [join(pluginRoot, ".claude-plugin", "plugin.json"), join(pluginRoot, "plugin.json")]) {
    try {
      version = JSON.parse(readFileSync(manifest, "utf8")).version ?? null;
      break;
    } catch {
      version = null;
    }
  }
  const present = ROLES.filter((role) => existsSync(join(pluginRoot, "skills", role, "SKILL.md")));

  const toplevel = git(repoPath, ["rev-parse", "--show-toplevel"]);
  const { gate, report } = profileReport(toplevel, key);
  const policy = resolvePolicy(gate?.profile ?? null, defaults ?? {});
  if (policy.base === null && toplevel) { policy.base = defaultBranch(toplevel); policy.source.base = "repository"; }
  const terminology = report.references?.terminology ?? null;
  const terminologyPath = terminology && toplevel ? join(toplevel, terminology) : null;
  const models = resolveModels(runtime, modelOverride, cachePathOverride);

  const { run_dir: runDir, workflow: workflowDirs } = workflow(gate?.primary ?? null, key);
  const line = {
    ok: true,
    version,
    plugin_root: pluginRoot,
    roles: { present, missing: ROLES.filter((role) => !present.includes(role)) },
    scripts: {
      prepare_worktree: join(scriptsDir, "prepare-worktree.mjs"),
      stage: join(scriptsDir, "stage.mjs"),
      tidy: join(scriptsDir, "tidy.mjs"),
      deliver: join(scriptsDir, "deliver.mjs"),
      assignment: join(scriptsDir, "assignment.mjs"),
      validate_profile: join(pluginRoot, "contracts", "validate-profile.mjs"),
      validate_adapter: join(pluginRoot, "contracts", "validate-adapter.mjs"),
      validate_assignment: join(pluginRoot, "contracts", "validate-assignment.mjs"),
      review_pack: optional(join(pluginRoot, "skills", "code-reviewer", "scripts", "review-pack.mjs")),
      mockup_render: optional(join(pluginRoot, "skills", "product-technologist", "scripts", "mockup-render.mjs")),
      agent_usage: optional(join(pluginRoot, "skills", "agent-usage", "scripts", "agent-usage.mjs")),
    },
    run_dir: runDir,
    workflow: workflowDirs,
    repo: {
      toplevel,
      current_branch: toplevel ? git(toplevel, ["rev-parse", "--abbrev-ref", "HEAD"]) : null,
      default_branch: toplevel ? defaultBranch(toplevel) : null,
    },
    profile: report,
    policy,
    tracker: {
      declared: report.tracker !== null,
      kind: report.tracker?.kind ?? null,
      prefix: report.tracker?.prefix ?? null,
      problems: trackerProblems(gate?.profile ?? null, { kind: tracker?.kind ?? null, caller: tracker?.label ?? null, key: typeof key === "string" ? key : null }),
    },
    references: { terminology: terminologyPath && existsSync(terminologyPath) ? terminologyPath : null },
    references_missing: terminology && !(terminologyPath && existsSync(terminologyPath)) ? ["terminology"] : [],
    models,
    spawn_args: spawnArgs(runtime, models),
  };
  // A compacted context loses this line; the run directory keeps it.
  try { writeFileSync(join(runDir, "bootstrap.json"), `${JSON.stringify(line, null, 1)}\n`); } catch { /* the line below is the report */ }
  out(line);
}

try {
  main();
} catch {
  out({ ok: false, code: "bootstrap_error" });
}
