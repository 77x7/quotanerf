import { createServer, type Server } from "node:http";
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "@effect/vitest";
import { Option, Schema } from "effect";
import { TelemetryBatchRequest, verifyCanarySignature, canonicalCanaryMessage } from "@quotanerf/shared";
import {
  assertPathNotCredential,
  buildSchedulerArtifacts,
  buildSettledBursts,
  decodeAgyGenMetadataProto,
  installClaudeStatusLineHook,
  isSupportedAgyVersion,
  parseAgyUsageOutput,
  readState,
  recordClaudeStatusLineSnapshot,
  removeClaudeStatusLineHook,
  resolveCliPaths,
  resolveSchedulerInvocation,
  runCanaryBenchmark,
  runCli,
  scanAntigravityLogs,
  scanClaudeLogs,
  scanCodexLogs,
  scanLocalProviders,
  writeConfig,
  writeContributorToken,
  writeState,
  type CliIo,
} from "../src/index.ts";

const tempDirs: Array<string> = [];
const activeServers: Array<Server> = [];

async function makeTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "quotanerf-cli-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv !== undefined) await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

interface BufferedIo {
  readonly io: CliIo;
  readonly out: Array<string>;
  readonly err: Array<string>;
}

function createBufferedIo(stdinContent = ""): BufferedIo {
  const out: Array<string> = [];
  const err: Array<string> = [];
  return {
    out,
    err,
    io: {
      stdout: (line) => out.push(line),
      stderr: (line) => err.push(line),
      readStdin: async () => stdinContent,
      isTty: false,
    },
  };
}

describe("Privacy guardrails", () => {
  it("blocks every provider credential path structurally", () => {
    expect(() => assertPathNotCredential("/home/dev/.codex/auth.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.claude/.credentials.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.claude.json")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.gemini/antigravity-cli/antigravity-oauth-token")).toThrow(/Privacy violation/);
    expect(() => assertPathNotCredential("/home/dev/.codex/sessions/2026/12/15/rollout-abc.jsonl")).not.toThrow();
  });
});

describe("Codex CLI incremental rollout parser", () => {
  it("extracts mutually exclusive tokens, identifies 5h/7d by window_minutes, and respects byte offsets", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });
    const sessionDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(sessionDir, { recursive: true });
    const rollout = path.join(sessionDir, "rollout-2026-12-15-test.jsonl");

    // Note: primary is 7d (10080m) and secondary is 5h (300m) - verifies window_minutes detection!
    const initialLines = [
      JSON.stringify({
        timestamp: "2026-12-15T14:00:00Z",
        type: "session_meta",
        payload: { id: "s1", cli_version: "0.173.0", cwd: "/Users/secret/private-repo" },
      }),
      JSON.stringify({
        timestamp: "2026-12-15T14:00:01Z",
        type: "turn_context",
        payload: { model: "gpt-5.3-codex", effort: "high" },
      }),
      JSON.stringify({
        timestamp: "2026-12-15T14:01:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 100_000,
              cached_input_tokens: 80_000,
              output_tokens: 5_000,
              reasoning_output_tokens: 2_000,
              total_tokens: 105_000,
            },
          },
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 12.0, window_minutes: 10080, resets_at: 1797960000 },
            secondary: { used_percent: 10.0, window_minutes: 300, resets_at: 1797361200 },
          },
        },
      }),
    ];
    await writeFile(rollout, initialLines.join("\n") + "\n", "utf8");

    const cursors = new Map();
    const scan1 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan1.detectedPlanTier).toBe("pro_200");
    expect(scan1.turns).toHaveLength(1);
    // Mutually exclusive: 100k - 80k = 20k uncached input, 5k - 2k = 3k non-reasoning output
    expect(scan1.turns[0]?.input_tokens).toBe(20_000);
    expect(scan1.turns[0]?.cached_tokens).toBe(80_000);
    expect(scan1.turns[0]?.output_tokens).toBe(3_000);
    expect(scan1.turns[0]?.reasoning_tokens).toBe(2_000);
    expect(scan1.quotas.map((q) => q.window_type).sort()).toEqual(["5h", "7d"]);

    // Second scan without new bytes reads 0 bytes
    const scan2 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan2.bytesRead).toBe(0);
    expect(scan2.turns).toHaveLength(0);

    // Append another turn + settled quota jump (+7% on 5h)
    const appendedLine = JSON.stringify({
      timestamp: "2026-12-15T14:05:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: {
            input_tokens: 220_000,
            cached_input_tokens: 170_000,
            output_tokens: 11_000,
            reasoning_output_tokens: 4_000,
          },
        },
        rate_limits: {
          plan_type: "pro",
          primary: { used_percent: 13.0, window_minutes: 10080, resets_at: 1797960000 },
          secondary: { used_percent: 17.0, window_minutes: 300, resets_at: 1797361200 },
        },
      },
    });
    await appendFile(rollout, appendedLine + "\n", "utf8");

    const scan3 = await scanCodexLogs({ sessionsDir: paths.codexSessionsDir, cursors });
    expect(scan3.turns).toHaveLength(1);
    expect(scan3.turns[0]?.cli_version).toBe("0.173.0");

    // Full burst build across both snapshots produces a strict numbers-only 5h burst
    const fullScan = await scanCodexLogs({
      sessionsDir: paths.codexSessionsDir,
      cursors: new Map(),
      ignoreCursors: true,
    });
    const bursts = buildSettledBursts({
      provider: "codex",
      planTier: fullScan.detectedPlanTier,
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: fullScan.turns,
      quotas: fullScan.quotas,
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.payload.delta_pct).toBe(7);
    expect(bursts[0]?.payload.delta_input_tokens).toBe(50_000);
    expect(bursts[0]?.payload.delta_cached_tokens).toBe(170_000);
    expect(JSON.stringify(bursts)).not.toContain("private-repo");

    const archive = path.join(root, ".codex", "archived_sessions");
    await mkdir(archive, { recursive: true });
    await rename(rollout, path.join(archive, path.basename(rollout)));
    const archived = await scanCodexLogs({
      sessionsDir: paths.codexSessionsDir,
      sessionsDirs: paths.codexSessionsDirs,
      cursors,
    });
    expect(archived.filesScanned).toBe(1);
    expect(archived.bytesRead).toBe(0);
    expect(archived.turns).toHaveLength(0);
  });
});

describe("Claude Code streaming deduplication and statusLine hook", () => {
  it("deduplicates streaming assistant snapshots by message.id and chains/restores settings.json cleanly", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });
    const projDir = path.join(paths.claudeProjectsDir, "proj-secret");
    await mkdir(projDir, { recursive: true });
    await mkdir(paths.claudeConfigDir, { recursive: true });

    // Pre-existing user statusLine
    await writeFile(
      paths.claudeSettingsFile,
      JSON.stringify({ theme: "dark", statusLine: { type: "command", command: "~/.claude/my-status.sh" } }),
      "utf8",
    );

    const installed = await installClaudeStatusLineHook(paths.claudeSettingsFile);
    expect(installed.previousCommand).toBe("~/.claude/my-status.sh");
    const wrappedJson = await readFile(paths.claudeSettingsFile, "utf8");
    expect(wrappedJson).toContain("quotanerf hook claude-statusline --chain");
    expect(wrappedJson).toContain("~/.claude/my-status.sh");

    // Record two settled statusLine readings
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: {
          five_hour: { used_percentage: 20.0, resets_at: 1797361200 },
          seven_day: { used_percentage: 10.0, resets_at: 1797960000 },
        },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:00:00Z"),
    );

    // Streaming writes 3 assistant lines for the SAME message.id! Must only count max output_tokens once.
    const sessionFile = path.join(projDir, "session-1.jsonl");
    const claudeLines = [
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_01ABC",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "TOP SECRET PROMPT REPLY" }],
          usage: { input_tokens: 2, output_tokens: 50, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 5_000 },
        },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:05Z",
        version: "2.1.312",
        message: {
          id: "msg_01ABC",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 12_000, output_tokens: 3_200, cache_read_input_tokens: 200_000, cache_creation_input_tokens: 15_000 },
        },
      }),
    ];
    await writeFile(sessionFile, claudeLines.join("\n") + "\n", "utf8");

    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: {
          five_hour: { used_percentage: 26.5, resets_at: 1797361200 },
        },
      }),
      paths.claudeQuotaFile,
      new Date("2026-12-15T14:05:00Z"),
    );

    const scan = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: new Map(),
      watermarks: new Map(),
    });
    expect(scan.turns).toHaveLength(1);
    expect(scan.turns[0]?.output_tokens).toBe(3_200);
    expect(scan.turns[0]?.cache_write_tokens).toBe(15_000);

    const bursts = buildSettledBursts({
      provider: "claude",
      planTier: "claude_max_100",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: scan.turns,
      quotas: scan.quotas,
    });
    expect(bursts).toHaveLength(1);
    expect(bursts[0]?.payload.delta_pct).toBe(6.5);
    expect(bursts[0]?.payload.delta_cache_write_tokens).toBe(15_000);
    expect(JSON.stringify(bursts)).not.toContain("TOP SECRET");

    // Uninstall restores original statusLine verbatim
    const removed = await removeClaudeStatusLineHook(paths.claudeSettingsFile, installed.previousCommand);
    expect(removed).toBe(true);
    const restored = JSON.parse(await readFile(paths.claudeSettingsFile, "utf8"));
    expect(restored.statusLine.command).toBe("~/.claude/my-status.sh");
    expect(restored.theme).toBe("dark");
  });
});

describe("Antigravity parser, CLI commands, scheduler, and Canary runner", () => {
  it("parses agy usage --json, deduplicates transcript_full over transcript, and executes CLI commands", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });

    const agyUsageSample = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              buckets: [
                { id: "gemini-5h", remaining_fraction: 0.88, reset_time: "2026-12-15T19:00:00Z" },
                { id: "gemini-weekly", remaining_fraction: 0.74, reset_time: "2026-12-22T07:00:00Z" },
                { id: "3p-5h", remaining_fraction: 1.0, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    });
    const parsedQuotas = parseAgyUsageOutput(agyUsageSample, "2026-12-15T14:00:00Z", "1.5.29");
    expect(parsedQuotas).toHaveLength(2);
    expect(parsedQuotas.find((q) => q.window_type === "5h")?.used_percent).toBe(12);
    expect(parsedQuotas.find((q) => q.window_type === "7d")?.used_percent).toBe(26);

    // Both transcript.jsonl and transcript_full.jsonl exist -> must only count transcript_full.jsonl once
    const logsDir = path.join(paths.antigravityBrainDir, "conv-1", ".system_generated", "logs");
    await mkdir(logsDir, { recursive: true });
    await mkdir(paths.antigravityHomeDir, { recursive: true });
    await writeFile(paths.antigravitySettingsFile, JSON.stringify({ model: "gemini-4-neon" }), "utf8");
    const stepLine = JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-15T14:03:00Z",
      input_tokens: 18_000,
      cache_read_tokens: 120_000,
      output_tokens: 4_500,
      thinking_tokens: 1_500,
      content: "SECRET AGENT THOUGHTS",
    });
    await writeFile(path.join(logsDir, "transcript_full.jsonl"), stepLine + "\n", "utf8");
    await writeFile(path.join(logsDir, "transcript.jsonl"), stepLine + "\n", "utf8");

    await mkdir(paths.dataDir, { recursive: true });
    await writeFile(
      paths.antigravityQuotaFile,
      [
        JSON.stringify({ ts: "2026-12-15T14:00:00Z", window_type: "5h", used_percent: 12, resets_at: "2026-12-15T19:00:00Z" }),
        JSON.stringify({ ts: "2026-12-15T14:06:00Z", window_type: "5h", used_percent: 18, resets_at: "2026-12-15T19:00:00Z" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const agyScan = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: new Map(),
    });
    expect(agyScan.turns).toHaveLength(1);
    expect(agyScan.turns[0]?.output_tokens).toBe(3_000);
    expect(agyScan.turns[0]?.reasoning_tokens).toBe(1_500);

    // Exercise real CLI commands: init, --dry-run, stats --json, uninstall --force
    const initBuf = createBufferedIo();
    await runCli(["init", "--no-input"], { paths, io: initBuf.io });
    expect(initBuf.out.join("\n")).toContain("local-only mode");

    const dryBuf = createBufferedIo();
    await runCli(["--dry-run"], { paths, io: dryBuf.io });
    const dryJson = JSON.parse(dryBuf.out.join("\n"));
    expect(dryJson.dry_run).toBe(true);
    expect(dryJson.payload_count).toBe(1);
    expect(dryJson.payloads[0].provider).toBe("antigravity");
    expect(dryBuf.out.join("\n")).not.toContain("SECRET AGENT");

    const statsBuf = createBufferedIo();
    await runCli(["stats", "--json"], { paths, io: statsBuf.io });
    const statsJson = JSON.parse(statsBuf.out.join("\n"));
    expect(statsJson.stats).toHaveLength(1);
    expect(statsJson.stats[0].implied_window_q25_usd).toBeGreaterThan(0);

    // Verify subcommand positional handling for share status/disable and hook claude-statusline
    const shareStatusBuf = createBufferedIo();
    await runCli(["share", "status"], { paths, io: shareStatusBuf.io });
    const shareStatusJson = JSON.parse(shareStatusBuf.out.join("\n"));
    expect(shareStatusJson.sharing_enabled).toBe(false);

    const shareDisableBuf = createBufferedIo();
    await runCli(["share", "disable"], { paths, io: shareDisableBuf.io });
    expect(shareDisableBuf.out.join("\n")).toContain("Community sharing disabled");

    const hookPayload = JSON.stringify({
      version: "2.1.312",
      model: { id: "claude-sonnet-4-6" },
      rate_limits: { five_hour: { used_percentage: 14.5, resets_at: 1797361200 } },
    });
    const hookErr: Array<string> = [];
    await runCli(["hook", "claude-statusline"], {
      paths,
      io: {
        stdout: () => undefined,
        stderr: (l) => hookErr.push(l),
        readStdin: async () => hookPayload,
        isTty: false,
      },
    });
    expect(hookErr).toHaveLength(0);
    expect(await readFile(paths.claudeQuotaFile, "utf8")).toContain('"used_percent":14.5');

    // Verify cross-platform zero-idle scheduler artifacts
    const darwinSched = buildSchedulerArtifacts("darwin", paths);
    expect(darwinSched.files[0]?.content).toContain("<integer>900</integer>");
    expect(darwinSched.files[0]?.content).toContain(process.execPath);
    expect(darwinSched.files[0]?.content).toContain("<key>PATH</key>");
    const linuxSched = buildSchedulerArtifacts("linux", paths);
    expect(linuxSched.files[0]?.content).toContain(process.execPath);
    expect(linuxSched.files[0]?.content).toContain('Environment="PATH=');
    expect(linuxSched.files[1]?.content).toContain("OnUnitActiveSec=15min");
    const winSched = buildSchedulerArtifacts("win32", paths);
    expect(winSched.enableCommand).toContain("schtasks");
    expect(winSched.files[0]?.content).toContain(process.execPath);
    expect(winSched.files[0]?.content).toContain('set "PATH=');

    // Verify signed Canary benchmark runner with injectable executor
    const canaryRes = await runCanaryBenchmark({
      provider: "antigravity",
      planTier: "google_ai_pro_20",
      windowType: "5h",
      cacheState: "cold",
      reasoningEffort: "high",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      signingSecret: "super-secret-canary-key",
      paths,
      force: true,
      executePrompt: async () => {
        await appendFile(
          path.join(logsDir, "transcript_full.jsonl"),
          JSON.stringify({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            created_at: new Date().toISOString(),
            input_tokens: 9_000,
            cache_read_tokens: 0,
            output_tokens: 1_200,
          }) + "\n",
          "utf8",
        );
        await appendFile(
          paths.antigravityQuotaFile,
          JSON.stringify({
            ts: new Date().toISOString(),
            window_type: "5h",
            used_percent: 21.5,
            resets_at: "2026-12-15T19:00:00Z",
          }) + "\n",
          "utf8",
        );
      },
    });
    expect(canaryRes.submission.payload.delta_pct).toBe(3.5);
    const verifyMsg = canonicalCanaryMessage(
      canaryRes.submission.signed_at,
      canaryRes.submission.nonce,
      canaryRes.submission.prompt_id,
      canaryRes.submission.cache_state,
      canaryRes.submission.payload,
    );
    expect(
      await verifyCanarySignature("super-secret-canary-key", verifyMsg, canaryRes.submission.signature),
    ).toBe(true);

    const uninstallBuf = createBufferedIo();
    await runCli(["uninstall", "--force", "--no-input"], { paths, io: uninstallBuf.io });
    expect(uninstallBuf.out.join("\n")).toContain("uninstalled cleanly");
  });

  it("blocks symlinked credential paths, tracks Codex total_token_usage watermarks, and carries unfinished intervals across incremental syncs with retryable chunked uploads", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });

    // 1. Symlink to a credential filename must be rejected even under a benign alias
    const credTarget = path.join(root, ".credentials.json");
    await writeFile(credTarget, "{}", "utf8");
    const benignLink = path.join(root, "session-alias.jsonl");
    await symlink(credTarget, benignLink);
    expect(() => assertPathNotCredential(benignLink)).toThrow(/Privacy violation/);

    // 2. Codex mixed last_token_usage + total_token_usage must not double-count on fallback
    const codexDir = path.join(paths.codexSessionsDir, "2026", "12", "15");
    await mkdir(codexDir, { recursive: true });
    const mixedRollout = path.join(codexDir, "rollout-mixed.jsonl");
    await writeFile(
      mixedRollout,
      [
        JSON.stringify({
          timestamp: "2026-12-15T14:00:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
            },
            rate_limits: { plan_type: "pro", primary: { used_percent: 10.0, window_minutes: 300, resets_at: 1797361200 } },
          },
        }),
        // Duplicate unchanged total_token_usage (no last_token_usage) should emit 0 turns
        JSON.stringify({
          timestamp: "2026-12-15T14:02:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { input_tokens: 100_000, cached_input_tokens: 60_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
            },
            rate_limits: { plan_type: "pro", primary: { used_percent: 12.0, window_minutes: 300, resets_at: 1797361200 } },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Wakeup 1: delta is only +2% (<5% threshold) -> must keep anchor at 10% and turn in carryover state
    const firstWake = await scanLocalProviders({ paths, providers: ["codex"] });
    expect(firstWake.scans[0]?.turns).toHaveLength(1);
    expect(firstWake.bursts).toHaveLength(0);
    expect(firstWake.state.pending_anchors.some((a) => a.provider === "codex" && a.used_percent === 10)).toBe(true);

    // Wakeup 2: append total_token_usage-only line bringing cumulative input to 150k and quota to 16% (+6% from anchor 10%)
    await appendFile(
      mixedRollout,
      JSON.stringify({
        timestamp: "2026-12-15T14:06:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 150_000, cached_input_tokens: 90_000, output_tokens: 7_000, reasoning_output_tokens: 2_000 },
          },
          rate_limits: { plan_type: "pro", primary: { used_percent: 16.0, window_minutes: 300, resets_at: 1797361200 } },
        },
      }) + "\n",
      "utf8",
    );

    const secondWake = await scanLocalProviders({ paths, providers: ["codex"] });
    expect(secondWake.scans[0]?.turns).toHaveLength(1);
    // Delta from 100k -> 150k total (60k -> 90k cached) = 20k uncached input, 30k cached
    expect(secondWake.scans[0]?.turns[0]?.input_tokens).toBe(20_000);
    expect(secondWake.scans[0]?.turns[0]?.cached_tokens).toBe(30_000);
    expect(secondWake.bursts).toHaveLength(1);
    expect(secondWake.bursts[0]?.payload.delta_pct).toBe(6);
    expect(secondWake.state.pending_uploads).toHaveLength(1);

    // 3. Durable pending_uploads retry on HTTP 500 + chunking >32 bursts on HTTP 200
    let failIngest = true;
    const receivedBatchSizes: Array<number> = [];
    const srv = createServer(async (req, res) => {
      const chunks: Array<Buffer> = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      if (failIngest) {
        res.statusCode = 500;
        res.end("temporary outage");
        return;
      }
      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(TelemetryBatchRequest))(
        Buffer.concat(chunks).toString("utf8"),
      );
      receivedBatchSizes.push(decoded.bursts.length);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          accepted: decoded.bursts.length,
          diagnostics: 0,
          excluded: 0,
          outcomes: decoded.bursts.map((_burst, index) => ({ index, status: "accepted" })),
        }),
      );
    });
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(srv);
    const parsedAddr = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(srv.address());
    const port = Option.isSome(parsedAddr) ? parsedAddr.value.port : 0;

    await writeConfig(paths, {
      ...secondWake.config,
      sharing_enabled: true,
      api_base_url: "http://127.0.0.1:" + String(port),
    });
    await writeContributorToken(paths, "qn_test_retry_token");

    // Failed sync must keep pending_uploads intact
    await expect(
      runCli(["sync", "--no-poll-agy"], { paths, io: createBufferedIo().io }),
    ).rejects.toThrow();
    expect((await readState(paths)).pending_uploads).toHaveLength(1);

    // Add 39 more bursts (total 40 > MAX_INGEST_BATCH_SIZE 32) and verify 2 chunked batches (32 + 8)
    let usedPct = 16;
    let resetEpoch = 1797361200;
    for (let i = 0; i < 39; i++) {
      usedPct += 6;
      if (usedPct >= 96) {
        usedPct = 6;
        resetEpoch += 18_000;
      }
      const totalMin = 10 + i;
      const hr = String(14 + Math.floor(totalMin / 60)).padStart(2, "0");
      const min = String(totalMin % 60).padStart(2, "0");
      await appendFile(
        mixedRollout,
        JSON.stringify({
          timestamp: "2026-12-15T" + hr + ":" + min + ":00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 40_000, cached_input_tokens: 20_000, output_tokens: 2_000, reasoning_output_tokens: 500 },
            },
            rate_limits: { plan_type: "pro", primary: { used_percent: usedPct, window_minutes: 300, resets_at: resetEpoch } },
          },
        }) + "\n",
        "utf8",
      );
    }

    failIngest = false;
    const syncBuf = createBufferedIo();
    await runCli(["sync", "--no-poll-agy", "--json"], { paths, io: syncBuf.io });
    expect(receivedBatchSizes.length).toBeGreaterThanOrEqual(2);
    expect(receivedBatchSizes[0]).toBe(32);
    expect((await readState(paths)).pending_uploads).toHaveLength(0);

    // 4. Canary cursor delta capture handles lexicographically earlier new transcript files + warm-cache priming
    const zFile = path.join(codexDir, "rollout-z-old-session.jsonl");
    await writeFile(
      zFile,
      JSON.stringify({
        timestamp: "2026-12-14T10:00:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 50_000, cached_input_tokens: 0, output_tokens: 5_000, reasoning_output_tokens: 0 },
          },
          rate_limits: { plan_type: "pro", primary: { used_percent: 20.0, window_minutes: 300, resets_at: 1797999999 } },
        },
      }) + "\n",
      "utf8",
    );
    const phases: Array<string> = [];
    const warmCanary = await runCanaryBenchmark({
      provider: "codex",
      planTier: "pro_200",
      windowType: "5h",
      cacheState: "warm",
      reasoningEffort: "high",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      signingSecret: "canary-secret",
      paths,
      force: true,
      executePrompt: async (_provider, _workDir, _prompt, controls) => {
        phases.push(controls.phase);
        const file = path.join(codexDir, controls.phase === "warmup" ? "rollout-b-warmup.jsonl" : "rollout-a-measured.jsonl");
        const pct = controls.phase === "warmup" ? 21.0 : 25.0;
        const outTok = controls.phase === "warmup" ? 1_000 : 3_333;
        await writeFile(
          file,
          JSON.stringify({
            timestamp: new Date().toISOString(),
            type: "event_msg",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: { input_tokens: 12_000, cached_input_tokens: 8_000, output_tokens: outTok, reasoning_output_tokens: 0 },
              },
              rate_limits: { plan_type: "pro", primary: { used_percent: pct, window_minutes: 300, resets_at: 1797999999 } },
            },
          }) + "\n",
          "utf8",
        );
      },
    });
    expect(phases).toEqual(["warmup", "measured"]);
    expect(warmCanary.submission.payload.delta_pct).toBe(4);
    expect(warmCanary.submission.payload.delta_output_tokens).toBe(3_333);

    // Unsupported effort on default Antigravity runner fails fast instead of silently signing an unverified label
    await expect(
      runCanaryBenchmark({
        provider: "antigravity",
        windowType: "5h",
        cacheState: "cold",
        reasoningEffort: "high",
        machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
        signingSecret: "canary-secret",
        paths,
        force: true,
      }),
    ).rejects.toThrow(/does not expose a deterministic --effort flag/);
  });

  it("preserves large pending queues without truncation, retains identical-timestamp turns across sessions, and skips ephemeral npx executables in scheduler resolution", async () => {
    const root = await makeTempWorkspace();
    const paths = resolveCliPaths({ homeDir: root });

    // 1. Live pending_turns (>2,000) and pending_uploads (>500) must survive writeState/readState intact
    const pendingTurns = Array.from({ length: 2_050 }, (_, i) => ({
      provider: "codex" as const,
      timestamp_ms: 1797340000000 + i * 1000,
      timestamp_iso: "2026-12-15T14:00:00Z",
      model: "gpt-5.3-codex",
      reasoning_effort: "high" as const,
      cli_version: "0.173.0",
      input_tokens: 1_000,
      cached_tokens: 500,
      cache_write_tokens: 0,
      output_tokens: 200,
      reasoning_tokens: 100,
      turns: 1,
    }));
    const pendingUploads = Array.from({ length: 520 }, (_, i) => ({
      key: "codex:5h:burst-" + String(i),
      payload: {
        schema_version: 1 as const,
        provider: "codex" as const,
        plan_tier: "pro_200" as const,
        model: "gpt-5.3-codex",
        reasoning_effort: "high" as const,
        cli_version: "0.173.0",
        window_type: "5h" as const,
        window_resets_at_bucket: "2026-12-15T19:00:00Z",
        bucket_utc: "2026-12-15T14:00:00Z",
        start_ts: "2026-12-15T14:05:00Z",
        end_ts: "2026-12-15T14:15:00Z",
        machine_id: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
        delta_pct: 6.0,
        delta_input_tokens: 50_000,
        delta_cached_tokens: 100_000,
        delta_output_tokens: 2_000,
        delta_reasoning_tokens: 1_000,
        turns: 2,
      },
    }));

    await writeState(paths, {
      version: 1,
      cursors: [],
      claude_watermarks: [],
      emitted_burst_keys: pendingUploads.map((u) => u.key),
      pending_anchors: [],
      pending_turns: pendingTurns,
      pending_uploads: pendingUploads,
      last_sync_at: "2026-12-15T14:30:00Z",
    });
    const reloaded = await readState(paths);
    expect(reloaded.pending_turns).toHaveLength(2_050);
    expect(reloaded.pending_uploads).toHaveLength(520);

    // 2. Two independent Claude sessions emitting identical timestamp & token counts must both be counted
    const multiRoot = await makeTempWorkspace();
    const multiPaths = resolveCliPaths({ homeDir: multiRoot });
    const projA = path.join(multiPaths.claudeProjectsDir, "proj-a");
    const projB = path.join(multiPaths.claudeProjectsDir, "proj-b");
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 10.0, resets_at: 1797361200 } },
      }),
      multiPaths.claudeQuotaFile,
      new Date("2026-12-15T14:00:00Z"),
    );
    await writeFile(
      path.join(projA, "s1.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_session_a",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 2_500, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
      "utf8",
    );
    await writeFile(
      path.join(projB, "s2.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        version: "2.1.312",
        message: {
          id: "msg_session_b",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 2_500, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 0 },
        },
      }) + "\n",
      "utf8",
    );
    await recordClaudeStatusLineSnapshot(
      JSON.stringify({
        version: "2.1.312",
        model: { id: "claude-sonnet-4-6" },
        rate_limits: { five_hour: { used_percentage: 17.0, resets_at: 1797361200 } },
      }),
      multiPaths.claudeQuotaFile,
      new Date("2026-12-15T14:05:00Z"),
    );

    const multiScan = await scanLocalProviders({ paths: multiPaths, providers: ["claude"] });
    expect(multiScan.bursts).toHaveLength(1);
    expect(multiScan.bursts[0]?.payload.delta_input_tokens).toBe(20_000);
    expect(multiScan.bursts[0]?.payload.delta_output_tokens).toBe(5_000);
    expect(multiScan.bursts[0]?.payload.turns).toBe(2);

    // 3. Scheduler invocation skips ephemeral _npx binaries on PATH and falls back to stable npx
    const npxCacheBinDir = path.join(root, ".npm", "_npx", "deadbeef", "node_modules", ".bin");
    const stableBinDir = path.join(root, "usr-local-bin");
    await mkdir(npxCacheBinDir, { recursive: true });
    await mkdir(stableBinDir, { recursive: true });
    const ephemeralEntry = path.join(npxCacheBinDir, "quotanerf");
    const stableNpx = path.join(stableBinDir, "npx");
    await writeFile(ephemeralEntry, "#!/bin/sh\n", "utf8");
    await writeFile(stableNpx, "#!/bin/sh\n", "utf8");

    const sep = process.platform === "win32" ? ";" : ":";
    const resolved = resolveSchedulerInvocation({
      entryScript: ephemeralEntry,
      envPath: npxCacheBinDir + sep + stableBinDir,
      execPath: process.execPath,
    });
    expect(resolved.argv).toEqual([stableNpx, "--yes", "quotanerf", "sync"]);
    expect(resolved.envPath).not.toContain("_npx");
  });

  it("supports CodexBar-aligned parsers (Codex archived/subagent, Claude XDG/swap/Vertex/requestId, Antigravity SQLite protobuf + hardened usage + transcript switch) and one-shot PnP init --share --invite", async () => {
    const root = await makeTempWorkspace();

    // Pre-create claude-swap slot and XDG claude dir so resolveCliPaths auto-discovers them PnP
    const swapSlotProj = path.join(root, ".claude-swap-backup", "sessions", "1-work", "projects", "p1");
    const xdgClaudeProj = path.join(root, ".config", "claude", "projects", "p2");
    await mkdir(swapSlotProj, { recursive: true });
    await mkdir(xdgClaudeProj, { recursive: true });

    const paths = resolveCliPaths({ homeDir: root });
    expect(paths.claudeSettingsFile).toBe(path.join(root, ".config", "claude", "settings.json"));
    const customHome = path.join(root, "custom-agy");
    expect(resolveCliPaths({ homeDir: root, antigravityHome: customHome }).antigravityDbDirs)
      .toContain(path.join(customHome, "conversations"));
    expect(paths.codexSessionsDirs.some((d) => d.endsWith("archived_sessions"))).toBe(true);
    expect(paths.claudeProjectsDirs.some((d) => d.includes(".config/claude/projects"))).toBe(true);
    expect(paths.claudeProjectsDirs.some((d) => d.includes("1-work/projects"))).toBe(true);

    // 1. Codex: archived_sessions + cache_read_input_tokens + copied-prefix subagent rollout guard
    const archivedDir = path.join(root, ".codex", "archived_sessions");
    await mkdir(archivedDir, { recursive: true });
    await writeFile(
      path.join(archivedDir, "rollout-subagent.jsonl"),
      [
        JSON.stringify({ timestamp: "2026-12-15T14:00:00Z", type: "session_meta", payload: { id: "child-1", cli_version: "0.175.0" } }),
        // Embedded ancestor metadata proves copied prefix; its token_count must NOT be re-emitted
        JSON.stringify({ timestamp: "2026-12-15T14:00:01Z", type: "session_meta", payload: { id: "parent-0" } }),
        JSON.stringify({
          timestamp: "2026-12-15T14:00:02Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 90_000, cached_input_tokens: 70_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
              total_token_usage: { input_tokens: 90_000, cached_input_tokens: 70_000, output_tokens: 4_000, reasoning_output_tokens: 1_000 },
            },
          },
        }),
        // First turn_context starts child's own suffix; total-only delta is 120k - 90k = 30k input
        JSON.stringify({ timestamp: "2026-12-15T14:01:00Z", type: "turn_context", payload: { model_name: "gpt-5.3-codex", effort: "high", collaboration_mode: { settings: { model: null, reasoning_effort: null } } } }),
        JSON.stringify({
          timestamp: "2026-12-15T14:01:05Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              model_name: "gpt-5.3-codex",
              total_token_usage: { input_tokens: 120_000, cache_read_input_tokens: 85_000, output_tokens: 6_500, reasoning_output_tokens: 2_000 },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    const codexScan = await scanCodexLogs({
      sessionsDir: paths.codexSessionsDir,
      sessionsDirs: paths.codexSessionsDirs,
      cursors: new Map(),
    });
    expect(codexScan.turns).toHaveLength(1);
    expect(codexScan.turns[0]?.input_tokens).toBe(15_000);
    expect(codexScan.turns[0]?.cached_tokens).toBe(15_000);
    expect(codexScan.turns[0]?.output_tokens).toBe(1_500);
    expect(codexScan.turns[0]?.reasoning_tokens).toBe(1_000);

    // In-place plan_tier switch breaks burst anchor automatically (zero config PnP guard)
    const switchedBursts = buildSettledBursts({
      provider: "codex",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      turns: codexScan.turns,
      quotas: [
        {
          provider: "codex",
          timestamp_ms: Date.parse("2026-12-15T14:00:00Z"),
          timestamp_iso: "2026-12-15T14:00:00Z",
          window_type: "5h",
          used_percent: 10,
          resets_at_iso: "2026-12-15T19:00:00Z",
          detected_plan_tier: "plus_20",
        },
        {
          provider: "codex",
          timestamp_ms: Date.parse("2026-12-15T14:05:00Z"),
          timestamp_iso: "2026-12-15T14:05:00Z",
          window_type: "5h",
          used_percent: 25,
          resets_at_iso: "2026-12-15T19:00:00Z",
          detected_plan_tier: "pro_200",
        },
      ],
    });
    expect(switchedBursts).toHaveLength(0);

    // 2. Claude: XDG + claude-swap discovery, (message.id, requestId) dedup, Vertex AI & proxy estimate filter
    await writeFile(
      path.join(xdgClaudeProj, "xdg.jsonl"),
      [
        // Vertex AI entry -> must be skipped
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-15T14:01:00Z",
          requestId: "req_vrtx_01",
          message: { id: "msg_vrtx_01", model: "claude-opus-4-5@20251101", usage: { input_tokens: 50_000, output_tokens: 5_000 } },
        }),
        // Incomplete proxy estimate (stop_reason null, output 0, no cache keys) -> must be skipped
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-15T14:01:10Z",
          requestId: "req_a",
          message: { id: "msg_shared", model: "claude-sonnet-4-6", stop_reason: null, usage: { input_tokens: 5_000, output_tokens: 0 } },
        }),
        // Real turn request A
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-15T14:01:20Z",
          requestId: "req_a",
          message: { id: "msg_shared", model: "claude-sonnet-4-6", stop_reason: "end_turn", usage: { input_tokens: 6_000, output_tokens: 1_200, cache_read_input_tokens: 10_000 } },
        }),
      ].join("\n") + "\n",
      "utf8",
    );
    await writeFile(
      path.join(swapSlotProj, "swap.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-15T14:02:00Z",
        requestId: "req_b",
        message: { id: "msg_shared", model: "claude-sonnet-4-6", stop_reason: "end_turn", usage: { input_tokens: 7_000, output_tokens: 1_800 } },
      }) + "\n",
      "utf8",
    );
    const claudeScan = await scanClaudeLogs({
      projectsDir: paths.claudeProjectsDir,
      projectsDirs: paths.claudeProjectsDirs,
      quotaFilePath: paths.claudeQuotaFile,
      cursors: new Map(),
      watermarks: new Map(),
    });
    expect(claudeScan.turns).toHaveLength(2);
    expect(claudeScan.turns.reduce((acc, t) => acc + t.output_tokens, 0)).toBe(3_000);

    // 3. Antigravity: real SQLite gen_metadata protobuf decoding + incremental rowid cursor
    const encodeVarint = (val: number): Array<number> => {
      const out: Array<number> = [];
      let n = BigInt(val);
      while (n >= 0x80n) {
        out.push(Number((n & 0x7fn) | 0x80n));
        n >>= 7n;
      }
      out.push(Number(n));
      return out;
    };
    const encodeFieldVarint = (fieldNum: number, val: number): Array<number> => [
      ...encodeVarint((fieldNum << 3) | 0),
      ...encodeVarint(val),
    ];
    const encodeFieldBytes = (fieldNum: number, payload: ReadonlyArray<number>): Array<number> => [
      ...encodeVarint((fieldNum << 3) | 2),
      ...encodeVarint(payload.length),
      ...payload,
    ];
    const buildGenProto = (sec: number, model: string, inp: number, cache: number, outTok: number, reason: number): Uint8Array => {
      const usageMsg = [
        ...encodeFieldVarint(1, 1298), // modelID enum: must NEVER be counted as tokens
        ...encodeFieldVarint(2, inp),
        ...encodeFieldVarint(5, cache),
        ...encodeFieldVarint(9, reason),
        ...encodeFieldVarint(10, outTok),
      ];
      const tsMsg = [...encodeFieldVarint(1, sec), ...encodeFieldVarint(2, 0)];
      const genMsg = encodeFieldBytes(4, tsMsg);
      const modelBytes = Array.from(new TextEncoder().encode(model));
      const chatMsg = [
        ...encodeFieldBytes(4, usageMsg),
        ...encodeFieldBytes(9, genMsg),
        ...encodeFieldBytes(19, modelBytes),
      ];
      return new Uint8Array(encodeFieldBytes(1, chatMsg));
    };

    const protoSample = buildGenProto(1797343200, "gemini-4-neon", 12_000, 80_000, 3_400, 1_100);
    const decodedProto = decodeAgyGenMetadataProto(protoSample);
    expect(decodedProto?.usage).toEqual({ newInput: 12_000, cacheRead: 80_000, output: 3_400, reasoning: 1_100 });
    expect(decodedProto?.model).toBe("gemini-4-neon");

    const agyConvDir = path.join(root, ".gemini", "antigravity-cli", "conversations");
    await mkdir(agyConvDir, { recursive: true });
    const dbPath = path.join(agyConvDir, "conv-proto.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE gen_metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, data BLOB NOT NULL)");
      db.prepare("INSERT INTO gen_metadata (data) VALUES (?)").run(protoSample);
    } finally {
      db.close();
    }

    const legacy = path.join(paths.antigravityBrainDir, "conv-proto", ".system_generated", "logs");
    await mkdir(legacy, { recursive: true });
    await writeFile(path.join(legacy, "transcript.jsonl"), JSON.stringify({
      source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-15T14:00:00Z",
      input_tokens: 12_000, output_tokens: 3_400,
    }) + "\n");
    const agyCursors = new Map();
    const agyDbScan1 = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      brainDirs: paths.antigravityBrainDirs,
      dbDirs: paths.antigravityDbDirs,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(agyDbScan1.turns).toHaveLength(1);
    expect(agyDbScan1.turns[0]?.input_tokens).toBe(12_000);
    expect(agyDbScan1.turns[0]?.output_tokens).toBe(3_400);
    expect(agyDbScan1.turns[0]?.reasoning_tokens).toBe(1_100);

    // Second scan reads 0 new rows; appending a 2nd row reads strictly the new row
    const agyDbScan2 = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      brainDirs: paths.antigravityBrainDirs,
      dbDirs: paths.antigravityDbDirs,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(agyDbScan2.turns).toHaveLength(0);

    const protoSample2 = buildGenProto(1797343200, "gemini-4-neon", 8_000, 10_000, 2_000, 500);
    const db2 = new DatabaseSync(dbPath);
    try {
      // A valid generation past the first 10,000 rows must reach this same scan.
      db2.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10000)
        INSERT INTO gen_metadata (data) SELECT zeroblob(1) FROM n`);
      db2.prepare("INSERT INTO gen_metadata (data) VALUES (?)").run(protoSample2);
    } finally {
      db2.close();
    }
    const agyDbScan3 = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      brainDirs: paths.antigravityBrainDirs,
      dbDirs: paths.antigravityDbDirs,
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(agyDbScan3.turns).toHaveLength(1);
    expect(agyDbScan3.turns[0]?.input_tokens).toBe(8_000);

    // 4. Antigravity hardened usage parser (camelCase, top-level groups, oneof, disabled) + version check + statusLine hook
    expect(isSupportedAgyVersion("agy 1.5.22")).toBe(true);
    expect(isSupportedAgyVersion("agy 1.5.21")).toBe(false);
    const camelUsage = JSON.stringify({
      groups: [
        {
          buckets: [
            { bucketId: "claude-5h", remainingFraction: 0.1, resetTime: "2026-12-15T19:00:00Z" },
            { bucketId: "gemini-5h", remaining: { case: "remainingFraction", value: 0.75 }, resetTime: "2026-12-15T19:00:00Z" },
            { bucketId: "gemini-weekly", disabled: true, remainingFraction: 0.5, resetTime: "2026-12-22T07:00:00Z" },
          ],
        },
      ],
    });
    const camelQuotas = parseAgyUsageOutput(camelUsage, "2026-12-15T14:00:00Z", "1.5.29");
    expect(camelQuotas).toHaveLength(1);
    expect(camelQuotas[0]?.used_percent).toBe(25);

    await runCli(["hook", "agy-statusline"], {
      paths,
      io: createBufferedIo(
        JSON.stringify({
          capturedAt: "2026-12-15T14:10:00Z",
          quota: { "claude-5h": { fraction: 0.1, reset: "2026-12-15T19:00:00Z" }, "gemini-5h": { fraction: 0.68, reset: "2026-12-15T19:00:00Z" } },
        }),
      ).io,
    });
    const recorded = await readFile(paths.antigravityQuotaFile, "utf8");
    expect(recorded.trim().split("\n")).toHaveLength(1);
    expect(recorded).toContain('"used_percent":32');

    // 5. Antigravity mid-conversation switch from transcript.jsonl -> transcript_full.jsonl must NOT replay earlier turns
    const switchDir = path.join(paths.antigravityBrainDir, "conv-switch", ".system_generated", "logs");
    await mkdir(switchDir, { recursive: true });
    const step1 = JSON.stringify({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-15T14:00:00Z",
      input_tokens: 5_000,
      output_tokens: 1_000,
    });
    const step2 = JSON.stringify({
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      created_at: "2026-12-15T14:03:00Z",
      input_tokens: 6_000,
      output_tokens: 1_200,
    });
    await writeFile(path.join(switchDir, "transcript.jsonl"), step1 + "\n", "utf8");
    const sw1 = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      brainDirs: paths.antigravityBrainDirs,
      dbDirs: [],
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(sw1.turns).toHaveLength(1);

    await writeFile(path.join(switchDir, "transcript_full.jsonl"), step1 + "\n" + step2 + "\n", "utf8");
    const sw2 = await scanAntigravityLogs({
      brainDir: paths.antigravityBrainDir,
      brainDirs: paths.antigravityBrainDirs,
      dbDirs: [],
      settingsFilePath: paths.antigravitySettingsFile,
      quotaFilePath: paths.antigravityQuotaFile,
      cursors: agyCursors,
    });
    expect(sw2.turns).toHaveLength(1);
    expect(sw2.turns[0]?.input_tokens).toBe(6_000);

    // 6. CLI init --share --invite and share redeem against a real local HTTP server
    const receivedCodes: Array<string> = [];
    const inviteServer = createServer(async (req, res) => {
      const chunks: Array<Buffer> = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/v1/auth/github/device") {
        res.end(
          JSON.stringify({
            device_code: "dev_code_pnp",
            user_code: "PNP-1234",
            verification_uri: "https://github.com/login/device",
            expires_in: 900,
            interval: 1,
          }),
        );
        return;
      }
      if (req.url === "/api/v1/auth/github/poll") {
        res.end(JSON.stringify({ status: "authorized", contributor_token: "qn_pnp_contrib_tok" }));
        return;
      }
      if (req.url === "/api/v1/auth/invite/redeem") {
        const parsed = Schema.decodeUnknownSync(
          Schema.fromJsonString(Schema.Struct({ invite_code: Schema.String })),
        )(Buffer.concat(chunks).toString("utf8"));
        receivedCodes.push(parsed.invite_code);
        res.end(JSON.stringify({ status: "trusted", trust_tier: "trusted" }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => inviteServer.listen(0, "127.0.0.1", () => resolve()));
    activeServers.push(inviteServer);
    const invAddr = Schema.decodeUnknownOption(Schema.Struct({ port: Schema.Int }))(inviteServer.address());
    const invPort = Option.isSome(invAddr) ? invAddr.value.port : 0;

    const fakeCode1 = "qn_inv_" + "a".repeat(48);
    const initBuf = createBufferedIo();
    await runCli(
      ["init", "--share", "--invite", fakeCode1, "--api-url", "http://127.0.0.1:" + String(invPort)],
      { paths, io: initBuf.io },
    );
    expect(receivedCodes).toEqual([fakeCode1]);
    expect(initBuf.out.join("\n")).toContain("promoted to trusted tier");
    // Auto-installed Claude statusLine hook in PnP init because Claude logs were detected
    expect(await readFile(paths.claudeSettingsFile, "utf8")).toContain("quotanerf hook claude-statusline");

    const fakeCode2 = "qn_inv_" + "b".repeat(48);
    const redeemBuf = createBufferedIo();
    await runCli(
      ["share", "redeem", fakeCode2, "--api-url", "http://127.0.0.1:" + String(invPort)],
      { paths, io: redeemBuf.io },
    );
    expect(receivedCodes).toEqual([fakeCode1, fakeCode2]);
    expect(redeemBuf.out.join("\n")).toContain("promoted to trusted tier");
  });
});
