import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Clock3,
  Code2,
  Download,
  ExternalLink,
  History as HistoryIcon,
  Pin,
  PinOff,
  RotateCcw,
  ScanSearch,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { ClearanceFootprintView, TelemetryChart, type Series } from "./Plots";
import { EvidenceChainGraph, type ModuleNodeId } from "./EvidenceChainGraph";
import type { EventModuleFilter } from "./UnifiedTimeline";
import {
  evaluateForecastAtHorizon,
  fmt,
  url,
  type Analysis,
  type Event,
  type Frame,
  type HistoricalHintRun,
  type Job,
  type N,
  type PinnedPrediction,
  type Report,
  type Scene,
} from "./data";

export type ApolloModuleTab = "prediction" | "planning" | "control" | "receipts";
export type ApolloChartTab = "pred_error" | "clearance" | "speed" | "caliper";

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
      { key: "clearance_m", name: "实测净空", color: "#4ade80" },
      { key: "plan_clearance_m", name: "规划净空", color: "#60a5fa", dashed: true },
      { key: "predicted_clearance_m", name: "规划对预测", color: "#facc15", dashed: true },
    ],
  },
  speed: {
    unit: "m/s",
    series: [
      { key: "actual_speed_mps", name: "实测车速", color: "#34d399" },
      { key: "plan_speed_mps", name: "规划参考", color: "#38bdf8" },
      { key: "control_speed_ref", name: "控制参考", color: "#fb923c", dashed: true },
    ],
  },
};

export function ApolloModuleEvidencePanel({
  scene,
  frame,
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
}: {
  scene?: Scene;
  frame?: Frame;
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
}) {
  const focusedTarget = selectedTargetId ?? analysis?.target_id ?? scene?.targets?.[0] ?? null;
  const activePred = useMemo(() => {
    if (pinnedPrediction && (focusedTarget === null || pinnedPrediction.targetId === focusedTarget)) {
      return pinnedPrediction;
    }
    return frame?.predictions.find((p) => p.id === focusedTarget) ?? frame?.predictions[0] ?? null;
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

  const chainNode: ModuleNodeId =
    moduleTab === "planning"
      ? "Planning"
      : moduleTab === "control"
        ? "Control"
        : "Prediction";

  return (
    <div className="cockpit-lidar-slot apollo-evidence-card">
      <div className="panel-title apollo-panel-title">
        <span>模块与目标证据分析</span>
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
                  #{id}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="apollo-raw-trigger"
            onClick={() => onOpenRawModal(moduleTab === "receipts" ? "consumed_planning" : moduleTab)}
          >
            <Code2 size={11} aria-hidden="true" />
            详情与报文
          </button>
        </div>
      </div>

      <div className="apollo-module-tabs" role="tablist" aria-label="Apollo 模块分析入口">
        {(
          [
            ["prediction", "Prediction 预测"],
            ["planning", "Planning 规划"],
            ["control", "Control 控制"],
            ["receipts", "消费证据链"],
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

      <div className="apollo-module-body" data-cockpit-scroll-surface="">
        {moduleTab === "prediction" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>焦点目标观测车速</span>
                <strong>{fmt(activeObj?.speed_mps)} m/s</strong>
              </div>
              <div>
                <span>预测运动分类</span>
                <strong>
                  {(() => {
                    const st = activePred
                      ? "isStatic" in activePred
                        ? activePred.isStatic
                        : activePred.is_static
                      : null;
                    return st == null ? "缺失" : st ? "静态 (STATIC)" : "动态 (MOVING)";
                  })()}
                </strong>
              </div>
              <div>
                <span>预测版本 / 时钟</span>
                <strong>
                  #{pinnedPrediction ? pinnedPrediction.seq : (activePred && "pred_seq" in activePred ? activePred.pred_seq : "—")} ·{" "}
                  {fmt(pinnedPrediction ? pinnedPrediction.issuedTimeS : frame?.messages.prediction?.t_s, 2)}s
                </strong>
              </div>
              <div>
                <span>+{forecastHorizonS.toFixed(1)}s 预测位置偏差</span>
                <strong className={forecastEval.errorM && forecastEval.errorM >= 3 ? "is-alert" : ""}>
                  {forecastEval.computable && forecastEval.errorM != null
                    ? `${forecastEval.errorM.toFixed(2)} m`
                    : "不可计算"}
                </strong>
              </div>
            </div>

            <div className="apollo-pred-controls">
              <button
                type="button"
                className={`apollo-pin-action ${pinnedPrediction ? "is-pinned" : ""}`}
                disabled={!activePred}
                onClick={onTogglePinPrediction}
              >
                {pinnedPrediction ? <PinOff size={12} /> : <Pin size={12} />}
                {pinnedPrediction
                  ? `取消固定 #${pinnedPrediction.seq ?? "—"}`
                  : "固定当前预测版本对比"}
              </button>
              <label className="apollo-horizon-inline">
                <span>提前量 +{forecastHorizonS.toFixed(1)}s</span>
                <input
                  type="range"
                  min="0.5"
                  max="5.0"
                  step="0.5"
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
                    <span>候选 {i + 1}</span>
                    <strong>概率 {fmt((m.probability ?? 0) * 100, 1)}%</strong>
                    <small>
                      {m.points.length} 点 · 终点 ({fmt(m.points.at(-1)?.x, 1)}, {fmt(m.points.at(-1)?.y, 1)})
                    </small>
                  </button>
                ))}
              </div>
            ) : (
              <p className="apollo-pane-note">
                {focusedTarget == null ? "当前场景暂无感知/预测目标。" : `目标 #${focusedTarget} 在当前时刻无预测轨迹。`}
              </p>
            )}
          </div>
        )}

        {moduleTab === "planning" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>发布规划序号 / 状态</span>
                <strong>
                  #{frame?.planning?.seq ?? "—"} · {frame?.planning?.status ?? "缺失"}
                </strong>
              </div>
              <div>
                <span>规划首点目标速度</span>
                <strong>{fmt(frame?.planning?.points[0]?.v)} m/s</strong>
              </div>
              <div>
                <span>实测最近车身净空</span>
                <strong>
                  {targetCg?.computable ? `${fmt(targetCg.actual_m, 2)} m` : "不可计算"}
                </strong>
              </div>
              <div>
                <span>所用规划同刻净空</span>
                <strong>
                  {targetCg?.computable ? `${fmt(targetCg.planned_m, 2)} m` : "不可计算"}
                </strong>
              </div>
            </div>
            <div className="apollo-decision-strip">
              <span>当前对象决策：</span>
              {decisions.length > 0 ? (
                decisions.map((d, idx) => (
                  <em key={idx} className="apollo-decision-chip">
                    #{d.object_name || d.id}: {d.type || d.action}
                  </em>
                ))
              ) : (
                <small>对当前焦点目标无单独标签决策（沿参考线通行或驻车）</small>
              )}
            </div>
            {!frame?.clearance_geometry?.computable && (
              <p className="apollo-pane-note">
                {frame?.clearance_geometry?.reason ?? "当前时刻缺少计算净空所需的同步外形或时钟。"}
              </p>
            )}
          </div>
        )}

        {moduleTab === "control" && (
          <div className="apollo-mod-pane">
            <div className="apollo-kv-grid">
              <div>
                <span>控制序号 / 状态</span>
                <strong>
                  #{frame?.control?.seq ?? "—"} · {frame?.control?.status ?? "缺失"}
                </strong>
              </div>
              <div>
                <span>控制参考速度 / 实测</span>
                <strong>
                  {fmt(frame?.control?.speed_ref, 2)} / {fmt(frame?.chassis?.speed_mps, 2)} m/s
                </strong>
              </div>
              <div>
                <span>控制参考加速度</span>
                <strong>{fmt(frame?.control?.accel_ref, 2)} m/s²</strong>
              </div>
              <div>
                <span>油门 / 制动 / 转向指令</span>
                <strong>
                  {fmt(frame?.control?.throttle, 0)}% / {fmt(frame?.control?.brake, 0)}% /{" "}
                  {fmt(frame?.control?.steering, 1)}%
                </strong>
              </div>
            </div>
            {frame?.control?.status_message && (
              <p className="apollo-pane-note is-warn">
                控制报文状态说明：{frame.control.status_message}
              </p>
            )}
          </div>
        )}

        {moduleTab === "receipts" && (
          <EvidenceChainGraph
            frame={frame}
            pinnedPrediction={pinnedPrediction}
            selectedModule={chainNode}
            onSelectModule={(m) =>
              onModuleTabChange(
                m === "Prediction" ? "prediction" : m === "Planning" ? "planning" : "control",
              )
            }
            onSeek={onSeek}
            onOpenRawModal={onOpenRawModal}
            evidenceItems={(analysis?.events ?? []).map((e, i) => ({ ...e, id: `E${i}` }))}
          />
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

  return (
    <div className="cockpit-map-slot apollo-chart-card">
      <div className="panel-title apollo-panel-title">
        <span>时序联动测量与净空几何</span>
        <div className="apollo-chart-tabs" role="tablist" aria-label="测量图表切换">
          {(
            [
              ["pred_error", "预测误差"],
              ["clearance", "车身净空"],
              ["speed", "速度跟踪"],
              ["caliper", "净空卡尺"],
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
            samples={analysis.samples}
            series={CHART_SERIES[chartTab].series}
            unit={CHART_SERIES[chartTab].unit}
            currentTime={currentTime}
            events={analysis.events}
            onSeek={onSeek}
            onApplyWindow={onApplyWindow}
          />
        ) : (
          <div className="clearance-caliper-empty">正在读取所选窗口测量序列…</div>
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
    <div className="diagnosis-history-panel apollo-history-panel">
      <div className="result-title">
        <HistoryIcon size={16} aria-hidden="true" />
        <span>异常事件流</span>
        <strong>{filtered.length} 条</strong>
      </div>
      <div className="apollo-event-filter-pills" role="group" aria-label="监测栏事件筛选">
        {(["all", "Prediction", "Planning", "Control", "STL"] as const).map((m) => (
          <button
            key={m}
            type="button"
            className={moduleFilter === m ? "is-active" : ""}
            aria-pressed={moduleFilter === m}
            onClick={() => onModuleFilterChange(m)}
          >
            {m === "all" ? "全部" : m}
          </button>
        ))}
      </div>
      <div className="risk-events-list">
        {filtered.length === 0 ? (
          <div className="risk-events-empty">当前筛选与时间窗内暂无记录异常。</div>
        ) : (
          filtered.map((ev, idx) => {
            const active = Math.abs(currentTime - ev.t_s) <= 0.25;
            const high =
              ev.source === "prediction_error" ||
              ev.source === "missing_input" ||
              ev.source === "archived_stl";
            return (
              <button
                key={`${ev.module}-${ev.source}-${ev.t_s}-${idx}`}
                type="button"
                className={`risk-event risk-event-${high ? "high" : "medium"} ${active ? "is-active" : ""}`}
                onClick={() => onSelectEvent(ev)}
              >
                <span className="risk-event-icon">
                  <AlertTriangle size={15} aria-hidden="true" />
                </span>
                <span className="risk-event-copy">
                  <strong>
                    {ev.t_s.toFixed(2)}s · {ev.title}
                  </strong>
                  <span>
                    {ev.module}
                    {ev.target_id != null ? ` · 目标 #${ev.target_id}` : ""} — {ev.detail}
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

const APOLLO_STAGE_LABELS: Record<string, string> = {
  queued: "正在排队等待诊断工作线程",
  validation: "正在校验 Record 索引与时间窗",
  alignment: "正在对齐六话题与输入报文头",
  evidence: "正在提取跨模块异常证据",
  narrative: "正在请求可选外部模型复核",
  report: "正在组装并归档可回放报告",
  complete: "诊断报告已生成",
  failed: "诊断任务失败",
  cancelled: "诊断已取消",
};

export function ApolloDiagnosisActionPanel({
  windowBounds,
  selectedTargetId,
  modelEnabled,
  useModelReview,
  onToggleModelReview,
  jobState,
  onStart,
  onCancel,
  onOpenReport,
  hasCompletedReport,
}: {
  windowBounds: [number, number];
  selectedTargetId: N;
  modelEnabled: boolean;
  useModelReview: boolean;
  onToggleModelReview: (v: boolean) => void;
  jobState: {
    job: Job<Report> | null;
    error: string;
    active: boolean;
    sending: boolean;
  };
  onStart: () => void;
  onCancel: () => void;
  onOpenReport?: () => void;
  hasCompletedReport?: boolean;
}) {
  const stage = jobState.job?.stage ?? "queued";
  const pct = jobState.job?.percent ?? (hasCompletedReport ? 100 : 0);
  const failed = stage === "failed" || Boolean(jobState.error);

  return (
    <aside className="diagnosis-panel diagnosis-panel--compact">
      <div className="diagnosis-progress">
        <div className="diagnosis-action__header">
          <span>全域模块故障诊断</span>
          <strong aria-live="polite">
            {jobState.active
              ? "正在分析日志证据链"
              : failed
                ? "诊断任务异常"
                : hasCompletedReport
                  ? "诊断报告已就绪"
                  : "本地规则引擎就绪"}
          </strong>
        </div>

        <div className="diagnosis-action__status-grid">
          <div>
            <span>诊断范围与目标</span>
            <strong>
              {windowBounds[0].toFixed(1)}–{windowBounds[1].toFixed(1)}s ·{" "}
              {selectedTargetId == null ? "自动目标" : `目标 #${selectedTargetId}`}
            </strong>
          </div>
          <div>
            <span>当前阶段</span>
            <strong>
              {jobState.active
                ? `${pct}% · ${APOLLO_STAGE_LABELS[stage] ?? stage}`
                : hasCompletedReport
                  ? "已完成归档"
                  : "待执行"}
            </strong>
          </div>
        </div>

        <label className="apollo-model-toggle">
          <input
            type="checkbox"
            checked={useModelReview && modelEnabled}
            disabled={!modelEnabled || jobState.active}
            onChange={(e) => onToggleModelReview(e.target.checked)}
          />
          <Sparkles size={12} aria-hidden="true" />
          <span>
            可选模型复核
            {modelEnabled ? "（发送脱敏证据摘要）" : "（当前为纯离线可验证模式）"}
          </span>
        </label>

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

        {(jobState.error || jobState.job?.error) && (
          <p className="diagnosis-progress__notice is-error" role="alert">
            {jobState.error || jobState.job?.error}
          </p>
        )}

        <div className="apollo-diag-btn-row">
          <button
            className="diagnose-button"
            type="button"
            disabled={jobState.active}
            onClick={onStart}
          >
            {failed ? <RotateCcw size={14} /> : <ScanSearch size={14} />}
            {jobState.active ? "正在诊断…" : failed ? "重新诊断" : "启动全域诊断"}
          </button>
          {jobState.active && (
            <button className="diagnose-button is-secondary" type="button" onClick={onCancel}>
              <X size={14} />
              取消
            </button>
          )}
          {!jobState.active && hasCompletedReport && onOpenReport && (
            <button className="diagnose-button is-secondary" type="button" onClick={onOpenReport}>
              <ExternalLink size={14} />
              查看报告 (04)
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

/**
 * Rendered inside ReportScreen (`04 / 诊断报告`) for Apollo reports:
 * Clearly separates Local Rule Diagnosis, Optional Model Review, and Frozen Historical HINT Archive!
 */
export function ApolloReportProvenanceStrip({
  report,
  historical,
}: {
  report: Report;
  historical: HistoricalHintRun[];
}) {
  const mr = report.model_review;
  const hist = historical[0];
  return (
    <section className="apollo-report-provenance" aria-label="三种诊断与历史来源对照">
      <div className="apollo-prov-card is-live">
        <div className="apollo-prov-card__head">
          <ShieldCheck size={13} aria-hidden="true" />
          <strong>本地规则诊断（本次运行）</strong>
        </div>
        <p>
          引擎 <code>{report.engine ?? "apollo-window-rules-v1"}</code> · 候选模块：
          <b>
            {report.candidates.length
              ? report.candidates.map((c) => `${c.module}(${c.evidence_ids.length})`).join("、")
              : "证据不足"}
          </b>
        </p>
      </div>

      <div className="apollo-prov-card">
        <div className="apollo-prov-card__head">
          <Sparkles size={13} aria-hidden="true" />
          <strong>可选外部模型复核</strong>
        </div>
        <p>
          {mr?.status === "completed"
            ? `${mr.model} 建议优先排查 ${mr.module ?? "待定"}：${mr.rationale}`
            : mr?.status === "fallback"
              ? `模型降级回退（${mr.reason ?? "未通过引用校验"}）`
              : "未启用付费/外部模型，结果完全由确定性日志规则生成"}
        </p>
      </div>

      <div className="apollo-prov-card is-historical">
        <div className="apollo-prov-card__head">
          <HistoryIcon size={13} aria-hidden="true" />
          <strong>冻结历史 HINT 实验档案</strong>
        </div>
        <p>
          {hist
            ? `归档定位：${hist.module ?? "未定位"}（${hist.verification_status ?? hist.status ?? "已归档"}）· 独立保留不混入本次结论`
            : "外部导入日志无冻结研究实验档案"}
        </p>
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
      <Download size={13} aria-hidden="true" />
      导出 JSON
    </a>
  );
}

/**
 * On-demand modal for Raw JSON messages, Topic counts, aligned clocks, and frozen STL table.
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
          <span className="ads-modal-kicker">按需技术核查面板 · t = {fmt(frame?.t_s, 3)} s</span>
          <h2>{scene?.display_name ?? scene?.name ?? "Apollo 场景"} · 原始报文与数据覆盖</h2>
        </div>
        <button
          type="button"
          className="ads-modal-close"
          onClick={() => dialogRef.current?.close()}
        >
          <X size={15} aria-hidden="true" />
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
            <h3>当前游标消息解析字段 (JSON)</h3>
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
            {payloads[kind] == null ? "当前时刻该字段无新鲜采样（缺失）" : JSON.stringify(payloads[kind], null, 2)}
          </pre>
        </section>

        <details className="ads-raw-details" open>
          <summary>六话题对齐消息头与时钟（Record 相对秒 vs 仿真时钟秒）</summary>
          <div className="ads-modal-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>话题</th>
                  <th>序号</th>
                  <th>Record 相对秒</th>
                  <th>消息头秒 (header_s)</th>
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
          <summary>全量 Topic 消息计数（{Object.keys(scene?.topics ?? {}).length} 个通道）</summary>
          <div className="ads-modal-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Topic 名称</th>
                  <th>记录消息数</th>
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
            <summary>冻结 STL 安全规约监测表（{scene?.stl?.length ?? 0} 项）</summary>
            <div className="ads-modal-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>规约名称</th>
                    <th>类型</th>
                    <th>违反</th>
                    <th>鲁棒度</th>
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
