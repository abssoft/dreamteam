import { spawnSync } from "node:child_process";

export function stopLsd(tree) {
  const help = spawnSync("lsd", ["--help"], { encoding: "utf8", timeout: 10000 });
  if (help.error?.code === "ENOENT") return null;
  if (help.status === 0 && !help.stdout.includes("Where a symbol is declared")) return null;
  if (help.status !== 0) return "lsd_stop_failed";
  const stop = spawnSync("lsd", ["stop", tree], { encoding: "utf8", timeout: 30000 });
  return stop.status === 0 || (stop.status === 3 && stop.stderr.includes("Server is not running")) ? null : "lsd_stop_failed";
}
