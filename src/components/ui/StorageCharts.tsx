import { useState } from 'react';
import { formatBytes, formatCompactNumber, formatExactNumber } from '../../lib/formatters';
import type {
  R2MonthlyStoragePoint,
  R2MonthlyUploadDayPoint,
  R2OperationDayPoint,
} from '../../types/blade';

function shortDayLabel(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length !== 3) return isoDate;
  return `${parts[1]}/${parts[2]}`;
}

export function StorageSizeTrendChart({
  title,
  subtitle,
  points,
  accent = 'emerald',
  unavailableMessage,
  loading = false,
}: {
  title: string;
  subtitle: string;
  points: Array<{ date: string; bytes: number; secondaryLabel?: string }>;
  accent?: 'emerald' | 'red' | 'zinc';
  unavailableMessage: string;
  loading?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const hasChartData = points.length >= 2;
  const maxBytes = Math.max(...points.map((p) => p.bytes), 1);
  const latest = points.length > 0 ? points[points.length - 1] : null;
  const hovered = hoverIdx !== null ? points[hoverIdx] : null;

  const strokeColor =
    accent === 'red' ? '#dc2626' : accent === 'emerald' ? '#059669' : '#09090b';
  const fillColor =
    accent === 'red'
      ? 'rgba(220, 38, 38, 0.12)'
      : accent === 'emerald'
      ? 'rgba(5, 150, 105, 0.12)'
      : 'rgba(9, 9, 11, 0.08)';

  const w = 520;
  const h = 156;
  const padX = 12;
  const padTop = 14;
  const padBottom = 10;
  const plotW = w - padX * 2;
  const plotH = h - padTop - padBottom;

  const coords = points.map((p, idx) => {
    const x =
      points.length <= 1 ? padX + plotW / 2 : padX + (idx / (points.length - 1)) * plotW;
    const y = padTop + plotH - (p.bytes / maxBytes) * plotH;
    return { x, y, point: p };
  });

  const linePath = coords
    .map((c, idx) => `${idx === 0 ? 'M' : 'L'} ${c.x.toFixed(1)} ${c.y.toFixed(1)}`)
    .join(' ');
  const areaPath =
    coords.length > 0
      ? `${linePath} L ${coords[coords.length - 1].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} L ${coords[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`
      : '';

  return (
    <div className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between">
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900">{title}</h4>
          <p className="text-[11px] text-zinc-500 mt-0.5">{subtitle}</p>
        </div>
        <div className="text-right shrink-0">
          <div className="text-sm font-bold text-zinc-950 tabular-nums">
            {loading ? '—' : hovered ? formatBytes(hovered.bytes) : latest ? formatBytes(latest.bytes) : 'Data unavailable'}
          </div>
          <div className="text-[11px] text-zinc-500 tabular-nums">
            {hovered
              ? `${hovered.date}${hovered.secondaryLabel ? ` · ${hovered.secondaryLabel}` : ''}`
              : latest
              ? `Latest (${latest.date})`
              : 'Not provided by API'}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="h-[156px] w-full bg-zinc-100 rounded animate-pulse" />
      ) : !hasChartData ? (
        <div className="h-[156px] w-full border border-dashed border-zinc-200 rounded px-4 flex flex-col items-center justify-center text-center">
          <div className="text-xs font-semibold text-zinc-700">Historical trend not yet available</div>
          <div className="text-[11px] text-zinc-500 mt-1 max-w-sm">{unavailableMessage}</div>
        </div>
      ) : (
        <div>
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="w-full h-[156px] overflow-visible"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {[0.25, 0.5, 0.75, 1].map((frac) => {
              const gy = padTop + plotH * (1 - frac);
              return (
                <line
                  key={frac}
                  x1={padX}
                  x2={w - padX}
                  y1={gy}
                  y2={gy}
                  stroke="#f4f4f5"
                  strokeWidth="1"
                />
              );
            })}
            <path d={areaPath} fill={fillColor} />
            <path
              d={linePath}
              fill="none"
              stroke={strokeColor}
              strokeWidth="2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {coords.map((c, idx) => (
              <circle
                key={c.point.date}
                cx={c.x}
                cy={c.y}
                r={hoverIdx === idx ? 4.5 : 2.5}
                fill={strokeColor}
                stroke="#ffffff"
                strokeWidth="1.5"
              />
            ))}
            {coords.map((c, idx) => {
              const colW = plotW / Math.max(1, coords.length);
              return (
                <rect
                  key={`hit-${c.point.date}`}
                  x={c.x - colW / 2}
                  y={0}
                  width={colW}
                  height={h}
                  fill="transparent"
                  onMouseEnter={() => setHoverIdx(idx)}
                />
              );
            })}
          </svg>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 mt-1 tabular-nums">
            <span>{shortDayLabel(points[0].date)}</span>
            <span>{shortDayLabel(points[Math.floor(points.length / 2)].date)}</span>
            <span>{shortDayLabel(points[points.length - 1].date)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function R2MonthlyStorageChart({
  series,
  loading = false,
}: {
  series: R2MonthlyStoragePoint[];
  loading?: boolean;
}) {
  return (
    <StorageSizeTrendChart
      title="Monthly Storage Usage Trend"
      subtitle="Daily Cloudflare R2 storage snapshots (current UTC billing month)"
      points={series.map((s) => ({
        date: s.date,
        bytes: s.totalBytes,
        secondaryLabel: `${formatExactNumber(s.objectCount)} objects`,
      }))}
      accent="red"
      unavailableMessage="Configure read-only CLOUDFLARE_API_TOKEN on the server to display daily r2StorageAdaptiveGroups snapshots across the current month."
      loading={loading}
    />
  );
}

export function R2DailyUploadsChart({
  series,
  available,
  unavailableReason,
  loading = false,
}: {
  series: R2MonthlyUploadDayPoint[];
  available: boolean;
  unavailableReason?: string;
  loading?: boolean;
}) {
  const [metric, setMetric] = useState<'count' | 'bytes'>('count');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const hasData = available && series.length > 0;
  const values = series.map((d) => (metric === 'count' ? d.totalCount : d.totalBytes));
  const maxVal = Math.max(...values, 1);
  const hovered = hoverIdx !== null ? series[hoverIdx] : null;
  const totalCount = series.reduce((a, d) => a + d.totalCount, 0);
  const totalBytes = series.reduce((a, d) => a + d.totalBytes, 0);

  const w = 520;
  const h = 156;
  const padX = 12;
  const padTop = 14;
  const padBottom = 10;
  const plotW = w - padX * 2;
  const plotH = h - padTop - padBottom;

  return (
    <div className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900">
            Daily Uploads This Month
          </h4>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            New objects created since UTC month start grouped by upload date
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="inline-flex border border-zinc-200 rounded overflow-hidden text-[11px]">
            <button
              type="button"
              onClick={() => setMetric('count')}
              className={`px-2 py-1 font-semibold ${
                metric === 'count' ? 'bg-zinc-950 text-white' : 'bg-white text-zinc-600'
              }`}
            >
              Files
            </button>
            <button
              type="button"
              onClick={() => setMetric('bytes')}
              className={`px-2 py-1 font-semibold ${
                metric === 'bytes' ? 'bg-zinc-950 text-white' : 'bg-white text-zinc-600'
              }`}
            >
              Bytes
            </button>
          </div>
          <div className="text-right tabular-nums">
            <div className="text-sm font-bold text-zinc-950">
              {loading
                ? '—'
                : !available
                ? 'Data unavailable'
                : hovered
                ? metric === 'count'
                  ? `${formatExactNumber(hovered.totalCount)} files`
                  : formatBytes(hovered.totalBytes)
                : metric === 'count'
                ? `${formatExactNumber(totalCount)} files`
                : formatBytes(totalBytes)}
            </div>
            <div className="text-[11px] text-zinc-500">
              {hovered
                ? `${hovered.date} · ${hovered.videoCount}V / ${hovered.thumbnailCount}T / ${hovered.imageCount}I`
                : 'Current billing month'}
            </div>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="h-[156px] w-full bg-zinc-100 rounded animate-pulse" />
      ) : !hasData ? (
        <div className="h-[156px] w-full border border-dashed border-zinc-200 rounded px-4 flex flex-col items-center justify-center text-center">
          <div className="text-xs font-semibold text-zinc-700">
            {available ? 'No new uploads recorded in current billing month' : 'Upload history unavailable'}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1 max-w-sm">
            {unavailableReason ??
              'Prior-month files stay stored across billing months and are counted in total storage, not new monthly uploads.'}
          </div>
        </div>
      ) : (
        <div>
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="w-full h-[156px] overflow-visible"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {[0.25, 0.5, 0.75, 1].map((frac) => {
              const gy = padTop + plotH * (1 - frac);
              return (
                <line
                  key={frac}
                  x1={padX}
                  x2={w - padX}
                  y1={gy}
                  y2={gy}
                  stroke="#f4f4f5"
                  strokeWidth="1"
                />
              );
            })}
            {series.map((d, idx) => {
              const slotW = plotW / Math.max(1, series.length);
              const barW = Math.max(6, Math.min(28, slotW - 4));
              const cx =
                series.length === 1
                  ? padX + plotW / 2
                  : padX + idx * slotW + slotW / 2;
              const val = metric === 'count' ? d.totalCount : d.totalBytes;
              const barH = Math.max(3, (val / maxVal) * plotH);
              const y = padTop + plotH - barH;
              return (
                <g key={d.date}>
                  <rect
                    x={cx - barW / 2}
                    y={y}
                    width={barW}
                    height={barH}
                    rx={2}
                    fill={hoverIdx === idx ? '#dc2626' : '#09090b'}
                  />
                  <rect
                    x={cx - slotW / 2}
                    y={0}
                    width={slotW}
                    height={h}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(idx)}
                  />
                </g>
              );
            })}
          </svg>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 mt-1 tabular-nums">
            <span>{shortDayLabel(series[0].date)}</span>
            <span>{shortDayLabel(series[Math.floor(series.length / 2)].date)}</span>
            <span>{shortDayLabel(series[series.length - 1].date)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function R2OperationsTrendChart({
  series,
  available,
  unavailableReason,
  loading = false,
}: {
  series: R2OperationDayPoint[];
  available: boolean;
  unavailableReason?: string;
  loading?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const hasData = available && series.length > 0;
  const maxVal = Math.max(...series.map((d) => d.classACount + d.classBCount), 1);
  const hovered = hoverIdx !== null ? series[hoverIdx] : null;
  const totalOps = series.reduce((a, d) => a + d.classACount + d.classBCount, 0);

  const w = 520;
  const h = 156;
  const padX = 12;
  const padTop = 14;
  const padBottom = 10;
  const plotW = w - padX * 2;
  const plotH = h - padTop - padBottom;

  return (
    <div className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <div>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900">
            R2 Operations Usage (Class A &amp; B)
          </h4>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            Daily API operations from <span className="font-mono">r2OperationsAdaptiveGroups</span>
          </p>
        </div>
        <div className="text-right tabular-nums">
          <div className="text-sm font-bold text-zinc-950">
            {loading
              ? '—'
              : !available
              ? 'Not provided by API'
              : hovered
              ? `${formatCompactNumber(hovered.classACount + hovered.classBCount)} ops`
              : `${formatCompactNumber(totalOps)} billed ops`}
          </div>
          <div className="text-[11px] text-zinc-500">
            {hovered
              ? `${hovered.date} · A: ${formatCompactNumber(hovered.classACount)} · B: ${formatCompactNumber(hovered.classBCount)}`
              : 'Red = Class A · Zinc = Class B'}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="h-[156px] w-full bg-zinc-100 rounded animate-pulse" />
      ) : !hasData ? (
        <div className="h-[156px] w-full border border-dashed border-zinc-200 rounded px-4 flex flex-col items-center justify-center text-center">
          <div className="text-xs font-semibold text-zinc-700">
            {available ? 'No R2 operations recorded this month' : 'Operation time-series unavailable'}
          </div>
          <div className="text-[11px] text-zinc-500 mt-1 max-w-sm">
            {unavailableReason ??
              'Configure read-only CLOUDFLARE_API_TOKEN to query Class A (writes/lists) and Class B (reads) daily operation counts.'}
          </div>
        </div>
      ) : (
        <div>
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="w-full h-[156px] overflow-visible"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {[0.25, 0.5, 0.75, 1].map((frac) => {
              const gy = padTop + plotH * (1 - frac);
              return (
                <line
                  key={frac}
                  x1={padX}
                  x2={w - padX}
                  y1={gy}
                  y2={gy}
                  stroke="#f4f4f5"
                  strokeWidth="1"
                />
              );
            })}
            {series.map((d, idx) => {
              const slotW = plotW / Math.max(1, series.length);
              const barW = Math.max(6, Math.min(26, slotW - 4));
              const cx =
                series.length === 1
                  ? padX + plotW / 2
                  : padX + idx * slotW + slotW / 2;
              const total = d.classACount + d.classBCount;
              const hTotal = Math.max(2, (total / maxVal) * plotH);
              const hA = total > 0 ? (d.classACount / total) * hTotal : 0;
              const hB = Math.max(0, hTotal - hA);
              const yB = padTop + plotH - hTotal;
              const yA = padTop + plotH - hA;
              return (
                <g key={d.date}>
                  {hB > 0 && (
                    <rect
                      x={cx - barW / 2}
                      y={yB}
                      width={barW}
                      height={hB}
                      fill={hoverIdx === idx ? '#3f3f46' : '#18181b'}
                    />
                  )}
                  {hA > 0 && (
                    <rect
                      x={cx - barW / 2}
                      y={yA}
                      width={barW}
                      height={hA}
                      fill="#dc2626"
                    />
                  )}
                  <rect
                    x={cx - slotW / 2}
                    y={0}
                    width={slotW}
                    height={h}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(idx)}
                  />
                </g>
              );
            })}
          </svg>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 mt-1 tabular-nums">
            <span>{shortDayLabel(series[0].date)}</span>
            <span>{shortDayLabel(series[Math.floor(series.length / 2)].date)}</span>
            <span>{shortDayLabel(series[series.length - 1].date)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function SupabaseApiRequestsChart({
  series,
  loading = false,
}: {
  series: Array<{ date: string; requests: number }>;
  loading?: boolean;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const hasData = series.length >= 2;
  const maxVal = Math.max(...series.map((d) => d.requests), 1);
  const hovered = hoverIdx !== null ? series[hoverIdx] : null;
  const total = series.reduce((a, d) => a + d.requests, 0);

  const w = 520;
  const h = 156;
  const padX = 12;
  const padTop = 14;
  const padBottom = 10;
  const plotW = w - padX * 2;
  const plotH = h - padTop - padBottom;

  return (
    <div className="bg-white border border-zinc-200 rounded-lg p-5 flex flex-col justify-between">
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h4 className="text-xs font-bold uppercase tracking-wider text-zinc-900">
            Supabase API Requests Trend
          </h4>
          <p className="text-[11px] text-zinc-500 mt-0.5">
            Verified Management API request count telemetry
          </p>
        </div>
        <div className="text-right tabular-nums">
          <div className="text-sm font-bold text-zinc-950">
            {loading
              ? '—'
              : !hasData
              ? 'Not provided by API'
              : hovered
              ? `${formatExactNumber(hovered.requests)} reqs`
              : `${formatCompactNumber(total)} reqs`}
          </div>
          <div className="text-[11px] text-zinc-500">
            {hovered ? hovered.date : hasData ? 'Daily request counts' : 'Requires analytics scope'}
          </div>
        </div>
      </div>

      {loading ? (
        <div className="h-[156px] w-full bg-zinc-100 rounded animate-pulse" />
      ) : !hasData ? (
        <div className="h-[156px] w-full border border-dashed border-zinc-200 rounded px-4 flex flex-col items-center justify-center text-center">
          <div className="text-xs font-semibold text-zinc-700">API request history unavailable</div>
          <div className="text-[11px] text-zinc-500 mt-1 max-w-sm">
            Not provided by API. Configure a Supabase Personal Access Token with{' '}
            <span className="font-mono">analytics_usage_read</span> on the server.
          </div>
        </div>
      ) : (
        <div>
          <svg
            viewBox={`0 0 ${w} ${h}`}
            className="w-full h-[156px] overflow-visible"
            onMouseLeave={() => setHoverIdx(null)}
          >
            {series.map((d, idx) => {
              const slotW = plotW / Math.max(1, series.length);
              const barW = Math.max(6, Math.min(28, slotW - 4));
              const cx = padX + idx * slotW + slotW / 2;
              const barH = Math.max(3, (d.requests / maxVal) * plotH);
              const y = padTop + plotH - barH;
              return (
                <g key={d.date}>
                  <rect
                    x={cx - barW / 2}
                    y={y}
                    width={barW}
                    height={barH}
                    rx={2}
                    fill={hoverIdx === idx ? '#059669' : '#09090b'}
                  />
                  <rect
                    x={cx - slotW / 2}
                    y={0}
                    width={slotW}
                    height={h}
                    fill="transparent"
                    onMouseEnter={() => setHoverIdx(idx)}
                  />
                </g>
              );
            })}
          </svg>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 mt-1 tabular-nums">
            <span>{shortDayLabel(series[0].date)}</span>
            <span>{shortDayLabel(series[Math.floor(series.length / 2)].date)}</span>
            <span>{shortDayLabel(series[series.length - 1].date)}</span>
          </div>
        </div>
      )}
    </div>
  );
}
