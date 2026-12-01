import { useId, useState } from "react";
import type { Frame, N, Point, Sample } from "./data";
import { fmt } from "./data";

const colors = {
  observed: "#72dcb8",
  trail: "#e5f7ff",
  plan: "#55cff1",
  predicted: "#ffb55f",
  target: "#d9ef64",
};
export function Bev({
  frame,
  target,
  onTarget,
}: {
  frame?: Frame;
  target: N;
  onTarget: (id: number) => void;
}) {
  const [range, setRange] = useState(55);
  const id = useId();
  const ego = frame?.ego;
  const valid = (p: Point): p is Point & { x: number; y: number } =>
    Number.isFinite(p.x) && Number.isFinite(p.y);
  const toScreen = (p: Point) => {
    if (!ego || !valid(ego) || ego.heading == null || !valid(p)) return null;
    const dx = p.x - ego.x,
      dy = p.y - ego.y;
    const scale = 235 / range;
    return [
      350 + (Math.sin(ego.heading) * dx - Math.cos(ego.heading) * dy) * scale,
      250 - (Math.cos(ego.heading) * dx + Math.sin(ego.heading) * dy) * scale,
    ];
  };
  const path = (pts: Point[]) => {
    let start = true;
    return pts
      .map((p) => {
        const xy = toScreen(p);
        if (!xy) {
          start = true;
          return "";
        }
        const command = start ? "M" : "L";
        start = false;
        return command + xy.map((n) => n.toFixed(2)).join(",");
      })
      .join(" ");
  };
  return (
    <div className="ads-bev">
      <div className="ads-bev-head">
        <strong>局部俯视重建</strong>
        <label>
          视距{" "}
          <select
            aria-label="俯视视距"
            value={range}
            onChange={(e) => setRange(Number(e.target.value))}
          >
            {[25, 55, 100].map((n) => (
              <option key={n} value={n}>
                {n} m
              </option>
            ))}
          </select>
        </label>
      </div>
      <svg
        viewBox="0 0 700 360"
        role="img"
        aria-label="基于 Apollo Record 的自车、障碍物及轨迹。自车前方朝上。"
      >
        <defs>
          <pattern
            id={id}
            width={(10 * 235) / range}
            height={(10 * 235) / range}
            x="350"
            y="250"
            patternUnits="userSpaceOnUse"
          >
            <path
              d={`M 0 0 H ${(10 * 235) / range} M 0 0 V ${(10 * 235) / range}`}
              fill="none"
              stroke="#41615c"
              strokeWidth="1.2"
            />
          </pattern>
        </defs>
        <rect width="700" height="360" fill={`url(#${id})`} />
        {ego && valid(ego) && ego.heading != null ? (
          <>
            <path
              d={path(frame?.trail ?? [])}
              className="ads-trace"
              stroke={colors.trail}
            />
            <path
              d={path(frame?.planning?.points ?? [])}
              className="ads-trace"
              stroke={colors.plan}
            />
            {frame?.predictions
              .filter((o) => target === null || o.id === target)
              .map((o) =>
                o.modes.map((m, k) => (
                  <path
                    key={o.id + "-" + k}
                    d={path(m.points)}
                    stroke={colors.predicted}
                    className="ads-trace"
                    strokeDasharray="5 3"
                  >
                    <title>
                      目标 {o.id} · 概率 {fmt(m.probability)}
                    </title>
                  </path>
                )),
              )}
            {frame?.predictions
              .filter((o) => o.id === target && o.observed_track?.length)
              .map((o) => (
                <path
                  key={o.id}
                  d={path(o.observed_track ?? [])}
                  stroke={colors.observed}
                  className="ads-trace"
                  strokeDasharray="2 3"
                />
              ))}
            {frame?.objects.map((o) => {
              const pos = toScreen(o);
              if (
                !pos ||
                pos[0] < -10 ||
                pos[0] > 710 ||
                pos[1] < -10 ||
                pos[1] > 370
              )
                return null;
              const selected = target === o.id;
              return (
                <g
                  key={o.id}
                  onClick={() => onTarget(o.id)}
                  className="ads-object"
                  transform={`translate(${pos[0]} ${pos[1]})`}
                >
                  <title>
                    目标 {o.id} · {fmt(o.speed_mps)} m/s
                  </title>
                  {o.width != null && o.length != null && o.heading != null ? (
                    <rect
                      x={(-o.width * 117.5) / range}
                      y={(-o.length * 117.5) / range}
                      width={(o.width * 235) / range}
                      height={(o.length * 235) / range}
                      transform={`rotate(${((ego.heading! - o.heading) * 180) / Math.PI})`}
                      stroke={selected ? colors.target : "#a8cbc2"}
                      fill={selected ? "#82962e" : "#466961"}
                    />
                  ) : (
                    <circle r="3" fill={selected ? colors.target : "#a8cbc2"} />
                  )}
                  <text
                    x="8"
                    y="-7"
                    fill={selected ? colors.target : "#d9ebe7"}
                  >
                    {o.id}
                  </text>
                </g>
              );
            })}
            <g transform="translate(350 250)">
              <circle r="11" fill="#29484a" stroke={colors.trail} />
              <path d="M0 -8L5 6L0 3L-5 6Z" fill={colors.trail} />
              <text x="16" y="5" fill={colors.trail}>
                自车
              </text>
            </g>
          </>
        ) : (
          <text x="350" y="175" textAnchor="middle" fill="#d5ebe5">
            {frame ? "此时刻缺少自车定位或朝向" : "正在读取回放帧…"}
          </text>
        )}
        <text x="12" y="347" fill="#a9c3b9">
          网格 10 m · 车头朝上
        </text>
      </svg>
      <div className="ads-legend">
        {[
          [colors.trail, "实际轨迹"],
          [colors.plan, "规划轨迹"],
          [colors.predicted, "预测候选"],
          [colors.observed, "目标后续观测"],
        ].map(([c, t]) => (
          <span key={t}>
            <i style={{ background: c }} />
            {t}
          </span>
        ))}
      </div>
    </div>
  );
}

export type Series = { key: keyof Sample; name: string; color: string };
export function Chart({
  samples,
  series,
  unit,
  onSeek,
}: {
  samples: Sample[];
  series: Series[];
  unit: string;
  onSeek: (t: number) => void;
}) {
  const [at, setAt] = useState<number | null>(null);
  const vals = series.flatMap((s) =>
    samples
      .map((p) => p[s.key])
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
  );
  if (!vals.length || !samples.length)
    return <p className="ads-empty">当前窗口缺少可绘制的{unit}数据。</p>;
  const t0 = samples[0].t_s,
    t1 = samples[samples.length - 1].t_s;
  const min = Math.min(...vals),
    max = Math.max(...vals);
  const extent = max - min || Math.max(1, Math.abs(max) * 0.05);
  const low = min - extent * 0.08,
    high = max + extent * 0.08;
  const x = (t: number) => 62 + ((t - t0) / Math.max(t1 - t0, 0.000001)) * 590;
  const y = (v: number) => 18 + ((high - v) / (high - low)) * 118;
  const point = at === null ? null : samples[Math.min(at, samples.length - 1)];
  // SVGs preserve their aspect ratio. Convert through their actual screen transform
  // so a click still selects the correct sample when the chart is letterboxed.
  function nearestSample(svg: SVGSVGElement, clientX: number, clientY: number) {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const position = new DOMPoint(clientX, clientY).matrixTransform(matrix.inverse());
    const t = t0 + Math.max(0, Math.min(1, (position.x - 62) / 590)) * (t1 - t0);
    let nearest = 0;
    for (let i = 1; i < samples.length; i++) {
      if (Math.abs(t - samples[i].t_s) < Math.abs(t - samples[nearest].t_s)) nearest = i;
    }
    return nearest;
  }
  const paths = series.map((s) => {
    let first = true;
    const d = samples
      .map((p) => {
        const v = p[s.key];
        if (typeof v !== "number" || !Number.isFinite(v)) {
          first = true;
          return "";
        }
        const op = first ? "M" : "L";
        first = false;
        return op + x(p.t_s).toFixed(2) + "," + y(v).toFixed(2);
      })
      .join(" ");
    return (
      <g key={s.key}>
        <path d={d} fill="none" stroke={s.color} strokeWidth="2" />
        {samples.length < 3 &&
          samples.map(
            (p, i) =>
              typeof p[s.key] === "number" && (
                <circle
                  key={i}
                  cx={x(p.t_s)}
                  cy={y(Number(p[s.key]))}
                  r="3"
                  fill={s.color}
                />
              ),
          )}
      </g>
    );
  });
  return (
    <div className="ads-chart">
      <div className="ads-legend">
        {series.map((s) => (
          <span key={s.key}>
            <i style={{ background: s.color }} />
            {s.name}
          </span>
        ))}
        <span>{unit}</span>
      </div>
      <svg
        viewBox="0 0 680 166"
        aria-label="窗口测量曲线"
        role="img"
        onPointerMove={(e) => setAt(nearestSample(e.currentTarget, e.clientX, e.clientY))}
        onClick={(e) => {
          const index = nearestSample(e.currentTarget, e.clientX, e.clientY);
          if (index !== null) onSeek(samples[index].t_s);
        }}
      >
        {[low, (low + high) / 2, high].map((v) => (
          <g key={v}>
            <line x1="62" x2="652" y1={y(v)} y2={y(v)} stroke="#c6d6cd" />
            <text x="54" y={y(v) + 3} textAnchor="end">
              {fmt(v, 1)}
            </text>
          </g>
        ))}
        {paths}
        <text x="62" y="158">
          {fmt(t0)} s
        </text>
        <text x="652" y="158" textAnchor="end">
          {fmt(t1)} s
        </text>
        {point && (
          <line
            x1={x(point.t_s)}
            x2={x(point.t_s)}
            y1="16"
            y2="136"
            stroke="#5e7770"
            strokeDasharray="3 3"
          />
        )}
      </svg>
      {point && (
        <button className="ads-sample" onClick={() => onSeek(point.t_s)}>
          定位 {fmt(point.t_s)} s ·{" "}
          {series
            .map(
              (s) =>
                `${s.name} ${fmt(typeof point[s.key] === "number" ? Number(point[s.key]) : null)}`,
            )
            .join(" / ")}
        </button>
      )}
    </div>
  );
}
