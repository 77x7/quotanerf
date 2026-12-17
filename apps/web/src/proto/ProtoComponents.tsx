import { memo, useLayoutEffect, useEffect, useMemo, useRef, useState } from "react";
import type {
  BetaWeights,
  HeatmapCell,
  HeatmapResponse,
  ProviderTierSummary,
  TimeseriesPoint,
} from "@quotanerf/shared";
import { SAMPLE_DRY_RUN_JSON } from "./fixtureData.ts";

/* ── Plain-English helpers (mathematically consistent, zero jargon) ──────────── */

export function shortTierLabel(tier: string): string {
  switch (tier) {
    case "claude_max_200":
      return "Ultra ($200)";
    case "claude_max_100":
      return "Max ($100)";
    case "claude_pro_20":
      return "Pro ($20)";
    case "claude_team_premium":
      return "Team Premium ($150)";
    case "claude_team_standard":
      return "Team Standard ($30)";
    case "pro_100":
      return "Pro ($100)";
    case "pro_500":
      return "Pro ($500)";
    case "pro_200":
      return "Pro ($200)";
    case "plus_20":
      return "Plus ($20)";
    case "google_ai_ultra_200":
      return "AI Ultra ($200)";
    case "google_ai_ultra_100":
      return "AI Ultra ($100)";
    case "google_ai_pro_20":
      return "AI Pro ($20)";
    default:
      return tier;
  }
}

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const wholeDollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });

export function countLabel(count: number, noun: string) {
  return `${count.toLocaleString("en-US")} ${noun}${count === 1 ? "" : "s"}`;
}

export function fmtUsd(v: number | null): string {
  return v !== null ? dollars.format(v) : "-";
}

export function fmtUsdCompact(v: number | null): string {
  if (v === null) return "-";
  return v > 0 && v < 1 ? fmtUsd(v) : wholeDollars.format(v);
}

export function fmtDeltaWhole(v: number | null): string {
  if (v === null) return "-";
  const rounded = Math.round(v);
  if (rounded === 0) return "0%";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}%`;
}

export function deltaColor(severity: ProviderTierSummary["alert_severity"]): string {
  if (severity === "community_quorum") {
    return "var(--qn-nerf)";
  }
  return "var(--qn-ink-secondary)";
}

/**
 * Single source of truth for current API-equivalent allowance and % change vs 7d baseline
 * so the headline percentage and supporting dollar amounts always agree mathematically.
 */
export function getConsistentMetrics(summary: ProviderTierSummary) {
  const currentUsd = summary.latest_community_q25_usd;
  const baselineUsd = summary.baseline_7d_usd;
  return { currentUsd, baselineUsd, changePct: summary.delta_vs_7d_pct };
}

export function humanVerdict(summary: ProviderTierSummary) {
  const { currentUsd, baselineUsd, changePct } = getConsistentMetrics(summary);
  const absWhole = changePct !== null ? Math.round(Math.abs(changePct)) : null;
  const isNerf = summary.alert_severity === "community_quorum";
  const watching = summary.alert_severity === "watching";
  const users = summary.unique_contributors_7d;
  const proofLine = `${countLabel(users, "installation")} reported usage.`;
  const allowance = `${fmtUsd(currentUsd)} in tokens`;
  if (currentUsd === null || baselineUsd === null || baselineUsd <= 0) {
    return {
      headline: currentUsd === null ? "No estimate yet" : "Collecting baseline",
      headlineDelta: null,
      plainSentence: currentUsd === null ? "Too few reports for this limit." : allowance,
      proofLine,
      isNerf: false,
    };
  }
  let headline = "No cut detected";
  if (isNerf) {
    headline = absWhole === null ? "Limit cut confirmed" : `${absWhole}% fewer tokens`;
  } else if (watching) {
    headline = absWhole === null ? "Possible cut" : `Down ${absWhole}%, unconfirmed`;
  }
  return {
    headline,
    headlineDelta: isNerf || watching ? null : fmtDeltaWhole(changePct),
    plainSentence: `${allowance} vs. ${fmtUsd(baselineUsd)} over the previous 7 days`,
    proofLine,
    isNerf,
  };
}

/* ── Minimal UI Icons ────────────────────────────────────────────────────────── */

export function ExpandIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M9.5 2.5h4v4" />
      <path d="M13.5 2.5 8.75 7.25" />
      <path d="M6.5 13.5h-4v-4" />
      <path d="M2.5 13.5 7.25 8.75" />
    </svg>
  );
}

export function CollapseIcon() {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 6.5h-4v-4" />
      <path d="M9.5 6.5 14 2" />
      <path d="M2.5 9.5h4v4" />
      <path d="M6.5 9.5 2 14" />
    </svg>
  );
}

/* ── Copy icon + honest async clipboard hook (never fakes success on error) ──── */

export function CopyIconSwap({ copied }: { readonly copied: boolean }) {
  return (
    <span className="qn-icon-swap" data-copied={copied ? "true" : "false"} aria-hidden="true">
      <svg
        className="qn-icon-copy"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
        <path d="M10.5 5.5V3.75A1.25 1.25 0 0 0 9.25 2.5h-5.5A1.25 1.25 0 0 0 2.5 3.75v5.5a1.25 1.25 0 0 0 1.25 1.25H5.5" />
      </svg>
      <svg
        className="qn-icon-check"
        width="14"
        height="14"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M3.25 8.5 6.5 11.75 12.75 4.75" />
      </svg>
    </span>
  );
}

export type CopyStatus = "idle" | "copied" | "manual";

export function useClipboardCopy() {
  const [status, setStatus] = useState<{ readonly key: string | null; readonly state: CopyStatus }>({
    key: null,
    state: "idle",
  });
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const copy = async (text: string, key: string = text, fallbackEl?: HTMLElement | null) => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(text);
      setStatus({ key, state: "copied" });
      timerRef.current = window.setTimeout(() => {
        setStatus((curr) => (curr.key === key ? { key: null, state: "idle" } : curr));
      }, 1500);
    } catch {
      if (fallbackEl && window.getSelection) {
        const range = document.createRange();
        range.selectNodeContents(fallbackEl);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
      setStatus({ key, state: "manual" });
      timerRef.current = window.setTimeout(() => {
        setStatus((curr) => (curr.key === key ? { key: null, state: "idle" } : curr));
      }, 3000);
    }
  };

  return { status, copy };
}

/* ── Frameless Rhythm Bars (patrikarvidsson.com inspired micro-bar strip) ────── */

export function RhythmBars({
  points,
  baselineUsd,
  isNerf,
  bars = 36,
  height = 22,
}: {
  readonly points: ReadonlyArray<TimeseriesPoint>;
  readonly baselineUsd: number | null;
  readonly isNerf: boolean;
  readonly bars?: number;
  readonly height?: number;
}) {
  const sliced = useMemo(() => {
    const vals = points
      .map((p) => p.community_q25_usd)
      .filter((v): v is number => v !== null);
    const tail = vals.slice(-bars);
    if (tail.length < 2) return null;
    const max = Math.max(...tail, baselineUsd ?? 0, 1);
    const min = Math.min(...tail, baselineUsd ?? max) * 0.65;
    const span = Math.max(1e-3, max - min);
    return tail.map((v) => ({
      v,
      h: Math.max(3, Math.round(((v - min) / span) * (height - 2))),
      dropped: baselineUsd !== null && v < baselineUsd * 0.85,
    }));
  }, [points, baselineUsd, bars, height]);

  if (!sliced) return null;
  const barW = 2;
  const gap = 2.25;
  const totalW = Math.ceil(sliced.length * (barW + gap) - gap);

  return (
    <svg
      width={totalW}
      height={height}
      viewBox={`0 0 ${totalW} ${height}`}
      className="block shrink-0"
      aria-label="Recent 7-day quota trend"
    >
      {sliced.map((bar, idx) => (
        <rect
          key={idx}
          x={(idx * (barW + gap)).toFixed(2)}
          style={{ animationDelay: `${idx * 6}ms` }}
          y={height - bar.h}
          width={barW}
          height={bar.h}
          rx={0.5}
          fill={isNerf && bar.dropped ? "var(--qn-nerf)" : "var(--qn-ink)"}
          opacity={isNerf && bar.dropped ? 0.94 : idx >= sliced.length - 5 ? 0.68 : 0.24}
        />
      ))}
    </svg>
  );
}

/* ── Jitter-Free Frameless History Chart (compact + full Graph Takeover mode) ─ */

const monthUtc = new Intl.DateTimeFormat("en-US", { month: "short", timeZone: "UTC" });

function chartDimensions(width: number, expanded: boolean) {
  return {
    H: expanded ? Math.min(360, Math.max(230, width * 0.5)) : 156,
    PAD_R: width < 480 ? 12 : 150,
    PAD_T: expanded ? 22 : 14,
    PAD_B: expanded ? 30 : 22,
  };
}

export function FramelessTrendChart({
  points,
  baseline7dUsd,
  monoClass = "font-adapter-mono",
  expanded = false,
}: {
  readonly points: ReadonlyArray<TimeseriesPoint>;
  readonly baseline7dUsd: number | null;
  readonly monoClass?: string;
  readonly expanded?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const pendingFrame = useRef<number | null>(null);
  const latestX = useRef(0);

  function cancelScrub() {
    if (pendingFrame.current !== null) cancelAnimationFrame(pendingFrame.current);
    pendingFrame.current = null;
  }

  useLayoutEffect(() => cancelScrub, [expanded, points]);

  const chartRef = useRef<HTMLDivElement>(null);
  const [W, setWidth] = useState(400);
  useLayoutEffect(() => {
    const chart = chartRef.current!;
    const measure = () => setWidth(chart.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(chart);
    return () => observer.disconnect();
  }, [expanded]);

  const { H, PAD_R, PAD_T, PAD_B } = chartDimensions(W, expanded);

  const geom = useMemo(() => {
    const ts = points.map((p) => Date.parse(p.bucket_utc));
    let minY = Infinity;
    let maxY = -Infinity;
    const touch = (v: number | null) => {
      if (v === null) return;
      if (v < minY) minY = v;
      if (v > maxY) maxY = v;
    };
    for (const p of points) {
      touch(p.community_q25_usd);
      touch(p.ci95_low_usd);
      touch(p.ci95_high_usd);
    }
    if (!Number.isFinite(maxY)) return null;
    touch(baseline7dUsd);
    const span = Math.max(2, maxY - minY);
    minY = Math.max(0, Math.floor((minY - span * 0.16) / 2) * 2);
    maxY = Math.ceil((maxY + span * 0.16) / 2) * 2;

    const PAD_L = Math.max(36, 10 + fmtUsdCompact(maxY).length * 8);
    const minTs = ts[0]!;
    const maxTs = ts[ts.length - 1]!;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const xOf = (t: number) =>
      maxTs === minTs ? PAD_L + plotW / 2 : PAD_L + ((t - minTs) / (maxTs - minTs)) * plotW;
    const yOf = (v: number) => PAD_T + (1 - (v - minY) / Math.max(1, maxY - minY)) * plotH;

    const q25: Array<{ x: number; y: number }> = [];
    const ciHi: Array<{ x: number; y: number }> = [];
    const ciLo: Array<{ x: number; y: number }> = [];

    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      const x = xOf(ts[i]!);
      if (p.community_q25_usd !== null) q25.push({ x, y: yOf(p.community_q25_usd) });
      if (p.ci95_high_usd !== null && p.ci95_low_usd !== null) {
        ciHi.push({ x, y: yOf(p.ci95_high_usd) });
        ciLo.push({ x, y: yOf(p.ci95_low_usd) });
      }
    }

    const toPath = (arr: ReadonlyArray<{ x: number; y: number }>) =>
      arr.map((c, i) => `${i === 0 ? "M" : "L"}${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");
    const bandPath =
      ciHi.length >= 2
        ? `${toPath(ciHi)} ${[...ciLo].reverse().map((c) => `L${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ")} Z`
        : "";

    const yTickCount = expanded ? 4 : 2;
    const yTicks = Array.from({ length: yTickCount }, (_, i) =>
      minY + ((maxY - minY) * i) / (yTickCount - 1),
    );

    const spanMs = maxTs - minTs;
    const subDaySpan = spanMs > 0 && spanMs < 36 * 60 * 60 * 1000;
    const xFracs = minTs === maxTs ? [0.5] : expanded && W >= 480 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1];
    const xTicks = xFracs.map((frac, idx) => {
      const t = minTs + spanMs * frac;
      const d = new Date(t);
      const hh = String(d.getUTCHours()).padStart(2, "0");
      const mm = String(d.getUTCMinutes()).padStart(2, "0");
      const label = subDaySpan
        ? idx === 0
          ? `${monthUtc.format(d)} ${d.getUTCDate()}, ${hh}:${mm}`
          : `${hh}:${mm} UTC`
        : `${monthUtc.format(d)} ${d.getUTCDate()}`;
      return {
        x: xOf(t),
        label,
        anchor: frac === 0 ? "start" : frac === 1 ? "end" : "middle",
      } as const;
    });

    // Collision-free right-edge direct labels (Users, Last week)
    const last = points[points.length - 1]!;
    const minGap = expanded ? 18 : 14;
    const rawLabels = [
      baseline7dUsd !== null
        ? { id: "base", text: `Last week $${baseline7dUsd.toFixed(0)}`, y: yOf(baseline7dUsd), color: "var(--qn-ink-muted)" }
        : null,
      last.community_q25_usd !== null
        ? { id: "users", text: `Users $${last.community_q25_usd.toFixed(2)}`, y: yOf(last.community_q25_usd), color: "var(--qn-ink)" }
        : null,
    ]
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.y - b.y);

    for (let i = 1; i < rawLabels.length; i++) {
      if (rawLabels[i]!.y - rawLabels[i - 1]!.y < minGap) {
        rawLabels[i]!.y = rawLabels[i - 1]!.y + minGap;
      }
    }

    return {
      ts,
      yTicks,
      xOf,
      yOf,
      q25Path: toPath(q25),
      bandPath,
      xTicks,
      labels: W >= 480 ? rawLabels : [],
      PAD_L,
      plotW,
    };
  }, [points, baseline7dUsd, W, H, PAD_R, PAD_T, PAD_B, expanded]);

  if (!geom) return <div ref={chartRef}>No history for this period yet.</div>;
  const { PAD_L } = geom;

  const activeIdx = hoverIdx !== null && hoverIdx < points.length ? hoverIdx : points.length - 1;
  const pt = points[activeIdx]!;
  const dt = new Date(geom.ts[activeIdx]!);
  const stamp = `${monthUtc.format(dt)} ${String(dt.getUTCDate()).padStart(2, "0")}, ${String(dt.getUTCHours()).padStart(2, "0")}:00`;

  const scrub = (x: number) => {
    const fraction = Math.min(1, Math.max(0, (x - PAD_L) / geom.plotW));
    // The prototype samples at fixed intervals, including both endpoints.
    setHoverIdx(Math.round(fraction * (points.length - 1)));
  };

  const onPointerMove = (event: React.PointerEvent<SVGSVGElement>) => {
    if (event.pointerType !== "mouse" && !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    latestX.current = event.nativeEvent.offsetX;
    if (pendingFrame.current !== null) return;
    pendingFrame.current = requestAnimationFrame(() => {
      pendingFrame.current = null;
      scrub(latestX.current);
    });
  };

  const clearScrub = () => {
    cancelScrub();
    setHoverIdx(null);
  };

  const tickFontSize = 11;

  return (
    <div ref={chartRef}>
      <div
        className={`qn-readout mb-2 flex h-6 items-center justify-between gap-3 overflow-hidden whitespace-nowrap ${monoClass} ${expanded ? "text-[12px]" : "text-[10.5px]"}`}
        style={{ color: "var(--qn-ink-muted)", letterSpacing: "0em" }}
      >
        <div className="flex min-w-0 items-center gap-3.5">
          <span className="inline-block min-w-[96px]" style={{ color: "var(--qn-ink)" }}>
            {stamp}
          </span>
          <span className="inline-block min-w-[13ch]" style={{ color: "var(--qn-ink-secondary)" }}>
            Users {fmtUsd(pt.community_q25_usd)}
          </span>
        </div>
        <span className="shrink-0">{countLabel(pt.unique_contributors, "user")}</span>
      </div>

      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="block h-auto w-full touch-none select-none [&>*]:pointer-events-none"
        style={{ cursor: "crosshair" }}
        role="img"
        aria-label="Token allowance in API dollars over time. Drag or use left and right arrow keys to inspect hours."
        tabIndex={0}
        onPointerDown={(event) => {
          cancelScrub();
          event.currentTarget.setPointerCapture(event.pointerId);
          scrub(event.nativeEvent.offsetX);
        }}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => {
          cancelScrub();
          scrub(event.nativeEvent.offsetX);
        }}
        onPointerCancel={clearScrub}
        onPointerLeave={clearScrub}
        onKeyDown={(evt) => {
          if (evt.key === "ArrowLeft") {
            evt.preventDefault();
            evt.stopPropagation();
            const next = Math.max(0, activeIdx - 1);
            cancelScrub();
            setHoverIdx(next);
          } else if (evt.key === "ArrowRight") {
            evt.preventDefault();
            evt.stopPropagation();
            const next = Math.min(points.length - 1, activeIdx + 1);
            cancelScrub();
            setHoverIdx(next);
          }
        }}
      >
        {/* Y-axis ticks + ultra-faint horizontal guides in expanded takeover mode */}
        {geom.yTicks.map((val, i) => {
          const y = geom.yOf(val);
          return (
            <g key={i}>
              {expanded && i > 0 && i < geom.yTicks.length - 1 && (
                <line
                  x1={PAD_L}
                  x2={W - PAD_R}
                  y1={y}
                  y2={y}
                  stroke="var(--qn-rule)"
                  strokeWidth={1}
                />
              )}
              <text
                x={PAD_L - 8}
                y={y + 3.5}
                textAnchor="end"
                fontSize={tickFontSize}
                fill="var(--qn-ink-muted)"
                className={monoClass}
              >
                {fmtUsdCompact(val)}
              </text>
            </g>
          );
        })}

        {/* Last week baseline hairline */}
        {baseline7dUsd !== null && (
          <line
            x1={PAD_L}
            x2={W - PAD_R}
            y1={geom.yOf(baseline7dUsd)}
            y2={geom.yOf(baseline7dUsd)}
            stroke="var(--qn-rule-strong)"
            strokeWidth={1}
            strokeDasharray="2 4"
          />
        )}

        {geom.bandPath && <path d={geom.bandPath} fill="var(--qn-ink)" opacity={0.055} />}

        {geom.q25Path && (
          <path
            d={geom.q25Path}
            fill="none"
            stroke="var(--qn-ink)"
            strokeWidth={expanded ? 1.85 : 1.5}
            pathLength={1}
            strokeDasharray="1 1"
            strokeLinejoin="round"
            opacity={0.9}
          />
        )}

        {/* Active scrub crosshair */}
        {(hoverIdx !== null || points.length === 1) && (
          <g>
            <line
              x1={geom.xOf(geom.ts[activeIdx]!)}
              x2={geom.xOf(geom.ts[activeIdx]!)}
              y1={PAD_T}
              y2={H - PAD_B}
              stroke="var(--qn-rule-strong)"
              strokeWidth={1}
            />
            {pt.community_q25_usd !== null && (
              <circle
                cx={geom.xOf(geom.ts[activeIdx]!)}
                cy={geom.yOf(pt.community_q25_usd)}
                r={expanded ? 4 : 3}
                fill="var(--qn-ink)"
              />
            )}
          </g>
        )}

        {/* Sparse X-axis dates */}
        {geom.xTicks.map((t, idx) => (
          <text
            key={idx}
            x={t.x}
            y={H - (expanded ? 8 : 5)}
            textAnchor={t.anchor}
            fontSize={tickFontSize}
            fill="var(--qn-ink-muted)"
            className={monoClass}
          >
            {t.label}
          </text>
        ))}

        {/* Collision-free right-edge direct labels with ample PAD_R */}
        {geom.labels.map((lbl) => (
          <text
            key={lbl.id}
            x={W - PAD_R + 10}
            y={lbl.y + 3.5}
            fontSize={tickFontSize}
            fill={lbl.color}
            className={monoClass}
          >
            {lbl.text}
          </text>
        ))}
      </svg>
    </div>
  );
}

/* ── Plain-English 7x24 Busy-Hours Heatmap ───────────────────────────────────── */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const HeatmapRow = memo(function HeatmapRow({
  dIdx, heatmap, selectedHour, expanded, monoClass, setSelected,
}: {
  dIdx: number;
  heatmap: HeatmapResponse;
  selectedHour: number | undefined;
  expanded: boolean;
  monoClass: string;
  setSelected: (slot: number) => void;
}) {
  const day = DAYS[dIdx]!;
  const med = heatmap.median_usd;

  const cellColor = (val: number | null) => {
    if (val === null) return "transparent";
    if (!med) return "#F2F2F3";
    const pct = ((val - med) / med) * 100;
    if (pct <= -12) return "var(--qn-nerf)";
    if (pct <= -5) return "color-mix(in oklch, var(--qn-nerf) 38%, var(--qn-surface))";
    if (pct < 5) return "#F2F2F3";
    if (pct < 12) return "#E4E4E7";
    return "#D4D4D8";
  };

  return (
    <div
      className={`${expanded ? "mb-[4px] gap-[4px]" : "mb-[2px] gap-[2px]"} grid grid-cols-[34px_repeat(24,minmax(0,1fr))] items-center`}
    >
      <span
        className={`${expanded ? "text-[11px]" : "text-[10px]"} ${monoClass}`}
        style={{ color: "var(--qn-ink-muted)", letterSpacing: "0em" }}
      >
        {day}
      </span>
      {Array.from({ length: 24 }, (_, h) => {
        const cell = heatmap.cells[dIdx * 24 + h];
        if (!cell) return <span key={h} />;
        const isSelected = selectedHour === h;
        return (
          <button
            key={h}
            type="button"
            aria-label={`${day} ${String(h).padStart(2, "0")}:00 UTC ${fmtUsd(cell.implied_usd)}`}
            onMouseEnter={() => setSelected(dIdx * 24 + h)}
            onFocus={() => setSelected(dIdx * 24 + h)}
            onClick={() => setSelected(dIdx * 24 + h)}
            className="aspect-square min-h-4 w-full cursor-pointer rounded-[2px] border-0 p-0 transition-shadow duration-100 motion-reduce:transition-none"
            style={{
              backgroundColor: cellColor(cell.implied_usd),
              boxShadow: isSelected
                ? "inset 0 0 0 1px var(--qn-ink)"
                : cell.implied_usd === null
                  ? "inset 0 0 0 1px var(--qn-rule)"
                  : "none",
            }}
          />
        );
      })}
    </div>
  );
});

export function MinimalHeatmap({
  heatmap,
  monoClass = "font-adapter-mono",
  expanded = false,
}: {
  readonly heatmap: HeatmapResponse;
  readonly monoClass?: string;
  readonly expanded?: boolean;
}) {
  const grid = useMemo(() => {
    const cells = Array<HeatmapCell>(168);
    for (const cell of heatmap.cells) cells[cell.day_of_week * 24 + cell.utc_hour] = cell;
    return { ...heatmap, cells };
  }, [heatmap]);
  const [slot, setSlot] = useState<number | null>(null);
  const selected = slot === null ? null : grid.cells[slot];
  if (!heatmap.cells.some(cell => cell.implied_usd !== null)) return <p>Too few reports to compare hours.</p>;
  return (
    <div>
      <div
        className={`qn-heat-readout mb-4 flex min-h-5 flex-wrap items-center gap-x-4 text-[12px] ${monoClass}`}
        style={{ color: "var(--qn-ink-muted)", letterSpacing: "0em" }}
      >
        {selected ? (
          <>
            <span className="text-[var(--qn-ink)]">
              {DAYS[selected.day_of_week]} {String(selected.utc_hour).padStart(2, "0")}:00 UTC
            </span>
            {selected.implied_usd === null ? <span>Too few reports</span> : (
              <>
                <span>{fmtUsd(selected.implied_usd)}</span>
                <span>{countLabel(selected.unique_contributors, "user")}</span>
              </>
            )}
          </>
        ) : (
          <>
            <span>Peak {fmtUsd(heatmap.peak_avg_usd)}</span>
            <span>Off-peak {fmtUsd(heatmap.offpeak_avg_usd)}</span>
          </>
        )}
      </div>

      <div
        onPointerLeave={event => { if (event.pointerType === "mouse") setSlot(null); }}
        onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setSlot(null); }}
      >
        <div className="w-full">
          <div
            className={`mb-1 grid grid-cols-[34px_repeat(24,minmax(0,1fr))] ${expanded ? "gap-[4px] text-[10.5px]" : "gap-[2px] text-[9.5px]"} ${monoClass}`}
            style={{ color: "var(--qn-ink-muted)", letterSpacing: "0em" }}
          >
            <span />
            {Array.from({ length: 24 }, (_, h) => (
              <span key={h} className="text-center">
                {h % 4 === 0 ? String(h).padStart(2, "0") : ""}
              </span>
            ))}
          </div>
          {DAYS.map((day, dIdx) => (
            <HeatmapRow
              key={day}
              dIdx={dIdx}
              expanded={expanded}
              monoClass={monoClass}
              heatmap={grid}
              selectedHour={selected?.day_of_week === dIdx ? selected.utc_hour : undefined}
              setSelected={setSlot}
            />
          ))}
        </div>
      </div>
    </div>
  );
}

/* ── Plain-English Token Cost Table ──────────────────────────────────────────── */

export function MinimalWeightsTable({
  current,
  baseline,
  monoClass = "font-adapter-mono",
}: {
  readonly current: BetaWeights | null;
  readonly baseline: BetaWeights | null;
  readonly monoClass?: string;
}) {
  if (!current) return <p>Too few reports to estimate token costs.</p>;
  const rows = [
    { label: "Your messages", cur: current.pct_per_1m_input, base: baseline?.pct_per_1m_input ?? null },
    { label: "Reused context", cur: current.pct_per_1m_cached, base: baseline?.pct_per_1m_cached ?? null },
    { label: "Saved context", cur: current.pct_per_1m_cache_write, base: baseline?.pct_per_1m_cache_write ?? null },
    { label: "AI replies", cur: current.pct_per_1m_output, base: baseline?.pct_per_1m_output ?? null },
    { label: "AI thinking", cur: current.pct_per_1m_reasoning, base: baseline?.pct_per_1m_reasoning ?? null },
  ];

  return (
    <div>
      <table className="w-full border-collapse text-left text-[13px]">
        <thead>
          <tr className="qn-rule-b" style={{ color: "var(--qn-ink-muted)" }}>
            <th className="py-2 font-normal">Activity</th>
            <th className="py-2 text-right font-normal">Used</th>
            <th className="py-2 text-right font-normal">vs last week</th>
          </tr>
        </thead>
        <tbody className={monoClass} style={{ letterSpacing: "0em" }}>
          {rows.map((r) => {
            const pct = r.base && r.base > 0 ? ((r.cur - r.base) / r.base) * 100 : null;
            const heavier = pct !== null && pct >= 12;
            return (
              <tr key={r.label} className="qn-rule-b">
                <td className="font-unica py-2" style={{ color: "var(--qn-ink)", letterSpacing: "0.14px" }}>
                  {r.label}
                </td>
                <td className="py-2 text-right text-[12px]" style={{ color: "var(--qn-ink)" }}>
                  {r.cur.toFixed(1)}%
                </td>
                <td
                  className="py-2 text-right text-[12px]"
                  style={{ color: heavier ? "var(--qn-nerf)" : "var(--qn-ink-muted)" }}
                >
                  {fmtDeltaWhole(pct)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/* ── Exact --dry-run Example Report Inspector ────────────────────────────────── */

export function DryRunBlock({
  monoClass = "font-adapter-mono",
}: {
  readonly monoClass?: string;
}) {
  return (
    <div className="rounded-[6px] p-4" style={{ background: "var(--qn-surface)" }}>
      <p className="mt-0 mb-2.5 text-[12.5px]" style={{ color: "var(--qn-ink-secondary)" }}>
        Preview your report locally with{" "}
        <code className={monoClass} style={{ color: "var(--qn-ink)", letterSpacing: "0em" }}>
          npx quotanerf --dry-run
        </code>.
      </p>
      <pre
        className={`qn-code-scroll m-0 overflow-x-auto text-[11px] leading-[1.58] ${monoClass}`}
        style={{ color: "var(--qn-ink)", letterSpacing: "0em" }}
      >
        {SAMPLE_DRY_RUN_JSON}
      </pre>
    </div>
  );
}
