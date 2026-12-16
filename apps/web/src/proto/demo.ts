import { percentDelta } from "@quotanerf/shared";
import type { ProviderTierSummary } from "@quotanerf/shared";
import { FIXTURE_SUMMARIES, FIXTURE_METHODOLOGY, FIXTURE_SNAPSHOTS, buildFixtureTimeseries, buildFixtureHeatmap, fixturePoint } from "./fixtureData.ts";

export const demoQuorum = FIXTURE_METHODOLOGY.quorum;
const yesterday = new Map(FIXTURE_SUMMARIES.map(row => [row, fixturePoint(row, 24).community_q25_usd]));
export const studioData = {
  summaries: FIXTURE_SUMMARIES,
  snapshots: FIXTURE_SNAPSHOTS,
  series: buildFixtureTimeseries,
  heatmap: buildFixtureHeatmap,
  yesterday: (row: ProviderTierSummary) => percentDelta(row.latest_community_q25_usd, yesterday.get(row) ?? null),
};
