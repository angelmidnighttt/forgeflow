'use client';

import type { MetricData } from '@forgeflow/contracts';
import { useEffect, useMemo, useRef, useState, type PointerEvent } from 'react';

/** Categorical slots, in their fixed order (globals.css .viz-root): series i wears slot i. */
const SLOTS = [1, 2, 3, 4, 5].map((n) => `var(--viz-series-${n})`);

const HEIGHT = 200;
const MARGIN = { top: 20, right: 16, bottom: 26, left: 48 };

const time = new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit' });
const timeWithSeconds = new Intl.DateTimeFormat('vi-VN', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});
const plain = new Intl.NumberFormat('vi-VN', { maximumSignificantDigits: 4 });
const compact = new Intl.NumberFormat('vi-VN', {
  notation: 'compact',
  maximumSignificantDigits: 3,
});

export function formatValue(value: number | null): string {
  if (value === null) return '—';
  return Math.abs(value) >= 10_000 ? compact.format(value) : plain.format(value);
}

/** `name=value, …` of labels, without the metric name. */
function describeLabels(labels: Record<string, string>, skip: ReadonlySet<string>): string {
  return Object.entries(labels)
    .filter(([name]) => name !== '__name__' && !skip.has(name))
    .map(([name, value]) => `${name}=${value}`)
    .join(', ');
}

const NONE: ReadonlySet<string> = new Set();

/**
 * Names for the series: only the labels that tell them apart. The labels they all share are said
 * once (`shared`); a lone series is named by all its labels there.
 */
export function seriesNames(series: MetricData['series']): { names: string[]; shared: string } {
  const [first] = series;
  if (!first) return { names: [], shared: '' };
  if (series.length === 1) {
    const all = describeLabels(first.labels, NONE);
    return { names: [all || 'giá trị'], shared: all };
  }
  const common = Object.keys(first.labels).filter((name) =>
    series.every((s) => s.labels[name] === first.labels[name]),
  );
  return {
    names: series.map((s, i) => describeLabels(s.labels, new Set(common)) || `series ${i + 1}`),
    shared: describeLabels(
      Object.fromEntries(common.map((name) => [name, first.labels[name]!])),
      NONE,
    ),
  };
}

/** Round moments (every 1, 2, 5, 10, 15, 30 or 60 minutes) for about `count` x-axis ticks. */
function timeTicks(start: number, end: number, count: number): number[] {
  const span = end - start;
  const step = [60, 120, 300, 600, 900, 1800, 3600].find((s) => span / s <= count) ?? 3600;
  const ticks: number[] = [];
  for (let t = Math.ceil(start / step) * step; t <= end; t += step) ticks.push(t);
  return ticks;
}

/** About `count` round tick values covering [min, max]. */
function niceTicks(min: number, max: number, count = 4): number[] {
  if (min === max) {
    const pad = Math.abs(min) || 1;
    min -= pad;
    max += pad;
  }
  const raw = (max - min) / count;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * magnitude).find((s) => s >= raw) ?? raw;
  // From the step at or below `min` to the first at or above `max`, so no line leaves the plot.
  const ticks: number[] = [];
  for (let v = Math.floor(min / step) * step; ; v += step) {
    ticks.push(Number(v.toPrecision(12)));
    if (v >= max || ticks.length > 20) break;
  }
  return ticks;
}

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

export interface ChartMarker {
  at: string;
  label: string;
  kind: 'incident' | 'deployment';
}

/**
 * The series of one metric query as lines over the investigation window, with the incident's
 * start and the deployments marked. Hover (or focus and arrow keys) reads every series at a
 * moment; the table below holds every value without hovering.
 */
export function MetricChart({
  data,
  windowStart,
  windowEnd,
  markers,
  title,
}: {
  data: MetricData;
  windowStart: string;
  windowEnd: string;
  markers: ChartMarker[];
  title: string;
}) {
  const { ref, width } = useWidth<HTMLDivElement>();
  const [active, setActive] = useState<number | null>(null);
  const start = new Date(windowStart).getTime() / 1000;
  const end = new Date(windowEnd).getTime() / 1000;

  /** Every timestamp of any series, in order: what the crosshair snaps to. */
  const moments = useMemo(
    () =>
      [...new Set(data.series.flatMap((s) => s.points.map(([at]) => at)))].sort((a, b) => a - b),
    [data],
  );
  const valueAt = useMemo(
    () => data.series.map((s) => new Map(s.points.map(([at, value]) => [at, value] as const))),
    [data],
  );
  const values = data.series.flatMap((s) => s.points.flatMap(([, v]) => (v === null ? [] : [v])));
  const ticks = niceTicks(Math.min(0, ...values), Math.max(...values, 0));
  const yMin = ticks[0]!;
  const yMax = ticks[ticks.length - 1]!;

  const plotWidth = Math.max(0, width - MARGIN.left - MARGIN.right);
  const plotHeight = HEIGHT - MARGIN.top - MARGIN.bottom;
  const x = (seconds: number) =>
    MARGIN.left + ((seconds - start) / Math.max(1, end - start)) * plotWidth;
  const y = (value: number) =>
    MARGIN.top + plotHeight - ((value - yMin) / Math.max(1e-12, yMax - yMin)) * plotHeight;

  // Lines break where a sample is missing.
  const paths = data.series.map((s) => {
    let d = '';
    let pen = false;
    for (const [at, value] of s.points) {
      if (value === null || at < start || at > end) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(at).toFixed(1)},${y(value).toFixed(1)}`;
      pen = true;
    }
    return d;
  });

  const xTicks = useMemo(() => timeTicks(start, end, width < 420 ? 3 : 6), [start, end, width]);
  const { names, shared } = useMemo(() => seriesNames(data.series), [data]);

  function nearest(clientX: number, box: DOMRect): number | null {
    if (moments.length === 0) return null;
    const seconds =
      start + ((clientX - box.left - MARGIN.left) / Math.max(1, plotWidth)) * (end - start);
    let best = 0;
    for (let i = 1; i < moments.length; i += 1) {
      if (Math.abs(moments[i]! - seconds) < Math.abs(moments[best]! - seconds)) best = i;
    }
    return best;
  }

  function onPointerMove(event: PointerEvent<SVGRectElement>) {
    const svg = event.currentTarget.ownerSVGElement;
    if (svg) setActive(nearest(event.clientX, svg.getBoundingClientRect()));
  }

  const activeAt = active !== null ? moments[active] : undefined;
  const tooltipLeft = activeAt !== undefined ? x(activeAt) : 0;
  const multi = data.series.length > 1;

  return (
    <div className="viz-root flex flex-col gap-2">
      <div ref={ref} className="relative w-full">
        {width > 0 ? (
          <svg
            width={width}
            height={HEIGHT}
            role="img"
            aria-label={`Biểu đồ ${title}`}
            tabIndex={0}
            className="outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            onKeyDown={(event) => {
              if (moments.length === 0) return;
              if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                event.preventDefault();
                const step = event.key === 'ArrowRight' ? 1 : -1;
                setActive((i) =>
                  Math.min(moments.length - 1, Math.max(0, (i ?? moments.length - 1) + step)),
                );
              }
              if (event.key === 'Escape') setActive(null);
            }}
            onBlur={() => setActive(null)}
          >
            {/* Gridlines and y ticks. */}
            {ticks.map((tick) => (
              <g key={tick}>
                <line
                  x1={MARGIN.left}
                  x2={MARGIN.left + plotWidth}
                  y1={y(tick)}
                  y2={y(tick)}
                  stroke={tick === 0 ? 'var(--viz-axis)' : 'var(--viz-grid)'}
                  strokeWidth={1}
                  shapeRendering="crispEdges"
                />
                <text
                  x={MARGIN.left - 8}
                  y={y(tick)}
                  dy="0.32em"
                  textAnchor="end"
                  fontSize={11}
                  fill="var(--viz-text-secondary)"
                  style={{ fontVariantNumeric: 'tabular-nums' }}
                >
                  {formatValue(tick)}
                </text>
              </g>
            ))}
            {xTicks.map((tick) => (
              <text
                key={tick}
                x={x(tick)}
                y={HEIGHT - 8}
                textAnchor="middle"
                fontSize={11}
                fill="var(--viz-text-secondary)"
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {time.format(new Date(tick * 1000))}
              </text>
            ))}

            {/* The incident's start and the deployments. */}
            {markers.map((marker) => {
              const at = new Date(marker.at).getTime() / 1000;
              if (at < start || at > end) return null;
              const mx = x(at);
              const incident = marker.kind === 'incident';
              return (
                <g key={`${marker.kind}-${marker.at}`}>
                  <title>{marker.label}</title>
                  <line
                    x1={mx}
                    x2={mx}
                    y1={MARGIN.top - 4}
                    y2={MARGIN.top + plotHeight}
                    stroke={incident ? 'var(--viz-text-primary)' : 'var(--viz-text-secondary)'}
                    strokeOpacity={incident ? 0.7 : 0.6}
                    strokeWidth={1}
                    shapeRendering="crispEdges"
                  />
                  {incident ? (
                    <text
                      x={mx + 4}
                      y={MARGIN.top - 8}
                      fontSize={11}
                      fill="var(--viz-text-primary)"
                    >
                      Bắt đầu
                    </text>
                  ) : (
                    <path
                      d={`M${mx},${MARGIN.top + plotHeight - 5} l4,4 l-4,4 l-4,-4 z`}
                      fill="var(--viz-text-secondary)"
                    />
                  )}
                </g>
              );
            })}

            {paths.map((d, i) => (
              <path
                key={i}
                d={d}
                fill="none"
                stroke={SLOTS[i]}
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            ))}

            {activeAt !== undefined ? (
              <g pointerEvents="none">
                <line
                  x1={x(activeAt)}
                  x2={x(activeAt)}
                  y1={MARGIN.top}
                  y2={MARGIN.top + plotHeight}
                  stroke="var(--viz-axis)"
                  strokeWidth={1}
                  shapeRendering="crispEdges"
                />
                {data.series.map((_, i) => {
                  const value = valueAt[i]!.get(activeAt);
                  if (value === undefined || value === null) return null;
                  return (
                    <circle
                      key={i}
                      cx={x(activeAt)}
                      cy={y(value)}
                      r={4}
                      fill={SLOTS[i]}
                      stroke="var(--viz-surface)"
                      strokeWidth={2}
                    />
                  );
                })}
              </g>
            ) : null}

            {/* The hit area: the whole plot, so the pointer only aims at a moment. */}
            <rect
              x={MARGIN.left}
              y={MARGIN.top}
              width={plotWidth}
              height={plotHeight}
              fill="transparent"
              onPointerMove={onPointerMove}
              onPointerLeave={() => setActive(null)}
            />
          </svg>
        ) : (
          <div style={{ height: HEIGHT }} />
        )}
        {activeAt !== undefined ? (
          <div
            className="pointer-events-none absolute top-0 z-10 flex min-w-36 flex-col gap-1 rounded-md border bg-popover px-2.5 py-2 text-xs shadow-md"
            style={
              tooltipLeft > width / 2
                ? { right: width - tooltipLeft + 12 }
                : { left: tooltipLeft + 12 }
            }
          >
            <span className="text-muted-foreground">
              {timeWithSeconds.format(new Date(activeAt * 1000))}
            </span>
            {data.series.map((s, i) => (
              <span key={i} className="flex items-center gap-2">
                <span
                  aria-hidden
                  className="inline-block h-0.5 w-3 rounded-full"
                  style={{ background: SLOTS[i] }}
                />
                <span className="font-semibold tabular-nums">
                  {formatValue(valueAt[i]!.get(activeAt) ?? null)}
                </span>
                {multi ? (
                  <span className="max-w-56 truncate text-muted-foreground">{names[i]}</span>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {multi ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          {data.series.map((s, i) => (
            <li key={i} className="flex items-center gap-1.5">
              <span
                aria-hidden
                className="inline-block h-0.5 w-3 rounded-full"
                style={{ background: SLOTS[i] }}
              />
              <span className="break-all">{names[i]}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {shared ? (
        <p className="text-xs break-all text-muted-foreground">
          {multi ? 'Chung cho các series: ' : 'Series: '}
          {shared}
        </p>
      ) : null}
      {markers.some((m) => m.kind === 'deployment') ? (
        <p className="text-xs text-muted-foreground">
          ◆ trên trục thời gian: lần deploy (rê chuột lên đường dọc để xem phiên bản).
        </p>
      ) : null}

      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground select-none">
          Xem dạng bảng
        </summary>
        <div className="mt-2 max-h-64 overflow-auto rounded-md border">
          <table className="w-full text-left tabular-nums">
            <thead className="sticky top-0 bg-muted">
              <tr>
                <th className="px-2 py-1 font-medium">Thời gian</th>
                {data.series.map((s, i) => (
                  <th key={i} className="px-2 py-1 font-medium">
                    {multi ? names[i] : 'Giá trị'}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {moments.map((at) => (
                <tr key={at} className="border-t">
                  <td className="px-2 py-1 text-muted-foreground">
                    {timeWithSeconds.format(new Date(at * 1000))}
                  </td>
                  {valueAt.map((byTime, i) => (
                    <td key={i} className="px-2 py-1">
                      {formatValue(byTime.get(at) ?? null)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
