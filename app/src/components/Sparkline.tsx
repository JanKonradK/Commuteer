// Sparkline primitive (#265): 64×18 SVG, no axes, a dot on the last value, and a summary
// label for screen readers. Consumed by the train inspector (#124), traffic (#128) and others.

export interface SparklineProps {
  values: readonly number[];
  /** What the series is, e.g. "Delay trend". */
  label: string;
  /** Formats values in the spoken summary (default: rounded number). */
  format?: (v: number) => string;
  width?: number;
  height?: number;
  color?: string;
  strokeWidth?: number;
  className?: string;
}

const defaultFormat = (v: number) => String(Math.round(v * 10) / 10);

/** SVG points for the series, inset so the stroke and end dot are not clipped. */
export function sparklinePoints(values: readonly number[], width: number, height: number, pad = 2): [number, number][] {
  const vs = values.filter(Number.isFinite);
  if (vs.length === 0) return [];
  const min = Math.min(...vs);
  const max = Math.max(...vs);
  const span = max - min;
  const w = width - pad * 2;
  const h = height - pad * 2;
  return vs.map((v, i) => [
    round(pad + (vs.length === 1 ? w : (i / (vs.length - 1)) * w)),
    round(span === 0 ? pad + h / 2 : pad + h - ((v - min) / span) * h),
  ]);
}

export function sparklineSummary(label: string, values: readonly number[], format = defaultFormat): string {
  const vs = values.filter(Number.isFinite);
  if (vs.length === 0) return `${label}: no data`;
  const last = vs[vs.length - 1];
  if (vs.length === 1) return `${label}: ${format(last)}`;
  const first = vs[0];
  const trend = last > first ? "rising" : last < first ? "falling" : "steady";
  return `${label}: ${trend}, now ${format(last)}, range ${format(Math.min(...vs))} to ${format(Math.max(...vs))}`;
}

const round = (n: number) => Math.round(n * 100) / 100;

export function Sparkline({
  values,
  label,
  format,
  width = 64,
  height = 18,
  color = "currentColor",
  strokeWidth = 1.5,
  className,
}: SparklineProps) {
  const pts = sparklinePoints(values, width, height);
  const last = pts[pts.length - 1];
  return (
    <svg
      className={["sparkline", className].filter(Boolean).join(" ")}
      role="img"
      aria-label={sparklineSummary(label, values, format)}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
    >
      {pts.length > 1 && (
        <polyline
          points={pts.map((p) => p.join(",")).join(" ")}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {last && <circle className="sparkline-dot" cx={last[0]} cy={last[1]} r={2} fill={color} />}
    </svg>
  );
}
