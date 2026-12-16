import { useState } from "react";
import type { ProviderTierSummary } from "@quotanerf/shared";
import { fixturePoint } from "./fixtureData.ts";
import { demoQuorum, studioData } from "./demo.ts";
import { VariantStudio } from "./variants/VariantStudio.tsx";

const choices = [
  ["demo", "Demo data"], ["worst", "Worst case"], ["empty", "Empty"],
  ["one", "One"], ["large", "2,160 hours"],
] as const;
type Mode = typeof choices[number][0];
const first = studioData.summaries[0]!;
const snapshot = studioData.snapshots[0]!;
const missing = {
  latest_community_q25_usd: null, baseline_7d_usd: null,
  delta_vs_7d_pct: null, unique_contributors_7d: 0, alert_severity: "normal",
} as const;

const worst: ProviderTierSummary[] = [
  ...studioData.summaries.map((row, i) => {
    if (i === 0) return { ...row, latest_community_q25_usd: 12345.67, baseline_7d_usd: 18250, unique_contributors_7d: 128456 };
    if (i === 1) return { ...row, ...missing };
    if (i === 2) return { ...row, latest_community_q25_usd: 0.03, baseline_7d_usd: 0.03 };
    return row;
  }),
  { ...first, plan_tier: "claude_pro_20", ...missing },
  { ...first, provider: "codex", plan_tier: "plus_20", ...missing },
];

const missingTiers = new Set(worst.filter(row => row.unique_contributors_7d === 0).map(row => row.plan_tier));
const emptyHeatmap: typeof studioData.heatmap = (...args) => ({
  ...studioData.heatmap(...args), cells: [], median_usd: null, peak_avg_usd: null,
  offpeak_avg_usd: null, peak_throttle_pct: null,
});

const sample = {
  demo: studioData,
  empty: { ...studioData, summaries: [], snapshots: [] },
  one: {
    summaries: [{ ...first, ...missing, latest_community_q25_usd: 33.5, unique_contributors_7d: 1 }],
    yesterday: () => null,
    snapshots: [{ ...snapshot, burst_count: 1 }],
    series: (...args) => ({
      ...studioData.series(...args), beta_current: null, beta_baseline_7d: null,
      points: [{ ...fixturePoint(first, 0), unique_contributors: 1 }],
    }),
    heatmap: emptyHeatmap,
  },
  worst: {
    summaries: worst,
    snapshots: [{ ...snapshot, burst_count: 1234567 }, ...studioData.snapshots.slice(1)],
    yesterday: row => row === worst[0] ? 850 : null,
    series: (...args) => {
      const series = studioData.series(...args);
      if (missingTiers.has(args[1])) {
        return { ...series, points: [], beta_current: null, beta_baseline_7d: null };
      }
      if (args[1] !== first.plan_tier) return series;
      return {
        ...series,
        points: series.points.map((point, i) => ({
          ...point, community_q25_usd: i === 3 ? null : 12345.67 + i * 2,
          ci95_low_usd: null, ci95_high_usd: null,
          unique_contributors: 123456,
        })),
        beta_current: series.beta_current && { ...series.beta_current, pct_per_1m_cached: 0, pct_per_1m_output: 1245.25 },
      };
    },
    heatmap: (...args) => {
      if (missingTiers.has(args[1])) return emptyHeatmap(...args);
      const map = studioData.heatmap(...args);
      const value = 12345.67;
      return {
        ...map, median_usd: value, peak_avg_usd: value, offpeak_avg_usd: value, peak_throttle_pct: 0,
        cells: map.cells.map(cell => ({ ...cell, implied_usd: value, unique_contributors: 123456 })),
      };
    },
  },
  large: {
    ...studioData,
    snapshots: Array.from({ length: 90 }, (_, i) => ({
      ...snapshot, date_utc: new Date(Date.parse(snapshot.date_utc) - i * 86400000).toISOString().slice(0, 10),
    })),
    series: (...args) => {
      const series = studioData.series(...args);
      const hours = Number.parseInt(args[3], 10) * 24;
      const row = studioData.summaries.find(s => s.plan_tier === args[1] && s.window_type === args[2])!;
      return { ...series, points: Array.from({ length: hours }, (_, i) => fixturePoint(row, hours - 1 - i)) };
    },
  },
} satisfies Record<Mode, typeof studioData>;

export function StressStudio({ initialTakeover }: { initialTakeover: boolean }) {
  const [mode, setMode] = useState<Mode>(() => {
    const value = new URLSearchParams(location.search).get("data");
    return choices.find(([id]) => id === value)?.[0] ?? "demo";
  });
  return (
    <div data-stress={mode} className="pb-20">
      <style>{`
        [data-stress] * { transition: none !important; animation: none !important; }
        .fixture-picker { position:fixed; bottom:10px; left:50%; transform:translateX(-50%); z-index:20;
          display:flex; flex-wrap:wrap; justify-content:center; width:max-content; max-width:96vw;
          padding:3px; border-radius:14px; background:#eee; font:12px/1.3 system-ui; }
        .fixture-picker button { padding:6px 8px; border-radius:14px; cursor:pointer; }
        .fixture-picker [aria-pressed=true] { background:white; }
      `}</style>
      <VariantStudio data={sample[mode]} quorum={demoQuorum} initialTakeover={initialTakeover} />
      <div className="fixture-picker" role="group" aria-label="Test data">
        {choices.map(([id, label]) => (
          <button type="button" key={id} aria-pressed={mode === id} onClick={() => {
            const url = new URL(location.href);
            url.searchParams.set("data", id);
            history.replaceState(null, "", url);
            setMode(id);
          }}>{label}</button>
        ))}
      </div>
    </div>
  );
}
