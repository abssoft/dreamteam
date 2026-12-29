// The launch table: which model and effort every role launch asks for, resolved
// from the defaults below and the human's per-run override. Shared by
// bootstrap.mjs (one override for the run) and models.mjs (one per stage).

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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

// Aliases of the override, each with its Cyrillic spelling; `cол` with a Latin
// c is the usual keyboard-layout slip. A Codex alias is a family resolved to a
// slug; a Claude alias is what both the launcher and the CLI accept.
const ALIASES = Object.freeze({
  codex: Object.freeze({
    astra: "astra", "астра": "astra",
    sol: "sol", "сол": "sol", "cол": "sol",
    terra: "terra", "терра": "terra",
  }),
  claude: Object.freeze({
    opus: "opus", "опус": "opus",
    sonnet: "sonnet", "соннет": "sonnet", "сонет": "sonnet",
    haiku: "haiku", "хайку": "haiku",
    fable: "fable", "фейбл": "fable",
  }),
});
const EFFORT_ALIASES = Object.freeze({ mid: "medium" });
const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

// The newest `gpt-<version>-<family>` among the slugs, by numeric version.
function newestOfFamily(slugs, family) {
  const version = (slug) => slug.match(/^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/);
  return slugs
    .filter((slug) => version(slug)?.[2] === family)
    .sort((a, b) => version(b)[1].localeCompare(version(a)[1], "en", { numeric: true }))[0] ?? null;
}

// The vendor a model name belongs to; null — not a name this scheme knows.
function vendorOf(name, runtime, catalog) {
  const key = name.toLowerCase();
  if (runtime === "antigravity" && Object.values(ROW_MODELS.antigravity).includes(key)) return "antigravity";
  if (Object.hasOwn(ALIASES.claude, key) || key.startsWith("claude-")) return "claude";
  if (Object.hasOwn(ALIASES.codex, key) || key.startsWith("gpt-") || catalog?.supported.has(name)) return "codex";
  return null;
}

// `<slug|alias> [effort]` → {vendor, known, model, effort}. A Codex alias means
// the newest model of its family the cache lists as selectable; without one
// there, the newest the launch table names. An unknown name stays verbatim
// with the session's own vendor.
function parseOverride(value, runtime, catalog) {
  const words = value.trim().split(/\s+/);
  const last = words.at(-1).toLowerCase();
  const named = EFFORT_ALIASES[last] ?? last;
  const effort = words.length > 1 && EFFORT_ORDER.includes(named) ? named : null;
  const name = (effort ? words.slice(0, -1) : words).join(" ");
  const vendor = vendorOf(name, runtime, catalog);
  const alias = ALIASES[vendor]?.[name.toLowerCase()];
  let model = alias ?? name;
  if (alias && vendor === "codex") {
    const selectable = catalog ? [...catalog.supported.keys()].filter((slug) => !catalog.hidden.has(slug)) : [];
    model = newestOfFamily(selectable, alias) ?? newestOfFamily(Object.values(ROW_MODELS.codex), alias);
  }
  return { vendor: vendor ?? runtime, known: vendor !== null, model, effort };
}

const STAGES = ["research", "developer", "reviewer"];
const stageOf = (row) => STAGES.find((stage) => row.startsWith(stage));

// `override` — one value for every row, or {developer?, reviewer?} for a value
// per stage; a stage without one keeps its default rows. A row on another
// vendor's model carries `runtime` and that vendor's own effort ladder.
// `unknown` lists the override values that name no model of the scheme.
export function resolveModels(runtime, override, modelsCachePath) {
  const catalog = readCodexCache(modelsCachePath ?? join(homedir(), ".codex", "models_cache.json"));
  const cache = catalog?.supported ?? null;
  const values = typeof override === "string" ? Object.fromEntries(STAGES.map((stage) => [stage, override])) : override ?? {};
  const chosen = {};
  const unknown = new Set();
  let warning = null;
  for (const stage of STAGES) {
    if (!values[stage]) continue;
    const parsed = parseOverride(values[stage], runtime, catalog);
    if (!parsed.known) unknown.add(values[stage]);
    // The PRD skill launches research itself, inside the session's vendor.
    if (stage === "research" && parsed.vendor !== runtime) continue;
    chosen[stage] = parsed;
  }

  const rows = {};
  for (const row of Object.keys(EFFORTS[runtime])) {
    const pick = chosen[stageOf(row)];
    const vendor = pick?.vendor ?? runtime;
    let requested = pick?.effort ?? EFFORTS[vendor][row];
    let model = pick?.model ?? ROW_MODELS[vendor][row];
    if (vendor === "claude" && pick?.effort) requested = clampEffort(pick.effort, CLAUDE_EFFORTS);
    if (vendor === "antigravity") requested = null;
    if (!pick && vendor === "codex" && model === "gpt-6.3-astra" && cache && !cache.has(model) && cache.has("gpt-6.2-astra")) {
      model = "gpt-6.2-astra";
    }
    const missing = vendor === "codex" && cache && !cache.has(model);
    if (missing || (!pick && vendor === "antigravity" && model === "inherit")) {
      const code = missing ? (pick ? "override_not_in_models_cache" : "ceiling_not_in_models_cache") : "explicit_model_required";
      warning ??= code;
      rows[row] = { model: null, effort: null, error: { code, model: missing ? model : null } };
      continue;
    }
    if (vendor === "codex" && cache) requested = clampEffort(requested, cache.get(model));
    rows[row] = { model, effort: requested, ...(vendor === runtime ? {} : { runtime: vendor }) };
  }
  return { source: Object.keys(values).length > 0 ? "override" : "default_ceiling", warning_reason: warning, unknown: [...unknown], ...rows };
}

// The launcher parameters the role passes verbatim, one object per row it
// launches itself — copying a ready object leaves nothing to omit. An
// inherited model (null) is an absent key, never `model: null`. A Claude
// effort is a prompt phrase by default and a level when the human named one.
// A row of another vendor is the `launch` input of launch-role.mjs.
export function spawnArgs(runtime, models) {
  const args = {};
  for (const row of Object.keys(EFFORTS[runtime])) {
    if (row.startsWith("research") || models[row].error) continue;
    const { model, effort, runtime: foreign } = models[row];
    const level = CLAUDE_EFFORTS.includes(effort);
    const withModel = model === null ? {} : { model };
    if (foreign) {
      const phrase = foreign === "claude" && !level ? effort : null;
      args[row] = { cli: foreign, model, effort: phrase === null ? effort : null, phrase };
    } else if (runtime === "codex") args[row] = { fork_turns: "none", ...withModel, reasoning_effort: effort };
    else if (runtime === "antigravity") args[row] = { Model: model ?? "inherit" };
    else args[row] = level ? { ...withModel, effort } : withModel;
  }
  return args;
}
