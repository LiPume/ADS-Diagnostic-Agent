import { useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw, ZoomIn } from "lucide-react";
import {
  fmt,
  type ApolloEnvironment,
  type ClearanceGeometry,
  type Event,
  type N,
  type Sample,
} from "./data";

export type Series = {
  key: keyof Sample;
  name: string;
  color: string;
  dashed?: boolean;
};

const MODULE_EVENT_COLORS: Record<string, string> = {
  Prediction: "#eab308",
  Planning: "#38bdf8",
  Control: "#fb7185",
  STL: "#c084fc",
};

/**
 * Pure segment builder exported for unit testing:
 * Never coerces null/undefined/NaN to 0, and never bridges across missing samples.
 */
export function buildNonBridgingSegments(
  samples: readonly Sample[],
  key: keyof Sample,
): Array<Array<{ t_s: number; value: number }>> {
  const segments: Array<Array<{ t_s: number; value: number }>> = [];
  let current: Array<{ t_s: number; value: number }> = [];
  const stepEstimates: number[] = [];
  for (let i = 1; i < samples.length; i += 1) {
    const dt = samples[i].t_s - samples[i - 1].t_s;
    if (dt > 0 && Number.isFinite(dt)) stepEstimates.push(dt);
  }
  stepEstimates.sort((a, b) => a - b);
  const medianStep =
    stepEstimates.length > 0 ? stepEstimates[stepEstimates.length >> 1] : Infinity;
  const maxGap = Math.max(1.2, medianStep * 3.2);

  for (let i = 0; i < samples.length; i += 1) {
    const raw = samples[i][key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    if (current.length > 0 && samples[i].t_s - current[current.length - 1].t_s > maxGap) {
      segments.push(current);
      current = [];
    }
    current.push({ t_s: samples[i].t_s, value: raw });
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export function TelemetryChart({
  samples,
  series,
  unit,
  currentTime,
  events = [],
  onSeek,
  onApplyWindow,
}: {
  samples: Sample[];
  series: Series[];
  unit: string;
  currentTime: number;
  events?: Event[];
  onSeek: (t: number) => void;
  onApplyWindow?: (startS: number, endS: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [hiddenKeys, setHiddenKeys] = useState<Set<keyof Sample>>(() => new Set());
  const [zoomRange, setZoomRange] = useState<[number, number] | null>(null);
  const [hoverState, setHoverState] = useState<{
    index: number;
    px: number;
    py: number;
  } | null>(null);
  const [brush, setBrush] = useState<{ startPx: number; endPx: number } | null>(null);
  const dragRef = useRef<{ startPx: number; active: boolean } | null>(null);
  const [size, setSize] = useState({ width: 420, height: 156 });

  useEffect(() => {
    setZoomRange(null);
    setHiddenKeys(new Set());
  }, [series]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const parent = canvas?.parentElement;
    if (!canvas || !parent) return;
    const sync = () => {
      const rect = parent.getBoundingClientRect();
      setSize({
        width: Math.max(260, Math.round(rect.width)),
        height: Math.max(132, Math.round(rect.height)),
      });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(parent);
    return () => ro.disconnect();
  }, []);

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenKeys.has(s.key)),
    [hiddenKeys, series],
  );

  const fullDomain: [number, number] = useMemo(() => {
    if (!samples.length) return [0, 1];
    return [samples[0].t_s, Math.max(samples[0].t_s + 0.01, samples[samples.length - 1].t_s)];
  }, [samples]);

  const domain = zoomRange ?? fullDomain;

  const visibleSamples = useMemo(
    () => samples.filter((s) => s.t_s >= domain[0] - 1e-6 && s.t_s <= domain[1] + 1e-6),
    [domain, samples],
  );

  const yBounds = useMemo(() => {
    const vals = visibleSeries.flatMap((s) =>
      visibleSamples
        .map((p) => p[s.key])
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v)),
    );
    if (!vals.length) return null;
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = max - min || Math.max(0.5, Math.abs(max) * 0.12);
    return { low: min - span * 0.1, high: max + span * 0.12 };
  }, [visibleSamples, visibleSeries]);

  const pad = { left: 44, right: 12, top: 12, bottom: 22 };
  const plotW = Math.max(40, size.width - pad.left - pad.right);
  const plotH = Math.max(40, size.height - pad.top - pad.bottom);

  const xOf = (t: number) =>
    pad.left + ((t - domain[0]) / Math.max(1e-6, domain[1] - domain[0])) * plotW;
  const tOf = (px: number) =>
    domain[0] + Math.max(0, Math.min(1, (px - pad.left) / plotW)) * (domain[1] - domain[0]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(size.width * dpr);
    canvas.height = Math.round(size.height * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, size.width, size.height);

    // Subtle dark cockpit chart backdrop
    const bg = ctx.createLinearGradient(0, 0, 0, size.height);
    bg.addColorStop(0, "#08171a");
    bg.addColorStop(1, "#051012");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, size.width, size.height);

    if (!yBounds || !visibleSamples.length) {
      ctx.fillStyle = "rgba(182, 214, 208, 0.72)";
      ctx.font = '12px Inter, "PingFang SC", sans-serif';
      ctx.textAlign = "center";
      ctx.fillText(`当前窗口无有效 ${unit} 采样数据（缺失值不补零）`, size.width * 0.5, size.height * 0.52);
      return;
    }

    const yOf = (v: number) =>
      pad.top + ((yBounds.high - v) / Math.max(1e-6, yBounds.high - yBounds.low)) * plotH;

    // Horizontal gridlines & Y ticks
    ctx.font = '10px ui-monospace, "SFMono-Regular", monospace';
    ctx.textAlign = "right";
    for (let i = 0; i <= 3; i += 1) {
      const val = yBounds.low + ((yBounds.high - yBounds.low) * i) / 3;
      const gy = yOf(val);
      ctx.strokeStyle = "rgba(116, 173, 168, 0.14)";
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, gy);
      ctx.lineTo(pad.left + plotW, gy);
      ctx.stroke();
      ctx.fillStyle = "rgba(169, 205, 198, 0.74)";
      ctx.fillText(val.toFixed(1), pad.left - 5, gy + 3);
    }

    // X axis labels
    ctx.textAlign = "left";
    ctx.fillStyle = "rgba(169, 205, 198, 0.74)";
    ctx.fillText(`${domain[0].toFixed(1)}s`, pad.left, size.height - 6);
    ctx.textAlign = "center";
    ctx.fillText(`${((domain[0] + domain[1]) * 0.5).toFixed(1)}s`, pad.left + plotW * 0.5, size.height - 6);
    ctx.textAlign = "right";
    ctx.fillText(`${domain[1].toFixed(1)}s`, pad.left + plotW, size.height - 6);

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, pad.top, plotW, plotH);
    ctx.clip();

    // Event interval / timestamp bands
    for (const ev of events) {
      if (ev.t_s < domain[0] || ev.t_s > domain[1]) continue;
      const ex = xOf(ev.t_s);
      const col = MODULE_EVENT_COLORS[ev.module] ?? "#94a3b8";
      ctx.save();
      ctx.strokeStyle = col;
      ctx.globalAlpha = 0.34;
      ctx.setLineDash([2, 3]);
      ctx.beginPath();
      ctx.moveTo(ex, pad.top);
      ctx.lineTo(ex, pad.top + plotH);
      ctx.stroke();
      ctx.globalAlpha = 0.85;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(ex, pad.top + 4, 2.6, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // Data series (strictly non-bridging across null/missing!)
    for (const s of visibleSeries) {
      const segments = buildNonBridgingSegments(visibleSamples, s.key);
      ctx.save();
      ctx.strokeStyle = s.color;
      ctx.fillStyle = s.color;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      if (s.dashed) ctx.setLineDash([5, 3]);

      for (const seg of segments) {
        if (seg.length === 1) {
          ctx.beginPath();
          ctx.arc(xOf(seg[0].t_s), yOf(seg[0].value), 2.8, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        ctx.beginPath();
        seg.forEach((pt, idx) => {
          const px = xOf(pt.t_s);
          const py = yOf(pt.value);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.stroke();
      }
      ctx.restore();
    }

    // Live synchronized playback cursor
    if (currentTime >= domain[0] && currentTime <= domain[1]) {
      const cx = xOf(currentTime);
      ctx.save();
      ctx.strokeStyle = "#78c9ef";
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, pad.top);
      ctx.lineTo(cx, pad.top + plotH);
      ctx.stroke();
      ctx.restore();
    }

    // Crosshair on hover
    if (hoverState && samples[hoverState.index]) {
      const sample = samples[hoverState.index];
      const hx = xOf(sample.t_s);
      ctx.save();
      ctx.strokeStyle = "rgba(235, 248, 245, 0.55)";
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, pad.top);
      ctx.lineTo(hx, pad.top + plotH);
      ctx.moveTo(pad.left, hoverState.py);
      ctx.lineTo(pad.left + plotW, hoverState.py);
      ctx.stroke();
      ctx.setLineDash([]);

      for (const s of visibleSeries) {
        const val = sample[s.key];
        if (typeof val === "number" && Number.isFinite(val)) {
          ctx.fillStyle = s.color;
          ctx.beginPath();
          ctx.arc(hx, yOf(val), 3.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    // Drag zoom brush selection
    if (brush) {
      const left = Math.min(brush.startPx, brush.endPx);
      const width = Math.abs(brush.endPx - brush.startPx);
      ctx.save();
      ctx.fillStyle = "rgba(120, 201, 239, 0.22)";
      ctx.strokeStyle = "rgba(120, 201, 239, 0.85)";
      ctx.fillRect(left, pad.top, width, plotH);
      ctx.strokeRect(left, pad.top, width, plotH);
      ctx.restore();
    }

    ctx.restore();
  }, [
    brush,
    currentTime,
    domain,
    events,
    hoverState,
    pad.left,
    pad.top,
    plotH,
    plotW,
    samples,
    size,
    unit,
    visibleSamples,
    visibleSeries,
    yBounds,
  ]);

  const findNearestIndex = (px: number) => {
    if (!samples.length) return null;
    const t = tOf(px);
    let best = 0;
    for (let i = 1; i < samples.length; i += 1) {
      if (Math.abs(samples[i].t_s - t) < Math.abs(samples[best].t_s - t)) best = i;
    }
    return best;
  };

  const hoveredSample = hoverState ? samples[hoverState.index] : null;

  return (
    <div className="telemetry-chart" data-lenis-prevent-wheel>
      <div className="telemetry-chart__toolbar">
        <div className="telemetry-chart__series" role="group" aria-label="曲线序列开关">
          {series.map((s) => {
            const off = hiddenKeys.has(s.key);
            return (
              <button
                key={String(s.key)}
                type="button"
                className={`telemetry-series-pill ${off ? "is-muted" : ""}`}
                aria-pressed={!off}
                onClick={() =>
                  setHiddenKeys((prev) => {
                    const next = new Set(prev);
                    if (next.has(s.key) && next.size < series.length) next.delete(s.key);
                    else if (next.size < series.length - 1) next.add(s.key);
                    return next;
                  })
                }
              >
                <i style={{ background: s.color }} />
                <span>{s.name}</span>
              </button>
            );
          })}
          <em className="telemetry-chart__unit">{unit}</em>
        </div>

        <div className="telemetry-chart__actions">
          {zoomRange && (
            <>
              {onApplyWindow && (
                <button
                  type="button"
                  onClick={() => onApplyWindow(Number(zoomRange[0].toFixed(2)), Number(zoomRange[1].toFixed(2)))}
                  title="将当前缩放区间设为分析窗口"
                >
                  <ZoomIn size={11} aria-hidden="true" />
                  设为窗口
                </button>
              )}
              <button type="button" onClick={() => setZoomRange(null)} title="重置时间缩放">
                <RotateCcw size={11} aria-hidden="true" />
                全区间
              </button>
            </>
          )}
        </div>
      </div>

      <div className="telemetry-chart__stage">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label="多序列联动时序曲线（单击跳转回放，拖拽框选缩放）"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - rect.left;
            e.currentTarget.setPointerCapture(e.pointerId);
            dragRef.current = { startPx: px, active: true };
          }}
          onPointerMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - rect.left;
            const py = e.clientY - rect.top;
            const idx = findNearestIndex(px);
            if (idx !== null) {
              setHoverState({ index: idx, px, py });
            }
            if (dragRef.current?.active && Math.abs(px - dragRef.current.startPx) > 6) {
              setBrush({ startPx: dragRef.current.startPx, endPx: px });
            }
          }}
          onPointerUp={(e) => {
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const px = e.clientX - rect.left;
            if (dragRef.current && Math.abs(px - dragRef.current.startPx) > 10) {
              const tA = tOf(Math.min(dragRef.current.startPx, px));
              const tB = tOf(Math.max(dragRef.current.startPx, px));
              if (tB - tA >= 0.25) {
                setZoomRange([tA, tB]);
              }
            } else {
              const idx = findNearestIndex(px);
              if (idx !== null) onSeek(samples[idx].t_s);
            }
            dragRef.current = null;
            setBrush(null);
          }}
          onPointerLeave={() => {
            setHoverState(null);
            setBrush(null);
            dragRef.current = null;
          }}
          onWheel={(e) => {
            e.preventDefault();
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            const anchor = tOf(e.clientX - rect.left);
            const factor = e.deltaY > 0 ? 1.2 : 1 / 1.2;
            const span = Math.min(
              fullDomain[1] - fullDomain[0],
              Math.max(0.6, (domain[1] - domain[0]) * factor),
            );
            if (span >= (fullDomain[1] - fullDomain[0]) * 0.98) {
              setZoomRange(null);
              return;
            }
            const ratio = (anchor - domain[0]) / Math.max(1e-6, domain[1] - domain[0]);
            let left = anchor - ratio * span;
            let right = left + span;
            if (left < fullDomain[0]) {
              left = fullDomain[0];
              right = left + span;
            }
            if (right > fullDomain[1]) {
              right = fullDomain[1];
              left = Math.max(fullDomain[0], right - span);
            }
            setZoomRange([left, right]);
          }}
        />

        {hoveredSample && (
          <div className="telemetry-chart__tooltip" aria-live="off">
            <strong>t = {hoveredSample.t_s.toFixed(2)} s</strong>
            {visibleSeries.map((s) => {
              const v = hoveredSample[s.key];
              return (
                <span key={String(s.key)}>
                  <i style={{ background: s.color }} />
                  {s.name}:{" "}
                  <b>{typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)} ${unit}` : "缺失"}</b>
                </span>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Auxiliary 2D Metric Clearance Caliper View:
 * Renders Ego body outline, Target body outline, exact closest-point segment, and measured meters.
 */
export function ClearanceFootprintView({
  clearance,
  targetId,
}: {
  clearance?: ClearanceGeometry | null;
  targetId: N;
}) {
  if (!clearance) {
    return (
      <div className="clearance-caliper-empty">
        等待读取当前时刻几何轮廓…
      </div>
    );
  }
  const targetEntry =
    targetId !== null
      ? clearance.targets[String(targetId)]
      : Object.values(clearance.targets)[0];

  if (!clearance.computable || !targetEntry || !targetEntry.computable) {
    return (
      <div className="clearance-caliper-empty" role="status">
        <strong>两车安全车距暂不可计算</strong>
        <span>{targetEntry?.reason ?? clearance.reason ?? "当前时刻缺少有效车体尺寸、同步时钟或观测目标。"}</span>
      </div>
    );
  }

  const allPts: [number, number][] = [
    ...(clearance.ego_corners ?? []),
    ...(clearance.planned_ego_corners ?? []),
    ...(targetEntry.target_corners ?? []),
  ];
  if (allPts.length < 4) {
    return (
      <div className="clearance-caliper-empty">
        车体轮廓顶点不足，车距示意图暂不可绘制。
      </div>
    );
  }

  const minX = Math.min(...allPts.map((p) => p[0]));
  const maxX = Math.max(...allPts.map((p) => p[0]));
  const minY = Math.min(...allPts.map((p) => p[1]));
  const maxY = Math.max(...allPts.map((p) => p[1]));
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const span = Math.max(12, maxX - minX + 6, (maxY - minY + 6) * 2.1);
  const w = 420;
  const h = 152;
  const scale = Math.min((w - 28) / span, (h - 24) / (span * 0.45));

  const toSvg = ([x, y]: [number, number]) => [
    w * 0.5 + (x - cx) * scale,
    h * 0.5 - (y - cy) * scale,
  ];
  const polyPoints = (pts?: [number, number][] | null) =>
    pts?.map((p) => toSvg(p).map((n) => n.toFixed(1)).join(",")).join(" ") ?? "";

  return (
    <div className="clearance-caliper">
      <div className="clearance-caliper__metrics">
        <span>
          两车实测车距：<strong>{fmt(targetEntry.actual_m, 2)} m</strong>
        </span>
        <span>
          规划预期车距：<strong>{fmt(targetEntry.planned_m, 2)} m</strong>
        </span>
        {targetEntry.predicted_m != null && (
          <span>
            预测目标车距：<strong>{fmt(targetEntry.predicted_m, 2)} m</strong>
          </span>
        )}
      </div>
      <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label="自车与目标外形轮廓及最近距离卡尺">
        {clearance.planned_ego_corners && (
          <polygon
            points={polyPoints(clearance.planned_ego_corners)}
            fill="rgba(90, 169, 255, 0.14)"
            stroke="#5aa9ff"
            strokeWidth="1.4"
            strokeDasharray="4 3"
          />
        )}
        {clearance.ego_corners && (
          <polygon
            points={polyPoints(clearance.ego_corners)}
            fill="rgba(120, 201, 239, 0.25)"
            stroke="#93f5ff"
            strokeWidth="1.8"
          />
        )}
        {targetEntry.target_corners && (
          <polygon
            points={polyPoints(targetEntry.target_corners)}
            fill="rgba(226, 246, 101, 0.22)"
            stroke="#e2f665"
            strokeWidth="1.8"
          />
        )}
        {targetEntry.planned_line && (
          <line
            x1={toSvg(targetEntry.planned_line[0])[0]}
            y1={toSvg(targetEntry.planned_line[0])[1]}
            x2={toSvg(targetEntry.planned_line[1])[0]}
            y2={toSvg(targetEntry.planned_line[1])[1]}
            stroke="#5aa9ff"
            strokeWidth="1.5"
            strokeDasharray="3 3"
          />
        )}
        {targetEntry.actual_line && (
          <>
            <line
              x1={toSvg(targetEntry.actual_line[0])[0]}
              y1={toSvg(targetEntry.actual_line[0])[1]}
              x2={toSvg(targetEntry.actual_line[1])[0]}
              y2={toSvg(targetEntry.actual_line[1])[1]}
              stroke="#ff7b72"
              strokeWidth="2.2"
            />
            <circle
              cx={toSvg(targetEntry.actual_line[0])[0]}
              cy={toSvg(targetEntry.actual_line[0])[1]}
              r="3"
              fill="#93f5ff"
            />
            <circle
              cx={toSvg(targetEntry.actual_line[1])[0]}
              cy={toSvg(targetEntry.actual_line[1])[1]}
              r="3"
              fill="#e2f665"
            />
          </>
        )}
        <text x="10" y={h - 8} fill="#9bc2ba" fontSize="10">
          青色：自车 4.70×2.06m · 虚线：规划同刻外形 · 黄绿：目标 #{targetId ?? "焦点"} · 红线：最近表面距离
        </text>
      </svg>
    </div>
  );
}

/**
 * Miniature real-data trajectory & HD map thumbnail for SceneEntryScreen rail items.
 */
export function ScenePreviewThumb({ env }: { env?: ApolloEnvironment }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !env) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const w = 56;
    const h = 34;
    canvas.width = w * 2;
    canvas.height = h * 2;
    ctx.scale(2, 2);
    ctx.fillStyle = "#08181b";
    ctx.fillRect(0, 0, w, h);

    const egoPts = env.motion.ego;
    if (!egoPts.length) return;
    const minX = env.bounds.min_x;
    const maxX = env.bounds.max_x;
    const minY = env.bounds.min_y;
    const maxY = env.bounds.max_y;
    const spanX = Math.max(20, maxX - minX);
    const spanY = Math.max(12, maxY - minY);
    const s = Math.min((w - 8) / spanX, (h - 8) / spanY);
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const mapPt = (x: number, y: number) => [
      w * 0.5 + (x - cx) * s,
      h * 0.5 - (y - cy) * s,
    ];

    if (env.map.available) {
      ctx.strokeStyle = "rgba(116, 179, 174, 0.35)";
      ctx.lineWidth = 1;
      env.map.lanes.slice(0, 40).forEach((lane) => {
        lane.center.forEach((seg) => {
          ctx.beginPath();
          seg.forEach(([x, y], i) => {
            const [px, py] = mapPt(x, y);
            if (i === 0) ctx.moveTo(px, py);
            else ctx.lineTo(px, py);
          });
          ctx.stroke();
        });
      });
    }

    // Ego path
    ctx.strokeStyle = "#5fd6f4";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    egoPts.forEach((p, i) => {
      const [px, py] = mapPt(p.x, p.y);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.stroke();

    // Representative obstacle dots
    ctx.fillStyle = "#f4be52";
    Object.values(env.motion.obstacles)
      .slice(0, 6)
      .forEach((obs) => {
        const mid = obs.track[obs.track.length >> 1];
        if (mid) {
          const [px, py] = mapPt(mid.x, mid.y);
          ctx.beginPath();
          ctx.arc(px, py, 1.8, 0, Math.PI * 2);
          ctx.fill();
        }
      });
  }, [env]);

  return <canvas ref={canvasRef} className="scene-preview-thumb" aria-hidden="true" />;
}
