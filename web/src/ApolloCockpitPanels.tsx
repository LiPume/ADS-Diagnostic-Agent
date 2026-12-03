import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Bot,
  CheckCircle2,
  Clock3,
  Code2,
  Cpu,
  Download,
  ExternalLink,
  History as HistoryIcon,
  Loader2,
  MapPin,
  Pin,
  PinOff,
  RotateCcw,
  ScanSearch,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { ClearanceFootprintView, TelemetryChart, type Series } from "./Plots";
import { humanizeReportText } from "./reportAdapter";
import type { EventModuleFilter } from "./UnifiedTimeline";
import {
  evaluateForecastAtHorizon,
  fmt,
  formatSpeed,
  isAnomaly,
  speedKmh,
  stlReportStatus,
  stlReportDetail,
  request,
  scenePath,
  url,
  type Analysis,
  type Event,
  type Frame,
  type HistoricalHintRun,
  type Job,
  type ModelConfigSnapshot,
  type N,
  type PinnedPrediction,
  type Report,
  type Scene,
} from "./data";

export type ApolloModuleTab = "prediction" | "planning" | "control";
export type ApolloChartTab = "pred_error" | "clearance" | "speed" | "caliper";

export const MODULE_DISPLAY_ZH: Record<string, string> = {
  Prediction: "预测模块",
  Planning: "规划模块",
  Control: "控制模块",
  Perception: "感知模块",
  Localization: "定位模块",
  STL: "安全规约",
};

export function moduleToZh(mod: string | null | undefined): string {
  if (!mod) return "待进一步确认";
  return MODULE_DISPLAY_ZH[mod] ?? mod;
}

const DECISION_ZH: Record<string, string> = {
  LEFT_NUDGE: "向左绕障",
  RIGHT_NUDGE: "向右绕障",
  STOP: "停车避让",
  YIELD: "减速让行",
  FOLLOW: "跟车行驶",
  OVERTAKE: "加速超车",
  IGNORE: "忽略目标",
  SIDE_PASS: "侧向绕行",
};

function decisionToZh(raw: string | null | undefined): string {
  if (!raw) return "";
  const up = raw.trim().toUpperCase();
  for (const [k, zh] of Object.entries(DECISION_ZH)) {
    if (up.includes(k)) return zh;
  }
  return raw;
}

function statusToZh(raw: string | null | undefined): string {
  if (!raw) return "暂无数据";
  const up = raw.trim().toUpperCase();
  if (up === "OK") return "运行正常";
  if (up.includes("PLANNING_ERROR")) return "规划失败";
  if (up.includes("CONTROL")) return "控制异常";
  if (up.includes("ERROR")) return "状态异常";
  return raw;
}

const TOOL_NAME_ZH: Record<string, string> = {
  trace_consumption_chain: "核验跨模块数据传递链",
  get_speed_alignment_snapshot: "比对规划、控制与实测车速",
  get_obstacle_forecast_detail: "检查目标预测轨迹与实测偏差",
  inspect_module_window: "核查模块时间窗输出",
  run_diagnostic_skill: "执行专项模块核验",
  submit_final_diagnosis: "汇总并提交最终诊断结论",
};

function toolNameToZh(name: string): string {
  return TOOL_NAME_ZH[name] ?? name;
}

const CHART_SERIES: Record<Exclude<ApolloChartTab, "caliper">, { unit: string; series: Series[] }> = {
  pred_error: {
    unit: "m",
    series: [
      { key: "prediction_error_3s_m", name: "3s 预测偏差", color: "#fb923c" },
      { key: "prediction_error_m", name: "1s 预测偏差", color: "#38bdf8" },
    ],
  },
  clearance: {
    unit: "m",
    series: [
      { key: "clearance_m", name: "两车实测车距", color: "#34d399" },
      { key: "plan_clearance_m", name: "规划预期车距", color: "#60a5fa", dashed: true },
      { key: "predicted_clearance_m", name: "规划对预测", color: "#facc15", dashed: true },
    ],
  },
  speed: {
    unit: "km/h",
    series: [
      { key: "actual_speed_mps", name: "实测车速", color: "#34d399" },
      { key: "plan_speed_mps", name: "规划参考", color: "#38bdf8" },
      { key: "control_speed_ref", name: "控制参考", color: "#fb923c", dashed: true },
    ],
  },
};

const SKILL_STATUS_LABELS: Record<string, { text: string; tone: "err" | "ok" | "muted" }> = {
  anomalous: { text: "检测到异常", tone: "err" },
  passed: { text: "通过", tone: "ok" },
  normal: { text: "正常", tone: "ok" },
  not_applicable: { text: "不适用", tone: "muted" },
  insufficient_data: { text: "数据不足", tone: "muted" },
};

const STL_STATUS_LABELS: Record<string, { text: string; tone: "err" | "ok" | "muted" }> = {
  PASS: { text: "通过", tone: "ok" },
  FAIL: { text: "违反", tone: "err" },
  SAMPLE_PASS: { text: "采样通过", tone: "ok" },
  PARTIAL: { text: "部分可判", tone: "muted" },
  UNKNOWN: { text: "无法判定", tone: "muted" },
  NOT_APPLICABLE: { text: "不适用", tone: "muted" },
};

export function ApolloModuleEvidencePanel({
  scene,
  frame,
  frameLoading = false,
  analysis,
  selectedTargetId,
  onSelectTarget,
  moduleTab,
  onModuleTabChange,
  pinnedPrediction,
  onTogglePinPrediction,
  forecastHorizonS,
  onChangeForecastHorizon,
  selectedModeIdx,
  onSelectModeIdx,
  onSeek,
  onOpenRawModal,
  onSceneAssetsUpdated,
}: {
  scene?: Scene;
  frame?: Frame;
  frameLoading?: boolean;
  analysis?: Analysis;
  selectedTargetId: N;
  onSelectTarget: (id: N) => void;
  moduleTab: ApolloModuleTab;
  onModuleTabChange: (tab: ApolloModuleTab) => void;
  pinnedPrediction: PinnedPrediction | null;
  onTogglePinPrediction: () => void;
  forecastHorizonS: number;
  onChangeForecastHorizon: (h: number) => void;
  selectedModeIdx: number;
  onSelectModeIdx: (idx: number) => void;
  onSeek: (t: number) => void;
  onOpenRawModal: (initialKind?: string) => void;
  onSceneAssetsUpdated?: () => void;
}) {
  const [assetOpen, setAssetOpen] = useState(false);
  const [egoLen, setEgoLen] = useState("4.70");
  const [egoWid, setEgoWid] = useState("2.06");
  const [egoOff, setEgoOff] = useState("1.35");
  const [assetMsg, setAssetMsg] = useState<{ tone: "ok" | "err"; text: string } | null>(null);
  const [assetBusy, setAssetBusy] = useState(false);
  const mapFileRef = useRef<HTMLInputElement | null>(null);

  const focusedTarget = selectedTargetId ?? analysis?.target_id ?? scene?.targets?.[0] ?? null;
  const activePred = useMemo(() => {
    if (pinnedPrediction && (focusedTarget === null || pinnedPrediction.targetId === focusedTarget)) {
      return pinnedPrediction;
    }
    return (focusedTarget == null ? frame?.predictions[0] : frame?.predictions.find((p) => p.id === focusedTarget)) ?? null;
  }, [focusedTarget, frame?.predictions, pinnedPrediction]);

  const activeObj = frame?.objects.find((o) => o.id === focusedTarget);
  const forecastEval = useMemo(
    () => evaluateForecastAtHorizon(activePred, forecastHorizonS, selectedModeIdx),
    [activePred, forecastHorizonS, selectedModeIdx],
  );
  const targetCg =
    focusedTarget !== null ? frame?.clearance_geometry?.targets[String(focusedTarget)] : undefined;
  const decisions =
    frame?.planning?.decisions.filter(
      (d) =>
        d.object_name !== "DEST" &&
        (focusedTarget === null ||
          String(d.id) === String(focusedTarget) ||
          d.object_name === String(focusedTarget)),
    ) ?? [];

  const showAssetButton = Boolean(scene && (scene.category === "user_import" || !scene.has_map));

  async function handleUploadMap(file: File) {
    if (!scene) return;
    setAssetBusy(true);
    setAssetMsg(null);
    try {
      const text = await file.text();
      await request(scenePath(scene.id) + "/map", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: text,
      });
      setAssetMsg({ tone: "ok", text: `已载入地图 ${file.name}` });
      onSceneAssetsUpdated?.();
    } catch (err) {
      setAssetMsg({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAssetBusy(false);
    }
  }

  async function handleSaveGeometry(e: React.FormEvent) {
    e.preventDefault();
    if (!scene) return;
    setAssetBusy(true);
    setAssetMsg(null);
    try {
      await request(scenePath(scene.id) + "/geometry", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          length_m: Number(egoLen),
          width_m: Number(egoWid),
          rear_axle_offset_m: Number(egoOff),
        }),
      });
      setAssetMsg({ tone: "ok", text: "自车尺寸已更新，两车车距计算已激活" });
      onSceneAssetsUpdated?.();
    } catch (err) {
      setAssetMsg({ tone: "err", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAssetBusy(false);
    }
  }

  return (
    <div className="cockpit-lidar-slot apollo-evidence-card">
      <div className="panel-title apollo-panel-title">
        <span>模块实时数据</span>
        <div className="apollo-panel-title__right">
          <label className="apollo-target-picker">
            <span>目标</span>
            <select
              aria-label="分析目标"
              value={selectedTargetId ?? ""}
              onChange={(e) =>
                onSelectTarget(e.target.value === "" ? null : Number(e.target.value))
              }
            >
              <option value="">自动 ({analysis?.target_id ?? "无"})</option>
              {scene?.targets?.map((id) => (
                <option key={id} value={id}>
                  目标 {id}
                </option>
              ))}
            </select>
          </label>
          {showAssetButton && (
            <button
              type="button"
              className={`apollo-raw-trigger ${assetOpen ? "is-active" : ""}`}
              onClick={() => {
                setAssetOpen((v) => !v);
                setAssetMsg(null);
              }}
              title="为当前日志补充高精地图或自车外形参数"
            >
              <MapPin size={13} aria-hidden="true" />
              地图 / 车体
            </button>
          )}
          <button
            type="button"
            className="apollo-raw-trigger"
            onClick={() => onOpenRawModal(moduleTab)}
          >
            <Code2 size={13} aria-hidden="true" />
            原始报文
          </button>
        </div>
      </div>

      {assetOpen && scene && (
        <div className="dg-scene-asset-box">
          <div className="dg-scene-asset-box__row">
            <button
              type="button"
              className="dg-btn-secondary dg-btn-sm"
              disabled={assetBusy}
              onClick={() => mapFileRef.current?.click()}
            >
              <MapPin size={13} aria-hidden="true" />
              上传 HD Map JSON
            </button>
            <input
              ref={mapFileRef}
              hidden
              type="file"
              accept=".json,application/json"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void handleUploadMap(f);
                e.target.value = "";
              }}
            />
            <span className="dg-scene-asset-box__hint">
              {scene.has_map ? `已载入：${scene.map_label ?? "高精地图"}` : "无地图不影响预测/规划/控制诊断"}
            </span>
          </div>
          <form className="dg-scene-asset-box__geom" onSubmit={handleSaveGeometry}>
            <label>
              长(m)
              <input type="number" step="0.01" value={egoLen} onChange={(e) => setEgoLen(e.target.value)} />
            </label>
            <label>
              宽(m)
              <input type="number" step="0.01" value={egoWid} onChange={(e) => setEgoWid(e.target.value)} />
            </label>
            <label>
              后轴偏置
              <input type="number" step="0.01" value={egoOff} onChange={(e) => setEgoOff(e.target.value)} />
            </label>
            <button type="submit" className="dg-btn-primary dg-btn-sm" disabled={assetBusy}>
              保存车体
            </button>
          </form>
          {assetMsg && (
            <p className={`dg-inline-note dg-inline-note--${assetMsg.tone}`}>{assetMsg.text}</p>
          )}
        </div>
      )}

      <div className="apollo-module-tabs" role="tablist" aria-label="Apollo 模块数据切换">
        {(
          [
            ["prediction", "预测"],
            ["planning", "规划"],
            ["control", "控制"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={moduleTab === id}
            className={moduleTab === id ? "is-active" : ""}
            onClick={() => onModuleTabChange(id)}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="apollo-module-body" data-lenis-prevent-wheel="">
        {moduleTab === "prediction" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>目标实测车速</span>
                <strong>
                  {(() => {
                    const spd =
                      activeObj?.speed_mps ??
                      (activePred && ("speedMps" in activePred ? activePred.speedMps : activePred.speed_mps));
                    return frameLoading && spd == null ? "加载中…" : formatSpeed(spd);
                  })()}
                </strong>
              </div>
              <div>
                <span>预测运动状态</span>
                <strong>
                  {(() => {
                    if (frameLoading && !frame) return "加载中…";
                    const st = activePred
                      ? "isStatic" in activePred
                        ? activePred.isStatic
                        : activePred.is_static
                      : null;
                    return st == null ? "暂无数据" : st ? "判定静止" : "判定运动";
                  })()}
                </strong>
              </div>
              <div>
                <span>预测发布时刻</span>
                <strong>
                  {fmt(pinnedPrediction ? pinnedPrediction.issuedTimeS : frame?.messages.prediction?.t_s, 2)} 秒
                </strong>
              </div>
              <div>
                <span>+{forecastHorizonS.toFixed(1)} 秒位置偏差</span>
                <strong className={forecastEval.errorM && forecastEval.errorM >= 3 ? "is-alert" : ""}>
                  {forecastEval.computable && forecastEval.errorM != null
                    ? `${forecastEval.errorM.toFixed(2)} m`
                    : frameLoading && !frame
                      ? "加载中…"
                      : "不可计算"}
                </strong>
              </div>
            </div>

            <div className="apollo-pred-controls">
              <button
                type="button"
                className={`apollo-pin-action ${pinnedPrediction ? "is-pinned" : ""}`}
                data-testid="workbench-pin"
                disabled={!activePred}
                onClick={onTogglePinPrediction}
              >
                {pinnedPrediction ? <PinOff size={14} /> : <Pin size={14} />}
                {pinnedPrediction
                  ? `取消固定 (${fmt(pinnedPrediction.issuedTimeS, 2)}秒)`
                  : "固定当前预测版本"}
              </button>
              <label className="apollo-horizon-inline">
                <span>提前量 +{forecastHorizonS.toFixed(1)}s</span>
                <input
                  type="range"
                  min="0.5"
                  max="5.0"
                  step="0.5"
                  data-testid="workbench-horizon"
                  aria-label="面板预测提前量"
                  value={forecastHorizonS}
                  onChange={(e) => onChangeForecastHorizon(Number(e.target.value))}
                />
              </label>
            </div>

            {activePred?.modes.length ? (
              <div className="apollo-mode-list">
                {activePred.modes.map((m, i) => (
                  <button
                    key={i}
                    type="button"
                    className={i === selectedModeIdx ? "is-active" : ""}
                    onClick={() => onSelectModeIdx(i)}
                  >
                    <span>候选轨迹 {i + 1}</span>
                    <strong>概率 {fmt((m.probability ?? 0) * 100, 1)}%</strong>
                    <small>{m.points.length} 个轨迹点</small>
                  </button>
                ))}
              </div>
            ) : (
              <p className="apollo-pane-note">
                {frameLoading && !frame
                  ? "正在读取该场景的模块预测数据…"
                  : focusedTarget == null
                    ? "当前场景暂无感知/预测目标。"
                    : activeObj?.speed_mps != null && activeObj.speed_mps < 0.2
                      ? `目标 ${focusedTarget} 当前处于静止状态，预测模块未发布运动轨迹。`
                      : `目标 ${focusedTarget} 在当前时刻暂未输出预测轨迹。`}
              </p>
            )}
          </div>
        )}

        {moduleTab === "planning" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>规划状态</span>
                <strong className={frame?.planning?.is_estop ? "is-alert" : ""}>
                  {frame?.planning?.is_estop ? "触发紧急制动" : statusToZh(frame?.planning?.status)}
                </strong>
              </div>
              <div>
                <span>规划目标车速</span>
                <strong>{formatSpeed(frame?.planning?.points[0]?.v)}</strong>
              </div>
              <div>
                <span>两车实测车距</span>
                <strong
                  className={
                    targetCg?.computable && targetCg.actual_m != null && targetCg.actual_m < 0.5
                      ? "is-alert"
                      : ""
                  }
                >
                  {targetCg?.computable ? `${fmt(targetCg.actual_m, 2)} m` : "需自车尺寸"}
                </strong>
              </div>
              <div>
                <span>规划预期车距</span>
                <strong>
                  {targetCg?.computable ? `${fmt(targetCg.planned_m, 2)} m` : "需自车尺寸"}
                </strong>
              </div>
            </div>
            <div className="apollo-decision-strip">
              <span>针对当前目标的决策：</span>
              {decisions.length > 0 ? (
                decisions.map((d, idx) => (
                  <em key={idx} className="apollo-decision-chip">
                    目标 {d.object_name || d.id}：{decisionToZh(d.type || d.action)}
                  </em>
                ))
              ) : (
                <small>沿参考线正常通行</small>
              )}
            </div>
            {frame?.planning?.estop_reason && (
              <p className="apollo-pane-note is-warn">急停原因：{frame.planning.estop_reason}</p>
            )}
          </div>
        )}

        {moduleTab === "control" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>控制状态</span>
                <strong>{statusToZh(frame?.control?.status)}</strong>
              </div>
              <div>
                <span>参考 / 实测车速</span>
                <strong>
                  {fmt(speedKmh(frame?.control?.speed_ref), 1)} / {fmt(speedKmh(frame?.chassis?.speed_mps), 1)} km/h
                </strong>
              </div>
              <div>
                <span>速度误差 / 横向误差</span>
                <strong>
                  {formatSpeed(frame?.control?.speed_error)} · {fmt(frame?.control?.lateral_error, 2)} m
                </strong>
              </div>
              <div>
                <span>油门 / 制动 / 转向</span>
                <strong>
                  {fmt(frame?.control?.throttle, 0)}% / {fmt(frame?.control?.brake, 0)}% /{" "}
                  {fmt(frame?.control?.steering, 1)}%
                </strong>
              </div>
            </div>
            {frame?.control?.status_message && (
              <p className="apollo-pane-note is-warn">
                控制状态提示：{frame.control.status_message}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function ApolloChartAndCaliperPanel({
  analysis,
  frame,
  currentTime,
  selectedTargetId,
  chartTab,
  onChartTabChange,
  onSeek,
  onApplyWindow,
}: {
  analysis?: Analysis;
  frame?: Frame;
  currentTime: number;
  selectedTargetId: N;
  chartTab: ApolloChartTab;
  onChartTabChange: (tab: ApolloChartTab) => void;
  onSeek: (t: number) => void;
  onApplyWindow: (startS: number, endS: number) => void;
}) {
  const activeTarget = selectedTargetId ?? analysis?.target_id ?? null;
  const chartSamples = useMemo(() => {
    const samples = analysis?.samples ?? [];
    if (chartTab !== "speed") return samples;
    return samples.map((s) => ({
      ...s, actual_speed_mps: speedKmh(s.actual_speed_mps),
      plan_speed_mps: speedKmh(s.plan_speed_mps), control_speed_ref: speedKmh(s.control_speed_ref),
    }));
  }, [analysis?.samples, chartTab]);

  return (
    <div className="cockpit-map-slot apollo-chart-card">
      <div className="panel-title apollo-panel-title">
        <span>时序曲线</span>
        <div className="apollo-chart-tabs" role="tablist" aria-label="测量图表切换">
          {(
            [
              ["pred_error", "预测误差"],
              ["clearance", "车距"],
              ["speed", "车速"],
              ["caliper", "车距图"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={chartTab === id}
              className={chartTab === id ? "is-active" : ""}
              onClick={() => onChartTabChange(id)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="apollo-chart-stage">
        {chartTab === "caliper" ? (
          <ClearanceFootprintView
            clearance={frame?.clearance_geometry}
            targetId={activeTarget}
          />
        ) : analysis ? (
          <TelemetryChart
            samples={chartSamples}
            series={CHART_SERIES[chartTab].series}
            unit={CHART_SERIES[chartTab].unit}
            currentTime={currentTime}
            events={analysis.events}
            onSeek={onSeek}
            onApplyWindow={onApplyWindow}
          />
        ) : (
          <div className="clearance-caliper-empty">正在读取测量曲线…</div>
        )}
      </div>
    </div>
  );
}

export function ApolloEventHistoryPanel({
  events,
  currentTime,
  moduleFilter,
  onModuleFilterChange,
  onSelectEvent,
}: {
  events: Event[];
  currentTime: number;
  moduleFilter: EventModuleFilter;
  onModuleFilterChange: (f: EventModuleFilter) => void;
  onSelectEvent: (ev: Event) => void;
}) {
  const filtered = useMemo(
    () => (moduleFilter === "all" ? events : events.filter((e) => e.module === moduleFilter)),
    [events, moduleFilter],
  );

  return (
    <div className="diagnosis-history-panel apollo-history-panel" data-lenis-prevent-wheel="">
      <div className="result-title">
        <HistoryIcon size={17} aria-hidden="true" />
        <span>关键异常记录</span>
        <strong>{filtered.length} 条</strong>
      </div>
      <div className="apollo-event-filter-pills" role="group" aria-label="监测栏事件筛选">
        {(
          [
            ["all", "全部"],
            ["Prediction", "预测"],
            ["Planning", "规划"],
            ["Control", "控制"],
            ["STL", "安全规约"],
          ] as const
        ).map(([m, label]) => (
          <button
            key={m}
            type="button"
            className={moduleFilter === m ? "is-active" : ""}
            aria-pressed={moduleFilter === m}
            onClick={() => onModuleFilterChange(m)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="risk-events-list" data-lenis-prevent-wheel="">
        {filtered.length === 0 ? (
          <div className="risk-events-empty">当前窗口暂无异常记录</div>
        ) : (
          filtered.map((ev, idx) => {
            const active = Math.abs(currentTime - ev.t_s) <= 0.25;
            const anomaly = isAnomaly(ev);
            const high =
              ev.source === "prediction_error" ||
              ev.source === "missing_input" ||
              ev.source === "live_stl" ||
              ev.source === "archived_stl";
            return (
              <button
                key={`${ev.module}-${ev.source}-${ev.t_s}-${idx}`}
                type="button"
                className={`risk-event risk-event-${!anomaly ? "context" : high ? "high" : "medium"} ${active ? "is-active" : ""}`}
                onClick={() => onSelectEvent(ev)}
              >
                <span className="risk-event-icon">
                  {anomaly ? <AlertTriangle size={15} aria-hidden="true" /> : <HistoryIcon size={15} aria-hidden="true" />}
                </span>
                <span className="risk-event-copy">
                  <strong>
                    {ev.t_s.toFixed(2)} 秒 · {humanizeReportText(ev.title)}
                  </strong>
                  <span>
                    {moduleToZh(ev.module)}
                    {ev.target_id != null ? ` · 目标 ${ev.target_id}` : ""} · {humanizeReportText(ev.detail)}
                  </span>
                </span>
                <span className="risk-event-time">
                  <Clock3 size={12} aria-hidden="true" />
                  {ev.t_s.toFixed(2)}s
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

/**
 * 03 智能体诊断核心控制面板：
 * - 模式切换（离线诊断 / 智能体诊断）
 * - 实时模型状态展示与直达配置入口
 * - 后端真实执行步骤进度（数据检查 → 规约监测 → 异常检测 → 证据分析 → 根因推理 → 报告生成）
 * - 可折叠工具调用记录
 * - 诚实报错（绝不拿规则结果冒充智能体结果）
 */
export function ApolloDiagnosisActionPanel({
  windowBounds,
  selectedTargetId,
  diagnosisMode,
  onDiagnosisModeChange,
  modelSnapshot,
  onOpenModelSettings,
  jobState,
  onStart,
  onStartOffline,
  onCancel,
  onOpenReport,
  hasCompletedReport,
}: {
  windowBounds: [number, number];
  selectedTargetId: N;
  diagnosisMode: "offline" | "agent";
  onDiagnosisModeChange: (m: "offline" | "agent") => void;
  modelSnapshot: ModelConfigSnapshot | null | undefined;
  onOpenModelSettings?: (tab?: "model" | "usage" | "system") => void;
  jobState: {
    job: Job<Report> | null;
    error: string;
    active: boolean;
    sending: boolean;
  };
  onStart: () => void;
  onStartOffline: () => void;
  onCancel: () => void;
  onOpenReport?: () => void;
  hasCompletedReport?: boolean;
}) {
  const stage = jobState.job?.stage ?? "queued";
  const pct = jobState.job?.percent ?? (hasCompletedReport ? 100 : 0);
  const failed = stage === "failed" || Boolean(jobState.error);
  const errText = jobState.error || jobState.job?.error || "";

  const modelStatus = modelSnapshot?.status ?? "unconfigured";
  const modelStatusLabel = modelSnapshot?.status_label ?? "未配置模型";
  const activeProfile = modelSnapshot?.active_profile;
  const isAgentMode = diagnosisMode === "agent";
  const steps = jobState.job?.steps ?? [];
  const toolCalls = jobState.job?.toolCalls ?? [];

  return (
    <aside className="diagnosis-panel diagnosis-panel--compact dg-diag-console" data-lenis-prevent-wheel="">
      <div className="diagnosis-progress dg-diag-console__inner">
        <div className="dg-diag-console__head">
          <div>
            <h3>故障诊断控制台</h3>
            <span className="dg-mode-chip">
              {isAgentMode ? "当前智能体模式" : "当前离线模式"}
            </span>
          </div>
          <span className="dg-diag-scope">
            {windowBounds[0].toFixed(1)}–{windowBounds[1].toFixed(1)}s ·{" "}
            {selectedTargetId == null ? "自动目标" : `目标 #${selectedTargetId}`}
          </span>
        </div>

        {/* Mode Switcher */}
        <div className="dg-mode-switch" role="tablist" aria-label="诊断模式选择">
          <button
            type="button"
            role="tab"
            aria-selected={!isAgentMode}
            className={!isAgentMode ? "is-active" : ""}
            disabled={jobState.active}
            onClick={() => onDiagnosisModeChange("offline")}
          >
            <ShieldCheck size={15} aria-hidden="true" />
            <span>离线诊断</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={isAgentMode}
            className={isAgentMode ? "is-active" : ""}
            disabled={jobState.active}
            onClick={() => onDiagnosisModeChange("agent")}
          >
            <Bot size={15} aria-hidden="true" />
            <span>智能体诊断</span>
          </button>
        </div>

        {/* Live Model Status Row */}
        <div className={`dg-model-status-box dg-model-status-box--${modelStatus}`}>
          <div className="dg-model-status-box__info">
            <span className={`dg-status-dot dg-status-dot--${modelStatus}`} aria-hidden="true" />
            <div>
              <strong>{modelStatusLabel}</strong>
              <p>
                {activeProfile
                  ? `${activeProfile.provider} · ${activeProfile.model}`
                  : "离线模式可直接运行 HINT 规约与技能；配置 API 后启用智能体"}
              </p>
            </div>
          </div>
          {onOpenModelSettings && <button
            type="button"
            className="dg-btn-ghost dg-btn-sm"
            onClick={() => onOpenModelSettings("model")}
          >
            <Settings size={14} aria-hidden="true" />
            {activeProfile ? "切换 / 管理" : "配置模型"}
          </button>}
        </div>

        {/* Primary Action Row */}
        <div className="apollo-diag-btn-row">
          {isAgentMode && !activeProfile ? (
            <button
              className="diagnose-button dg-cta-primary"
              type="button"
              disabled={!onOpenModelSettings}
              onClick={() => onOpenModelSettings?.("model")}
            >
              <Cpu size={16} aria-hidden="true" />
              {onOpenModelSettings ? "先配置模型 API" : "请联系演示管理员配置模型"}
            </button>
          ) : (
            <button
              className="diagnose-button dg-cta-primary"
              type="button"
              disabled={jobState.active}
              onClick={onStart}
              data-testid="start-diagnosis-btn"
            >
              {jobState.active ? (
                <Loader2 size={16} className="spin" aria-hidden="true" />
              ) : failed ? (
                <RotateCcw size={16} aria-hidden="true" />
              ) : isAgentMode ? (
                <Sparkles size={16} aria-hidden="true" />
              ) : (
                <ScanSearch size={16} aria-hidden="true" />
              )}
              {jobState.active
                ? `正在执行诊断 (${pct}%)`
                : failed
                  ? "重新执行诊断"
                  : isAgentMode
                    ? "启动智能体诊断"
                    : "启动离线诊断"}
            </button>
          )}
          {jobState.active && (
            <button className="diagnose-button is-secondary" type="button" onClick={onCancel}>
              <X size={15} aria-hidden="true" />
              取消
            </button>
          )}
          {!jobState.active && hasCompletedReport && onOpenReport && (
            <button className="diagnose-button is-secondary" type="button" onClick={onOpenReport}>
              <ExternalLink size={15} aria-hidden="true" />
              查看报告 (04)
            </button>
          )}
        </div>

        {/* Progress Bar */}
        {(jobState.active || pct > 0) && (
          <div
            className="cockpit-diagnosis-progress"
            role="progressbar"
            aria-label="诊断进度"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <i style={{ width: `${pct}%` }} />
          </div>
        )}

        {/* Real Backend Step Stepper */}
        {steps.length > 0 && (
          <ol className="dg-step-list" aria-label="实时诊断执行步骤">
            {steps.map((st) => (
              <li key={st.id} className={`dg-step-item dg-step-item--${st.status}`}>
                <span className="dg-step-item__icon" aria-hidden="true">
                  {st.status === "done" ? (
                    <CheckCircle2 size={15} />
                  ) : st.status === "running" ? (
                    <Loader2 size={15} className="spin" />
                  ) : st.status === "failed" ? (
                    <XCircle size={15} />
                  ) : (
                    <span className="dg-step-dot" />
                  )}
                </span>
                <div className="dg-step-item__copy">
                  <strong>{st.label}</strong>
                  {st.detail && <span>{humanizeReportText(st.detail)}</span>}
                </div>
              </li>
            ))}
          </ol>
        )}

        {/* Expandable Real Tool Calls */}
        {toolCalls.length > 0 && (
          <details className="dg-tool-trace">
            <summary>
              <Wrench size={14} aria-hidden="true" />
              <span>工具调用记录（{toolCalls.length} 次）</span>
            </summary>
            <ul>
              {toolCalls.map((tc, idx) => (
                <li key={`${tc.step}-${tc.tool}-${idx}`} className={`is-${tc.status}`}>
                  <div>
                    <strong>{toolNameToZh(tc.tool)}</strong>
                    {tc.duration_ms != null && <small>{tc.duration_ms} ms</small>}
                  </div>
                  {tc.summary && <p>{humanizeReportText(tc.summary)}</p>}
                </li>
              ))}
            </ul>
          </details>
        )}

        {/* Honest Error Alert */}
        {errText && (
          <div className="dg-diag-error-box" role="alert">
            <div className="dg-diag-error-box__title">
              <ShieldAlert size={16} aria-hidden="true" />
              <strong>诊断未完成</strong>
            </div>
            <p>{errText}</p>
            <div className="dg-diag-error-box__actions">
              {onOpenModelSettings && <button
                type="button"
                className="dg-btn-secondary dg-btn-sm"
                onClick={() => onOpenModelSettings("model")}
              >
                检查模型配置
              </button>}
              {isAgentMode && (
                <button
                  type="button"
                  className="dg-btn-ghost dg-btn-sm"
                  onClick={() => {
                    onDiagnosisModeChange("offline");
                    onStartOffline();
                  }}
                >
                  显式改用离线诊断
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}

/**
 * 04 诊断报告结论优先顶部摘要 + 可展开技术明细（实时 STL / 6 项 HINT 技能 / 智能体轨迹 / 历史研究对照）
 */
export function ApolloReportSummaryStrip({
  report,
  firstPoseS,
  historical,
  onSeek,
  onOpenLive,
}: {
  report: Report;
  firstPoseS?: number | null;
  historical: HistoricalHintRun[];
  onSeek: (t: number) => void;
  onOpenLive: () => void;
}) {
  const agent = report.agent_diagnosis;
  const stl = report.stl_monitor;
  const skills = report.hint_skills ?? [];
  const isAgent = report.mode === "agent" && agent?.status === "completed";
  const rawTopModule = (isAgent && agent.root_cause_module) || report.candidates[0]?.module || null;
  const topModule = rawTopModule ? moduleToZh(rawTopModule) : "根因未确定";
  const verdicts = (stl?.rules ?? []).map(stlReportStatus);
  const stlViolated = verdicts.filter((v) => v === "FAIL").length;
  const stlPassed = verdicts.filter((v) => v === "PASS").length;
  const samplePassed = verdicts.filter((v) => v === "SAMPLE_PASS").length;
  const stlPartial = verdicts.filter((v) => v === "PARTIAL").length;
  const stlUnknown = verdicts.filter((v) => v === "UNKNOWN").length;
  const stlNA = verdicts.filter((v) => v === "NOT_APPLICABLE").length;
  const stlCounts = [
    [stlViolated, "项违规"], [stlPassed, "项通过"], [samplePassed, "项采样通过"],
    [stlPartial, "项部分可判"], [stlUnknown, "项无法判定"], [stlNA, "项不适用"],
  ].filter(([count]) => count !== 0).map(([count, label]) => `${count} ${label}`);
  const span = stl?.sample_span;
  const scope = span
    ? `定位采样 ${span.start_s.toFixed(2)}–${span.end_s.toFixed(2)} 秒${span.gap_count ? `，中间有 ${span.gap_count} 处断档` : ""}`
    : firstPoseS != null && firstPoseS > report.window.start_s && firstPoseS <= report.window.end_s
      ? `定位采样自 ${firstPoseS.toFixed(2)} 秒起` : "按已记录的定位样本检查";
  const anomalousSkills = skills.filter((s) => s.status === "anomalous").length;
  const firstViolationTime =
    stl?.violation_interval?.first_violation_t_s ??
    stl?.rules.find((r) => r.violated)?.first_violation_t_s ??
    null;

  return (
    <section className="dg-report-summary" aria-label="诊断结论摘要与算法明细">
      <div className="dg-report-kpi-grid">
        <div className={`dg-report-kpi ${!rawTopModule ? "" : "is-primary"}`}>
          <span>疑似故障模块</span>
          <strong>{topModule}</strong>
          <small>
            {isAgent && agent.root_cause_module
              ? `模型自评 ${fmt(agent.confidence == null ? null : agent.confidence * 100, 0, "%")}`
              : report.candidates.length > 1
                ? `共 ${report.candidates.length} 个重点排查模块`
                : "基于本次日志实时计算"}
          </small>
        </div>

        <div className="dg-report-kpi">
          <span>诊断方式</span>
          <strong>{isAgent ? "智能体深度诊断" : report.mode === "agent"
            ? agent?.status === "incomplete" ? "智能体未完成" : "根因待核验"
            : "离线规约诊断"}</strong>
          <small>
            {isAgent
              ? `${agent.provider ?? ""} · ${agent.model}`
              : `${anomalousSkills} / ${skills.length || 6} 项专项核验发现异常`}
          </small>
        </div>

        <div className="dg-report-kpi">
          <span>安全规约检查</span>
          <strong>
            {stlCounts[0] ?? "暂无检查结果"}
          </strong>
          {firstViolationTime != null ? (
            <button
              type="button"
              className="dg-kpi-jump"
              onClick={() => {
                onSeek(firstViolationTime + 1e-6);
                onOpenLive();
              }}
            >
              跳至首次违规 {firstViolationTime.toFixed(2)} 秒
            </button>
          ) : (
            <small>{stlCounts.slice(1).join(" · ")}</small>
          )}
        </div>

        <div className="dg-report-kpi">
          <span>可回放证据</span>
          <strong>{report.evidence.length} 条</strong>
          <small>
            分析区间 {report.window.start_s.toFixed(1)}–{report.window.end_s.toFixed(1)} 秒
            {report.window.target_id != null ? ` · 目标 ${report.window.target_id}` : ""}
          </small>
        </div>
      </div>

      {/* Collapsible Technical Drilldowns */}
      <div className="dg-report-accordions">
        {stl && stl.rules.length > 0 && (
          <details className="dg-accordion">
            <summary>
              <SlidersHorizontal size={15} aria-hidden="true" />
              <span>安全规约检查（{stlCounts.join(" · ")}）</span>
            </summary>
            <div className="dg-accordion__body">
              <div className="dg-table-wrap">
                <table>
                  <caption>{scope}{stl.frame_count != null ? `，共 ${stl.frame_count} 帧` : ""}</caption>
                  <thead>
                    <tr>
                      <th>安全规约</th>
                      <th>检查结果</th>
                      <th>最小安全余量</th>
                      <th>首次违规时刻</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {stl.rules.map((r) => {
                      const badge = STL_STATUS_LABELS[stlReportStatus(r)];
                      return (
                        <tr key={r.name}>
                          <td>
                            <strong>{r.title}</strong>
                          </td>
                          <td>
                            <span className={`dg-tag dg-tag--${badge.tone}`}>{badge.text}</span>
                          </td>
                          <td>{r.robustness != null ? r.robustness.toFixed(3) : "—"}</td>
                          <td>
                            {r.first_violation_t_s != null ? (
                              <button
                                type="button"
                                className="ads-table-jump"
                                onClick={() => {
                                  onSeek(r.first_violation_t_s! + 1e-6);
                                  onOpenLive();
                                }}
                              >
                                {r.first_violation_t_s.toFixed(2)} 秒
                              </button>
                            ) : (
                              "—"
                            )}
                          </td>
                          <td>{stlReportDetail(r)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </details>
        )}

        {skills.length > 0 && (
          <details className="dg-accordion">
            <summary>
              <ShieldCheck size={15} aria-hidden="true" />
              <span>六项模块专项核验结果（{anomalousSkills} 项发现异常）</span>
            </summary>
            <div className="dg-accordion__body">
              <div className="dg-skills-grid">
                {skills.map((sk) => {
                  const badge = SKILL_STATUS_LABELS[sk.status] ?? { text: sk.status, tone: "muted" };
                  return (
                    <div key={sk.skill} className="dg-skill-card">
                      <div className="dg-skill-card__head">
                        <strong>{sk.title}</strong>
                        <span className={`dg-tag dg-tag--${badge.tone}`}>{badge.text}</span>
                      </div>
                      <p>{humanizeReportText(sk.summary)}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          </details>
        )}

        {report.mode === "agent" && agent && (
          <details className="dg-accordion">
            <summary>
              <Bot size={15} aria-hidden="true" />
              <span>
                智能体排查步骤与模型消耗（{agent.model} ·{" "}
                {agent.usage?.total_tokens != null
                  ? `${agent.usage.total_tokens} Tokens`
                  : `${agent.tool_calls?.length ?? 0} 次核查`}
                ）
              </span>
            </summary>
            <div className="dg-accordion__body">
              <div className="dg-agent-meta">
                <span>输入 Token：{agent.usage?.prompt_tokens ?? "—"}</span>
                <span>输出 Token：{agent.usage?.completion_tokens ?? "—"}</span>
                <span>总耗时：{agent.usage?.total_latency_ms ?? "—"} ms</span>
                <span>引用证据：{agent.evidence_ids.length} 条</span>
              </div>
              {agent.rationale && (
                <p className="dg-agent-reasoning">{humanizeReportText(agent.rationale)}</p>
              )}
              {(agent.tool_calls?.length ?? 0) > 0 && (
                <ul className="dg-agent-tools">
                  {agent.tool_calls!.map((tc, i) => (
                    <li key={i}>
                      <strong>
                        第 {tc.step} 步 · {toolNameToZh(tc.tool)}
                      </strong>
                      {tc.duration_ms != null && <em>{tc.duration_ms} ms</em>}
                      {tc.summary && <span>{humanizeReportText(tc.summary)}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </details>
        )}

        {historical.length > 0 && (
          <details className="dg-accordion dg-accordion--historical">
            <summary>
              <HistoryIcon size={15} aria-hidden="true" />
              <span>历史研究档案对照（只读参考 · 不参与本次诊断）</span>
            </summary>
            <div className="dg-accordion__body">
              {historical.map((h, idx) => (
                <div key={idx} className="dg-hist-row">
                  <span className="dg-tag dg-tag--muted">历史归档：{moduleToZh(h.module)}</span>
                  <span>{h.summary ?? "离线历史研究记录"}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </section>
  );
}

export function ApolloReportExportButton({ reportId }: { reportId: string }) {
  return (
    <a
      className="cockpit-report-export-link"
      href={url("reports/" + encodeURIComponent(reportId) + "/export")}
      download
    >
      <Download size={14} aria-hidden="true" />
      导出 JSON
    </a>
  );
}

/**
 * On-demand modal for Raw JSON messages, Topic counts, aligned clocks, and STL reference.
 */
export function ApolloRawDetailsModal({
  open,
  initialKind = "planning",
  scene,
  frame,
  onClose,
  onSeek,
}: {
  open: boolean;
  initialKind?: string;
  scene?: Scene;
  frame?: Frame;
  onClose: () => void;
  onSeek: (t: number) => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState(initialKind);

  useEffect(() => {
    if (initialKind) setKind(initialKind);
  }, [initialKind]);

  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [open]);

  if (!open) return null;

  const payloads: Record<string, unknown> = {
    downstream: frame?.downstream,
    prediction: frame?.predictions,
    planning: frame?.planning,
    control: frame?.control,
    consumed_planning: frame?.consumed_planning,
    consumed_prediction: frame?.consumed_prediction,
    ego: frame?.ego,
    chassis: frame?.chassis,
    objects: frame?.objects,
  };

  return createPortal(
    <dialog
      ref={dialogRef}
      className="ads-modal-dialog ads-modal-dialog--wide"
      aria-label="原始报文与场景数据详情"
      onClose={onClose}
    >
      <header className="ads-modal-header">
        <div>
          <span className="ads-modal-kicker">技术核查 · t = {fmt(frame?.t_s, 3)} s</span>
          <h2>{scene?.display_name ?? scene?.name ?? "Apollo 场景"} · 原始报文与通道统计</h2>
        </div>
        <button
          type="button"
          className="ads-modal-close"
          onClick={() => dialogRef.current?.close()}
        >
          <X size={16} aria-hidden="true" />
          关闭
        </button>
      </header>

      <div className="ads-modal-body">
        <div className="ads-raw-meta-grid">
          <div>
            <span>Record 文件</span>
            <strong>
              {scene?.filename ?? "—"} ({fmt(scene?.size_bytes ? scene.size_bytes / 1048576 : null, 2)} MiB)
            </strong>
          </div>
          <div>
            <span>数据完整性</span>
            <strong>{scene?.completeness ?? "已索引"}</strong>
          </div>
          <div className="is-wide">
            <span>SHA-256 指纹</span>
            <code>{scene?.record_sha256 ?? "缺失"}</code>
          </div>
        </div>

        <section className="ads-raw-section">
          <div className="ads-raw-section__head">
            <h3>当前时刻报文解析字段 (JSON)</h3>
            <select
              aria-label="解析字段选择"
              value={kind in payloads ? kind : "planning"}
              onChange={(e) => setKind(e.target.value)}
            >
              {Object.keys(payloads).map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
          <pre className="ads-json-viewer">
            {payloads[kind] == null ? "当前时刻无对应采样" : JSON.stringify(payloads[kind], null, 2)}
          </pre>
        </section>

        <details className="ads-raw-details" open>
          <summary>六话题对齐消息头与时钟</summary>
          <div className="ads-modal-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>话题</th>
                  <th>序号</th>
                  <th>相对秒</th>
                  <th>消息头秒</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(frame?.messages ?? {}).map(([k, m]) => (
                  <tr key={k}>
                    <td>{m?.topic ?? k}</td>
                    <td>{m?.seq ?? "缺失"}</td>
                    <td>{fmt(m?.t_s, 3)}</td>
                    <td>{fmt(m?.header_s, 4)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>

        <details className="ads-raw-details">
          <summary>全量 Topic 通道计数（{Object.keys(scene?.topics ?? {}).length} 个通道）</summary>
          <div className="ads-modal-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Topic 名称</th>
                  <th>消息数</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(scene?.topics ?? {}).map(([topic, count]) => (
                  <tr key={topic}>
                    <td>{topic}</td>
                    <td>{count.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>

        {(scene?.stl?.length ?? 0) > 0 && (
          <details className="ads-raw-details">
            <summary>离线归档 STL 参考表（{scene?.stl?.length ?? 0} 项）</summary>
            <div className="ads-modal-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>规约名称</th>
                    <th>类型</th>
                    <th>违反</th>
                    <th>安全裕度</th>
                    <th>首次违反时刻</th>
                  </tr>
                </thead>
                <tbody>
                  {scene?.stl?.map((r, i) => (
                    <tr key={i}>
                      <td>{r.name}</td>
                      <td>{r.kind}</td>
                      <td>{r.violated == null ? "缺失" : r.violated ? "是" : "否"}</td>
                      <td>{fmt(r.robustness, 3)}</td>
                      <td>
                        {r.t_s != null ? (
                          <button
                            type="button"
                            className="ads-table-jump"
                            onClick={() => {
                              onSeek(r.t_s!);
                              dialogRef.current?.close();
                            }}
                          >
                            跳至 {r.t_s.toFixed(3)} s
                          </button>
                        ) : (
                          "—"
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        )}
      </div>
    </dialog>,
    document.body,
  );
}
