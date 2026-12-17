/**
 * OMP (Oh My Pi, github.com/can1357/oh-my-pi) support. Mirrors runner/parser_omp.go.
 *
 * OMP can drive a ChatGPT subscription through Codex OAuth, so its turns spend the
 * same Codex quota the Codex CLI reports. Only turns whose provider is exactly
 * "openai-codex" count: "openai" (API key), "anthropic", "antigravity-cli"
 * (already tracked through agy) and every other provider are dropped.
 *
 * OMP keeps credentials in agent.db; QuotaNerf never opens it (see paths.ts).
 * Quota percentages come from OMP's own `omp usage --json` output instead.
 *
 * Pi (@mariozechner/pi-coding-agent), which OMP forked, writes the same session
 * entries, so its sessions go through the same parser under the same allowlist.
 * Pi has no usage command; its quota comes from the optional extension below.
 */
import { execFile } from "node:child_process";
import { appendFile, mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { formatUtcIso, type WindowType } from "@quotanerf/shared";
import type { FileCursor, OmpMark } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import { classifyWindowMinutes, mapCodexPlanType } from "./codex.ts";
import {
  normalizeModelId,
  scanAppendedLines,
  STREAM_CHUNK_BYTES,
  walkMatchingFiles,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const BUF_OPENAI_CODEX = Buffer.from('"openai-codex"');

/**
 * Bounds the entry ids kept in state. Older entries are covered by the floor
 * instead, so the set only has to span recent sessions.
 */
export const OMP_SEEN_LIMIT = 2_000;

const OmpUsage = Schema.Struct({
  input: Schema.optionalKey(Schema.Finite),
  output: Schema.optionalKey(Schema.Finite),
  cacheRead: Schema.optionalKey(Schema.Finite),
  cacheWrite: Schema.optionalKey(Schema.Finite),
  reasoningTokens: Schema.optionalKey(Schema.Finite),
});

/**
 * The two OMP session entry types that carry model usage: `message` (assistant
 * turns, usage nested in message) and `model_usage` (off-transcript calls such as
 * title generation, usage at the top level).
 */
const OmpEntry = Schema.Struct({
  type: Schema.String,
  id: Schema.String,
  timestamp: Schema.String,
  provider: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  usage: Schema.optionalKey(OmpUsage),
  message: Schema.optionalKey(Schema.Struct({
    role: Schema.String,
    provider: Schema.optionalKey(Schema.String),
    model: Schema.optionalKey(Schema.String),
    usage: Schema.optionalKey(OmpUsage),
  })),
});
const OmpEntryJson = Schema.fromJsonString(OmpEntry);

function nonNegInt(value: number | undefined): number {
  return value === undefined || !(value > 0) ? 0 : Math.round(value);
}

/**
 * Turn one OMP session line into a codex turn. Only assistant messages count: a
 * `task` toolResult repeats its subagent's usage, and the subagent's own session
 * file is scanned separately.
 */
export function parseOmpEntry(line: string): { readonly turn: TokenTurnEvent; readonly mark: OmpMark } | undefined {
  const decoded = Schema.decodeUnknownOption(OmpEntryJson)(line);
  if (Option.isNone(decoded) || decoded.value.id === "") return undefined;
  const entry = decoded.value;
  const source = entry.type === "model_usage"
    ? entry
    : entry.type === "message" && entry.message?.role === "assistant" ? entry.message : undefined;
  if (source?.provider !== "openai-codex" || source.usage === undefined) return undefined;
  const tsMs = Date.parse(entry.timestamp);
  if (Number.isNaN(tsMs)) return undefined;

  // OMP's input already excludes cache reads and writes. Its output is the
  // Responses API output_tokens, which includes reasoning, so split them.
  const output = nonNegInt(source.usage.output);
  const reasoning = Math.min(nonNegInt(source.usage.reasoningTokens), output);
  const turn: TokenTurnEvent = {
    provider: "codex",
    timestamp_ms: tsMs,
    timestamp_iso: formatUtcIso(new Date(tsMs)),
    model: normalizeModelId(source.model),
    reasoning_effort: "unknown",
    cli_version: "unknown",
    input_tokens: nonNegInt(source.usage.input),
    cached_tokens: nonNegInt(source.usage.cacheRead),
    cache_write_tokens: nonNegInt(source.usage.cacheWrite),
    output_tokens: output - reasoning,
    reasoning_tokens: reasoning,
    turns: 1,
  };
  // Imported Codex sessions carry all-zero usage, so they stop here.
  if (turn.input_tokens + turn.cached_tokens + turn.cache_write_tokens + turn.output_tokens + reasoning <= 0) {
    return undefined;
  }
  return { turn, mark: { id: entry.id, ts: tsMs } };
}

/**
 * Bounded dedupe set plus a floor: entries at or before the floor were either
 * counted or are too old to matter, so they are skipped. OMP entry ids are 8 hex
 * chars, unique only within a session, so the timestamp joins the key. Forks,
 * branches and collab replicas copy entries verbatim (same id and timestamp), and
 * OMP rewrites session files in place, so this key is what stops recounting.
 */
export class OmpSeenStore {
  readonly #keys = new Set<string>();
  #items: Array<OmpMark> = [];
  #floorMs: number;

  constructor(initial: ReadonlyArray<OmpMark>, floorMs: number) {
    this.#floorMs = floorMs;
    for (const mark of initial) this.add(mark);
  }

  get items(): ReadonlyArray<OmpMark> {
    return this.#items;
  }

  get floorMs(): number {
    return this.#floorMs;
  }

  add(mark: OmpMark): boolean {
    const key = `${mark.id}|${mark.ts}`;
    if (mark.ts <= this.#floorMs || this.#keys.has(key)) return false;
    this.#keys.add(key);
    this.#items.push(mark);
    return true;
  }

  /** Keep the newest marks by timestamp and raise the floor to the newest evicted one. */
  trim(): void {
    if (this.#items.length <= OMP_SEEN_LIMIT) return;
    const sorted = [...this.#items].sort((a, b) => a.ts - b.ts);
    const cut = sorted.length - OMP_SEEN_LIMIT;
    this.#floorMs = Math.max(this.#floorMs, sorted[cut - 1]?.ts ?? 0);
    this.#items = sorted.slice(cut);
  }
}

/**
 * Where to continue reading a session file. A clean cursor always sits just after
 * a newline; any other byte there means OMP rewrote the file, so it is read again
 * from the start and the seen set drops what was already counted.
 */
async function ompResumeOffset(filePath: string, offset: number): Promise<number> {
  if (offset <= 0) return 0;
  assertPathNotCredential(filePath);
  try {
    const handle = await open(filePath, "r");
    try {
      const byte = Buffer.alloc(1);
      const { bytesRead } = await handle.read(byte, 0, 1, offset - 1);
      return bytesRead === 1 && byte[0] === 0x0a ? offset : 0;
    } finally {
      await handle.close();
    }
  } catch {
    return offset;
  }
}

export interface OmpScanOptions {
  readonly sessionDirs: ReadonlyArray<string>;
  readonly cursors: Map<string, FileCursor>;
  readonly seen: OmpSeenStore;
  readonly ignoreCursors?: boolean;
}

/** Read appended OMP session lines and return new openai-codex turns. */
export async function scanOmpLogs(
  options: OmpScanOptions,
): Promise<{ readonly turns: ReadonlyArray<TokenTurnEvent>; readonly filesScanned: number; readonly bytesRead: number }> {
  const chunkBuffer = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
  const turns: Array<TokenTurnEvent> = [];
  let filesScanned = 0;
  let totalBytes = 0;
  for (const root of options.sessionDirs) {
    const files = await walkMatchingFiles(root, (_full, name) => name.endsWith(".jsonl"));
    filesScanned += files.length;
    for (const filePath of files) {
      const prev = options.ignoreCursors === true ? undefined : options.cursors.get(filePath);
      const { bytesRead, nextOffset, fileSize } = await scanAppendedLines({
        filePath,
        previousOffset: await ompResumeOffset(filePath, prev?.offset ?? 0),
        chunkBuffer,
        shouldDecodeLine: (lineBytes) => lineBytes.includes(BUF_OPENAI_CODEX),
        onLine: (line) => {
          const parsed = parseOmpEntry(line);
          if (parsed !== undefined && options.seen.add(parsed.mark)) turns.push(parsed.turn);
        },
      });
      if (bytesRead === 0) continue;
      totalBytes += bytesRead;
      if (options.ignoreCursors !== true) {
        options.cursors.set(filePath, { path: filePath, offset: nextOffset, inode_size: fileSize });
      }
    }
  }
  options.seen.trim();
  return { turns, filesScanned, bytesRead: totalBytes };
}

const OmpUsageLimit = Schema.Struct({
  id: Schema.String,
  window: Schema.optionalKey(Schema.Struct({
    durationMs: Schema.optionalKey(Schema.Finite),
    resetsAt: Schema.optionalKey(Schema.Finite),
  })),
  amount: Schema.Struct({ usedFraction: Schema.optionalKey(Schema.Finite) }),
});

const OmpUsageOutput = Schema.Struct({
  reports: Schema.Array(Schema.Struct({
    provider: Schema.String,
    fetchedAt: Schema.optionalKey(Schema.Finite),
    limits: Schema.Array(OmpUsageLimit),
    metadata: Schema.optionalKey(Schema.Struct({ planType: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
  })),
});
const OmpUsageJson = Schema.fromJsonString(OmpUsageOutput);

/**
 * Read `omp usage --json` (UsageReport list from packages/ai/src/usage/openai-codex.ts).
 * Keeps only the plan windows ("openai-codex:primary"/"openai-codex:secondary"),
 * not Spark or spend caps. OMP can hold several Codex accounts; with more than one
 * report there is no way to tell which account a turn used, so nothing is recorded.
 */
export function parseOmpUsageOutput(jsonText: string): ReadonlyArray<QuotaSnapshotEvent> {
  const decoded = Schema.decodeUnknownOption(OmpUsageJson)(jsonText);
  if (Option.isNone(decoded)) return [];
  const reports = decoded.value.reports.filter((report) => report.provider === "openai-codex");
  const report = reports[0];
  if (reports.length !== 1 || report === undefined || !(report.fetchedAt !== undefined && report.fetchedAt > 0)) return [];
  const tsMs = Math.trunc(report.fetchedAt);
  const tier = mapCodexPlanType(report.metadata?.planType);
  const seenWindow = new Set<WindowType>();
  const quotas: Array<QuotaSnapshotEvent> = [];
  for (const limit of report.limits) {
    if (limit.id !== "openai-codex:primary" && limit.id !== "openai-codex:secondary") continue;
    const used = limit.amount.usedFraction;
    const durationMs = limit.window?.durationMs;
    const resetsAt = limit.window?.resetsAt;
    if (used === undefined || used < 0 || used > 1 || durationMs === undefined || resetsAt === undefined || resetsAt <= 0) continue;
    const windowType = classifyWindowMinutes(durationMs / 60_000);
    if (windowType === null || seenWindow.has(windowType)) continue;
    seenWindow.add(windowType);
    quotas.push({
      provider: "codex",
      timestamp_ms: tsMs,
      timestamp_iso: formatUtcIso(new Date(tsMs)),
      window_type: windowType,
      used_percent: Math.min(100, Math.max(0, Number((used * 100).toFixed(4)))),
      resets_at_iso: formatUtcIso(new Date(Math.trunc(resetsAt))),
      detected_plan_tier: tier,
    });
  }
  return quotas;
}

/**
 * Run `omp usage --json` and append Codex windows to quota-omp.jsonl, like
 * pollAgyUsageCli. OMP reads its own credentials; QuotaNerf only sees the JSON it
 * prints. Extensions stay off so no user code runs.
 */
export async function pollOmpUsageCli(quotaFilePath: string): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  assertPathNotCredential(quotaFilePath);
  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "omp",
      ["usage", "--json", "--provider", "openai-codex", "--no-extensions"],
      { timeout: 15_000, windowsHide: true },
    ));
  } catch {
    return [];
  }
  const readings = parseOmpUsageOutput(stdout);
  if (readings.length > 0) {
    await mkdir(path.dirname(quotaFilePath), { recursive: true });
    const lines = readings.map((s) =>
      JSON.stringify({
        ts: s.timestamp_iso,
        detected_plan_tier: s.detected_plan_tier,
        window_type: s.window_type,
        used_percent: s.used_percent,
        resets_at: s.resets_at_iso,
      }),
    );
    await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
  }
  return readings;
}

/** First line of the Pi extension; uninstall only deletes a file that starts with it. */
const PI_EXTENSION_MARKER = "// Installed by QuotaNerf.";

/**
 * Source of the optional Pi extension for Pi users without the Codex CLI. Pi 0.73
 * fires `after_provider_response` with `{ status, headers }` and passes the active
 * model in ctx. For openai-codex responses it appends the numeric
 * x-codex-{primary,secondary}-{used-percent,window-minutes,reset-at} headers to
 * quotaFile in the stored quota format that readStoredQuotaFile reads. Codex sends
 * no plan header, so no plan tier is recorded. It reads no credentials, prompts or
 * responses.
 */
export function piExtensionSource(quotaFile: string): string {
  return `${PI_EXTENSION_MARKER} Remove with \`npx -y quotanerf uninstall\`.
// Copies only numeric x-codex-* rate-limit headers of openai-codex responses to a
// local QuotaNerf log. It reads no credentials, prompts or responses.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const QUOTA_FILE = ${JSON.stringify(quotaFile)};
const isoSeconds = (ms) => new Date(ms).toISOString().replace(/\\.\\d{3}Z$/, "Z");

export default function quotanerf(pi) {
  pi.on("after_provider_response", (event, ctx) => {
    if (ctx?.model?.provider !== "openai-codex") return;
    const headers = {};
    for (const [name, value] of Object.entries(event.headers ?? {})) headers[name.toLowerCase()] = value;
    const ts = isoSeconds(Date.now());
    const lines = [];
    for (const slot of ["primary", "secondary"]) {
      const used = Number(headers[\`x-codex-\${slot}-used-percent\`]);
      const minutes = Number(headers[\`x-codex-\${slot}-window-minutes\`]);
      const resetAt = Number(headers[\`x-codex-\${slot}-reset-at\`]);
      const windowType = minutes > 0 && minutes <= 360 ? "5h" : minutes >= 1440 ? "7d" : undefined;
      if (windowType === undefined || !(used >= 0 && used <= 100) || !(resetAt > 0)) continue;
      lines.push(JSON.stringify({ ts, window_type: windowType, used_percent: used, resets_at: isoSeconds(resetAt * 1000) }));
    }
    if (lines.length === 0) return;
    try {
      mkdirSync(dirname(QUOTA_FILE), { recursive: true });
      appendFileSync(QUOTA_FILE, lines.join("\\n") + "\\n");
    } catch {
      // Never break a Pi session over a missed quota reading.
    }
  });
}
`;
}

/** Write the Pi extension. Pi loads every .js file in its extensions folder. */
export async function installPiExtension(extensionFile: string, quotaFile: string): Promise<void> {
  assertPathNotCredential(extensionFile);
  await mkdir(path.dirname(extensionFile), { recursive: true });
  await writeFile(extensionFile, piExtensionSource(quotaFile), "utf8");
}

/** Delete the Pi extension if QuotaNerf wrote it. Returns whether a file was removed. */
export async function removePiExtension(extensionFile: string): Promise<boolean> {
  assertPathNotCredential(extensionFile);
  const text = await readFile(extensionFile, "utf8").catch(() => undefined);
  if (text?.startsWith(PI_EXTENSION_MARKER) !== true) return false;
  await rm(extensionFile, { force: true });
  return true;
}
