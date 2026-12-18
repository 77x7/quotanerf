import { spawn } from "node:child_process";
import { once } from "node:events";
import type { CliPaths } from "./paths.ts";
import { resolveSchedulerInvocation } from "./scheduler.ts";

// Use the runner shipped alongside this CLI, independent of scheduler installation.
// Source checkouts run the same helper directly from the Go module.
export async function withSyncLock(paths: CliPaths, work: () => Promise<void>): Promise<boolean> {
  const args = ["--sync-lock", paths.dataDir];
  const bundle = resolveSchedulerInvocation(paths).bundle;
  if (!bundle) throw new Error("Missing sync runner");
  const child = import.meta.url.endsWith(".ts")
    ? spawn("go", ["run", ".", ...args], { cwd: new URL("../runner/", import.meta.url) })
    : spawn(bundle.source, args, { windowsHide: true });
  const closed = once(child, "close");
  child.stderr.pipe(process.stderr, { end: false });
  let acquired = false;
  try {
    const reply = await Promise.race([
      once(child.stdout, "data").then(([data]) => String(data)),
      closed.then(() => ""),
    ]);
    // One byte so a short pipe read cannot split the acknowledgement.
    if (reply !== "0" && reply !== "1") throw new Error("Could not acquire sync lock");
    acquired = reply === "1";
    if (acquired) await work();
  } finally {
    child.stdin.end();
    await closed;
  }
  if (child.exitCode !== 0) throw new Error("Sync lock helper failed");
  return acquired;
}
