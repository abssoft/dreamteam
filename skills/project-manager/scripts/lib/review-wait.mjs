// A background shell can wake its caller only on exit. Keep one reviewer in
// its own process and end the wait on a notice or the final report. The first
// wait uses IPC. Only after an alert do we need a durable queue for replies
// that can arrive while the manager is telling the user what happened.
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const lost = { ok: false, code: "review_wait_lost" };

// Start once. The worker keeps no pipe to the shell after the first notice.
export function startReview(script, input) {
  return new Promise((resolve) => {
    const worker = fork(script, ["--review-worker", input], { detached: true, stdio: "ignore" });
    worker.once("error", () => resolve(lost));
    worker.once("exit", () => resolve(lost));
    worker.once("message", (message) => {
      worker.unref();
      resolve(message);
    });
  });
}

// Publish one response per wait. Each token refers to the next reply from
// this worker, so a fast recovery followed by exit cannot hide the Result.
export function reviewReplies(packet) {
  const id = `${process.pid}-${randomBytes(8).toString("hex")}`;
  let index = 0;
  return (message) => {
    const reply = message.notice ? { ...message, cursor: `${id}-${index + 1}` } : message;
    if (index === 0) {
      process.send(reply, () => { if (process.connected) process.disconnect(); });
    } else {
      const path = `${packet}.reply-${id}-${index}`;
      try {
        writeFileSync(`${path}.tmp`, JSON.stringify(reply), { mode: 0o600, flag: "wx" });
        renameSync(`${path}.tmp`, path);
      } catch {
        // A lost notice must not interrupt the reviewer. Leave this cursor
        // available for the final report. A lost report fails the wait.
        return;
      }
    }
    index++;
  };
}

// Resume only a wait, never a model session. Check for a final atomic write
// once more after the worker exits to cover the read/exit race.
export async function waitReview(packet, cursor) {
  const match = /^(\d+)-[a-f0-9]{16}-[1-9]\d*$/.exec(cursor ?? "");
  if (!match || !packet) return { ok: false, code: "bad_args" };
  const path = `${packet}.reply-${cursor}`;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, code: "bad_args" };
  let exited = false;
  for (;;) {
    try { return JSON.parse(readFileSync(path, "utf8")); }
    catch (error) { if (exited || error.code !== "ENOENT") return lost; }
    try { process.kill(pid, 0); }
    catch { exited = true; continue; }
    await delay(1000);
  }
}
