import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "@effect/vitest";
import { runCli } from "../src/commands.ts";
import { createDefaultConfig, readConfig, readState, writeConfig, type CliConfig } from "../src/config.ts";
import { resolveCliPaths } from "../src/paths.ts";
import { pollProxy, proxyUrl, settleProxy } from "../src/proxy.ts";
import fixture from "./proxy.json" with { type: "json" };

const config: CliConfig = {
  ...createDefaultConfig(), plan_tiers: { claude: "claude_max_100", codex: "pro_500" },
  proxy: { url: "https://example.invalid", key_file: "sample.key", retention_seconds: 900 },
};
const start = Date.parse("2030-01-01T00:00:00Z");
const first = settleProxy(config, undefined, fixture.before, [], start);

it("separates accounts, classifies reversed windows and excludes a reset", () => {
  const next = settleProxy(config, first, fixture.after, fixture.rows, start + 900000);
  expect(next.preview.map(e => e.payload)).toMatchObject([
    { machine_id: config.machine_id, plan_tier: "pro_200", window_type: "7d", delta_pct: 4,
      turns: 2, model: "demo-one", reasoning_effort: "high", delta_input_tokens: 90,
      delta_cached_tokens: 30, delta_output_tokens: 34, delta_reasoning_tokens: 10 },
    { plan_tier: "claude_max_100", window_type: "5h", delta_pct: 3,
      delta_input_tokens: 50, delta_cached_tokens: 9, delta_cache_write_tokens: 7 },
    { plan_tier: "plus_20", window_type: "7d", delta_pct: 6, delta_input_tokens: 63 },
  ]);
  expect(JSON.stringify(next)).not.toContain("sample-");
});

it("keeps usage popped after the quota observation until the next snapshot", () => {
  const early = settleProxy(config, undefined, fixture.before, fixture.rows, start + 900000);
  expect(early.preview).toHaveLength(0);
  const settled = settleProxy(config, early, fixture.after, [], start + 901000);
  expect(settled.preview).toHaveLength(3);
  expect(settleProxy(config, settled, fixture.after, [], start + 902000).preview).toHaveLength(0);
});

it("skips drained, expired, disabled and unknown-plan intervals", () => {
  expect(settleProxy(config, first, fixture.after, [], start + 900000).preview).toEqual([]);
  expect(settleProxy(config, first, fixture.after, fixture.rows, start + 900001).preview).toEqual([]);
  const disabled = fixture.after.map(a => ({ ...a, disabled: a.type === "codex" }));
  expect(settleProxy({ ...config, plan_tiers: {} }, first, disabled, fixture.rows, start + 900000).preview).toEqual([]);
  expect(() => proxyUrl("http://example.invalid", 900)).toThrow();
  expect(() => proxyUrl("https://example.invalid", 60)).toThrow();
});

it("sync consumes the queue, dry-run previews without popping, and the key stays private", async () => {
  const homeDir = await mkdtemp(path.join(tmpdir(), "proxy-"));
  const paths = resolveCliPaths({ homeDir, configDir: homeDir, dataDir: homeDir, antigravityHome: homeDir });
  const file = path.join(homeDir, "management");
  const key = "synthetic-management-example";
  const output: string[] = [];
  const io = { isTty: false, stdout: (s: string) => output.push(s), stderr: (s: string) => output.push(s), readStdin: async () => "" };
  const run = (...args: string[]) => runCli(args, { paths, io });
  let pops = 0;
  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + key) return res.writeHead(401).end();
    if (req.url === "/auth-files") return res.end(JSON.stringify({ files: pops ? fixture.after : fixture.before }));
    if (req.url === "/usage-queue?count=10000") return res.end(pops === 2 ? "[" : JSON.stringify(pops++ ? fixture.rows : []));
    return res.writeHead(404).end();
  });
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!(address instanceof Object)) throw new Error("No listener");
    const url = "http://127.0.0.1:" + address.port;
    await writeFile(file, key);
    await mkdir(paths.codexSessionsDir, { recursive: true });
    await writeFile(path.join(paths.codexSessionsDir, "rollout-sample.jsonl"), "{}\n");
    await mkdir(paths.claudeProjectsDir, { recursive: true });
    await writeFile(path.join(paths.claudeProjectsDir, "sample.jsonl"), "{}\n");
    await writeConfig(paths, { ...createDefaultConfig(), plan_tiers: config.plan_tiers });
    await run("proxy", "enable", "--url", url, "--key-file", file);
    const enabledAt = (await readConfig(paths)).proxy?.enabled_at;
    expect(enabledAt).toBeTypeOf("number");
    await run("proxy", "status");
    expect(output.at(-1)).toContain("local_scanning_skipped");
    await run("sync");
    await run("sync");
    await run("--dry-run");
    expect(pops).toBe(2);
    const state = await readState(paths);
    expect(state.cursors.some(c => c.path.endsWith("sample.jsonl"))).toBe(false);
    expect(state.pending_uploads).toHaveLength(3);
    expect(JSON.parse(output.at(-1) ?? "{}").payloads).toEqual(state.pending_uploads.map(e => e.payload));
    expect(output.join("") + await readFile(paths.configFile, "utf8") + JSON.stringify(state)).not.toContain(key);
    await run("sync");
    expect((await readState(paths)).proxy).toBeUndefined();
    await run("proxy", "enable", "--url", url, "--key-file", file);
    expect((await readConfig(paths)).proxy?.enabled_at).toBeGreaterThan(enabledAt ?? 0);
    expect((await readState(paths)).pending_uploads).toHaveLength(3);
    await run("proxy", "disable");
    expect((await readConfig(paths)).proxy).toBeUndefined();
    expect((await readState(paths)).proxy).toBeUndefined();
  } finally {
    server.close();
    await rm(homeDir, { recursive: true, force: true });
  }
});

for (const test of fixture.cases) {
  it("proxy " + test.name, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "proxy-case-"));
    const key_file = path.join(dir, "management");
    const files = fixture.after.map(a => test.models && a.provider === "claude" ? { ...a, model_quotas: test.models } : a);
    const server = createServer((req, res) => {
      if (req.url === "/auth-files") return res.end(JSON.stringify({ files: [...files, ...(test.files ?? [])] }));
      res.end(test.name === "brokenBody" ? "[" : JSON.stringify([...fixture.rows, ...test.rows]));
    });
    try {
      await writeFile(key_file, "synthetic-management-example");
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!(address instanceof Object)) throw new Error("No listener");
      const proxy = { url: "http://127.0.0.1:" + address.port, key_file, retention_seconds: 900, enabled_at: test.enabled_at ?? 0 };
      const current = { ...config, proxy };
      const previous = settleProxy(config, undefined, fixture.before, test.prior ?? [], Date.now());
      const result = await pollProxy(current, previous, false, async () => {});
      const cursor = result?.cursor;
      if (!test.snapshots) {
        expect(cursor).toBeUndefined();
        return;
      }
      if (!cursor) throw new Error("Missing proxy cursor");
      expect(Object.keys(cursor.snapshots)).toHaveLength(test.snapshots);
      expect(cursor.preview).toHaveLength(test.bursts);
      expect(Object.values(cursor.trailing).flat()).toHaveLength(test.trailing ?? 0);
      expect(cursor.dropped_rows).toBe(test.dropped ?? 0);
      if (test.plusInput) expect(cursor.preview.at(-1)?.payload.delta_input_tokens).toBe(test.plusInput);
      if (test.models) expect(cursor.preview[1]?.payload.delta_pct).toBe(3);
      if (test.enabled_at) expect(Object.keys(settleProxy(current, undefined, fixture.before, [], start).snapshots)).toHaveLength(0);
    } finally {
      server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
