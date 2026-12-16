import { useEffect, useState } from "react";
import type { ProviderTierSummary, TimeRange } from "@quotanerf/shared";
import { fetchHeatmap, fetchTimeseries } from "./api.ts";

function useChart<T>(
  row: ProviderTierSummary | undefined,
  range: TimeRange,
  fetchChart: (params: Parameters<typeof fetchTimeseries>[0], signal: AbortSignal) => Promise<T>,
) {
  const [chart, setChart] = useState<{key: string; value?: T; error?: boolean}>();
  const key = row && [row.provider, row.plan_tier, row.window_type, range].join("/");
  useEffect(() => {
    if (!row || !key) return;
    const controller = new AbortController();
    const params = { provider: row.provider, planTier: row.plan_tier, windowType: row.window_type, range };
    void fetchChart(params, controller.signal).then(value => {
      if (!controller.signal.aborted) setChart({key, value});
    }).catch(() => {
      if (!controller.signal.aborted) setChart({key, error: true});
    });
    return () => controller.abort();
  }, [row, range, key, fetchChart]);
  return chart?.key === key ? chart : undefined;
}

export function useLiveCharts(row: ProviderTierSummary | undefined, range: TimeRange, busy: boolean) {
  const series = useChart(row, range, fetchTimeseries);
  const heatmap = useChart(busy ? row : undefined, "30d", fetchHeatmap);
  return { series: series?.value, heatmap: heatmap?.value ?? null, error: series?.error || heatmap?.error };
}
