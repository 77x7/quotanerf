import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Option, Schema } from "effect";
import { formatUtcIso, type WindowType } from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import { assertPathNotCredential } from "../paths.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  readAppendedBytes,
  readStoredQuotaFile,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const AgyTranscriptLine = Schema.Struct({
  source: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  created_at: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  thinking_tokens: Schema.optionalKey(Schema.Finite),
});

const AgySettings = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
});

const AgyRemainingBlock = Schema.Struct({
  remaining_fraction: Schema.optionalKey(Schema.Finite),
  remainingFraction: Schema.optionalKey(Schema.Finite),
  case: Schema.optionalKey(Schema.String),
  value: Schema.optionalKey(Schema.Finite),
});

const AgyUsageBucket = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  bucketId: Schema.optionalKey(Schema.String),
  bucket_id: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  remaining_fraction: Schema.optionalKey(Schema.Finite),
  remainingFraction: Schema.optionalKey(Schema.Finite),
  remaining: Schema.optionalKey(AgyRemainingBlock),
  reset_time: Schema.optionalKey(Schema.String),
  resetTime: Schema.optionalKey(Schema.String),
});

const AgyUsageGroup = Schema.Struct({
  buckets: Schema.optionalKey(Schema.Array(AgyUsageBucket)),
});

const AgyUsageData = Schema.Struct({
  groups: Schema.optionalKey(Schema.Array(AgyUsageGroup)),
});

const AgyUsageOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.String),
  groups: Schema.optionalKey(Schema.Array(AgyUsageGroup)),
  response: Schema.optionalKey(AgyUsageData),
  summary: Schema.optionalKey(AgyUsageData),
  command: Schema.optionalKey(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      data: Schema.optionalKey(AgyUsageData),
    }),
  ),
});

const AgyStatusLineBucket = Schema.Struct({
  fraction: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
  reset: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const AgyStatusLineSnapshot = Schema.Struct({
  capturedAt: Schema.optionalKey(Schema.String),
  quota: Schema.Record(Schema.String, AgyStatusLineBucket),
});

const SqliteTableCheckRow = Schema.Struct({
  name: Schema.String,
});

const SqliteGenMetadataRow = Schema.Struct({
  row_id: Schema.Int,
  data: Schema.Uint8Array,
});

const AgyTranscriptJson = Schema.fromJsonString(AgyTranscriptLine);
const AgySettingsJson = Schema.fromJsonString(AgySettings);
const AgyUsageJson = Schema.fromJsonString(AgyUsageOutput);
const AgyStatusLineJson = Schema.fromJsonString(AgyStatusLineSnapshot);

const MIN_AGY_VERSION: readonly [number, number, number] = [1, 5, 22];

function mapAgyBucketWindow(bucketId: string): WindowType | null {
  const lower = bucketId.toLowerCase();
  if (lower === "gemini-5h" || lower.endsWith("-5h")) return "5h";
  if (lower === "gemini-weekly" || lower.endsWith("-weekly") || lower.endsWith("-7d")) return "7d";
  return null;
}

function resolveBucketFraction(bucket: typeof AgyUsageBucket.Type): number | null {
  if (bucket.remaining_fraction !== undefined) return bucket.remaining_fraction;
  if (bucket.remainingFraction !== undefined) return bucket.remainingFraction;
  const rem = bucket.remaining;
  if (rem === undefined) return null;
  if (rem.remaining_fraction !== undefined) return rem.remaining_fraction;
  if (rem.remainingFraction !== undefined) return rem.remainingFraction;
  if (
    (rem.case === "remainingFraction" || rem.case === "remaining_fraction") &&
    rem.value !== undefined
  ) {
    return rem.value;
  }
  return null;
}

function parseAgySemver(versionText: string): readonly [number, number, number] | null {
  const match = versionText.match(/(\d+)\.(\d+)\.(\d+)/);
  if (match === null || match[1] === undefined || match[2] === undefined || match[3] === undefined) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isSupportedAgyVersion(versionText: string): boolean {
  const parsed = parseAgySemver(versionText);
  if (parsed === null) return false;
  if (parsed[0] !== MIN_AGY_VERSION[0]) return parsed[0] > MIN_AGY_VERSION[0];
  if (parsed[1] !== MIN_AGY_VERSION[1]) return parsed[1] > MIN_AGY_VERSION[1];
  return parsed[2] >= MIN_AGY_VERSION[2];
}

function extractUsageGroups(
  parsed: typeof AgyUsageOutput.Type,
): ReadonlyArray<typeof AgyUsageGroup.Type> {
  if (parsed.command !== undefined) {
    if (parsed.status !== undefined && parsed.status !== "SUCCESS") return [];
    if (parsed.command.name !== undefined && parsed.command.name !== "usage") return [];
    return parsed.command.data?.groups ?? [];
  }
  return parsed.response?.groups ?? parsed.summary?.groups ?? parsed.groups ?? [];
}

/**
 * Parse the JSON output of `agy usage --json` (v1.5.22+).
 * Accepts both command-wrapped and direct top-level group payloads, snake_case and
 * camelCase fields, nested remaining/oneof wrappers, skips disabled buckets, and
 * ignores unused 100% pools reporting epoch 1970-01-01T00:00:00Z.
 */
export function parseAgyUsageOutput(
  jsonText: string,
  observedAtIso: string,
  cliVersion?: string,
): ReadonlyArray<QuotaSnapshotEvent> {
  const decoded = Schema.decodeUnknownOption(AgyUsageJson)(jsonText);
  if (Option.isNone(decoded)) return [];

  const groups = extractUsageGroups(decoded.value);
  const tsMs = Date.parse(observedAtIso);
  if (Number.isNaN(tsMs)) return [];

  const snapshots = new Map<WindowType, QuotaSnapshotEvent>();

  for (const group of groups) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled === true) continue;
      const bucketId = bucket.id ?? bucket.bucketId ?? bucket.bucket_id;
      if (bucketId === undefined || bucketId.trim().length === 0) continue;

      const isPrimaryGemini = bucketId.toLowerCase().startsWith("gemini-");
      const windowType = mapAgyBucketWindow(bucketId);
      if (windowType === null) continue;
      if (!isPrimaryGemini && snapshots.has(windowType)) continue;

      const fraction = resolveBucketFraction(bucket);
      const resetText = bucket.reset_time ?? bucket.resetTime;
      if (fraction === null || resetText === undefined) continue;
      const resetMs = Date.parse(resetText);
      if (Number.isNaN(resetMs) || resetMs <= 0) continue;

      const usedPercent = Math.min(100, Math.max(0, Number(((1 - fraction) * 100).toFixed(4))));
      snapshots.set(windowType, {
        provider: "antigravity",
        timestamp_ms: tsMs,
        timestamp_iso: observedAtIso,
        window_type: windowType,
        used_percent: usedPercent,
        resets_at_iso: formatUtcIso(new Date(resetMs)),
        cli_version: normalizeCliVersion(cliVersion),
      });
    }
  }
  return [...snapshots.values()];
}

async function appendAgyQuotaSnapshots(
  quotaFilePath: string,
  snapshots: ReadonlyArray<QuotaSnapshotEvent>,
): Promise<void> {
  if (snapshots.length === 0) return;
  assertPathNotCredential(quotaFilePath);
  await mkdir(path.dirname(quotaFilePath), { recursive: true });
  const lines = snapshots.map((s) =>
    JSON.stringify({
      ts: s.timestamp_iso,
      window_type: s.window_type,
      used_percent: s.used_percent,
      resets_at: s.resets_at_iso,
      cli_version: s.cli_version,
    }),
  );
  await appendFile(quotaFilePath, lines.join("\n") + "\n", "utf8");
}

/**
 * Parse passive Antigravity CLI statusLine callback JSON (matching CodexBar's
 * AntigravityStatusLine schema) and append numeric quota readings without spawning agy.
 */
export async function recordAntigravityStatusLineSnapshot(
  stdinJson: string,
  quotaFilePath: string,
  nowDate?: Date,
): Promise<number> {
  assertPathNotCredential(quotaFilePath);
  const decoded = Schema.decodeUnknownOption(AgyStatusLineJson)(stdinJson);
  if (Option.isNone(decoded)) return 0;

  const snap = decoded.value;
  const parsedCaptured = snap.capturedAt !== undefined ? Date.parse(snap.capturedAt) : Number.NaN;
  const observedDate = Number.isNaN(parsedCaptured) ? (nowDate ?? new Date()) : new Date(parsedCaptured);
  const observedIso = formatUtcIso(observedDate);
  const tsMs = observedDate.getTime();

  const snapshots = new Map<WindowType, QuotaSnapshotEvent>();
  const entries = Object.entries(snap.quota).sort(([a], [b]) => a.localeCompare(b));

  for (const [bucketId, bucket] of entries) {
    const windowType = mapAgyBucketWindow(bucketId);
    if (windowType === null) continue;
    const isPrimaryGemini = bucketId.toLowerCase().startsWith("gemini-");
    if (!isPrimaryGemini && snapshots.has(windowType)) continue;
    if (bucket.fraction === null || bucket.fraction === undefined) continue;
    if (bucket.reset === null || bucket.reset === undefined) continue;
    const resetMs = Date.parse(bucket.reset);
    if (Number.isNaN(resetMs) || resetMs <= 0) continue;

    snapshots.set(windowType, {
      provider: "antigravity",
      timestamp_ms: tsMs,
      timestamp_iso: observedIso,
      window_type: windowType,
      used_percent: Math.min(100, Math.max(0, Number(((1 - bucket.fraction) * 100).toFixed(4)))),
      resets_at_iso: formatUtcIso(new Date(resetMs)),
      cli_version: "unknown",
    });
  }

  await appendAgyQuotaSnapshots(quotaFilePath, [...snapshots.values()]);
  return snapshots.size;
}

function buildAgyChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // agy requires literal "true" (ignores "1") to suppress background auto-updates during polling.
  env["AGY_CLI_DISABLE_AUTO_UPDATE"] = "true";
  return env;
}

/**
 * Poll `agy usage --json` (v1.5.22+ only; never falls back to `agy -p "/usage"`).
 */
export async function pollAgyUsageCli(
  quotaFilePath: string,
  nowDate?: Date,
): Promise<ReadonlyArray<QuotaSnapshotEvent>> {
  assertPathNotCredential(quotaFilePath);
  const nowIso = formatUtcIso(nowDate ?? new Date());
  const childEnv = buildAgyChildEnv();

  let cliVersion = "unknown";
  try {
    const verOut = await execFileAsync("agy", ["--version"], { timeout: 3_000, env: childEnv });
    const rawVersion = verOut.stdout.trim() || verOut.stderr.trim();
    if (!isSupportedAgyVersion(rawVersion)) {
      return [];
    }
    cliVersion = normalizeCliVersion(rawVersion);
  } catch {
    return [];
  }

  let stdout = "";
  try {
    const usageOut = await execFileAsync("agy", ["usage", "--json"], {
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      env: childEnv,
    });
    stdout = usageOut.stdout;
  } catch {
    return [];
  }

  const snapshots = parseAgyUsageOutput(stdout, nowIso, cliVersion);
  await appendAgyQuotaSnapshots(quotaFilePath, snapshots);
  return snapshots;
}

async function readDefaultAgyModel(settingsFilePath: string): Promise<string> {
  assertPathNotCredential(settingsFilePath);
  try {
    const raw = await readFile(settingsFilePath, "utf8");
    const decoded = Schema.decodeUnknownOption(AgySettingsJson)(raw);
    if (Option.isSome(decoded) && decoded.value.model !== undefined) {
      return normalizeModelId(decoded.value.model, "gemini-4-neon");
    }
  } catch {
    // Missing or unreadable settings file falls back to default model enum.
  }
  return "gemini-4-neon";
}

// --- Zero-dependency protobuf decoder for Antigravity SQLite gen_metadata.data ---

interface ProtoReadState {
  readonly bytes: Uint8Array;
  offset: number;
}

interface ProtoField {
  readonly number: number;
  readonly wire: number;
  readonly value: bigint;
  readonly data: Uint8Array | null;
}

interface ProtoUsageCounts {
  newInput: number;
  cacheRead: number;
  output: number;
  reasoning: number;
}

interface ProtoDecodedTurn {
  readonly timestampMs: number;
  readonly model: string | undefined;
  readonly usage: ProtoUsageCounts;
}

function readProtoVarint(state: ProtoReadState): bigint | null {
  let result = 0n;
  for (let i = 0; i < 10; i++) {
    if (state.offset >= state.bytes.length) return null;
    const byte = state.bytes[state.offset] ?? 0;
    state.offset += 1;
    if (i === 9 && byte > 1) return null;
    result |= BigInt(byte & 0x7f) << BigInt(i * 7);
    if ((byte & 0x80) === 0) return result;
  }
  return null;
}

function nextProtoField(state: ProtoReadState): ProtoField | null {
  const tag = readProtoVarint(state);
  if (tag === null) return null;
  const fieldNum = Number(tag >> 3n);
  const wire = Number(tag & 7n);
  if (fieldNum <= 0 || fieldNum > 536_870_911) return null;

  if (wire === 0) {
    const val = readProtoVarint(state);
    return val === null ? null : { number: fieldNum, wire, value: val, data: null };
  }

  let length = -1;
  if (wire === 1) length = 8;
  else if (wire === 5) length = 4;
  else if (wire === 2) {
    const lenBig = readProtoVarint(state);
    if (lenBig === null || lenBig > BigInt(state.bytes.length - state.offset)) return null;
    length = Number(lenBig);
  }
  if (length < 0 || state.offset + length > state.bytes.length) return null;

  const slice = state.bytes.subarray(state.offset, state.offset + length);
  state.offset += length;
  return { number: fieldNum, wire, value: 0n, data: wire === 2 ? slice : null };
}

function parseProtoTimestampMs(bytes: Uint8Array): number | null {
  const state: ProtoReadState = { bytes, offset: 0 };
  let seconds: number | null = null;
  let nanos = 0;
  while (state.offset < bytes.length) {
    const f = nextProtoField(state);
    if (f === null) return null;
    if (f.number === 1 && f.wire === 0) {
      const s = Number(f.value);
      if (s <= 0 || s > 253_402_300_799) return null;
      seconds = s;
    } else if (f.number === 2 && f.wire === 0) {
      const n = Number(f.value);
      if (n < 0 || n > 999_999_999) return null;
      nanos = n;
    }
  }
  return seconds === null ? null : seconds * 1000 + Math.floor(nanos / 1_000_000);
}

function parseProtoUsage(bytes: Uint8Array, usage: ProtoUsageCounts): boolean {
  const state: ProtoReadState = { bytes, offset: 0 };
  while (state.offset < bytes.length) {
    const f = nextProtoField(state);
    if (f === null) return false;
    // Field 1 is the model enum ID (not tokens); fields 2/5/9/10 are separate token counters.
    if (f.wire !== 0) continue;
    const count = Math.max(0, Number(f.value));
    if (f.number === 2) usage.newInput = count;
    else if (f.number === 5) usage.cacheRead = count;
    else if (f.number === 9) usage.reasoning = count;
    else if (f.number === 10) usage.output = count;
  }
  return true;
}

function parseProtoGenerationMs(bytes: Uint8Array): number | null {
  const state: ProtoReadState = { bytes, offset: 0 };
  let tsMs: number | null = null;
  while (state.offset < bytes.length) {
    const f = nextProtoField(state);
    if (f === null) return null;
    if (f.number === 4 && f.data !== null) {
      tsMs = parseProtoTimestampMs(f.data);
    }
  }
  return tsMs;
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Decode an Antigravity SQLite `gen_metadata.data` protobuf record into token counts.
 * Layout verified against CodexBar's AntigravityProtoReader.swift:
 * root.1 (chat) -> chat.4 (usage: 2=newInput, 5=cacheRead, 9=reasoning, 10=output),
 *                  chat.9 (generation -> 4=Timestamp{1=sec,2=nanos}),
 *                  chat.19 (model string).
 */
export function decodeAgyGenMetadataProto(rootBytes: Uint8Array): ProtoDecodedTurn | null {
  const root: ProtoReadState = { bytes: rootBytes, offset: 0 };
  const usage: ProtoUsageCounts = { newInput: 0, cacheRead: 0, output: 0, reasoning: 0 };
  let foundUsage = false;
  let timestampMs: number | null = null;
  let model: string | undefined;

  while (root.offset < rootBytes.length) {
    const rf = nextProtoField(root);
    if (rf === null) return null;
    if (rf.number !== 1 || rf.data === null) continue;

    const chat: ProtoReadState = { bytes: rf.data, offset: 0 };
    while (chat.offset < rf.data.length) {
      const cf = nextProtoField(chat);
      if (cf === null) return null;
      if (cf.number === 4 && cf.data !== null) {
        if (!parseProtoUsage(cf.data, usage)) return null;
        foundUsage = true;
      } else if (cf.number === 9 && cf.data !== null) {
        const parsed = parseProtoGenerationMs(cf.data);
        if (parsed !== null) timestampMs = parsed;
      } else if (cf.number === 19 && cf.data !== null) {
        const text = utf8Decoder.decode(cf.data).trim();
        if (text.length > 0) model = text;
      }
    }
  }

  if (!foundUsage || timestampMs === null) return null;
  if (usage.newInput + usage.cacheRead + usage.output + usage.reasoning <= 0) return null;
  return { timestampMs, model, usage };
}

interface SqliteDbScanResult {
  readonly maxRowId: number;
  readonly maxTsMs: number;
  readonly bytesRead: number;
}

async function scanAgySqliteDatabase(
  dbPath: string,
  defaultModel: string,
  prevRowId: number,
  minTimestampMs: number,
  turns: Array<TokenTurnEvent>,
): Promise<SqliteDbScanResult> {
  assertPathNotCredential(dbPath);
  const start = turns.length;
  let db: DatabaseSync | null = null;
  try {
    // Older Node 22 releases can still scan transcripts without node:sqlite.
    const { DatabaseSync } = await import("node:sqlite");
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tableRow = db
      .prepare(
        "SELECT name FROM main.sqlite_master WHERE type = 'table' AND lower(name) = 'gen_metadata' LIMIT 1",
      )
      .get();
    if (Option.isNone(Schema.decodeUnknownOption(SqliteTableCheckRow)(tableRow))) {
      return { maxRowId: prevRowId, maxTsMs: 0, bytesRead: 0 };
    }

    // Alias rowid explicitly: SQLite returns the PK column name (e.g. "id") for unaliased rowid
    // whenever the table declares an INTEGER PRIMARY KEY alias.
    const rawRows = db
      .prepare("SELECT rowid AS row_id, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid ASC")
      .iterate(prevRowId);

    let maxRowId = prevRowId;
    let maxTsMs = 0;
    let bytesRead = 0;

    for (const raw of rawRows) {
      const decoded = Schema.decodeUnknownOption(SqliteGenMetadataRow)(raw);
      if (Option.isNone(decoded)) continue;
      const row = decoded.value;
      if (row.row_id > maxRowId) maxRowId = row.row_id;
      bytesRead += row.data.byteLength;

      const parsed = decodeAgyGenMetadataProto(row.data);
      if (parsed === null || parsed.timestampMs <= minTimestampMs) continue;

      maxTsMs = Math.max(maxTsMs, parsed.timestampMs);
      // In Antigravity gen_metadata protobufs, output (field 10) and reasoning (field 9) are separate counters.
      turns.push({
        provider: "antigravity",
        timestamp_ms: parsed.timestampMs,
        timestamp_iso: formatUtcIso(new Date(parsed.timestampMs)),
        model: normalizeModelId(parsed.model, defaultModel),
        reasoning_effort: "unknown",
        cli_version: "unknown",
        input_tokens: parsed.usage.newInput,
        cached_tokens: parsed.usage.cacheRead,
        cache_write_tokens: 0,
        output_tokens: parsed.usage.output,
        reasoning_tokens: parsed.usage.reasoning,
        turns: 1,
      });
    }
    return { maxRowId, maxTsMs, bytesRead };
  } catch {
    // A streaming read can fail after yielding rows. Keep turns and the cursor in sync.
    turns.length = start;
    return { maxRowId: prevRowId, maxTsMs: 0, bytesRead: 0 };
  } finally {
    db?.close();
  }
}

export interface AntigravityScanOptions {
  readonly brainDir: string;
  readonly brainDirs?: ReadonlyArray<string> | undefined;
  readonly dbDirs?: ReadonlyArray<string> | undefined;
  readonly settingsFilePath: string;
  readonly quotaFilePath: string;
  readonly cursors: Map<string, FileCursor>;
  readonly ignoreCursors?: boolean;
}

function parseAgyTranscriptChunk(
  text: string,
  defaultModel: string,
  minTimestampMs: number,
  turns: Array<TokenTurnEvent>,
): number {
  let maxTsMs = minTimestampMs;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0 || (!line.includes("PLANNER_RESPONSE") && !line.includes("MODEL"))) {
      continue;
    }
    const decoded = Schema.decodeUnknownOption(AgyTranscriptJson)(line);
    if (Option.isNone(decoded)) continue;

    const step = decoded.value;
    if ((step.type !== "PLANNER_RESPONSE" && step.source !== "MODEL") || step.created_at === undefined) {
      continue;
    }
    const tsMs = Date.parse(step.created_at);
    if (Number.isNaN(tsMs) || tsMs <= minTimestampMs) continue;
    if (tsMs > maxTsMs) maxTsMs = tsMs;

    const inputTokens = Math.max(0, Math.round(step.input_tokens ?? 0));
    const cachedTokens = Math.max(0, Math.round(step.cache_read_tokens ?? 0));
    const rawOutput = Math.max(0, Math.round(step.output_tokens ?? 0));
    const reasoningTokens = Math.max(0, Math.round(step.thinking_tokens ?? 0));
    const nonReasoningOutput = Math.max(0, rawOutput - reasoningTokens);
    if (inputTokens + cachedTokens + nonReasoningOutput + reasoningTokens <= 0) continue;

    turns.push({
      provider: "antigravity",
      timestamp_ms: tsMs,
      timestamp_iso: formatUtcIso(new Date(tsMs)),
      model: normalizeModelId(step.model, defaultModel),
      reasoning_effort: "unknown",
      cli_version: "unknown",
      input_tokens: inputTokens,
      cached_tokens: cachedTokens,
      cache_write_tokens: 0,
      output_tokens: nonReasoningOutput,
      reasoning_tokens: reasoningTokens,
      turns: 1,
    });
  }
  return maxTsMs;
}

/**
 * Scan Antigravity CLI local usage incrementally across:
 * 1. Current SQLite conversation databases (`~/.gemini/antigravity-cli/conversations/*.db`,
 *    `antigravity/conversations/*.db`, `antigravity-acp/conversations/*.db`) via `gen_metadata` protobuf rows.
 * 2. Legacy `brain/<conversation>/{transcript_full,transcript}.jsonl` files, preserving per-directory
 *    timestamp continuity if a conversation switches from `transcript.jsonl` to `transcript_full.jsonl`.
 */
export async function scanAntigravityLogs(
  options: AntigravityScanOptions,
): Promise<ProviderScanResult> {
  const brainRoots = options.brainDirs ?? [options.brainDir];
  const dbRoots = options.dbDirs ?? [];

  const [transcriptLists, dbLists, defaultModel, quotas] = await Promise.all([
    Promise.all(
      brainRoots.map((dir) =>
        walkMatchingFiles(
          dir,
          (_full, name) => name === "transcript_full.jsonl" || name === "transcript.jsonl",
        ),
      ),
    ),
    Promise.all(dbRoots.map((dir) => walkMatchingFiles(dir, (_full, name) => name.endsWith(".db")))),
    readDefaultAgyModel(options.settingsFilePath),
    readStoredQuotaFile("antigravity", options.quotaFilePath),
  ]);

  const turns: Array<TokenTurnEvent> = [];
  const ignore = options.ignoreCursors === true;

  const sqliteSummary = await scanAgySqliteFiles(
    [...new Set(dbLists.flat())].sort(),
    defaultModel,
    options.cursors,
    ignore,
    turns,
  );
  const brainSummary = await scanAgyBrainFiles(
    // Prefer populated databases only within the same installation and conversation.
    transcriptLists.flat().filter((file) => !sqliteSummary.brainDirs.has(path.resolve(path.dirname(file), "../.."))),
    defaultModel,
    options.cursors,
    ignore,
    turns,
  );

  return {
    provider: "antigravity",
    turns,
    quotas,
    filesScanned: sqliteSummary.filesScanned + brainSummary.filesScanned,
    bytesRead: sqliteSummary.bytesRead + brainSummary.bytesRead,
  };
}

interface SourceScanSummary {
  readonly filesScanned: number;
  readonly bytesRead: number;
}

// Only another source advancing the conversation warrants a timestamp cutoff.
// Continuing reads rely on byte offsets or row IDs so same-time turns survive.
function sourceSwitchFloor(file: FileCursor | undefined, directory: FileCursor | undefined): number {
  const latest = directory?.last_event_ts_ms ?? 0;
  return latest > (file?.last_event_ts_ms ?? 0) ? latest : 0;
}

async function scanAgySqliteFiles(
  dbFiles: ReadonlyArray<string>,
  defaultModel: string,
  cursors: Map<string, FileCursor>,
  ignore: boolean,
  turns: Array<TokenTurnEvent>,
): Promise<SourceScanSummary & { brainDirs: Set<string> }> {
  const brainDirs = new Set<string>();
  let bytesRead = 0;
  for (const dbPath of dbFiles) {
    const prev = ignore ? undefined : cursors.get(dbPath);
    const brain = path.resolve(path.dirname(dbPath), "..", "brain", path.basename(dbPath, ".db"));
    const key = "agy-dir:" + path.join(brain, ".system_generated", "logs");
    const floor = sourceSwitchFloor(prev, ignore ? undefined : cursors.get(key));
    const res = await scanAgySqliteDatabase(dbPath, defaultModel, prev?.offset ?? 0, floor, turns);
    if (res.maxRowId > 0) brainDirs.add(brain);
    bytesRead += res.bytesRead;
    if (!ignore && res.maxRowId > (prev?.offset ?? 0)) {
      const latest = Math.max(floor, prev?.last_event_ts_ms ?? 0, res.maxTsMs);
      cursors.set(key, { path: key, offset: 0, inode_size: 0, last_event_ts_ms: latest });
      cursors.set(dbPath, {
        last_event_ts_ms: latest,
        path: dbPath,
        offset: res.maxRowId,
        inode_size: res.maxRowId,
      });
    }
  }
  return { filesScanned: dbFiles.length, bytesRead, brainDirs };
}

async function scanAgyBrainFiles(
  allTranscripts: ReadonlyArray<string>,
  defaultModel: string,
  cursors: Map<string, FileCursor>,
  ignore: boolean,
  turns: Array<TokenTurnEvent>,
): Promise<SourceScanSummary> {
  const byDir = new Map<string, string>();
  for (const filePath of allTranscripts) {
    const dir = path.dirname(filePath);
    const existing = byDir.get(dir);
    if (existing === undefined || filePath.endsWith("transcript_full.jsonl")) {
      byDir.set(dir, filePath);
    }
  }
  const files = [...byDir.values()].sort();
  let totalBytes = 0;

  for (const filePath of files) {
    const dirCursorKey = `agy-dir:${path.dirname(filePath)}`;
    const prevFile = ignore ? undefined : cursors.get(filePath);
    const prevDir = ignore ? undefined : cursors.get(dirCursorKey);
    const { text, bytesRead, nextOffset, fileSize } = await readAppendedBytes(
      filePath,
      prevFile?.offset ?? 0,
    );
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;

    // When switching from transcript.jsonl to a newly created transcript_full.jsonl in the
    // same folder, prevDir.last_event_ts_ms prevents replaying already-ingested turns.
    const floorTsMs = sourceSwitchFloor(prevFile, prevDir);
    const maxTsMs = parseAgyTranscriptChunk(text, defaultModel, floorTsMs, turns);

    if (!ignore) {
      cursors.set(filePath, {
        path: filePath,
        offset: nextOffset,
        inode_size: fileSize,
        last_event_ts_ms: Math.max(prevFile?.last_event_ts_ms ?? 0, maxTsMs),
      });
      cursors.set(dirCursorKey, {
        path: dirCursorKey,
        offset: 0,
        inode_size: 0,
        last_event_ts_ms: Math.max(prevDir?.last_event_ts_ms ?? 0, maxTsMs),
      });
    }
  }
  return { filesScanned: files.length, bytesRead: totalBytes };
}
