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
  type Evidence,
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
}: {
  frame?: Frame;
  pinnedPrediction?: PinnedPrediction | null;
  selectedModule: ModuleNodeId;
  onSelectModule: (m: ModuleNodeId) => void;
  onSeek: (t: number) => void;
  onOpenRawModal?: (initialTopic?: string) => void;
  evidenceItems?: Evidence[];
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

  const dsPlan =
    ds?.directly_consumed && ds.planning_consumers.length > 0
      ? ds.planning_consumers[0]
      : ds?.nearest_consumed?.planning_consumers[0] ?? null;
  const dsCtrl = dsPlan?.controls[0] ?? null;

  const predEvCount = evidenceItems.filter((e) => e.module === "Prediction").length;
  const planEvCount = evidenceItems.filter((e) => e.module === "Planning").length;
  const ctrlEvCount = evidenceItems.filter((e) => e.module === "Control").length;

  const useDownstream = direction === "downstream" && Boolean(ds);

  const predTime = useDownstream
    ? ds?.prediction_t_s
    : (predPlanReceipt?.t_s ?? frame?.messages.prediction?.t_s ?? null);

  const planTime = useDownstream
    ? (ds?.directly_consumed ? dsPlan?.t_s : null)
    : (planCtrlReceipt?.t_s ?? frame?.messages.planning?.t_s ?? null);

  const ctrlTime = useDownstream
    ? (ds?.directly_consumed ? dsCtrl?.t_s : null)
    : (frame?.messages.control?.t_s ?? null);

  const link1Status = useDownstream
    ? ds?.directly_consumed
      ? "matched"
      : "not_sampled"
    : (predPlanReceipt?.status ?? "no_consumer");

  const link2Status = useDownstream
    ? ds?.directly_consumed && (dsPlan?.control_count ?? 0) > 0
      ? "matched"
      : ds?.directly_consumed
        ? "no_consumer"
        : "not_sampled"
    : (planCtrlReceipt?.status ?? "no_consumer");

  const link1Info = RECEIPT_LABELS[link1Status] ?? { text: "未关联", verified: false };
  const link2Info = RECEIPT_LABELS[link2Status] ?? { text: "未关联", verified: false };

  const predSummary = (() => {
    const p0 = frame?.predictions[0];
    const err3 = p0?.errors_3s?.[0]?.error_m;
    if (err3 != null) return `3 秒预测偏差 ${err3.toFixed(1)} 米`;
    if (frame?.predictions.length) return `正在追踪 ${frame.predictions.length} 个目标`;
    return "此时刻无预测输出";
  })();

  const planSummary = (() => {
    if (useDownstream && !ds?.directly_consumed) {
      return "该帧预测落在规划间隙，未被采样";
    }
    if (useDownstream && ds?.directly_consumed && dsPlan) {
      if (dsPlan.point_count === 0) return "规划未生成可行路径";
      const decs = dsPlan.decisions
        .filter((d) => d.object_name !== "DEST")
        .map((d) => translateDecision(d.type || d.action))
        .filter(Boolean);
      return decs.length ? `决策：${decs[0]}` : "正常输出行驶路径";
    }
    if (frame?.planning) {
      if (frame.planning.is_estop) return "触发紧急制动";
      if (frame.planning.points.length === 0) return "规划未生成可行路径";
      const st = (frame.planning.status ?? "").toUpperCase();
      if (st && st !== "OK") return "规划器回报异常状态";
      const decs = frame.planning.decisions
        .filter((d) => d.object_name !== "DEST")
        .map((d) => translateDecision(d.type || d.action))
        .filter(Boolean);
      return decs.length ? `决策：${decs[0]}` : "正常输出行驶路径";
    }
    return "此时刻无规划输出";
  })();

  const ctrlSummary = (() => {
    if (useDownstream && !ds?.directly_consumed) {
      return "未触发下游控制更新";
    }
    if (useDownstream && ds?.directly_consumed && dsCtrl) {
      const pedal =
        (dsCtrl.brake ?? 0) > (dsCtrl.throttle ?? 0)
          ? `制动 ${fmt(dsCtrl.brake, 0)}%`
          : `油门 ${fmt(dsCtrl.throttle, 0)}%`;
      return `目标车速 ${fmt(dsCtrl.speed_ref, 1)} m/s · ${pedal}`;
    }
    if (frame?.control) {
      const pedal =
        (frame.control.brake ?? 0) > (frame.control.throttle ?? 0)
          ? `制动 ${fmt(frame.control.brake, 0)}%`
          : `油门 ${fmt(frame.control.throttle, 0)}%`;
      return `目标车速 ${fmt(frame.control.speed_ref, 1)} m/s · ${pedal}`;
    }
    return "此时刻无控制输出";
  })();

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
              <span className="ev-chain__badge">正常</span>
            )}
          </div>
          <div className="ev-chain__seq">
            {tS != null ? `时刻 ${tS.toFixed(2)} 秒` : "此时刻未采样"}
          </div>
          <p className="ev-chain__summary">{summary}</p>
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

      {useDownstream && ds && !ds.directly_consumed && ds.nearest_consumed && (
        <div className="ev-chain__nearest-hint">
          <span>
            当前帧处于规划采样间隙，相邻已传递的完整链路位于{" "}
            <b>{ds.nearest_consumed.prediction_t_s.toFixed(2)} 秒</b>
          </span>
          <button
            type="button"
            onClick={() => onSeek(ds.nearest_consumed!.prediction_t_s + 1e-6)}
          >
            跳至该时刻
          </button>
        </div>
      )}
    </div>
  );
}
