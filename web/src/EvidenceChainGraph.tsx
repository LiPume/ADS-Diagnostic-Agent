import { useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Link2Off,
} from "lucide-react";
import {
  fmt,
  type DownstreamChain,
  formatSpeed,
  isAnomaly,
  type Event,
  type Frame,
  type N,
  type PinnedPrediction,
} from "./data";

export type ModuleNodeId = "Prediction" | "Planning" | "Control";

const MODULE_ZH: Record<ModuleNodeId, string> = {
  Prediction: "预测模块",
  Planning: "规划模块",
  Control: "控制模块",
};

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

function translateDecision(raw: string | null | undefined): string {
  if (!raw) return "";
  const up = raw.trim().toUpperCase();
  for (const [k, zh] of Object.entries(DECISION_ZH)) {
    if (up.includes(k)) return zh;
  }
  return raw;
}

const RECEIPT_LABELS: Record<
  string,
  { text: string; verified: boolean }
> = {
  matched: { text: "已传递", verified: true },
  missing_header: { text: "未关联", verified: false },
  unmatched: { text: "未关联", verified: false },
  ambiguous: { text: "待核实", verified: false },
  no_consumer: { text: "无下游", verified: false },
  not_sampled: { text: "未采样", verified: false },
};

export function EvidenceChainGraph({
  frame,
  pinnedPrediction,
  selectedModule,
  onSelectModule,
  onSeek,
  evidenceItems = [],
  onOpenRawModal,
}: {
  frame?: Frame;
  pinnedPrediction?: PinnedPrediction | null;
  selectedModule: ModuleNodeId;
  onSelectModule: (m: ModuleNodeId) => void;
  onSeek: (t: number) => void;
  onOpenRawModal?: (initialTopic?: string) => void;
  evidenceItems?: Event[];
}) {
  const [direction, setDirection] = useState<"upstream" | "downstream">("downstream");

  const predPlanReceipt = frame?.receipts.find(
    (r) => r.from === "prediction" && r.to === "planning",
  );
  const planCtrlReceipt = frame?.receipts.find(
    (r) => r.from === "planning" && r.to === "control",
  );

  const ds: DownstreamChain | null | undefined =
    pinnedPrediction?.downstream ?? frame?.downstream;

  const forward = direction === "downstream";
  const dsPlan = ds?.planning_consumers.find((p) => p.control_count > 0) ?? ds?.planning_consumers[0];
  const dsCtrl = dsPlan?.controls[0];
  const consumedPlan = frame?.consumed_planning;
  const gap = forward && !ds?.ambiguous && !ds?.directly_consumed && Boolean(ds?.nearest_consumed);
  const link1Status = forward
    ? ds?.directly_consumed ? "matched" : ds?.ambiguous ? "ambiguous" : gap ? "not_sampled" : "unmatched"
    : predPlanReceipt?.status ?? "no_consumer";
  const link2Status = forward
    ? dsCtrl ? "matched" : gap ? "not_sampled" : "no_consumer"
    : planCtrlReceipt?.status ?? "no_consumer";
  const link1Info = RECEIPT_LABELS[link1Status] ?? RECEIPT_LABELS.unmatched;
  const link2Info = RECEIPT_LABELS[link2Status] ?? RECEIPT_LABELS.unmatched;
  const predTime = forward ? ds?.prediction_t_s : predPlanReceipt?.t_s;
  const planTime = forward ? dsPlan?.t_s : consumedPlan?.t_s;
  const ctrlTime = forward ? dsCtrl?.t_s : frame?.control?.t_s;

  const anomalyCount = (module: ModuleNodeId, time: N | undefined) =>
    time == null ? 0 : evidenceItems.filter((e) =>
      e.module === module && isAnomaly(e) && Math.abs(e.t_s - time) < 0.000001
    ).length;
  const predEvCount = anomalyCount("Prediction", predTime);
  const planStatus = forward ? dsPlan?.status : consumedPlan?.status;
  const points = forward ? dsPlan?.point_count : consumedPlan?.points.length;
  const planFault = Boolean(planStatus && planStatus !== "OK") || points === 0;
  const control = forward ? dsCtrl : frame?.control;
  const ctrlFault = Boolean(control?.status && control.status !== "OK");
  const planEvCount = Math.max(Number(planFault), anomalyCount("Planning", planTime));
  const ctrlEvCount = Math.max(Number(ctrlFault), anomalyCount("Control", ctrlTime));
  const predSummary = predTime == null ? "缺少已核验的预测报文"
    : `预测报文 #${(forward ? ds?.prediction_seq : frame?.consumed_prediction?.seq) ?? "—"}`;
  const decision = (forward ? dsPlan?.decisions : consumedPlan?.decisions)?.find((d) => d.object_name !== "DEST");
  const planSummary = planFault ? (points === 0 ? "规划未输出轨迹" : "规划器回报异常状态")
    : gap ? "本帧预测未被规划采样"
    : decision ? translateDecision(decision.type || decision.action)
    : points != null ? `规划输出 ${points} 个轨迹点` : "暂无匹配的规划报文";
  const ctrlSummary = ctrlFault ? "控制器回报异常状态" : control
    ? `参考车速 ${formatSpeed(control.speed_ref)} · 制动 ${fmt(control.brake, 0)}%`
    : gap ? "本帧无对应控制更新" : "暂无匹配的控制报文";
  const nearestT = gap ? ds?.nearest_consumed?.prediction_t_s : null;
  const fault = predEvCount + planEvCount + ctrlEvCount > 0;
  const complete = link1Info.verified && link2Info.verified;
  const statusText = fault ? "当前消息包含模块异常，见卡片中的观测。"
    : complete ? "链路完整，两段消息传递均已核实。"
    : gap ? `正常采样间隙，相邻完整链路位于 ${fmt(nearestT, 2)} s。`
    : !frame || (forward && !ds) || (!forward && !frame.control) ? "当前数据不足，无法核验链路。"
    : "上游引用缺失或未能唯一匹配，链路尚未核实。";

  const renderEdge = (info: { text: string; verified: boolean }) => (
    <div
      className={`ev-chain__edge ${info.verified ? "is-verified" : "is-unverified"}`}
      title={
        info.verified
          ? "下游报文已核实确实使用了上游这一帧的输出"
          : "该帧未被下游直接采样，或缺少传递关联"
      }
    >
      <div className="ev-chain__line">
        {info.verified ? <CheckCircle2 size={12} /> : <Link2Off size={12} />}
        <ArrowRight size={13} />
      </div>
      <span>{info.text}</span>
    </div>
  );

  const renderNode = (
    id: ModuleNodeId,
    tS: N | undefined,
    summary: string,
    evCount: number,
  ) => {
    const active = selectedModule === id;
    return (
      <div
        className={`ev-chain__node ${active ? "is-active" : ""} ${evCount > 0 ? "has-anomaly" : ""}`}
      >
        <button
          type="button"
          className="ev-chain__node-main"
          aria-pressed={active}
          onClick={() => {
            onSelectModule(id);
            if (typeof tS === "number" && Number.isFinite(tS)) {
              onSeek(tS + 1e-6);
            }
          }}
        >
          <div className="ev-chain__node-top">
            <strong>{MODULE_ZH[id]}</strong>
            {evCount > 0 ? (
              <span className="ev-chain__badge ev-chain__badge--warn">
                <AlertCircle size={11} />
                {evCount} 异常
              </span>
            ) : (
              <span className="ev-chain__badge">{tS == null ? (gap ? "间隙" : "待核验") : "已记录"}</span>
            )}
          </div>
          <div className="ev-chain__seq">
            {tS != null ? `时刻 ${tS.toFixed(2)} 秒` : "此时刻未采样"}
          </div>
          <p className="ev-chain__summary" title={summary}>{summary}</p>
        </button>
      </div>
    );
  };

  return (
    <div className="ev-chain" aria-label="预测至规划至控制模块数据传递链路">
      <div className="ev-chain__header">
        <div className="ev-chain__mode-tabs" role="group" aria-label="链路查看方式">
          <button
            type="button"
            className={direction === "downstream" ? "is-active" : ""}
            aria-pressed={direction === "downstream"}
            onClick={() => setDirection("downstream")}
          >
            按预测流向
          </button>
          <button
            type="button"
            className={direction === "upstream" ? "is-active" : ""}
            aria-pressed={direction === "upstream"}
            onClick={() => setDirection("upstream")}
          >
            按控制反查
          </button>
        </div>
        <span className="ev-chain__legend">
          实线 = 已传递 · 虚线 = 未采样或未关联
        </span>
      </div>

      <div className="ev-chain__flow">
        {renderNode("Prediction", predTime, predSummary, predEvCount)}
        {renderEdge(link1Info)}
        {renderNode("Planning", planTime, planSummary, planEvCount)}
        {renderEdge(link2Info)}
        {renderNode("Control", ctrlTime, ctrlSummary, ctrlEvCount)}
      </div>

      <div className={`ev-chain__nearest-hint ${fault ? "has-fault" : complete ? "is-complete" : ""}`}>
        <span>{statusText}</span>
      </div>
      <div className="ev-chain__actions">
        <button type="button" disabled={nearestT == null}
          onClick={() => nearestT != null && onSeek(nearestT + 1e-9)}>跳至该时刻</button>
        <button type="button" disabled={!frame}
          onClick={() => onOpenRawModal?.(direction === "upstream" ? "consumed_planning" : "downstream")}>
          查看链路报文
        </button>
      </div>
    </div>
  );
}
