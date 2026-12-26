#!/usr/bin/env node
// DreamTeam's half of the one-call startup probe: a dispatcher's own
// bootstrap runs it after its tracker probe and merges the two JSON lines
// into the one the project-manager role reads. Read-only: no network, no
// tracker, no Git mutation, no writes but the run directory.
// Input: single CLI arg — JSON:
//   {runtime:"codex"|"claude"|"antigravity", projectRoot, repo?, key?, model?, modelsCachePath?,
//    defaults?: {base?, delivery?, returns?}, tracker?: {kind, label?}}
// `model` is the per-run override of the `модель <значение>` token for every
// role — a slug or an alias of either vendor, optionally followed by an effort
// (lib/models.mjs); a command naming models per stage goes through models.mjs;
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
// override fills every row, the alias resolved and its effort, when named,
// replacing the row's; a model of the other vendor fills the launch rows with
// that vendor's ladder and leaves the research rows at their defaults.
// `spawn_args` — the ready launcher
// parameters per launch row (every row but research, which the PRD skill
// launches itself): Codex {fork_turns: "none", model, reasoning_effort} with
// `model` absent when inherited; Claude {model} — its effort is a prompt
// phrase, not a launcher parameter, and stays in `models`; Antigravity
// {Model} — the tier carries the thinking level, so `effort` is null; a model
// of another vendor {cli, model, effort, phrase}, the `launch` input of
// launch-role.mjs. Codex pairs are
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
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkItems, profileProblems, resolvePolicy, trackerProblems } from "../../../contracts/validate-profile.mjs";
import { resolveModels, spawnArgs } from "./lib/models.mjs";
import { LOCAL_DIR, ignored, loadEnvironment } from "./lib/profile.mjs";

const ROLES = ["product-technologist", "software-developer", "qa-engineer", "code-reviewer", "project-manager"];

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
model — the per-run override from the "модель <значение>" token, one model for every
role: "<slug | astra | sol | terra | opus | sonnet | haiku | fable> [low | mid | high |
xhigh | max | ultra]", either vendor in either session; an astra | sol | terra alias is
the newest model of its family, the effort clamps to the model's levels (models per
stage: models.mjs --usage); defaults —
the adapter's policy defaults; tracker — the dispatcher's kind and label.
Output: one JSON line {ok, version, plugin_root, roles{present, missing},
scripts{prepare_worktree, stage, tidy, deliver, assignment, models, launch_role, validate_profile,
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
invoke_subagent tier flash | pro | inherit, effort null; a model of another vendor
{cli, model, effort, phrase} — launched by scripts.launch_role)}.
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
  const { unknown, ...models } = resolveModels(runtime, modelOverride, cachePathOverride);
  if (unknown.length > 0) models.warning_reason ??= "override_unknown";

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
      models: join(scriptsDir, "models.mjs"),
      launch_role: join(scriptsDir, "launch-role.mjs"),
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
