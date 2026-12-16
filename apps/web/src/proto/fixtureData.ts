import {
  PLAN_TIER_CATALOG,
  PRICING_VERSION,
  REFERENCE_WORKLOADS,
  type BetaWeights,
  type DashboardSummaryResponse,
  type HeatmapCell,
  type HeatmapResponse,
  type MethodologyResponse,
  type NerfAlert,
  type PlanTier,
  type Provider,
  type ProviderTierSummary,
  type SnapshotMetadata,
  type TimeRange,
  type TimeseriesPoint,
  type TimeseriesResponse,
  type VerbosityPoint,
  type WindowType,
} from "@quotanerf/shared";

// Deterministic PRNG (mulberry32) so prototype charts stay stable across reloads
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOW_ISO = "2026-12-15T20:00:00Z";
const NOW_MS = Date.parse(NOW_ISO);

const BETA_BY_PROVIDER = {
  claude: {
    current: {
      pct_per_1m_input: 14.8,
      pct_per_1m_cached: 2.15,
      pct_per_1m_cache_write: 19.4,
      pct_per_1m_output: 76.2,
      pct_per_1m_reasoning: 84.5,
      tokens_per_1pct_input: 67_568,
      tokens_per_1pct_cached: 465_116,
      tokens_per_1pct_cache_write: 51_546,
      tokens_per_1pct_output: 13_123,
      tokens_per_1pct_reasoning: 11_834,
      cache_discount_ratio: 0.145,
      reasoning_multiplier: 1.11,
    },
    baseline: {
      pct_per_1m_input: 10.9,
      pct_per_1m_cached: 1.18,
      pct_per_1m_cache_write: 14.2,
      pct_per_1m_output: 56.1,
      pct_per_1m_reasoning: 58.4,
      tokens_per_1pct_input: 91_743,
      tokens_per_1pct_cached: 847_457,
      tokens_per_1pct_cache_write: 70_422,
      tokens_per_1pct_output: 17_825,
      tokens_per_1pct_reasoning: 17_123,
      cache_discount_ratio: 0.108,
      reasoning_multiplier: 1.04,
    },
  },
  codex: {
    current: {
      pct_per_1m_input: 9.6,
      pct_per_1m_cached: 1.12,
      pct_per_1m_cache_write: 9.6,
      pct_per_1m_output: 58.4,
      pct_per_1m_reasoning: 63.2,
      tokens_per_1pct_input: 104_167,
      tokens_per_1pct_cached: 892_857,
      tokens_per_1pct_cache_write: 104_167,
      tokens_per_1pct_output: 17_123,
      tokens_per_1pct_reasoning: 15_823,
      cache_discount_ratio: 0.117,
      reasoning_multiplier: 1.08,
    },
    baseline: {
      pct_per_1m_input: 8.4,
      pct_per_1m_cached: 0.89,
      pct_per_1m_cache_write: 8.4,
      pct_per_1m_output: 51.0,
      pct_per_1m_reasoning: 52.8,
      tokens_per_1pct_input: 119_048,
      tokens_per_1pct_cached: 1_123_595,
      tokens_per_1pct_cache_write: 119_048,
      tokens_per_1pct_output: 19_608,
      tokens_per_1pct_reasoning: 18_939,
      cache_discount_ratio: 0.106,
      reasoning_multiplier: 1.04,
    },
  },
  antigravity: {
    current: {
      pct_per_1m_input: 6.2,
      pct_per_1m_cached: 0.64,
      pct_per_1m_cache_write: 6.2,
      pct_per_1m_output: 38.0,
      pct_per_1m_reasoning: 39.2,
      tokens_per_1pct_input: 161_290,
      tokens_per_1pct_cached: 1_562_500,
      tokens_per_1pct_cache_write: 161_290,
      tokens_per_1pct_output: 26_316,
      tokens_per_1pct_reasoning: 25_510,
      cache_discount_ratio: 0.103,
      reasoning_multiplier: 1.03,
    },
    baseline: {
      pct_per_1m_input: 6.3,
      pct_per_1m_cached: 0.65,
      pct_per_1m_cache_write: 6.3,
      pct_per_1m_output: 38.4,
      pct_per_1m_reasoning: 39.6,
      tokens_per_1pct_input: 158_730,
      tokens_per_1pct_cached: 1_538_461,
      tokens_per_1pct_cache_write: 158_730,
      tokens_per_1pct_output: 26_042,
      tokens_per_1pct_reasoning: 25_253,
      cache_discount_ratio: 0.103,
      reasoning_multiplier: 1.03,
    },
  },
} satisfies Record<
  Provider,
  { readonly current: BetaWeights; readonly baseline: BetaWeights }
>;

export const FIXTURE_ALERTS: ReadonlyArray<NerfAlert> = [
  {
    id: "claude:claude_max_200:5h:2026-12-15T18",
    provider: "claude",
    plan_tier: "claude_max_200",
    window_type: "5h",
    severity: "community_quorum",
    detected_at: "2026-12-15T14:00:00Z",
    baseline_7d_usd: 46.8,
    current_6h_usd: 33.5,
    change_pct: -28.4,
    shifted_contributors: 68,
    total_contributors: 84,
    matched_delta_pct: -27.9,
    summary:
      "Claude Max 20x ($200) 5h implied window value dropped -28.5% vs 7d baseline. Confirmed across 68 matched contributors.",
  },
  {
    id: "codex:pro_200:5h:2026-12-15T17",
    provider: "codex",
    plan_tier: "pro_200",
    window_type: "5h",
    severity: "watching",
    detected_at: "2026-12-15T16:00:00Z",
    baseline_7d_usd: 54.2,
    current_6h_usd: 46.5,
    change_pct: -14.2,
    shifted_contributors: 19,
    total_contributors: 52,
    matched_delta_pct: -13.1,
    summary:
      "Codex Pro ($200) 5h window dipped -14.2% during UTC weekday peak hours. Monitoring for quorum (>=25 contributors).",
  },
];

export const FIXTURE_SUMMARIES: ReadonlyArray<ProviderTierSummary> = [
  {
    provider: "claude",
    plan_tier: "claude_max_200",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 33.5,
    latest_community_q50_usd: 30.8,
    ci95_low_usd: 32.1,
    ci95_high_usd: 35.0,
    iqr_p25_usd: 28.4,
    iqr_p75_usd: 36.2,
    baseline_7d_usd: 46.8,
    delta_vs_7d_pct: -28.4,
    matched_delta_pct: -27.9,
    unique_contributors_7d: 142,
    accepted_bursts_7d: 1_894,
    web_bleed_diagnostics_7d: 184,
    alert_severity: "community_quorum",
    beta_q25: BETA_BY_PROVIDER.claude.current,
    beta_baseline_7d: BETA_BY_PROVIDER.claude.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "claude",
    plan_tier: "claude_max_100",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 17.4,
    latest_community_q50_usd: 15.9,
    ci95_low_usd: 16.5,
    ci95_high_usd: 18.4,
    iqr_p25_usd: 14.8,
    iqr_p75_usd: 19.1,
    baseline_7d_usd: 24.1,
    delta_vs_7d_pct: -26.1,
    matched_delta_pct: -25.4,
    unique_contributors_7d: 89,
    accepted_bursts_7d: 1_112,
    web_bleed_diagnostics_7d: 97,
    alert_severity: "community_quorum",
    beta_q25: BETA_BY_PROVIDER.claude.current,
    beta_baseline_7d: BETA_BY_PROVIDER.claude.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "claude",
    plan_tier: "claude_pro_20",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 4.25,
    latest_community_q50_usd: 3.9,
    ci95_low_usd: 3.95,
    ci95_high_usd: 4.55,
    iqr_p25_usd: 3.5,
    iqr_p75_usd: 4.7,
    baseline_7d_usd: 5.1,
    delta_vs_7d_pct: -13.7,
    matched_delta_pct: -12.8,
    unique_contributors_7d: 196,
    accepted_bursts_7d: 2_310,
    web_bleed_diagnostics_7d: 312,
    alert_severity: "watching",
    beta_q25: BETA_BY_PROVIDER.claude.current,
    beta_baseline_7d: BETA_BY_PROVIDER.claude.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "claude",
    plan_tier: "claude_max_200",
    window_type: "7d",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 404.5,
    latest_community_q50_usd: 378.0,
    ci95_low_usd: 389.0,
    ci95_high_usd: 421.0,
    iqr_p25_usd: 345.0,
    iqr_p75_usd: 432.0,
    baseline_7d_usd: 518.0,
    delta_vs_7d_pct: -20.5,
    matched_delta_pct: -19.8,
    unique_contributors_7d: 118,
    accepted_bursts_7d: 890,
    web_bleed_diagnostics_7d: 64,
    alert_severity: "community_quorum",
    beta_q25: BETA_BY_PROVIDER.claude.current,
    beta_baseline_7d: BETA_BY_PROVIDER.claude.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "codex",
    plan_tier: "pro_200",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 46.5,
    latest_community_q50_usd: 43.1,
    ci95_low_usd: 44.8,
    ci95_high_usd: 48.3,
    iqr_p25_usd: 39.6,
    iqr_p75_usd: 50.4,
    baseline_7d_usd: 54.2,
    delta_vs_7d_pct: -14.2,
    matched_delta_pct: -13.1,
    unique_contributors_7d: 108,
    accepted_bursts_7d: 1_540,
    web_bleed_diagnostics_7d: 142,
    alert_severity: "watching",
    beta_q25: BETA_BY_PROVIDER.codex.current,
    beta_baseline_7d: BETA_BY_PROVIDER.codex.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "codex",
    plan_tier: "plus_20",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 9.5,
    latest_community_q50_usd: 8.7,
    ci95_low_usd: 8.9,
    ci95_high_usd: 10.1,
    iqr_p25_usd: 7.9,
    iqr_p75_usd: 10.4,
    baseline_7d_usd: 10.1,
    delta_vs_7d_pct: -3.0,
    matched_delta_pct: -2.4,
    unique_contributors_7d: 214,
    accepted_bursts_7d: 2_890,
    web_bleed_diagnostics_7d: 389,
    alert_severity: "normal",
    beta_q25: BETA_BY_PROVIDER.codex.current,
    beta_baseline_7d: BETA_BY_PROVIDER.codex.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "codex",
    plan_tier: "pro_200",
    window_type: "7d",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 582.0,
    latest_community_q50_usd: 548.0,
    ci95_low_usd: 561.0,
    ci95_high_usd: 604.0,
    iqr_p25_usd: 510.0,
    iqr_p75_usd: 625.0,
    baseline_7d_usd: 615.0,
    delta_vs_7d_pct: -4.1,
    matched_delta_pct: -3.8,
    unique_contributors_7d: 94,
    accepted_bursts_7d: 720,
    web_bleed_diagnostics_7d: 51,
    alert_severity: "normal",
    beta_q25: BETA_BY_PROVIDER.codex.current,
    beta_baseline_7d: BETA_BY_PROVIDER.codex.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "antigravity",
    plan_tier: "google_ai_ultra_200",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 63.9,
    latest_community_q50_usd: 60.4,
    ci95_low_usd: 61.5,
    ci95_high_usd: 66.2,
    iqr_p25_usd: 56.8,
    iqr_p75_usd: 68.1,
    baseline_7d_usd: 63.6,
    delta_vs_7d_pct: 1.9,
    matched_delta_pct: 1.4,
    unique_contributors_7d: 64,
    accepted_bursts_7d: 940,
    web_bleed_diagnostics_7d: 48,
    alert_severity: "normal",
    beta_q25: BETA_BY_PROVIDER.antigravity.current,
    beta_baseline_7d: BETA_BY_PROVIDER.antigravity.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "antigravity",
    plan_tier: "google_ai_pro_20",
    window_type: "5h",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 11.1,
    latest_community_q50_usd: 10.3,
    ci95_low_usd: 10.5,
    ci95_high_usd: 11.8,
    iqr_p25_usd: 9.6,
    iqr_p75_usd: 12.0,
    baseline_7d_usd: 11.2,
    delta_vs_7d_pct: 1.8,
    matched_delta_pct: 1.1,
    unique_contributors_7d: 128,
    accepted_bursts_7d: 1_430,
    web_bleed_diagnostics_7d: 91,
    alert_severity: "normal",
    beta_q25: BETA_BY_PROVIDER.antigravity.current,
    beta_baseline_7d: BETA_BY_PROVIDER.antigravity.baseline,
    updated_at: NOW_ISO,
  },
  {
    provider: "antigravity",
    plan_tier: "google_ai_ultra_200",
    window_type: "7d",
    delta_vs_yesterday_pct: null,
    latest_community_q25_usd: 731.0,
    latest_community_q50_usd: 695.0,
    ci95_low_usd: 702.0,
    ci95_high_usd: 760.0,
    iqr_p25_usd: 650.0,
    iqr_p75_usd: 785.0,
    baseline_7d_usd: 735.0,
    delta_vs_7d_pct: 1.0,
    matched_delta_pct: 0.8,
    unique_contributors_7d: 58,
    accepted_bursts_7d: 480,
    web_bleed_diagnostics_7d: 29,
    alert_severity: "normal",
    beta_q25: BETA_BY_PROVIDER.antigravity.current,
    beta_baseline_7d: BETA_BY_PROVIDER.antigravity.baseline,
    updated_at: NOW_ISO,
  },
];

export const FIXTURE_SUMMARY: DashboardSummaryResponse = {
  generated_at: NOW_ISO,
  pricing_version: PRICING_VERSION,
  activity_24h: [],
  summaries: FIXTURE_SUMMARIES,
  active_alerts: FIXTURE_ALERTS,
};

export const FIXTURE_SNAPSHOTS: ReadonlyArray<SnapshotMetadata> = [
  { date_utc: "2026-12-15", json_key: "snapshots/2026-12-15.json", csv_key: "snapshots/2026-12-15.csv", burst_count: 14_820, created_at: "2026-12-15T00:15:00Z" },
  { date_utc: "2026-12-14", json_key: "snapshots/2026-12-14.json", csv_key: "snapshots/2026-12-14.csv", burst_count: 13_412, created_at: "2026-12-14T00:15:00Z" },
  { date_utc: "2026-12-13", json_key: "snapshots/2026-12-13.json", csv_key: "snapshots/2026-12-13.csv", burst_count: 11_904, created_at: "2026-12-13T00:15:00Z" },
  { date_utc: "2026-12-12", json_key: "snapshots/2026-12-12.json", csv_key: "snapshots/2026-12-12.csv", burst_count: 15_118, created_at: "2026-12-12T00:15:00Z" },
  { date_utc: "2026-12-11", json_key: "snapshots/2026-12-11.json", csv_key: "snapshots/2026-12-11.csv", burst_count: 14_209, created_at: "2026-12-11T00:15:00Z" },
];

export const FIXTURE_METHODOLOGY: MethodologyResponse = {
  pricing_version: PRICING_VERSION,
  pricing_table: [
    { provider: "codex", model: "gpt-5.3-codex", inputPer1M: 2.5, cachedInputPer1M: 0.25, cacheWritePer1M: 2.5, outputPer1M: 15, reasoningPer1M: 15 },
    { provider: "claude", model: "claude-sonnet-4-6", inputPer1M: 3.0, cachedInputPer1M: 0.3, cacheWritePer1M: 3.75, outputPer1M: 15, reasoningPer1M: 15 },
    { provider: "antigravity", model: "gemini-4-neon", inputPer1M: 2.0, cachedInputPer1M: 0.2, cacheWritePer1M: 2.0, outputPer1M: 12, reasoningPer1M: 12 },
  ],
  reference_workloads: REFERENCE_WORKLOADS,
  estimator: {
    model: "Δq_i = Σ β_k T_ik + U_i − E_i + ε_i  (non-negative IRLS quantile regression)",
    quantiles: [0.2, 0.25, 0.3, 0.5],
    ci_method: "Contributor-level bootstrap (95% CI, 200 resamples)",
    weighting: "Equal weight per contributor (1 / n_contributor)",
    outlier_filter: "3 × MAD per slice",
    overlap_filter: "Exact [start_ts, end_ts] cross-machine overlap exclusion per reset bucket",
  },
  quorum: {
    community_min_contributors: 25,
    shift_threshold_pct: -15,
  },
};

export const SAMPLE_DRY_RUN_JSON = `{
  "schema_version": 1,
  "provider": "claude",
  "plan_tier": "claude_max_200",
  "model": "claude-sonnet-4-6",
  "reasoning_effort": "high",
  "cli_version": "2.1.48",
  "window_type": "5h",
  "window_resets_at_bucket": "2026-12-15T23:00:00Z",
  "bucket_utc": "2026-12-15T19:00:00Z",
  "start_ts": "2026-12-15T19:12:04Z",
  "end_ts": "2026-12-15T19:21:48Z",
  "machine_id": "8f3c2a19d4e7b012a9c4",
  "delta_pct": 8.0,
  "delta_input_tokens": 94200,
  "delta_cached_tokens": 1120400,
  "delta_cache_write_tokens": 48100,
  "delta_output_tokens": 19340,
  "delta_reasoning_tokens": 6420,
  "turns": 14
}`;

function sampleRandom(summary: ProviderTierSummary, sample: number | string) {
  const key = `${summary.provider}:${summary.plan_tier}:${summary.window_type}:${sample}`;
  let seed = 17;
  for (let i = 0; i < key.length; i++) seed = (seed * 31 + key.charCodeAt(i)) | 0;
  return mulberry32(seed);
}

// Sample by UTC offset so changing the chart range cannot change yesterday’s comparison.
export function fixturePoint(summary: ProviderTierSummary, hoursAgo: number): TimeseriesPoint {
  const rand = sampleRandom(summary, hoursAgo);
  const tsMs = NOW_MS - hoursAgo * 3600 * 1000;
  const iso = new Date(tsMs).toISOString().replace(".000Z", "Z");
  const baseUsd = summary.baseline_7d_usd ?? 40;
  const endUsd = summary.latest_community_q25_usd ?? baseUsd;
  const hasCliff = (summary.delta_vs_7d_pct ?? 0) <= -12;
  const isLast = hoursAgo === 0;
  const progress = hoursAgo <= 36 && hasCliff ? Math.min(1, (36 - hoursAgo) / 14) : 0;
  const targetQ25 = baseUsd + (endUsd - baseUsd) * progress;
  const jitter = isLast ? 0 : (rand() - 0.5) * baseUsd * 0.045;
  const q25 = isLast
    ? Number((summary.latest_community_q25_usd ?? targetQ25).toFixed(2))
    : Number(Math.max(1, targetQ25 + jitter).toFixed(2));
  const q50 = isLast
    ? Number((summary.latest_community_q50_usd ?? q25 * 0.92).toFixed(2))
    : Number(Math.max(1, q25 * (0.91 + rand() * 0.025)).toFixed(2));

  return {
    bucket_utc: iso,
    community_q20_usd: Number((q25 * 1.03).toFixed(2)),
    community_q25_usd: q25,
    community_q30_usd: Number((q25 * 0.98).toFixed(2)),
    community_q50_usd: q50,
    ci95_low_usd: Number((q25 * 0.955).toFixed(2)),
    ci95_high_usd: Number((q25 * 1.045).toFixed(2)),
    iqr_p25_usd: Number((q25 * 0.86).toFixed(2)),
    iqr_p75_usd: Number((q25 * 1.08).toFixed(2)),
    unique_contributors: Math.max(12, Math.round((summary.unique_contributors_7d / 3) * (0.75 + rand() * 0.5))),
    burst_count: Math.max(24, Math.round(90 + rand() * 140)),
    median_output_per_turn: Math.round(1_280 + (hasCliff ? progress * 240 : 0) + (rand() - 0.5) * 140),
    median_reasoning_per_turn: Math.round(620 + (hasCliff ? progress * 380 : 0) + (rand() - 0.5) * 110),
  };
}

export function buildFixtureTimeseries(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
  range: TimeRange,
): TimeseriesResponse {
  const summary =
    FIXTURE_SUMMARIES.find(
      (s) => s.provider === provider && s.plan_tier === planTier && s.window_type === windowType,
    ) ??
    FIXTURE_SUMMARIES.find((s) => s.provider === provider) ??
    FIXTURE_SUMMARIES[0]!;

  const days = range === "7d" ? 7 : range === "30d" ? 30 : 90;
  const stepHours = range === "7d" ? 4 : range === "30d" ? 12 : 24;
  const count = Math.floor((days * 24) / stepHours);

  const points = Array.from({ length: count + 1 }, (_, i) =>
    fixturePoint(summary, (count - i) * stepHours),
  );
  const hasCliff = (summary.delta_vs_7d_pct ?? 0) <= -12;
  const rand = sampleRandom(summary, "verbosity");
  const verbosity: Array<VerbosityPoint> = [];
  const modelName =
    provider === "claude"
      ? "claude-sonnet-4-6"
      : provider === "codex"
        ? "gpt-5.3-codex"
        : "gemini-4-neon";
  const cliVer = provider === "claude" ? "2.1.48" : provider === "codex" ? "0.64.2" : "1.5.24";
  for (let d = 9; d >= 0; d--) {
    const dt = new Date(NOW_MS - d * 86400 * 1000).toISOString().slice(0, 10);
    const bump = hasCliff && d <= 1 ? 1.28 : 1.0;
    verbosity.push({
      day_utc: dt,
      model: modelName,
      reasoning_effort: "high",
      cli_version: cliVer,
      median_output_per_turn: Math.round((1_310 + (rand() - 0.5) * 110) * (hasCliff && d <= 1 ? 1.12 : 1)),
      median_reasoning_per_turn: Math.round((640 + (rand() - 0.5) * 80) * bump),
      burst_count: Math.round(140 + rand() * 90),
    });
  }

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    range,
    generated_at: NOW_ISO,
    pricing_version: PRICING_VERSION,
    points,
    beta_current: BETA_BY_PROVIDER[provider].current,
    beta_baseline_7d: BETA_BY_PROVIDER[provider].baseline,
    verbosity,
  };
}

function heatmapThrottle(provider: Provider, peak: boolean, offpeak: boolean) {
  if (provider === "claude") return peak ? -0.17 : offpeak ? 0.09 : -0.02;
  if (provider === "codex") return peak ? -0.12 : offpeak ? 0.06 : 0;
  return peak ? -0.03 : 0.02;
}

export function buildFixtureHeatmap(
  provider: Provider,
  planTier: PlanTier,
  windowType: WindowType,
): HeatmapResponse {
  const summary =
    FIXTURE_SUMMARIES.find(
      (s) => s.provider === provider && s.plan_tier === planTier && s.window_type === windowType,
    ) ?? FIXTURE_SUMMARIES[0]!;
  const med = summary.latest_community_q25_usd ?? 40;
  const rand = mulberry32({claude:101,codex:202,antigravity:303}[provider]);

  const cells: Array<HeatmapCell> = [];
  const peakVals: Array<number> = [];
  const offpeakVals: Array<number> = [];

  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      const isWeekday = day >= 1 && day <= 5;
      const isPeak = isWeekday && hour >= 13 && hour <= 20;
      const isOffpeak = !isWeekday || hour <= 7 || hour >= 22;
      // Realistic missing slot in quiet weekend early hours
      if (day === 0 && (hour === 4 || hour === 5)) {
        cells.push({ day_of_week: day, utc_hour: hour, implied_usd: null, burst_count: 1, unique_contributors: 1 });
        continue;
      }
      const throttle = heatmapThrottle(provider, isPeak, isOffpeak);
      const val = Number((med * (1 + throttle + (rand() - 0.5) * 0.05)).toFixed(2));
      if (isPeak) peakVals.push(val);
      if (isOffpeak) offpeakVals.push(val);
      cells.push({
        day_of_week: day,
        utc_hour: hour,
        implied_usd: val,
        burst_count: Math.round(14 + rand() * 48),
        unique_contributors: Math.round(8 + rand() * 26),
      });
    }
  }

  const avg = (xs: ReadonlyArray<number>) =>
    xs.length > 0 ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)) : null;
  const peakAvg = avg(peakVals);
  const offAvg = avg(offpeakVals);
  const throttlePct =
    peakAvg !== null && offAvg !== null && offAvg > 0
      ? Number((((peakAvg - offAvg) / offAvg) * 100).toFixed(1))
      : null;

  return {
    provider,
    plan_tier: planTier,
    window_type: windowType,
    generated_at: NOW_ISO,
    median_usd: med,
    peak_avg_usd: peakAvg,
    offpeak_avg_usd: offAvg,
    peak_throttle_pct: throttlePct,
    cells,
  };
}

export function getTierLabel(tier: PlanTier): string {
  return PLAN_TIER_CATALOG.find((t) => t.tier === tier)?.label ?? tier;
}

export const PROVIDER_META = {
  claude: {
    name: "Claude Code",
    company: "Anthropic",
    defaultTier: "claude_max_200",
    model3d: "/proto-3d/claude-3d.png",
    cliName: "claude",
    sourceNote: "~/.claude/projects + statusLine hook",
  },
  codex: {
    name: "Codex",
    company: "OpenAI",
    defaultTier: "pro_200",
    model3d: "/proto-3d/codex-3d.png",
    cliName: "codex",
    sourceNote: "~/.codex/sessions/rollout-*.jsonl",
  },
  antigravity: {
    name: "Antigravity",
    company: "Google",
    defaultTier: "google_ai_ultra_200",
    model3d: "/proto-3d/antigravity-3d.png",
    cliName: "agy",
    sourceNote: "agy usage --json + transcript counters",
  },
} satisfies Record<
  Provider,
  {
    readonly name: string;
    readonly company: string;
    readonly defaultTier: PlanTier;
    readonly model3d: string;
    readonly cliName: string;
    readonly sourceNote: string;
  }
>;
