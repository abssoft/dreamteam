#!/usr/bin/env node
// Resolves the models the human named for the run — one for every role or one
// per stage, from either vendor — into the launch table that replaces the
// bootstrap line's `models` and `spawn_args`. Writes nothing but
// <runDir>/bootstrap.json, so a compacted context recovers the chosen table.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveModels, spawnArgs } from "./lib/models.mjs";

const USAGE = `models.mjs — the launch table for the models the human named.
Arg: single JSON {runtime:"codex"|"claude"|"antigravity" (this session's), runDir,
 all? | developer?, reviewer?, modelsCachePath?}
all — one value for every role; developer, reviewer — a value per stage, a stage left
out keeps its default rows. A value is "<slug | alias> [low | mid | high | xhigh | max | ultra]";
aliases: astra | sol | terra (Codex), opus | sonnet | haiku | fable (Claude) and their Cyrillic
spellings; on Antigravity also flash | pro | inherit.
Output: one JSON line {ok, models, spawn_args} — both replace the bootstrap line's, and
<runDir>/bootstrap.json is updated. A spawn_args row with a "cli" key belongs to the other
vendor and is launched by launch-role.mjs.
ok:false codes: bad_args | model_unknown (unknown[] — values naming no model of the scheme).
`;

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}

if (["--usage", "--help", "-h"].includes(process.argv[2])) {
  process.stdout.write(USAGE);
  process.exit(0);
}
let args;
try { args = JSON.parse(process.argv[2] ?? ""); } catch { out({ ok: false, code: "bad_args" }); }
const { runtime, runDir, all, developer, reviewer, modelsCachePath } = args ?? {};
const text = (value) => typeof value === "string" && value.trim() !== "";
const named = [all, developer, reviewer].filter((value) => value !== undefined);
if (!["codex", "claude", "antigravity"].includes(runtime) || !text(runDir) || !existsSync(runDir)
  || named.length === 0 || !named.every(text) || (all !== undefined && named.length > 1)) out({ ok: false, code: "bad_args" });

const { unknown, ...models } = resolveModels(runtime, all ?? { developer, reviewer }, modelsCachePath);
if (unknown.length > 0) out({ ok: false, code: "model_unknown", unknown });
const table = { models, spawn_args: spawnArgs(runtime, models) };
const saved = join(runDir, "bootstrap.json");
try { writeFileSync(saved, `${JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), ...table }, null, 1)}\n`); } catch { /* the line below is the report */ }
out({ ok: true, ...table });
