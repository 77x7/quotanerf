import { useMemo, useState } from "react";
import {
  getPlanTiersForProvider,
  PROVIDERS,
  TIME_RANGES,
  WINDOW_TYPES,
  type PlanTier,
  type Provider,
  type TimeRange,
  type WindowType,
} from "@quotanerf/shared";
import { DataAndCliSection } from "../../components/DataAndCliSection.tsx";
import { ImpliedValueChart } from "../../components/ImpliedValueChart.tsx";
import { PeakHeatmap } from "../../components/PeakHeatmap.tsx";
import { VerbosityChart } from "../../components/VerbosityChart.tsx";
import { WeightsPanel } from "../../components/WeightsPanel.tsx";
import {
  buildFixtureHeatmap,
  buildFixtureTimeseries,
  FIXTURE_METHODOLOGY,
  FIXTURE_SNAPSHOTS,
  FIXTURE_SUMMARY,
  getTierLabel,
} from "../fixtureData.ts";

const PROVIDER_LABELS = {
  codex: "Codex",
  claude: "Claude Code",
  antigravity: "Antigravity",
};

function fmtDelta(delta: number | null): string {
  if (delta === null) return "-";
  return `${delta > 0 ? "+" : ""}${delta.toFixed(1)}%`;
}

function fmtUsd(value: number | null): string {
  return value !== null ? `$${value.toFixed(2)}` : "-";
}

function severityLabel(s: string): string {
  if (s === "community_quorum") return "Nerf quorum (>=25 devs)";
  if (s === "watching") return "Watching shift";
  return "Stable";
}

/**
 * Variant 1: Current production layout (Baseline), fed the exact same fixture
 * dataset so every redesigned direction is measured against the real incumbent.
 */
export function VariantBaseline() {
  const [provider, setProvider] = useState<Provider>("claude");
  const [planTier, setPlanTier] = useState<PlanTier>("claude_max_200");
  const [windowType, setWindowType] = useState<WindowType>("5h");
  const [range, setRange] = useState<TimeRange>("30d");

  const summaries = FIXTURE_SUMMARY.summaries;
  const alerts = FIXTURE_SUMMARY.active_alerts;
  const activeSummary =
    summaries.find(
      (s) => s.provider === provider && s.plan_tier === planTier && s.window_type === windowType,
    ) ?? null;

  const timeseries = useMemo(
    () => buildFixtureTimeseries(provider, planTier, windowType, range),
    [provider, planTier, windowType, range],
  );
  const heatmap = useMemo(
    () => buildFixtureHeatmap(provider, planTier, windowType),
    [provider, planTier, windowType],
  );

  const tiersForProvider = getPlanTiersForProvider(provider);
  const headlineUsd = activeSummary?.latest_community_q25_usd ?? null;
  const delta = activeSummary?.delta_vs_7d_pct ?? null;

  return (
    <div className="baseline-scope pb-24">
      <div className="mx-auto max-w-[1160px] px-4 pb-16 pt-6 sm:px-6">
        <header
          className="flex flex-wrap items-center justify-between gap-4 border-b pb-4"
          style={{ borderColor: "var(--border-hairline)" }}
        >
          <div className="flex items-baseline gap-3">
            <span className="font-serif-display text-2xl font-semibold tracking-tight">QuotaNerf</span>
            <span className="font-mono-num text-xs" style={{ color: "var(--ink-muted)" }}>
              quotanerf.micr.dev
            </span>
          </div>
          <nav className="flex flex-wrap items-center gap-5 text-sm" style={{ color: "var(--ink-secondary)" }}>
            <span>Implied value</span>
            <span>Peak hours</span>
            <span>Weights</span>
            <span>Data &amp; CLI</span>
          </nav>
        </header>

        <div className="mt-5 space-y-2">
          {alerts.map((alert) => (
            <div
              key={alert.id}
              role="alert"
              className="flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 rounded-md px-4 py-3 text-sm"
              style={{
                backgroundColor: "var(--alert-bg)",
                border: "1px solid var(--alert-border)",
                color: "var(--alert-ink)",
              }}
            >
              <div>
                <strong className="font-semibold">{severityLabel(alert.severity)}:</strong>{" "}
                <span>{alert.summary}</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setProvider(alert.provider);
                  setPlanTier(alert.plan_tier);
                  setWindowType(alert.window_type);
                }}
                className="shrink-0 cursor-pointer rounded px-2.5 py-1 text-xs font-medium"
                style={{
                  backgroundColor: "var(--bg-surface)",
                  color: "var(--alert-ink)",
                  border: "1px solid var(--alert-border)",
                }}
              >
                Inspect slice
              </button>
            </div>
          ))}
        </div>

        <section className="mt-6 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="segmented-control" role="group" aria-label="Provider">
              {PROVIDERS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className="segmented-btn"
                  aria-pressed={provider === p}
                  onClick={() => {
                    setProvider(p);
                    const first = summaries.find((s) => s.provider === p);
                    if (first) setPlanTier(first.plan_tier);
                  }}
                >
                  {PROVIDER_LABELS[p]}
                </button>
              ))}
            </div>
            <select
              aria-label="Plan tier"
              value={planTier}
              onChange={(e) => {
                const selected = tiersForProvider.find(({ tier }) => tier === e.currentTarget.value);
                if (selected) setPlanTier(selected.tier);
              }}
              className="rounded-md px-3 py-1.5 text-sm font-medium"
              style={{
                backgroundColor: "var(--bg-surface)",
                color: "var(--ink-primary)",
                border: "1px solid var(--border-hairline)",
              }}
            >
              {tiersForProvider.map((t) => (
                <option key={t.tier} value={t.tier}>
                  {t.label}
                </option>
              ))}
            </select>
            <div className="segmented-control" role="group" aria-label="Window">
              {WINDOW_TYPES.map((w) => (
                <button
                  key={w}
                  type="button"
                  className="segmented-btn"
                  aria-pressed={windowType === w}
                  onClick={() => setWindowType(w)}
                >
                  {w === "5h" ? "5h window" : "7d weekly"}
                </button>
              ))}
            </div>
          </div>
          <div className="segmented-control" role="group" aria-label="Range">
            {TIME_RANGES.map((r) => (
              <button
                key={r}
                type="button"
                className="segmented-btn"
                aria-pressed={range === r}
                onClick={() => setRange(r)}
              >
                {r}
              </button>
            ))}
          </div>
        </section>

        <section className="surface-panel mt-5 p-5 sm:p-6">
          <div
            className="flex flex-wrap items-end justify-between gap-4 border-b pb-5"
            style={{ borderColor: "var(--border-hairline)" }}
          >
            <div>
              <h1 className="text-sm font-medium" style={{ color: "var(--ink-secondary)" }}>
                Standardized implied {windowType} window value, {getTierLabel(planTier)}
              </h1>
              <div className="mt-1.5 flex flex-wrap items-baseline gap-4">
                <span className="font-serif-display text-4xl font-semibold tabular-nums sm:text-5xl">
                  {fmtUsd(headlineUsd)}
                </span>
                {delta !== null && (
                  <span
                    className="font-mono-num text-sm font-medium"
                    style={{ color: delta <= -10 ? "var(--series-canary)" : "var(--series-q25)" }}
                  >
                    {fmtDelta(delta)} vs 7d baseline ({fmtUsd(activeSummary?.baseline_7d_usd ?? null)})
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="mt-5">
            <ImpliedValueChart points={timeseries.points} baseline7dUsd={activeSummary?.baseline_7d_usd ?? null} />
          </div>
        </section>

        <section className="surface-panel mt-6 p-5">
          <h2 className="mb-3 text-base font-semibold tracking-tight">Tracked subscription tiers</h2>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b" style={{ borderColor: "var(--border-hairline)", color: "var(--ink-muted)" }}>
                  <th className="py-2 font-medium">Subscription</th>
                  <th className="py-2 font-medium">Window</th>
                  <th className="py-2 text-right font-medium">Community Q25</th>
                  <th className="py-2 text-right font-medium">6h delta</th>
                  <th className="py-2 text-right font-medium">Status</th>
                </tr>
              </thead>
              <tbody className="font-mono-num">
                {summaries.map((row) => (
                  <tr
                    key={`${row.provider}-${row.plan_tier}-${row.window_type}`}
                    onClick={() => {
                      setProvider(row.provider);
                      setPlanTier(row.plan_tier);
                      setWindowType(row.window_type);
                    }}
                    className="cursor-pointer border-b"
                    style={{ borderColor: "var(--border-hairline)" }}
                  >
                    <td className="py-2.5 font-sans font-medium">{getTierLabel(row.plan_tier)}</td>
                    <td className="py-2.5">{row.window_type}</td>
                    <td className="py-2.5 text-right" style={{ color: "var(--series-q25)" }}>{fmtUsd(row.latest_community_q25_usd)}</td>
                    <td className="py-2.5 text-right">{fmtDelta(row.delta_vs_7d_pct)}</td>
                    <td className="py-2.5 text-right font-sans">{severityLabel(row.alert_severity)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section className="mt-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="surface-panel p-5 lg:col-span-7">
            <PeakHeatmap heatmap={heatmap} />
          </div>
          <div className="surface-panel p-5 lg:col-span-5">
            <WeightsPanel current={timeseries.beta_current} baseline={timeseries.beta_baseline_7d} />
          </div>
        </section>

        <section className="surface-panel mt-6 p-5">
          <VerbosityChart verbosity={timeseries.verbosity} />
        </section>

        <DataAndCliSection snapshots={FIXTURE_SNAPSHOTS} methodology={FIXTURE_METHODOLOGY} />
      </div>
    </div>
  );
}
