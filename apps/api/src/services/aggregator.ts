import { Effect, Option, Schema } from "effect";
import {
  buildPeakOffPeakHeatmap,
  buildVerbosityTrends,
  COMMUNITY_QUORUM_CONTRIBUTORS,
  pairedChanges,
  reporterWeights,
  DashboardEstimates,
  detectNerfShift,
  estimateBurstImpliedUsd,
  estimateWindowValue,
  filterMadOutliers,
  formatUtcIso,
  HeatmapResponse,
  MAX_BURST_SPAN_MS,
  median,
  minReportDelta,
  NERF_SHIFT_THRESHOLD_PCT,
  PLAN_TIER_CATALOG,
  REFERENCE_WORKLOADS,
  TimeseriesResponse,
  WINDOW_TYPES,
  type MethodologyResponse,
  type NerfAlert,
  type PlanTier,
  type Provider,
  type ProviderTierSummary,
  type SnapshotMetadata,
  type StoredBurst,
  type TimeRange,
  type TimeseriesPoint,
  type WindowType,
} from "@quotanerf/shared";
import {
  AlertWebhook,
  BurstStore,
  CacheStore,
  SnapshotStore,
  type CacheStoreInterface,
  type HourlyAggregateRow,
  type StorageError,
} from "./storage.ts";
import { loadCatalog } from "./catalog.ts";

function summaryKey(version: string) {
  return `dashboard:v7:summary:${version}`;
}

function cacheKeyTimeseries(
  version: string,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  range: TimeRange,
): string {
  return `dashboard:v7:ts:${version}:${provider}:${planTier}:${windowType}:${range}`;
}

function cacheKeyHeatmap(
  version: string,
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
): string {
  return `dashboard:v7:heatmap:${version}:${provider}:${planTier}:${windowType}`;
}

function shiftIsoHours(baseIso: string, deltaHours: number): string {
  const ms = Date.parse(baseIso) + deltaHours * 60 * 60 * 1000;
  return formatUtcIso(new Date(ms));
}

function rangeDays(range: TimeRange): number {
  if (range === "7d") return 7;
  if (range === "30d") return 30;
  return 90;
}

function nullableEstimateFields(est: ReturnType<typeof estimateWindowValue>) {
  if (est === null) {
    return {
      q20: null,
      q25: null,
      q30: null,
      q50: null,
      ciLow: null,
      ciHigh: null,
      iqrLow: null,
      iqrHigh: null,
      contributors: 0,
      betaQ25: null,
    };
  }
  return {
    q20: est.q20Usd,
    q25: est.q25Usd,
    q30: est.q30Usd,
    q50: est.q50Usd,
    ciLow: est.ci95LowUsd,
    ciHigh: est.ci95HighUsd,
    iqrLow: est.iqrP25Usd,
    iqrHigh: est.iqrP75Usd,
    contributors: est.uniqueContributors,
    betaQ25: est.betaQ25,
  };
}

/**
 * Upper-tail implied-USD cap for a slice (median + 5 * scaled MAD).
 * Applied before hourly bucketing so delayed-quota spikes in low-volume hours
 * (< 4 bursts, where per-hour MAD is a no-op) do not stretch the chart Y-axis,
 * while genuine downward nerfs are never filtered out.
 */
export function sliceUpperBoundUsd(
  bursts: ReadonlyArray<StoredBurst>,
  provider: Provider,
): number {
  const values = bursts
    .filter((b) => b.status === "accepted")
    .map((b) => estimateBurstImpliedUsd(b, provider))
    .filter((v) => v > 0);
  if (values.length < 4) return Number.POSITIVE_INFINITY;
  const med = median(values);
  const rawMad = median(values.map((v) => Math.abs(v - med)));
  const scaledMad = Math.max(1.4826 * rawMad, med * 0.05);
  return med + 5 * scaledMad;
}

function computeHourlyRow(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  bucketUtc: string,
  bucketBursts: ReadonlyArray<StoredBurst>,
  nowIso: string,
  maxImpliedUsd = Number.POSITIVE_INFINITY,
): HourlyAggregateRow {
  const communityClean = filterMadOutliers(
    bucketBursts.filter(
      (b) => b.status === "accepted" && estimateBurstImpliedUsd(b, provider) <= maxImpliedUsd,
    ),
    provider,
  ).accepted;

  const est = nullableEstimateFields(
    estimateWindowValue(communityClean, provider, {
      bootstrapSamples: 25,
      seed: Date.parse(bucketUtc) >>> 0,
    }),
  );

  const turnBursts = communityClean.filter((b) => b.turns > 0);
  const outPerTurn = turnBursts.map((b) => b.delta_output_tokens / b.turns);
  const reasonPerTurn = turnBursts.map((b) => b.delta_reasoning_tokens / b.turns);

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    bucket_utc: bucketUtc,
    community_q20_usd: est.q20,
    community_q25_usd: est.q25,
    community_q30_usd: est.q30,
    community_q50_usd: est.q50,
    ci95_low_usd: est.ciLow,
    ci95_high_usd: est.ciHigh,
    iqr_p25_usd: est.iqrLow,
    iqr_p75_usd: est.iqrHigh,
    unique_contributors: est.contributors,
    burst_count: communityClean.length,
    median_output_per_turn: outPerTurn.length > 0 ? Math.round(median(outPerTurn)) : null,
    median_reasoning_per_turn: reasonPerTurn.length > 0 ? Math.round(median(reasonPerTurn)) : null,
    beta_q25_json: est.betaQ25 !== null ? JSON.stringify(est.betaQ25) : null,
    updated_at: nowIso,
  };
}

// Exclude coordinated copies from estimates without erasing raw audit records.
// The hourly cap already bounds an installation to one accepted report per slice.
export function eligibleReports<T extends StoredBurst>(rows: readonly T[], nowIso: string, weights = reporterWeights(rows, nowIso)): T[] {
  const copies = new Map<string, Set<string>>();
  const sessions = new Map<string, Set<string>>();
  const firstSeen = new Map<string, number>();
  const volume = new Map<string, number>();
  const now = Date.parse(nowIso);
  for (const r of rows) {
    if (r.status !== "accepted") continue;
    const id = r.contributor_hash;
    const received = Date.parse(r.received_at);
    firstSeen.set(id, Math.min(firstSeen.get(id) ?? received, received));
    if (received >= now - 3600_000) volume.set(id,(volume.get(id) ?? 0)+1);
    const fingerprint = [r.provider,r.model,r.plan_tier,r.window_type,r.start_ts,r.end_ts,
      r.delta_input_tokens,r.delta_output_tokens,r.delta_cached_tokens,r.delta_pct].join("|");
    const owners = copies.get(fingerprint) ?? new Set<string>();
    owners.add(id);
    copies.set(fingerprint,owners);
    const timing = [r.provider,r.model,r.window_type,r.start_ts,r.end_ts].join("|");
    const synchronized = sessions.get(timing) ?? new Set<string>();
    synchronized.add(id);
    sessions.set(timing,synchronized);
  }
  const excluded = new Set<string>();
  for (const ids of copies.values()) if (ids.size >= 2) for (const id of ids) excluded.add(id);
  const hits = new Map<string,number>();
  for (const ids of sessions.values()) {
    if (ids.size < 5) continue;
    for (const id of ids) hits.set(id,(hits.get(id) ?? 0)+1);
  }
  const registrations = new Map<number,number>();
  for (const time of firstSeen.values()) {
    const minute = Math.floor(time/60000);
    registrations.set(minute,(registrations.get(minute) ?? 0)+1);
  }
  return rows.filter(r => {
    const id = r.contributor_hash;
    const start = firstSeen.get(id);
    const spanMs = Date.parse(r.end_ts) - Date.parse(r.start_ts);
    if (Number.isNaN(spanMs) || spanMs > MAX_BURST_SPAN_MS) return false;
    if (r.delta_pct < minReportDelta(r.provider, r.window_type)) return false;
    if (!weights.get(id) || excluded.has(id) || start === undefined || (hits.get(id) ?? 0) >= 3) return false;
    if ((registrations.get(Math.floor(start/60000)) ?? 0) >= 25 && now-start < 7*86400_000) return false;
    return (volume.get(id) ?? 0) <= 24 || Date.parse(r.received_at) < now-3600_000;
  });
}

function buildProviderTierSummary(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  weights: ReadonlyMap<string, number>,
  bursts7d: ReadonlyArray<StoredBurst>,
  recent6h: ReadonlyArray<StoredBurst>,
  alert: NerfAlert | null,
  nowIso: string,
): ProviderTierSummary {
  const accepted7d = bursts7d.filter((b) => b.status === "accepted");
  const diagnostics7d = bursts7d.filter((b) => b.status === "web_bleed_diagnostic");
  const comm7d = filterMadOutliers(accepted7d, provider).accepted;
  const recentComm = filterMadOutliers(
    recent6h.filter((b) => b.status === "accepted"),
    provider,
  ).accepted;

  const start = shiftIsoHours(nowIso, -30);
  const end = shiftIsoHours(nowIso, -24);
  const yesterday = filterMadOutliers(accepted7d.filter(b =>
    b.bucket_utc >= start && b.bucket_utc < end
  ), provider).accepted;
  const cutoff = shiftIsoHours(nowIso, -6);
  const baseline = filterMadOutliers(accepted7d.filter(b => b.bucket_utc < cutoff), provider).accepted;
  const matched = pairedChanges(baseline, recentComm, weights);
  const daily = pairedChanges(yesterday, recentComm, weights);
  const baseRaw = estimateWindowValue(matched.baselineRows, provider, { bootstrapSamples: 80, seed: 101 });
  const curRaw =
    matched.total >= 1
      ? estimateWindowValue(matched.recentRows, provider, { bootstrapSamples: 80, seed: 103 })
      : estimateWindowValue(recentComm.length > 0 ? recentComm : comm7d, provider, { bootstrapSamples: 80, seed: 103 });

  const base = nullableEstimateFields(baseRaw);
  const cur = nullableEstimateFields(curRaw);
  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    delta_vs_yesterday_pct: daily.total >= 1 ? daily.matchedDeltaPct : null,
    latest_community_q25_usd: cur.q25,
    latest_community_q50_usd: cur.q50,
    ci95_low_usd: cur.ciLow,
    ci95_high_usd: cur.ciHigh,
    iqr_p25_usd: cur.iqrLow,
    iqr_p75_usd: cur.iqrHigh,
    baseline_7d_usd: matched.total >= 1 ? base.q25 : null,
    delta_vs_7d_pct: matched.total >= 1 ? matched.matchedDeltaPct : null,
    matched_delta_pct: matched.matchedDeltaPct,
    unique_contributors_7d: new Set(comm7d.map((b) => b.contributor_hash)).size,
    accepted_bursts_7d: accepted7d.length,
    web_bleed_diagnostics_7d: diagnostics7d.length,
    alert_severity: alert?.severity ?? "normal",
    beta_q25: cur.betaQ25,
    beta_baseline_7d: base.betaQ25,
    updated_at: nowIso,
  };
}

function groupByBucket(
  bursts: ReadonlyArray<StoredBurst>,
): Map<string, Array<StoredBurst>> {
  const map = new Map<string, Array<StoredBurst>>();
  for (const b of bursts) {
    const list = map.get(b.bucket_utc);
    if (list !== undefined) list.push(b);
    else map.set(b.bucket_utc, [b]);
  }
  return map;
}

function groupBySlice(
  bursts: ReadonlyArray<StoredBurst>,
): Map<string, Array<StoredBurst>> {
  const map = new Map<string, Array<StoredBurst>>();
  for (const b of bursts) {
    const key = `${b.provider}|${b.plan_tier}|${b.window_type}`;
    const list = map.get(key);
    if (list !== undefined) list.push(b);
    else map.set(key, [b]);
  }
  return map;
}

function toTimeseriesPoint(row: HourlyAggregateRow): TimeseriesPoint {
  return {
    bucket_utc: row.bucket_utc,
    community_q20_usd: row.community_q20_usd,
    community_q25_usd: row.community_q25_usd,
    community_q30_usd: row.community_q30_usd,
    community_q50_usd: row.community_q50_usd,
    ci95_low_usd: row.ci95_low_usd,
    ci95_high_usd: row.ci95_high_usd,
    iqr_p25_usd: row.iqr_p25_usd,
    iqr_p75_usd: row.iqr_p75_usd,
    unique_contributors: row.unique_contributors,
    burst_count: row.burst_count,
    median_output_per_turn: row.median_output_per_turn,
    median_reasoning_per_turn: row.median_reasoning_per_turn,
  };
}

function readCachedJson<T>(
  cache: CacheStoreInterface,
  key: string,
  codec: Schema.Codec<T, string, never, never>,
): Effect.Effect<T | null, StorageError> {
  return cache.get(key).pipe(
    Effect.map((raw) => {
      if (raw === null) return null;
      const decoded = Schema.decodeUnknownOption(codec)(raw);
      return Option.isSome(decoded) ? decoded.value : null;
    }),
  );
}

/**
 * Hourly Cron Trigger job:
 * 1. Fits Q20/Q25/Q30/Q50 quantile regression + contributor bootstrap CIs per hourly slice.
 * 2. Runs rolling 7d vs 6h Nerf Shift Detection (canary + >=25 contributor quorum).
 * 3. Precomputes dashboard summary, timeseries, and heatmap JSON payloads into KV.
 */
export const runHourlyAggregation = Effect.fn("Aggregator.runHourlyAggregation")(function* (
  nowIso?: string,
  loaded?: Effect.Success<ReturnType<typeof loadCatalog>>,
) {
  const store = yield* BurstStore;
  const cache = yield* CacheStore;
  const catalog = loaded ?? (yield* loadCatalog());
  const webhook = yield* AlertWebhook;

  const ts = nowIso ?? formatUtcIso();
  const since30d = shiftIsoHours(ts, -30 * 24);
  const since7d = shiftIsoHours(ts, -7 * 24);
  const since6h = shiftIsoHours(ts, -6);

  const allBursts = yield* store.queryBursts({ since_bucket_utc: since30d });
  const burstsBySlice = groupBySlice(allBursts);
  const summaries: Array<ProviderTierSummary> = [];
  const activeAlerts: Array<NerfAlert> = [];
  const cacheWrites: Array<{ readonly key: string; readonly value: string; readonly ttl: number }> = [];
  let hourlyRowsWritten = 0;
  let slicesProcessed = 0;

  for (const tierMeta of PLAN_TIER_CATALOG) {
    for (const windowType of WINDOW_TYPES) {
      const rawSlice = burstsBySlice.get(`${tierMeta.provider}|${tierMeta.tier}|${windowType}`);
      if (!rawSlice) continue;
      const weights = reporterWeights(rawSlice, ts);
      const sliceBursts = catalog.priced(eligibleReports(rawSlice, ts, weights));
      if (!sliceBursts.length) continue;
      slicesProcessed += 1;

      const upperBound = sliceUpperBoundUsd(sliceBursts, tierMeta.provider);
      const byBucket = groupByBucket(sliceBursts);
      const sortedBuckets = [...byBucket.keys()].sort();
      const rows: Array<HourlyAggregateRow> = [];

      for (const bucketUtc of sortedBuckets) {
        const bucketBursts = byBucket.get(bucketUtc) ?? [];
        const row = computeHourlyRow(
          tierMeta.provider,
          tierMeta.tier,
          windowType,
          bucketUtc,
          bucketBursts,
          ts,
          upperBound,
        );
        rows.push(row);
        hourlyRowsWritten += 1;
      }

      // Send bounded JSON batches instead of one D1 request per historical hour.
      for (let offset = 0; offset < rows.length; offset += 240) {
        yield* store.upsertHourlyAggregates(rows.slice(offset, offset + 240), catalog.version);
      }

      const bursts7d = sliceBursts.filter((b) => b.bucket_utc >= since7d);
      const baseline7dOnly = bursts7d.filter((b) => b.bucket_utc < since6h);
      const recent6h = sliceBursts.filter((b) => b.bucket_utc >= since6h);

      const alert = detectNerfShift({
        provider: tierMeta.provider,
        planTier: tierMeta.tier,
        windowType,
        weights,
        baselineBursts: baseline7dOnly,
        recentBursts: recent6h,
        nowIso: ts,
      });

      if (alert !== null) {
        let dispatchedAt: string | null = null;
        if (alert.severity === "community_quorum") {
          const sent = yield* webhook.notify(alert);
          if (sent) dispatchedAt = ts;
        }
        yield* store.upsertAlert(alert, dispatchedAt);
        activeAlerts.push(alert);
      }

      const summary = buildProviderTierSummary(
        tierMeta.provider,
        tierMeta.tier,
        windowType,
        weights,
        bursts7d,
        recent6h,
        alert,
        ts,
      );
      summaries.push(summary);

      const heatmap = buildPeakOffPeakHeatmap(
        sliceBursts,
        tierMeta.provider,
        tierMeta.tier,
        windowType,
        ts,
      );
      cacheWrites.push({
        key: cacheKeyHeatmap(catalog.version, tierMeta.provider, tierMeta.tier, windowType),
        value: JSON.stringify(heatmap),
        ttl: 7200,
      });

      for (const range of ["7d", "30d"] as const) {
        const cutoff = shiftIsoHours(ts, -rangeDays(range) * 24);
        const rangeRows = rows.filter((r) => r.bucket_utc >= cutoff);
        const rangeBursts = sliceBursts.filter((b) => b.bucket_utc >= cutoff);
        const tsResp: TimeseriesResponse = {
          provider: tierMeta.provider,
          plan_tier: tierMeta.tier,
          window_type: windowType,
          range,
          generated_at: ts,
          pricing_version: catalog.version,
          points: rangeRows.map(toTimeseriesPoint),
          beta_current: summary.beta_q25,
          beta_baseline_7d: summary.beta_baseline_7d,
          verbosity: [...buildVerbosityTrends(rangeBursts)],
        };
        cacheWrites.push({
          key: cacheKeyTimeseries(catalog.version, tierMeta.provider, tierMeta.tier, windowType, range),
          value: JSON.stringify(tsResp),
          ttl: 7200,
        });
      }
    }
  }

  const summaryPayload: Schema.Schema.Type<typeof DashboardEstimates> = {
    generated_at: ts,
    pricing_version: catalog.version,
    summaries,
    active_alerts: activeAlerts,
  };
  cacheWrites.push({
    key: summaryKey(catalog.version),
    value: JSON.stringify(summaryPayload),
    ttl: 300,
  });

  yield* Effect.all(
    cacheWrites.map((item) => cache.put(item.key, item.value, item.ttl)),
    { concurrency: 6 },
  );

  return {
    slicesProcessed,
    hourlyRowsWritten,
    alertsTriggered: activeAlerts.length,
    summaryPayload,
  };
});

const CSV_HEADER = [
  "bucket_utc",
  "provider",
  "plan_tier",
  "model",
  "reasoning_effort",
  "cli_version",
  "window_type",
  "status",
  "delta_pct",
  "delta_input_tokens",
  "delta_cached_tokens",
  "delta_cache_write_tokens",
  "delta_output_tokens",
  "delta_reasoning_tokens",
  "turns",
].join(",");

/**
 * Nightly Cron Trigger job: exports anonymized daily JSON and CSV snapshots to R2
 * with contributor_hash and machine_id stripped for public auditability.
 */
export const runNightlySnapshotExport = Effect.fn("Aggregator.runNightlySnapshotExport")(function* (
  dateUtc: string,
  nowIso?: string,
) {
  const store = yield* BurstStore;
  const snapshots = yield* SnapshotStore;
  const catalog = yield* loadCatalog();
  const createdAt = nowIso ?? formatUtcIso();

  const dayBursts = yield* store.queryBursts({
    since_bucket_utc: `${dateUtc}T00:00:00Z`,
    until_bucket_utc: `${dateUtc}T23:59:59Z`,
  });

  const anonymized = dayBursts.map((b) => ({
    bucket_utc: b.bucket_utc,
    provider: b.provider,
    plan_tier: b.plan_tier,
    model: b.model,
    reasoning_effort: b.reasoning_effort,
    cli_version: b.cli_version,
    window_type: b.window_type,
    status: b.status,
    delta_pct: b.delta_pct,
    delta_input_tokens: b.delta_input_tokens,
    delta_cached_tokens: b.delta_cached_tokens,
    delta_cache_write_tokens: b.delta_cache_write_tokens,
    delta_output_tokens: b.delta_output_tokens,
    delta_reasoning_tokens: b.delta_reasoning_tokens,
    turns: b.turns,
  }));

  const jsonKey = `snapshots/${dateUtc}.json`;
  const csvKey = `snapshots/${dateUtc}.csv`;

  const jsonBody = JSON.stringify(
    {
      date_utc: dateUtc,
      generated_at: createdAt,
      pricing_version: catalog.version,
      burst_count: anonymized.length,
      bursts: anonymized,
    },
    null,
    2,
  );

  const csvRows = [
    CSV_HEADER,
    ...anonymized.map((r) =>
      [
        r.bucket_utc,
        r.provider,
        r.plan_tier,
        r.model,
        r.reasoning_effort,
        r.cli_version,
        r.window_type,
        r.status,
        String(r.delta_pct),
        String(r.delta_input_tokens),
        String(r.delta_cached_tokens),
        String(r.delta_cache_write_tokens),
        String(r.delta_output_tokens),
        String(r.delta_reasoning_tokens),
        String(r.turns),
      ].join(","),
    ),
  ];

  yield* Effect.all(
    [
      snapshots.put(jsonKey, jsonBody, "application/json; charset=utf-8"),
      snapshots.put(csvKey, csvRows.join("\n") + "\n", "text/csv; charset=utf-8"),
    ],
    { concurrency: 2 },
  );

  const meta: SnapshotMetadata = {
    date_utc: dateUtc,
    json_key: jsonKey,
    csv_key: csvKey,
    burst_count: anonymized.length,
    created_at: createdAt,
  };
  yield* store.upsertSnapshotMetadata(meta);
  return meta;
});

const SummaryJsonCodec = Schema.fromJsonString(DashboardEstimates);
const TimeseriesJsonCodec = Schema.fromJsonString(TimeseriesResponse);
const HeatmapJsonCodec = Schema.fromJsonString(HeatmapResponse);

export const getDashboardSummary = Effect.fn("Aggregator.getDashboardSummary")(function* () {
  const cache = yield* CacheStore;
  const catalog = yield* loadCatalog();
  // Receipts change between hourly estimates and include reports still awaiting trust.
  const store = yield* BurstStore;
  const now = new Date().toISOString();
  const [cached, activity_24h] = yield* Effect.all([
    readCachedJson(cache, summaryKey(catalog.version), SummaryJsonCodec),
    store.providerActivity(shiftIsoHours(now, -24), now),
  ], { concurrency: 2 });
  const estimates = cached ?? (yield* runHourlyAggregation(undefined, catalog)).summaryPayload;
  return { ...estimates, activity_24h };
});

export const getTimeseries = Effect.fn("Aggregator.getTimeseries")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
  readonly range: TimeRange;
  readonly nowIso?: string;
}) {
  const cache = yield* CacheStore;
  const catalog = yield* loadCatalog();
  const key = cacheKeyTimeseries(catalog.version, params.provider, params.planTier, params.windowType, params.range);
  const cached = yield* readCachedJson(cache, key, TimeseriesJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = params.nowIso ?? formatUtcIso();
  const since = shiftIsoHours(nowIso, -rangeDays(params.range) * 24);
  const [rows, rawBursts] = yield* Effect.all(
    [
      store.queryHourlyAggregates({
        provider: params.provider,
        planTier: params.planTier,
        windowType: params.windowType,
        sinceBucketUtc: since,
        pricingVersion: catalog.version,
      }),
      store.queryBursts({
        provider: params.provider,
        plan_tier: params.planTier,
        window_type: params.windowType,
        since_bucket_utc: shiftIsoHours(nowIso, -Math.max(30,rangeDays(params.range))*24),
      }),
    ],
    { concurrency: 2 },
  );

  const weights = reporterWeights(rawBursts, nowIso);
  const allPriced = catalog.priced(eligibleReports(rawBursts, nowIso, weights));
  const upperBound = sliceUpperBoundUsd(allPriced, params.provider);
  const bursts = allPriced.filter(b => b.bucket_utc >= since);
  // Older hours may predate this catalog and lie outside the hourly rebuild.
  const currentRows = new Map(rows.map(row => [row.bucket_utc, row]));
  const points = Array.from(groupByBucket(bursts), ([hour, group]) =>
    toTimeseriesPoint(currentRows.get(hour) ??
      computeHourlyRow(params.provider, params.planTier, params.windowType, hour, group, nowIso, upperBound)),
  );
  // Match the hourly job's exact 7d baseline and 6h current window regardless of display range (7d/30d/90d).
  const since7d = shiftIsoHours(nowIso, -7 * 24);
  const since6h = shiftIsoHours(nowIso, -6);
  const summary = buildProviderTierSummary(
    params.provider, params.planTier, params.windowType, weights,
    bursts.filter(b => b.bucket_utc >= since7d), bursts.filter(b => b.bucket_utc >= since6h), null, nowIso,
  );
  const response: TimeseriesResponse = {
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    range: params.range,
    generated_at: nowIso,
    pricing_version: catalog.version,
    points,
    beta_current: summary.beta_q25,
    beta_baseline_7d: summary.beta_baseline_7d,
    verbosity: [...buildVerbosityTrends(bursts)],
  };
  yield* cache.put(key, JSON.stringify(response), 1800);
  return response;
});

export const getHeatmap = Effect.fn("Aggregator.getHeatmap")(function* (params: {
  readonly provider: Provider;
  readonly planTier: PlanTier;
  readonly windowType: WindowType;
}) {
  const cache = yield* CacheStore;
  const catalog = yield* loadCatalog();
  const key = cacheKeyHeatmap(catalog.version, params.provider, params.planTier, params.windowType);
  const cached = yield* readCachedJson(cache, key, HeatmapJsonCodec);
  if (cached !== null) return cached;

  const store = yield* BurstStore;
  const nowIso = formatUtcIso();
  const bursts = yield* store.queryBursts({
    provider: params.provider,
    plan_tier: params.planTier,
    window_type: params.windowType,
    since_bucket_utc: shiftIsoHours(nowIso, -30 * 24),
  });
  const computed = buildPeakOffPeakHeatmap(
    catalog.priced(eligibleReports(bursts, nowIso)),
    params.provider,
    params.planTier,
    params.windowType,
    nowIso,
  );
  yield* cache.put(key, JSON.stringify(computed), 1800);
  return computed;
});

export const buildMethodologyDocument = Effect.fn("Pricing.methodology")(function* () {
  const catalog = yield* loadCatalog();
  return {
    pricing_version: catalog.version,
    pricing_table: [...catalog.frozen.values()],
    last_verified_prices: [...catalog.latest.values()],
    reference_workloads: REFERENCE_WORKLOADS,
    estimator: {
      model: "delta_q_i = sum_k beta_k * T_ik + U_i - E_i + eps_i",
      quantiles: [0.2, 0.25, 0.3, 0.5],
      ci_method: "contributor-level block bootstrap 95% CI + IQR (P25-P75)",
      weighting: "One matched change per installation, weighted by activity and reporting history",
      outlier_filter: "3x MAD consistency-scaled per slice",
      overlap_filter: "exact [start_ts, end_ts] cross-machine interval overlap",
    },
    quorum: {
      community_min_contributors: COMMUNITY_QUORUM_CONTRIBUTORS,
      shift_threshold_pct: NERF_SHIFT_THRESHOLD_PCT,
    },
  } satisfies MethodologyResponse;
});
