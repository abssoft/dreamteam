// Project the external CLI's JSON lines into a small, replaceable progress file.
// Only the launcher writes it. A status read samples the process and review
// journal separately so polling can never refresh the last activity time.
import { readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

const phases = ["behavior", "rules", "quality", "comments", "sceptic"];
const quietMs = 5 * 60_000;

// Show only existing source basenames in this workspace. Never echo command
// text, arguments, tool output, model messages or arbitrary paths.
function sourceNames(workspace, input) {
  const names = new Set();
  const root = realpathSync(workspace);
  const tokens = typeof input === "string" ? input.split(/[\s'"`|;&()]+/, 256) : [];
  for (const token of tokens) {
    if (!/^[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte|css|scss|html|php|py|go|rs|rb|java|kt|swift|cs|cpp|h|sql)$/i.test(basename(token))) continue;
    try {
      // The CLI can report a physical cwd even when the launcher used a symlink.
      const file = resolve(workspace, token);
      const local = relative(workspace, file).startsWith("..") ? relative(root, file) : relative(workspace, file);
      if (/(?:^|[\\/])\.|secret|credential|password|token|private[_-]?key/i.test(local)) continue;
      if (!relative(root, realpathSync(file)).startsWith("..") && statSync(file).isFile()) names.add(basename(token));
    } catch { continue; } // Missing files and command fragments are not evidence.
    if (names.size === 3) break;
  }
  return [...names];
}

function tool(state, workspace, kind, input) {
  const files = sourceNames(workspace, input);
  state.tools++;
  if (kind === "edit") state.edit_requests++;
  state.recent = [...state.recent.slice(-2), { kind, files }];
}

function shell(state, workspace, command) {
  const kind = /(?:^|[\s'"])(?:rg|grep|find)\s/.test(command) ? "search"
    : /(?:^|[\s'"])(?:cat|sed|head|tail|nl)\s/.test(command) ? "inspect" : "command";
  tool(state, workspace, kind, command);
}

// Record requests, not successes. A shell command need not change a file,
// and a denied edit is still a request.
function observe(state, workspace, event) {
  if (state.runtime === "claude" && event.type === "assistant") {
    for (const block of event.message?.content ?? []) {
      if (block.type !== "tool_use") continue;
      const input = block.input ?? {};
      if (block.name === "Bash") shell(state, workspace, input.command);
      else if (block.name === "Read") tool(state, workspace, "read", input.file_path);
      else if (["Edit", "Write", "MultiEdit"].includes(block.name)) tool(state, workspace, "edit", input.file_path);
      else if (["Grep", "Glob"].includes(block.name)) tool(state, workspace, "search", input.path);
      else tool(state, workspace, "other");
    }
  } else if (state.runtime === "codex" && event.type === "item.started") {
    const item = event.item;
    if (item?.type === "command_execution") shell(state, workspace, item.command);
    if (item?.type === "mcp_tool_call") tool(state, workspace, "other");
  } else if (state.runtime === "codex" && event.type === "item.completed" && event.item?.type === "file_change") {
    tool(state, workspace, "edit", event.item.changes.map((change) => change.path).join(" "));
  }
}

// One monitor spans the initial CLI and its optional handoff reminder.
// Progress is advisory: a missing or unwritable snapshot cannot reject a Result.
export function roleProgress(packet, workspace, launch, assignment, notify) {
  const path = `${resolve(packet)}.progress.json`;
  const state = {
    role: assignment.role, runtime: launch.cli, model: launch.model, effort: launch.effort,
    started_at: new Date().toISOString(), attempt: 0, launcher_pid: process.pid,
    last_event_at: null, events: 0, tools: 0, edit_requests: 0, recent: [],
  };
  if (state.role === "code-reviewer") state.review_id = assignment.assignment_id;
  let warned = false;
  function save(activity = false) {
    const previousJournal = state.review?.journal_at;
    const snapshot = sample(state, packet, Date.now());
    const journalUpdated = snapshot.review?.journal_at && snapshot.review.journal_at !== previousJournal;
    if (notify && state.role === "code-reviewer" && !state.finished_at) {
      if (!warned && snapshot.status === "quiet" && snapshot.idle_seconds >= 600) {
        warned = true;
        notify({ notice: "review_idle", idle_seconds: snapshot.idle_seconds });
      } else if (warned && snapshot.status === "running" && (activity || journalUpdated)) {
        warned = false;
        notify({ notice: "review_resumed" });
      }
    }
    try {
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify(snapshot), { mode: 0o600 });
      renameSync(temp, path);
    } catch { /* Status reports unavailable when monitoring cannot write. */ }
  }
  // The heartbeat runs here so the parent spends no turns polling progress.
  const timer = setInterval(save, 60_000);
  timer.unref();
  return {
    start(pid) {
      state.attempt++;
      state.pid = pid ?? null;
      state.attempt_started_at = new Date().toISOString();
      save();
    },
    event(event) {
      if (typeof event?.type !== "string" || event.type === "ping") return;
      state.events++;
      state.last_event_at = new Date().toISOString();
      try { observe(state, workspace, event); } catch { /* Unknown tool shape or inaccessible path. */ }
      // Terminal events are followed by the report, not evidence of resumed work.
      save(!["result", "error", "turn.completed", "turn.failed"].includes(event.type));
    },
    finish(outcome) {
      clearInterval(timer);
      state.finished_at = new Date().toISOString();
      state.outcome = outcome;
      save();
    },
  };
}

function reviewStatus(packet, state) {
  const id = state.review_id.replace(/[^A-Za-z0-9._-]+/g, "-");
  const manifest = join(dirname(packet), `review-pack-${id}.md.json`);
  const path = join(dirname(packet), `review-journal-${id}.json`);
  const journal_at = statSync(path).mtime.toISOString();
  if (journal_at === state.review?.journal_at) return state.review;
  const { files } = JSON.parse(readFileSync(manifest, "utf8"));
  const { coverage, findings, phases: closed } = JSON.parse(readFileSync(path, "utf8"));
  return {
    total_files: files.length,
    reviewed_files: files.filter((file) => coverage[file]?.status === "reviewed").length,
    findings: Array.isArray(findings) ? findings.length : 0,
    phases: phases.filter((phase) => Object.hasOwn(closed, phase)),
    journal_at,
  };
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function sample(state, packet, now) {
  if (state.role === "code-reviewer") {
    try { state.review = reviewStatus(packet, state); }
    catch { state.review = null; } // Pack not built yet, or a journal write in flight.
  }
  const end = state.finished_at ? Date.parse(state.finished_at) : now;
  const last = Math.max(Date.parse(state.attempt_started_at), Date.parse(state.last_event_at) || 0,
    Date.parse(state.review?.journal_at) || 0);
  const status = state.finished_at ? "finished"
    : !alive(state.launcher_pid) || !alive(state.pid) ? "unreachable"
    : end - last >= quietMs ? "quiet" : "running";
  return { ...state, status, sampled_at: new Date(now).toISOString(),
    elapsed_seconds: Math.floor((end - Date.parse(state.started_at)) / 1000),
    idle_seconds: Math.max(0, Math.floor((end - last) / 1000)) };
}

// Return one bounded line only on request. The launcher's outcome cannot
// replace the role's verdict. A quiet CLI may still be thinking.
export function roleStatus(packet, now = Date.now()) {
  try {
    const state = JSON.parse(readFileSync(`${resolve(packet)}.progress.json`, "utf8"));
    // Only the launcher reuses its own cached journal across events.
    delete state.review;
    const { status, elapsed_seconds, idle_seconds, tools, edit_requests, recent, review } = sample(state, packet, now);
    const actions = recent.slice(-3).map(({ kind, files }) => [kind, ...files].join(" ").slice(0, 48)).join(", ");
    const summary = { ok: true, status, elapsed_seconds, idle_seconds, tools, actions };
    if (state.role === "software-developer") summary.edit_requests = edit_requests;
    else summary.review = review && { reviewed: `${review.reviewed_files}/${review.total_files}`, phases: review.phases, findings: review.findings };
    return summary;
  } catch { return { ok: false, code: "progress_unavailable" }; }
}
