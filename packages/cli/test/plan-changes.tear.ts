import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { buildSettledBurstsWithCarryover } from "../src/burst-builder.ts";
import type { QuotaSnapshotEvent } from "../src/parsers/types.ts";

type Plan = "plus_20" | "pro_200" | null;
type Reading = { op: "read"; plan: Plan; manual: boolean };
type Session = { index: number; anchors: readonly QuotaSnapshotEvent[] };
type Model = { last: Plan; count: number; expected: string[] };

const collector = host<Session, Reading, string[], number>({
  open: () => ({ index: 0, anchors: [] }),
  act(session, reading) {
    const timestamp = Date.UTC(2026, 0, 1, 0, ++session.index);
    const result = buildSettledBurstsWithCarryover({
      provider: "codex",
      machineId: "a1b2c3d4-e5f6-4789-abcd-ef0123456789",
      planTier: reading.manual ? "pro_200" : undefined,
      turns: [],
      quotas: [...session.anchors, {
        provider: "codex",
        window_type: "5h",
        timestamp_ms: timestamp,
        timestamp_iso: new Date(timestamp).toISOString(),
        resets_at_iso: "2026-01-01T05:00:00Z",
        used_percent: session.index * 6,
        detected_plan_tier: reading.plan ?? undefined,
      }],
    });
    session.anchors = result.nextAnchors;
    return result.bursts.map(({payload}) => payload.plan_tier);
  },
  observe: session => session.anchors.length,
});

export default test<Reading, Model, { collector: typeof collector }>({
  id: "plan-changes",
  maxSteps: 10,
  hosts: { collector },
  state: () => ({ last: null, count: 0, expected: [] }),
  choices(): Choice<Reading>[] {
    return [
      choice<Reading>({ op: "read", plan: "plus_20", manual: false }),
      choice<Reading>({ op: "read", plan: "pro_200", manual: false }),
      choice<Reading>({ op: "read", plan: null, manual: false }),
      choice<Reading>({ op: "read", plan: null, manual: true }),
    ];
  },
  act(w, reading) {
    const plan = reading.manual ? "pro_200" : reading.plan === w.state.last ? reading.plan : null;
    w.state.expected = w.state.count > 0 && plan ? [plan] : [];
    w.state.last = reading.plan;
    w.state.count++;
    w.hosts.collector.send(reading);
  },
  reply(w, _sent, tiers) {
    expect(tiers, "stable-tier").toEqual(w.state.expected);
  },
  check(w) {
    expect(w.snapshots.collector, "one-anchor").toEqual(Math.min(w.state.count, 1));
  },
});
