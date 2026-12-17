import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Schema } from "effect";
import { formatUtcIso, isPlanTierForProvider, MAX_BURST_SPAN_MS, TelemetryPayload } from "@quotanerf/shared";
import { buildSettledBurstsWithCarryover } from "./burst-builder.ts";
import type { CliConfig, PendingUploadEntry, ProxyCursor, StoredQuotaAnchor, StoredTurnEvent } from "./config.ts";
import { classifyWindowMinutes, mapCodexPlanType } from "./parsers/codex.ts";
import { normalizeModelId, normalizeReasoningEffort } from "./parsers/types.ts";
import { assertPathNotCredential } from "./paths.ts";

const optionalString = Schema.optionalKey(Schema.String);
const Account = Schema.Struct({
  auth_index: optionalString, type: optionalString, provider: optionalString,
  disabled: Schema.optionalKey(Schema.Boolean),
  id_token: Schema.optionalKey(Schema.Struct({ plan_type: optionalString })),
  model_quotas: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct({
    observed_at: optionalString, signals: Schema.Record(Schema.String, Schema.String),
  }))),
});
type Account = typeof Account.Type;
const AuthFiles = Schema.Struct({ files: Schema.Array(Account) });
const optionalCount = Schema.optionalKey(Schema.Int);
const Usage = Schema.Struct({
  auth_index: Schema.String, timestamp: Schema.String, model: Schema.String,
  failed: Schema.optionalKey(Schema.Boolean), reasoning_effort: optionalString,
  tokens: Schema.Struct({
    input_tokens: Schema.Int, output_tokens: Schema.Int, cached_tokens: optionalCount,
    cache_read_tokens: optionalCount, cache_creation_tokens: optionalCount, reasoning_tokens: optionalCount,
  }),
  token_breakdown: Schema.optionalKey(Schema.Struct({
    schema_version: Schema.Int, unclassified_tokens: Schema.Int,
    input: Schema.Struct({ uncached_tokens: Schema.Int, cache_read_tokens: Schema.Int, cache_write_tokens: Schema.Int }),
    output: Schema.Struct({ non_reasoning_tokens: Schema.Int, reasoning_tokens: Schema.Int }),
  })),
});
type Usage = typeof Usage.Type;

export function proxyUrl(raw: string, retention: number) {
  const url = new URL(raw);
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash ||
      !Number.isInteger(retention) || retention < 900 || retention > 3600) throw new Error("Invalid proxy settings");
  return url.href.replace(/\/+$/, "");
}

function readWindow(h: Map<string, string>, slot: string, codex: boolean, ms: number): {
  window: "5h" | "7d"; percent: number; reset: number;
} | undefined {
  const prefix = codex ? "x-codex-" + slot : "anthropic-ratelimit-unified-" + slot;
  const window = codex ? classifyWindowMinutes(Number(h.get(prefix + "-window-minutes"))) : slot;
  if (window !== "5h" && window !== "7d") return;
  const raw = h.get(prefix + (codex ? "-used-percent" : "-utilization"));
  const percent = Number(raw) * (codex ? 1 : 100);
  const reset = Number(h.get(prefix + (codex ? "-reset-at" : "-reset"))) * 1000;
  if (!raw?.trim() || !(percent >= 0 && percent <= 100 && reset > ms && reset < 1e13)) return;
  return { window, percent, reset };
}

function snapshots(account: Account, config: CliConfig) {
  const latest = new Map<string, StoredQuotaAnchor>();
  const provider = account.type || account.provider;
  if (provider !== "codex" && provider !== "claude") return latest;
  for (const quota of Object.values(account.model_quotas ?? {})) {
    const ms = Date.parse(quota.observed_at ?? "");
    if (!Number.isFinite(ms)) continue;
    const h = new Map(Object.entries(quota.signals).map(([k, v]) => [k.toLowerCase(), v]));
    const tier = provider === "codex"
      ? mapCodexPlanType(h.get("x-codex-plan-type") || account.id_token?.plan_type)
      : config.plan_tiers.claude;
    if (!tier || !isPlanTierForProvider(provider, tier)) continue;
    for (const slot of provider === "codex" ? ["primary", "secondary"] : ["5h", "7d"]) {
      const reading = readWindow(h, slot, provider === "codex", ms);
      if (!reading) continue;
      const { window, percent, reset } = reading;
      if ((latest.get(window)?.timestamp_ms ?? 0) >= ms) continue;
      latest.set(window, {
        provider, window_type: window, used_percent: percent, detected_plan_tier: tier,
        timestamp_ms: ms, timestamp_iso: formatUtcIso(new Date(ms)), resets_at_iso: formatUtcIso(new Date(reset)),
      });
    }
  }
  return latest;
}

function turn(row: Usage, provider: StoredTurnEvent["provider"]): StoredTurnEvent | undefined {
  const ms = Date.parse(row.timestamp);
  const t = row.tokens;
  const b = row.token_breakdown;
  const canonical = b?.schema_version === 2;
  if (!Number.isFinite(ms) || !t || (canonical && b.unclassified_tokens > 0)) return;
  const cached = canonical ? b.input.cache_read_tokens : t.cache_read_tokens ?? t.cached_tokens ?? 0;
  const write = canonical ? b.input.cache_write_tokens : t.cache_creation_tokens ?? 0;
  const reasoning = canonical ? b.output.reasoning_tokens : t.reasoning_tokens ?? 0;
  const input = canonical ? b.input.uncached_tokens : t.input_tokens - (provider === "codex" ? cached + write : 0);
  const output = canonical ? b.output.non_reasoning_tokens : t.output_tokens - reasoning;
  if (![input, cached, write, output, reasoning].every(n => Number.isSafeInteger(n) && n >= 0) ||
      input + cached + write + output + reasoning === 0) return;
  return {
    provider, timestamp_ms: ms, timestamp_iso: formatUtcIso(new Date(ms)), turns: 1,
    model: normalizeModelId(row.model), reasoning_effort: normalizeReasoningEffort(row.reasoning_effort),
    cli_version: "unknown", input_tokens: input, cached_tokens: cached, cache_write_tokens: write,
    output_tokens: output, reasoning_tokens: reasoning,
  };
}

function groupUsage(rows: readonly Usage[]) {
  const usage = new Map<string, Usage[]>();
  for (const row of rows) {
    if (row.failed) continue;
    const group = usage.get(row.auth_index) ?? [];
    group.push(row);
    usage.set(row.auth_index, group);
  }
  return usage;
}

// The queue pops on read. Retain only sanitized turns newer than each window's observation.
export function settleProxy(config: CliConfig, previous: ProxyCursor | undefined, files: readonly Account[], rows: readonly Usage[], now: number): ProxyCursor {
  const next: Record<string, StoredQuotaAnchor> = {};
  const trailing: Record<string, StoredTurnEvent[]> = {};
  const preview: PendingUploadEntry[] = [];
  const cursor = previous && now >= previous.checked_ms && now - previous.checked_ms <= (config.proxy?.retention_seconds ?? 0) * 1000
    ? previous : undefined;
  const usage = groupUsage(rows);
  for (const file of files) {
    if (file.disabled || !file.auth_index) continue;
    for (const q of snapshots(file, config).values()) {
      const id = createHash("sha256").update([q.provider, file.auth_index, q.window_type].join(":")).digest("hex");
      const old = cursor?.snapshots[id];
      const fresh = (usage.get(file.auth_index) ?? []).map(row => turn(row, q.provider));
      if (fresh.some(t => !t)) continue;
      const turns = [...(cursor?.trailing[id] ?? []), ...fresh.filter(t => t !== undefined)];
      next[id] = q;
      trailing[id] = turns.filter(t => t.timestamp_ms > q.timestamp_ms && t.timestamp_ms >= now - MAX_BURST_SPAN_MS);
      if (!old || old.timestamp_ms >= q.timestamp_ms || !turns.some(t => t.timestamp_ms > old.timestamp_ms && t.timestamp_ms <= q.timestamp_ms)) continue;
      const { bursts } = buildSettledBurstsWithCarryover({
        provider: q.provider, machineId: config.machine_id, turns, quotas: [old, q],
      });
      for (const { key, payload } of bursts) {
        if (Schema.is(TelemetryPayload)(payload)) preview.push({ key: "proxy:" + id + ":" + key, payload });
      }
    }
  }
  return { checked_ms: now, snapshots: next, trailing, preview };
}

export async function pollProxy(config: CliConfig, previous: ProxyCursor | undefined, dry: boolean, beforePop: () => Promise<void>) {
  const proxy = config.proxy;
  if (!proxy) return;
  try {
    const url = proxyUrl(proxy.url, proxy.retention_seconds);
    assertPathNotCredential(proxy.key_file);
    const key = (await readFile(proxy.key_file, "utf8")).trim();
    if (!key || /[\r\n]/.test(key)) throw new Error();
    async function get(endpoint: string) {
      const response = await fetch(url + endpoint, {
        headers: { Authorization: "Bearer " + key }, redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error();
      const body = await response.text();
      if (body.includes(key)) throw new Error();
      return JSON.parse(body);
    }
    const { files } = Schema.decodeUnknownSync(AuthFiles)(await get("/auth-files"));
    if (dry) return { accounts: files.length, cursor: previous };
    await beforePop();
    const now = Date.now();
    const rows = Schema.decodeUnknownSync(Schema.Array(Usage))(await get("/usage-queue?count=10000"));
    if (rows.length >= 10000) throw new Error();
    return { accounts: files.length, cursor: settleProxy(config, previous, files, rows, now) };
  } catch {
    throw new Error("CLIProxyAPI collection failed. Check management access and queue settings.");
  }
}
