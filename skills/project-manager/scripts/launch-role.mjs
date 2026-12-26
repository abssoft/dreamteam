#!/usr/bin/env node
// Launches one role on the other vendor's model through that vendor's CLI
// (`codex exec`, `claude -p`) and waits for its Result v1 file. The session's
// own launcher cannot reach another vendor; this is the only path that does.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `launch-role.mjs — one role launch on another vendor's model, through its CLI.
Arg: single JSON {launch: <spawn_args.<row> verbatim: {cli:"codex"|"claude", model, effort, phrase}>,
 packet: <absolute Assignment path>, workspace: <absolute prepared workspace>}
Runs until the role finishes (minutes to tens of minutes): run it in the background.
The role comes from the packet and its skill from this plugin; a run that ends without
result-<assignment_id>.json is resumed once with the closing-contract reminder.
Codex runs under the user's own sandbox_mode, workspace-write when the config names none;
Claude under --permission-mode auto.
Output: one JSON line {ok, runtime, session_id, result (the Result v1 file), log (<packet>.log)}.
ok:false codes: bad_args | cli_unavailable | cli_failed (exit, error_tail) | result_missing.
`;

const pluginRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const ROLES = ["software-developer", "code-reviewer"];

function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exit(0);
}

function codexSandbox() {
  try {
    const config = readFileSync(join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml"), "utf8");
    // Top-level keys only: they end at the first table header.
    if (/^\s*sandbox_mode\s*=/m.test(config.split(/^\s*\[/m)[0])) return [];
  } catch { /* no config: the explicit default below */ }
  return ["-s", "workspace-write"];
}

function command({ cli, model, effort }, runDir, prompt, resume) {
  if (cli === "codex") {
    return ["exec", "--json", "-m", model, ...(effort ? ["-c", `model_reasoning_effort="${effort}"`] : []),
      ...codexSandbox(), "--add-dir", runDir, ...(resume ? ["resume", resume] : []), prompt];
  }
  // The prompt goes before --add-dir, which takes every following word.
  return ["-p", prompt, "--output-format", "json", "--model", model, ...(effort ? ["--effort", effort] : []),
    "--permission-mode", "auto", ...(resume ? ["--resume", resume] : []), "--add-dir", runDir, pluginRoot];
}

function run(cli, args, cwd) {
  return new Promise((done) => {
    const child = spawn(cli, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => done({ missing: error.code === "ENOENT", exit: null, stdout, stderr: String(error) }));
    child.on("close", (exit) => done({ missing: false, exit, stdout, stderr }));
  });
}

function sessionId(stdout) {
  for (const line of stdout.split("\n")) {
    try {
      const event = JSON.parse(line);
      const id = event.thread_id ?? event.session_id;
      if (typeof id === "string") return id;
    } catch { /* not an event line */ }
  }
  return null;
}

if (["--usage", "--help", "-h"].includes(process.argv[2])) {
  process.stdout.write(USAGE);
  process.exit(0);
}
let launch, packet, workspace, assignment;
try {
  ({ launch, packet, workspace } = JSON.parse(process.argv[2] ?? ""));
  assignment = JSON.parse(readFileSync(packet, "utf8"));
} catch { out({ ok: false, code: "bad_args" }); }
if (!["codex", "claude"].includes(launch?.cli) || typeof launch.model !== "string" || typeof workspace !== "string" || !existsSync(workspace)
  || !ROLES.includes(assignment?.role) || typeof assignment.assignment_id !== "string") out({ ok: false, code: "bad_args" });

const runDir = dirname(resolve(packet));
const result = join(runDir, `result-${assignment.assignment_id}.json`);
const log = `${resolve(packet)}.log`;
const closing = `Заверши по контракту Result v1 своего навыка: файл \`${result}\`, последним сообщением — только envelope`;
const prompt = [`Выполни навык \`${join(pluginRoot, "skills", assignment.role, "SKILL.md")}\` по Assignment @${resolve(packet)}`, closing, launch.phrase].filter(Boolean).join("\n");

let transcript = "";
let session = null;
async function attempt(text) {
  const answer = await run(launch.cli, command(launch, runDir, text, session), workspace);
  session ??= sessionId(answer.stdout);
  transcript += `${answer.stdout}\n${answer.stderr}\n`;
  writeFileSync(log, transcript);
  return answer;
}

let answer = await attempt(prompt);
if (answer.missing) out({ ok: false, code: "cli_unavailable", runtime: launch.cli });
if (!existsSync(result) && answer.exit === 0 && session) answer = await attempt(closing);
const report = { runtime: launch.cli, session_id: session, log };
if (existsSync(result)) out({ ok: true, ...report, result });
if (answer.exit !== 0) out({ ok: false, code: "cli_failed", ...report, exit: answer.exit, error_tail: `${answer.stderr}\n${answer.stdout}`.trim().slice(-1500) });
out({ ok: false, code: "result_missing", ...report });
