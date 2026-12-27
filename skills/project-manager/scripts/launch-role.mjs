#!/usr/bin/env node
// Launches one role on the other vendor's model through that vendor's CLI
// (`codex exec`, `claude -p`) and waits for its Result v1 file. The session's
// own launcher cannot reach another vendor; this is the only path that does.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { startReview, reviewReplies, waitReview } from "./lib/review-wait.mjs";
import { roleProgress, roleStatus } from "./lib/role-progress.mjs";

const USAGE = `launch-role.mjs — one role launch on another vendor's model, through its CLI.
Arg: single JSON {launch: <spawn_args.<row> verbatim: {cli:"codex"|"claude", model, effort, phrase}>,
 packet: <absolute Assignment path>, workspace: <absolute prepared workspace>}
Runs until the role finishes (minutes to tens of minutes): run it in the background.
The role comes from the packet and its skill from this plugin; a run that ends without
result-<assignment_id>.json is resumed once with the closing-contract reminder.
Codex runs under the user's own sandbox_mode, workspace-write when the config names none;
Claude under --permission-mode auto. Both stream events privately.
<packet>.progress.json is replaced on activity and once a minute. No progress on stdout.
--status <packet> reads one compact snapshot on demand: running | quiet (5 min without
CLI events or journal activity) | unreachable | finished, or progress_unavailable.
--notify before the JSON enables review alerts. A wait returns one terminal report
or {notice:review_idle|review_resumed,cursor,idle_seconds?}. After a notice use
--wait <packet> <cursor> for the next reply. Never repeat the launch.
A snapshot is advisory only. No timeouts, termination or automatic relaunch.
Output: one JSON line {ok, runtime, session_id, result (the Result v1 file), log (<packet>.log)}.
ok:false codes: bad_args | cli_unavailable | cli_failed (exit, error_tail) | result_missing | review_wait_lost.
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
  return ["-p", prompt, "--output-format", "stream-json", "--verbose", "--model", model, ...(effort ? ["--effort", effort] : []),
    "--permission-mode", "auto", ...(resume ? ["--resume", resume] : []), "--add-dir", runDir, pluginRoot];
}

function run(cli, args, cwd, progress) {
  return new Promise((done) => {
    const child = spawn(cli, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    progress.start(child.pid);
    let sessionId = null;
    let stdout = "";
    let stderr = "";
    // Drain complete JSON lines even when a UTF-8 character straddles chunks.
    // Claude's verbose stream contains private tool data: retain only the
    // final result that --output-format json used to put in the local log.
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (cli === "codex") stdout += line + "\n";
      let event;
      try { event = JSON.parse(line); } catch { return; }
      progress.event(event);
      const id = event?.thread_id ?? event?.session_id;
      if (!sessionId && typeof id === "string") sessionId = id;
      if (cli === "claude" && event?.type === "result") stdout = line;
    });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => done({ missing: error.code === "ENOENT", exit: null, stdout, stderr: String(error) }));
    child.on("close", (exit) => done({ missing: false, exit, stdout, stderr, sessionId }));
  });
}

if (process.argv[2] === "--wait") out(await waitReview(process.argv[3], process.argv[4]));
if (process.argv[2] === "--status") out(roleStatus(process.argv[3]));

if (["--usage", "--help", "-h"].includes(process.argv[2])) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const notify = process.argv[2] === "--notify";
const worker = process.argv[2] === "--review-worker" && process.connected;
const input = process.argv[notify || worker ? 3 : 2];
let launch, packet, workspace, assignment;
try {
  ({ launch, packet, workspace } = JSON.parse(input ?? ""));
  assignment = JSON.parse(readFileSync(packet, "utf8"));
} catch { out({ ok: false, code: "bad_args" }); }
if (!["codex", "claude"].includes(launch?.cli) || typeof launch.model !== "string" || typeof workspace !== "string" || !existsSync(workspace)
  || !ROLES.includes(assignment?.role) || typeof assignment.assignment_id !== "string") out({ ok: false, code: "bad_args" });

if (notify && assignment.role === "code-reviewer") out(await startReview(process.argv[1], input));
const reply = worker ? reviewReplies(packet) : null;
const runDir = dirname(resolve(packet));
const result = join(runDir, `result-${assignment.assignment_id}.json`);
const log = `${resolve(packet)}.log`;
const closing = `Заверши по контракту Result v1 своего навыка: файл \`${result}\`, последним сообщением — только envelope`;
const prompt = [`Выполни навык \`${join(pluginRoot, "skills", assignment.role, "SKILL.md")}\` по Assignment @${resolve(packet)}`, closing, launch.phrase].filter(Boolean).join("\n");

const progress = roleProgress(packet, workspace, launch, assignment, reply);
let transcript = "";
let session = null;
async function attempt(text) {
  const answer = await run(launch.cli, command(launch, runDir, text, session), workspace, progress);
  session ??= answer.sessionId;
  transcript += `${answer.stdout}\n${answer.stderr}\n`;
  writeFileSync(log, transcript, { mode: 0o600 });
  return answer;
}

async function launchRole() {
  let answer = await attempt(prompt);
  if (answer.missing) return { ok: false, code: "cli_unavailable", runtime: launch.cli };
  if (!existsSync(result) && answer.exit === 0 && session) answer = await attempt(closing);
  const report = { runtime: launch.cli, session_id: session, log };
  if (existsSync(result)) return { ok: true, ...report, result };
  if (answer.exit !== 0) return { ok: false, code: "cli_failed", ...report, exit: answer.exit, error_tail: `${answer.stderr}\n${answer.stdout}`.trim().slice(-1500) };
  return { ok: false, code: "result_missing", ...report };
}

const report = await launchRole();
progress.finish(report.ok ? "result_received" : report.code);
if (reply) reply(report);
else out(report);
