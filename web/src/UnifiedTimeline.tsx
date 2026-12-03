import { useMemo, useState } from "react";
import { Pause, Play, SkipBack, SkipForward, ChevronLeft, ChevronRight, SlidersHorizontal } from "lucide-react";
import { fmt, type Event } from "./data";

export type EventModuleFilter = "all" | "Prediction" | "Planning" | "Control" | "STL";

const MODULE_COLORS: Record<string, string> = {
  Prediction: "#f59e0b",
  Planning: "#38bdf8",
  Control: "#fb7185",
  STL: "#c084fc",
  Risk: "#f43f5e",
};

export type TimelineMarker = {
  id: string;
  timeS: number;
  endTimeS?: number;
  module: string;
  title: string;
  targetId?: number | null;
};

export function UnifiedTimeline({
  currentTime,
  duration,
  playing,
  rate,
  markers,
  moduleFilter,
  onModuleFilterChange,
  windowBounds,
  onWindowChange,
  onTogglePlay,
  onSeek,
  onRateChange,
  onSelectEvent,
  adjacentFrames,
  supportWindow = false,
}: {
  currentTime: number;
  duration: number;
  playing: boolean;
  rate: number;
  markers: TimelineMarker[];
  moduleFilter: EventModuleFilter;
  onModuleFilterChange?: (f: EventModuleFilter) => void;
  windowBounds?: [number, number];
  onWindowChange?: (bounds: [number, number]) => void;
  onTogglePlay: () => void;
  onSeek: (timeS: number) => void;
  onRateChange: (rate: number) => void;
  onSelectEvent?: (marker: TimelineMarker) => void;
  supportWindow?: boolean;
  adjacentFrames?: { prev_s: number | null; next_s: number | null };
}) {
  const [windowEditorOpen, setWindowEditorOpen] = useState(false);
  const [draftStart, setDraftStart] = useState("");
  const [draftEnd, setDraftEnd] = useState("");
  const [windowErr, setWindowErr] = useState("");

  const safeDuration = Math.max(0.01, duration);
  const filteredMarkers = useMemo(
    () =>
      moduleFilter === "all"
        ? markers
        : markers.filter((m) => m.module === moduleFilter),
    [markers, moduleFilter],
  );

  const jumpRelativeEvent = (dir: -1 | 1) => {
    if (!filteredMarkers.length) return;
    const sorted = filteredMarkers.slice().sort((a, b) => a.timeS - b.timeS);
    if (dir < 0) {
      const prev = [...sorted].reverse().find((m) => m.timeS < currentTime - 0.08) ?? sorted[0];
      if (onSelectEvent) onSelectEvent(prev);
      else onSeek(prev.timeS);
    } else {
      const next = sorted.find((m) => m.timeS > currentTime + 0.08) ?? sorted[sorted.length - 1];
      if (onSelectEvent) onSelectEvent(next);
      else onSeek(next.timeS);
    }
  };

  const winLeftPct = windowBounds ? (windowBounds[0] / safeDuration) * 100 : 0;
  const winWidthPct = windowBounds
    ? Math.max(0.5, ((windowBounds[1] - windowBounds[0]) / safeDuration) * 100)
    : 100;

  return (
    <div className="unified-timeline" aria-label="统一回放与事件时间轴">
      <div className="unified-timeline__controls">
        <button
          type="button"
          className="unified-timeline__play"
          aria-label={playing ? "暂停回放" : "播放回放"}
          disabled={duration <= 0}
          onClick={onTogglePlay}
        >
          {playing ? <Pause size={14} /> : <Play size={14} />}
        </button>

        <button
          type="button"
          className="unified-timeline__step"
          title="跳至上一个异常事件"
          aria-label="上一个异常事件"
          disabled={!filteredMarkers.length}
          onClick={() => jumpRelativeEvent(-1)}
        >
          <SkipBack size={12} />
        </button>
        <button
          type="button"
          className="unified-timeline__step"
          title="跳至下一个异常事件"
          aria-label="下一个异常事件"
          disabled={!filteredMarkers.length}
          onClick={() => jumpRelativeEvent(1)}
        >
          <SkipForward size={12} />
        </button>

        {adjacentFrames && (["prev_s", "next_s"] as const).map((key) => {
          const t = adjacentFrames[key];
          const label = key === "prev_s" ? "上一帧" : "下一帧";
          return <button key={key} type="button" className="unified-timeline__step"
            title={label} aria-label={label} disabled={t == null}
            onClick={() => t != null && onSeek(t)}>
            {key === "prev_s" ? <ChevronLeft size={13} /> : <ChevronRight size={13} />}
          </button>;
        })}
        <span className="unified-timeline__clock" aria-label="当前回放进度">
          <strong className="unified-timeline__clock-cur">{fmt(currentTime, 2)}</strong>
          <span className="unified-timeline__clock-sep">/</span>
          <span className="unified-timeline__clock-dur">{fmt(duration, 2)} s</span>
        </span>

        <div className="unified-timeline__track-wrap">
          {supportWindow && windowBounds && (
            <div
              className="unified-timeline__window-band"
              style={{ left: `${winLeftPct}%`, width: `${winWidthPct}%` }}
              title={`当前分析窗口：${fmt(windowBounds[0], 1)}–${fmt(windowBounds[1], 1)} s`}
            />
          )}
          <div className="unified-timeline__markers" aria-hidden="true">
            {filteredMarkers.map((m) => {
              const pct = Math.max(0, Math.min(100, (m.timeS / safeDuration) * 100));
              return (
                <button
                  key={m.id}
                  type="button"
                  tabIndex={-1}
                  className="unified-timeline__marker"
                  style={{
                    left: `${pct}%`,
                    background: MODULE_COLORS[m.module] ?? "#fbbf24",
                  }}
                  title={`${m.timeS.toFixed(2)}s · [${m.module}] ${m.title}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (onSelectEvent) onSelectEvent(m);
                    else onSeek(m.timeS);
                  }}
                />
              );
            })}
          </div>
          <input
            type="range"
            className="unified-timeline__slider"
            aria-label="场景回放时间轴"
            min={0}
            max={safeDuration}
            step="any"
            value={Math.min(safeDuration, Math.max(0, currentTime))}
            onChange={(e) => onSeek(Number(e.target.value))}
          />
        </div>

        <select
          aria-label="回放倍速"
          className="unified-timeline__rate"
          value={rate}
          onChange={(e) => onRateChange(Number(e.target.value))}
        >
          {[0.5, 1, 2, 4].map((r) => (
            <option key={r} value={r}>
              {r}×
            </option>
          ))}
        </select>

        {supportWindow && windowBounds && onWindowChange && (
          <button
            type="button"
            className={`unified-timeline__win-btn ${windowEditorOpen ? "is-open" : ""}`}
            onClick={() => {
              setDraftStart(windowBounds[0].toFixed(2));
              setDraftEnd(windowBounds[1].toFixed(2));
              setWindowErr("");
              setWindowEditorOpen((v) => !v);
            }}
          >
            <SlidersHorizontal size={12} aria-hidden="true" />
            窗口 {windowBounds[0].toFixed(1)}–{windowBounds[1].toFixed(1)}s
          </button>
        )}
      </div>

      {onModuleFilterChange && (
        <div className="unified-timeline__subbar">
          <div className="unified-timeline__filters" role="group" aria-label="时间轴事件类型筛选">
            {(
              [
                ["all", "全部"],
                ["Prediction", "预测"],
                ["Planning", "规划"],
                ["Control", "控制"],
                ["STL", "安全规约"],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={moduleFilter === key}
                className={moduleFilter === key ? "is-active" : ""}
                onClick={() => onModuleFilterChange(key)}
              >
                {key !== "all" && (
                  <i style={{ background: MODULE_COLORS[key] }} />
                )}
                {label}
              </button>
            ))}
          </div>

          {windowEditorOpen && supportWindow && windowBounds && onWindowChange && (
            <form
              className="unified-timeline__win-form"
              onSubmit={(e) => {
                e.preventDefault();
                const a = Number(draftStart);
                const b = Number(draftEnd);
                if (!Number.isFinite(a) || !Number.isFinite(b) || a < 0 || b < a || b > duration + 1e-6) {
                  setWindowErr("请输入日志时长范围内的有效起止秒数");
                  return;
                }
                setWindowErr("");
                onWindowChange([a, Math.min(duration, b)]);
                setWindowEditorOpen(false);
              }}
            >
              <label>
                起点
                <input
                  type="number"
                  step="any"
                  aria-label="分析起点秒"
                  value={draftStart}
                  onChange={(e) => setDraftStart(e.target.value)}
                />
              </label>
              <label>
                终点
                <input
                  type="number"
                  step="any"
                  aria-label="分析终点秒"
                  value={draftEnd}
                  onChange={(e) => setDraftEnd(e.target.value)}
                />
              </label>
              <button type="submit">应用窗口</button>
              <button
                type="button"
                onClick={() => {
                  setWindowErr("");
                  onWindowChange([0, duration]);
                  setWindowEditorOpen(false);
                }}
              >
                全场景
              </button>
              {windowErr && <span role="alert">{windowErr}</span>}
            </form>
          )}
        </div>
      )}
    </div>
  );
}

export function apolloEventsToMarkers(events: readonly Event[]): TimelineMarker[] {
  return events.map((e, i) => ({
    id: `${e.module}-${e.source}-${e.t_s}-${i}`,
    timeS: e.t_s,
    module: e.module,
    title: e.title,
    targetId: e.target_id,
  }));
}
