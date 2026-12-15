import path from "node:path";
import { Option, Schema } from "effect";
import { formatUtcIso, type PlanTier, type WindowType } from "@quotanerf/shared";
import type { FileCursor } from "../config.ts";
import {
  normalizeCliVersion,
  normalizeModelId,
  normalizeReasoningEffort,
  readAppendedBytes,
  unixSecondsToIsoUtc,
  walkMatchingFiles,
  type ProviderScanResult,
  type QuotaSnapshotEvent,
  type TokenTurnEvent,
} from "./types.ts";

const CodexTokenUsage = Schema.Struct({
  input_tokens: Schema.optionalKey(Schema.Finite),
  cached_input_tokens: Schema.optionalKey(Schema.Finite),
  cache_read_input_tokens: Schema.optionalKey(Schema.Finite),
  output_tokens: Schema.optionalKey(Schema.Finite),
  reasoning_output_tokens: Schema.optionalKey(Schema.Finite),
  total_tokens: Schema.optionalKey(Schema.Finite),
});

const CodexRateWindow = Schema.Struct({
  used_percent: Schema.Finite,
  window_minutes: Schema.Finite,
  resets_at: Schema.Finite,
});

const CodexRateLimits = Schema.Struct({
  primary: Schema.optionalKey(Schema.NullOr(CodexRateWindow)),
  secondary: Schema.optionalKey(Schema.NullOr(CodexRateWindow)),
  plan_type: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const CodexTokenInfo = Schema.Struct({
  model: Schema.optionalKey(Schema.String),
  model_name: Schema.optionalKey(Schema.String),
  last_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
  total_token_usage: Schema.optionalKey(Schema.NullOr(CodexTokenUsage)),
});

const CodexPayload = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  cli_version: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  model_name: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.String),
  collaboration_mode: Schema.optionalKey(
    Schema.Struct({
      settings: Schema.optionalKey(
        Schema.Struct({
          model: Schema.optionalKey(Schema.NullOr(Schema.String)),
          reasoning_effort: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
  info: Schema.optionalKey(Schema.NullOr(CodexTokenInfo)),
  rate_limits: Schema.optionalKey(Schema.NullOr(CodexRateLimits)),
});

const CodexLine = Schema.Struct({
  timestamp: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  payload: Schema.optionalKey(CodexPayload),
});

const CodexLineJson = Schema.fromJsonString(CodexLine);

function classifyWindowMinutes(windowMinutes: number): WindowType | null {
  if (windowMinutes >= 180 && windowMinutes <= 420) return "5h";
  if (windowMinutes >= 7_200 && windowMinutes <= 14_400) return "7d";
  return null;
}

function mapCodexPlanType(planType: string | null | undefined): PlanTier | undefined {
  if (planType === null || planType === undefined) return undefined;
  const lower = planType.trim().toLowerCase();
  if (lower === "plus") return "plus_20";
  if (lower === "pro") return "pro_200";
  if (lower === "team" || lower === "business" || lower === "enterprise") return "team";
  return undefined;
}

interface MutableCodexFileState {
  cliVersion: string;
  model: string;
  effort: string;
  leafSessionId: string | undefined;
  inInheritedPrefix: boolean;
  lastTotalInput: number;
  lastTotalCached: number;
  lastTotalOutput: number;
  lastTotalReasoning: number;
}

interface RawTokenCounts {
  readonly input: number;
  readonly cached: number;
  readonly output: number;
  readonly reasoning: number;
}

function readTokenCounts(usage: typeof CodexTokenUsage.Type): RawTokenCounts {
  const cached = Math.max(usage.cached_input_tokens ?? 0, usage.cache_read_input_tokens ?? 0);
  return {
    input: Math.max(0, Math.round(usage.input_tokens ?? 0)),
    cached: Math.max(0, Math.round(cached)),
    output: Math.max(0, Math.round(usage.output_tokens ?? 0)),
    reasoning: Math.max(0, Math.round(usage.reasoning_output_tokens ?? 0)),
  };
}

function isUnchangedCumulativeTotal(total: RawTokenCounts, fileState: MutableCodexFileState): boolean {
  const hasPrior = fileState.lastTotalInput > 0 || fileState.lastTotalOutput > 0;
  return (
    hasPrior &&
    total.input === fileState.lastTotalInput &&
    total.cached === fileState.lastTotalCached &&
    total.output === fileState.lastTotalOutput &&
    total.reasoning === fileState.lastTotalReasoning
  );
}

function advanceCumulativeWatermarks(total: RawTokenCounts, fileState: MutableCodexFileState): void {
  fileState.lastTotalInput = Math.max(fileState.lastTotalInput, total.input);
  fileState.lastTotalCached = Math.max(fileState.lastTotalCached, total.cached);
  fileState.lastTotalOutput = Math.max(fileState.lastTotalOutput, total.output);
  fileState.lastTotalReasoning = Math.max(fileState.lastTotalReasoning, total.reasoning);
}

function resolveRawDelta(
  info: typeof CodexTokenInfo.Type,
  fileState: MutableCodexFileState,
): RawTokenCounts | null {
  const totalCounts =
    info.total_token_usage !== null && info.total_token_usage !== undefined
      ? readTokenCounts(info.total_token_usage)
      : null;

  // Embedded ancestor prefix in subagent/forked rollouts only seeds cumulative watermarks
  // so already-counted parent tokens are never double-counted.
  if (fileState.inInheritedPrefix) {
    if (totalCounts !== null) advanceCumulativeWatermarks(totalCounts, fileState);
    return null;
  }

  let delta: RawTokenCounts | null = null;
  if (info.last_token_usage !== null && info.last_token_usage !== undefined) {
    if (totalCounts !== null && isUnchangedCumulativeTotal(totalCounts, fileState)) {
      return null;
    }
    delta = readTokenCounts(info.last_token_usage);
  } else if (totalCounts !== null) {
    delta = {
      input: Math.max(0, totalCounts.input - fileState.lastTotalInput),
      cached: Math.max(0, totalCounts.cached - fileState.lastTotalCached),
      output: Math.max(0, totalCounts.output - fileState.lastTotalOutput),
      reasoning: Math.max(0, totalCounts.reasoning - fileState.lastTotalReasoning),
    };
  }

  // Always update cumulative watermarks when total_token_usage is present so a
  // subsequent total-only line never recounts tokens already emitted via last_token_usage.
  if (totalCounts !== null) {
    advanceCumulativeWatermarks(totalCounts, fileState);
  }
  return delta;
}

function extractTurnFromInfo(
  info: typeof CodexTokenInfo.Type,
  payload: typeof CodexPayload.Type,
  fileState: MutableCodexFileState,
  timestampIso: string,
  timestampMs: number,
): TokenTurnEvent | null {
  const delta = resolveRawDelta(info, fileState);
  if (delta === null) return null;

  // Codex reports input_tokens inclusive of cached_input_tokens and output_tokens
  // inclusive of reasoning_output_tokens; convert to mutually exclusive counts.
  const uncachedInput = Math.max(0, delta.input - delta.cached);
  const clampedReasoning = Math.min(delta.reasoning, delta.output);
  const nonReasoningOutput = Math.max(0, delta.output - clampedReasoning);
  const cached = delta.cached;
  if (uncachedInput + cached + nonReasoningOutput + clampedReasoning <= 0) {
    return null;
  }

  const resolvedModel =
    info.model ?? info.model_name ?? payload.model ?? payload.model_name ?? fileState.model;
  return {
    provider: "codex",
    timestamp_ms: timestampMs,
    timestamp_iso: timestampIso,
    model: normalizeModelId(resolvedModel, "gpt-5.3-codex"),
    reasoning_effort: normalizeReasoningEffort(fileState.effort),
    cli_version: normalizeCliVersion(fileState.cliVersion),
    input_tokens: uncachedInput,
    cached_tokens: cached,
    cache_write_tokens: 0,
    output_tokens: nonReasoningOutput,
    reasoning_tokens: clampedReasoning,
    turns: 1,
  };
}

function appendRateSnapshots(
  rateLimits: typeof CodexRateLimits.Type,
  fileState: MutableCodexFileState,
  timestampIso: string,
  timestampMs: number,
  quotas: Array<QuotaSnapshotEvent>,
): PlanTier | undefined {
  const tier = mapCodexPlanType(rateLimits.plan_type);
  const windows = [rateLimits.primary, rateLimits.secondary];
  for (const win of windows) {
    if (win === null || win === undefined) continue;
    const windowType = classifyWindowMinutes(win.window_minutes);
    if (windowType === null || win.resets_at <= 0) continue;
    quotas.push({
      provider: "codex",
      timestamp_ms: timestampMs,
      timestamp_iso: timestampIso,
      window_type: windowType,
      used_percent: Math.min(100, Math.max(0, Number(win.used_percent.toFixed(4)))),
      resets_at_iso: unixSecondsToIsoUtc(win.resets_at),
      detected_plan_tier: tier,
      model: normalizeModelId(fileState.model, "gpt-5.3-codex"),
      cli_version: normalizeCliVersion(fileState.cliVersion),
    });
  }
  return tier;
}

export interface CodexScanOptions {
  readonly sessionsDir: string;
  readonly sessionsDirs?: ReadonlyArray<string> | undefined;
  readonly cursors: Map<string, FileCursor>;
  readonly ignoreCursors?: boolean;
}

function applyCodexSessionMeta(
  payload: typeof CodexPayload.Type,
  fileState: MutableCodexFileState,
): void {
  if (fileState.cliVersion === "unknown" && payload.cli_version !== undefined) {
    fileState.cliVersion = payload.cli_version;
  }
  if (payload.id === undefined || payload.id.trim().length === 0) return;
  const sessionId = payload.id.trim();
  if (fileState.leafSessionId === undefined) {
    fileState.leafSessionId = sessionId;
    fileState.inInheritedPrefix = false;
  } else if (sessionId !== fileState.leafSessionId) {
    // Embedded ancestor session_meta proves a copied prefix (subagent / forked rollout).
    fileState.inInheritedPrefix = true;
  } else {
    fileState.inInheritedPrefix = false;
  }
}

function applyCodexTurnContext(
  payload: typeof CodexPayload.Type,
  fileState: MutableCodexFileState,
): void {
  // First turn_context after an embedded ancestor block starts the child's owned suffix.
  fileState.inInheritedPrefix = false;
  const settings = payload.collaboration_mode?.settings;
  const nextModel = payload.model ?? payload.model_name ?? settings?.model ?? undefined;
  if (nextModel !== undefined) fileState.model = nextModel;
  const nextEffort = payload.effort ?? settings?.reasoning_effort ?? undefined;
  if (nextEffort !== undefined) fileState.effort = nextEffort;
}

function processCodexLine(
  line: string,
  fileState: MutableCodexFileState,
  turns: Array<TokenTurnEvent>,
  quotas: Array<QuotaSnapshotEvent>,
): PlanTier | undefined {
  // Fast substring pre-filter skips large prompt/tool-result JSONL lines before parsing.
  if (
    !line.includes("token_count") &&
    !line.includes("turn_context") &&
    !line.includes("session_meta")
  ) {
    return undefined;
  }

  const decoded = Schema.decodeUnknownOption(CodexLineJson)(line);
  if (Option.isNone(decoded)) return undefined;

  const record = decoded.value;
  const payload = record.payload;
  if (payload === undefined) return undefined;

  if (record.type === "session_meta") {
    applyCodexSessionMeta(payload, fileState);
    return undefined;
  }

  if (record.type === "turn_context") {
    applyCodexTurnContext(payload, fileState);
    return undefined;
  }

  if (record.type !== "event_msg" || payload.type !== "token_count" || record.timestamp === undefined) {
    return undefined;
  }

  const tsMs = Date.parse(record.timestamp);
  if (Number.isNaN(tsMs)) return undefined;
  const tsIso = formatUtcIso(new Date(tsMs));

  if (payload.info !== null && payload.info !== undefined) {
    const turn = extractTurnFromInfo(payload.info, payload, fileState, tsIso, tsMs);
    if (turn !== null) turns.push(turn);
  }
  if (!fileState.inInheritedPrefix && payload.rate_limits !== null && payload.rate_limits !== undefined) {
    return appendRateSnapshots(payload.rate_limits, fileState, tsIso, tsMs, quotas);
  }
  return undefined;
}

function initialCodexFileState(prev: FileCursor | undefined): MutableCodexFileState {
  return {
    cliVersion: prev?.cli_version ?? "unknown",
    model: prev?.model ?? "gpt-5.3-codex",
    effort: prev?.reasoning_effort ?? "unknown",
    leafSessionId: prev?.session_id,
    inInheritedPrefix: prev?.in_inherited_prefix === true,
    lastTotalInput: prev?.last_total_input ?? 0,
    lastTotalCached: prev?.last_total_cached ?? 0,
    lastTotalOutput: prev?.last_total_output ?? 0,
    lastTotalReasoning: prev?.last_total_reasoning ?? 0,
  };
}

function toCodexCursor(
  filePath: string,
  nextOffset: number,
  fileSize: number,
  fileState: MutableCodexFileState,
): FileCursor {
  let cursor: FileCursor = {
    path: filePath,
    offset: nextOffset,
    inode_size: fileSize,
    cli_version: fileState.cliVersion,
    model: fileState.model,
    reasoning_effort: fileState.effort,
    last_total_input: fileState.lastTotalInput,
    last_total_cached: fileState.lastTotalCached,
    last_total_output: fileState.lastTotalOutput,
    last_total_reasoning: fileState.lastTotalReasoning,
  };
  if (fileState.leafSessionId !== undefined) {
    cursor = { ...cursor, session_id: fileState.leafSessionId };
  }
  if (fileState.inInheritedPrefix) {
    cursor = { ...cursor, in_inherited_prefix: true };
  }
  return cursor;
}

export async function scanCodexLogs(options: CodexScanOptions): Promise<ProviderScanResult> {
  const roots = options.sessionsDirs ?? [options.sessionsDir];
  const fileLists = await Promise.all(
    roots.map((dir) =>
      walkMatchingFiles(dir, (_full, name) => name.startsWith("rollout-") && name.endsWith(".jsonl")),
    ),
  );
  const files = [...new Set(fileLists.flat())].sort();

  const turns: Array<TokenTurnEvent> = [];
  const quotas: Array<QuotaSnapshotEvent> = [];
  let detectedPlanTier: PlanTier | undefined;
  let totalBytes = 0;

  for (const filePath of files) {
    // Archiving keeps the rollout filename (including the session ID) but drops the date folders.
    const cursorKey = path.join(options.sessionsDir, path.basename(filePath));
    const prev = options.ignoreCursors === true ? undefined : options.cursors.get(cursorKey);
    const { text, bytesRead, nextOffset, fileSize } = await readAppendedBytes(filePath, prev?.offset ?? 0);
    if (bytesRead === 0) continue;
    totalBytes += bytesRead;
    const fileState = initialCodexFileState(prev);

    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const foundTier = processCodexLine(line, fileState, turns, quotas);
      if (foundTier !== undefined) detectedPlanTier = foundTier;
    }

    if (options.ignoreCursors !== true) {
      options.cursors.set(cursorKey, toCodexCursor(cursorKey, nextOffset, fileSize, fileState));
    }
  }

  return {
    provider: "codex",
    turns,
    quotas,
    detectedPlanTier,
    filesScanned: files.length,
    bytesRead: totalBytes,
  };
}
