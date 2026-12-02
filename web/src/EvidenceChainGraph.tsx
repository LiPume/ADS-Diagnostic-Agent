import { useState } from "react";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Code2,
  HelpCircle,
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

const RECEIPT_LABELS: Record<
  string,
  { text: string; verified: boolean }
> = {
  matched: { text: "输入头唯一核实", verified: true },
  missing_header: { text: "消费方缺输入头", verified: false },
  unmatched: { text: "源消息未匹配", verified: false },
  ambiguous: { text: "多条候选歧义", verified: false },
  no_consumer: { text: "当前无消费报文", verified: false },
  not_sampled: { text: "未被 10Hz 规划采样", verified: false },
};

export function EvidenceChainGraph({
  frame,
  pinnedPrediction,
  selectedModule,
  onSelectModule,
  onSeek,
  onOpenRawModal,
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

  // Build node descriptors depending on chain direction
  const useDownstream = direction === "downstream" && Boolean(ds);

  const predSeq = useDownstream
    ? ds?.prediction_seq
    : (predPlanReceipt?.seq ?? frame?.messages.prediction?.seq ?? null);
  const predTime = useDownstream
    ? ds?.prediction_t_s
    : (predPlanReceipt?.t_s ?? frame?.messages.prediction?.t_s ?? null);

  const planSeq = useDownstream
    ? (ds?.directly_consumed ? dsPlan?.seq : null)
    : (planCtrlReceipt?.seq ?? frame?.planning?.seq ?? null);
  const planTime = useDownstream
    ? (ds?.directly_consumed ? dsPlan?.t_s : null)
    : (planCtrlReceipt?.t_s ?? frame?.messages.planning?.t_s ?? null);

  const ctrlSeq = useDownstream
    ? (ds?.directly_consumed ? dsCtrl?.seq : null)
    : (frame?.control?.seq ?? frame?.messages.control?.seq ?? null);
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

  const link1Info = RECEIPT_LABELS[link1Status] ?? { text: link1Status, verified: false };
  const link2Info = RECEIPT_LABELS[link2Status] ?? { text: link2Status, verified: false };

  const predSummary = (() => {
    const p0 = frame?.predictions[0];
    const err3 = p0?.errors_3s?.[0]?.error_m;
    if (err3 != null) return `最佳 3s 误差 ${err3.toFixed(2)} m`;
    if (frame?.predictions.length) return `${frame.predictions.length} 个预测目标`;
    return "等待预测消息";
  })();

  const planSummary = (() => {
    if (useDownstream && ds?.directly_consumed && dsPlan) {
      return `${dsPlan.point_count} 轨迹点 · ${dsPlan.decisions.length} 项决策`;
    }
    if (frame?.planning) {
      const decs = frame.planning.decisions
        .filter((d) => d.object_name !== "DEST")
        .map((d) => d.type || d.action)
        .slice(0, 2);
      return decs.length
        ? decs.join(" / ")
        : `${frame.planning.points.length} 轨迹点 · ${frame.planning.status ?? "OK"}`;
    }
    return "当前无新鲜规划";
  })();

  const ctrlSummary = (() => {
    if (useDownstream && ds?.directly_consumed && dsPlan && dsCtrl) {
      return `共 ${dsPlan.control_count} 条引用 · 参考 ${fmt(dsCtrl.speed_ref, 1)} m/s`;
    }
    if (frame?.control) {
      return `参考 ${fmt(frame.control.speed_ref, 2)} m/s · 油门 ${fmt(frame.control.throttle, 0)}%`;
    }
    return "当前无控制消息";
  })();

  const renderEdge = (info: { text: string; verified: boolean }) => (
    <div
      className={`ev-chain__edge ${info.verified ? "is-verified" : "is-unverified"}`}
      title={
        info.verified
          ? "已通过完整 Protobuf 消息头字节序列唯一核实消费关系"
          : "未确认直接消费，不可视为已验证故障传播链"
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
    seq: N | undefined,
    tS: N | undefined,
    summary: string,
    evCount: number,
    rawKey: string,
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
            <strong>{id}</strong>
            {evCount > 0 ? (
              <span className="ev-chain__badge ev-chain__badge--warn">
                <AlertCircle size={10} />
                {evCount} 异常
              </span>
            ) : (
              <span className="ev-chain__badge">正常采样</span>
            )}
          </div>
          <div className="ev-chain__seq">
            {seq != null ? `#${seq}` : "未采样"} · {tS != null ? `${tS.toFixed(3)}s` : "—"}
          </div>
          <p className="ev-chain__summary">{summary}</p>
        </button>
        {onOpenRawModal && (
          <button
            type="button"
            className="ev-chain__raw-btn"
            title={`查看 ${id} 原始报文与消息头`}
            onClick={() => onOpenRawModal(rawKey)}
          >
            <Code2 size={11} />
            原始报文
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="ev-chain" aria-label="Prediction 至 Planning 至 Control 模块消费证据链">
      <div className="ev-chain__header">
        <div className="ev-chain__mode-tabs" role="group" aria-label="链路追溯方向">
          <button
            type="button"
            className={direction === "downstream" ? "is-active" : ""}
            aria-pressed={direction === "downstream"}
            onClick={() => setDirection("downstream")}
          >
            预测顺向消费链
          </button>
          <button
            type="button"
            className={direction === "upstream" ? "is-active" : ""}
            aria-pressed={direction === "upstream"}
            onClick={() => setDirection("upstream")}
          >
            当前控制反查链
          </button>
        </div>
        <span className="ev-chain__legend">
          <HelpCircle size={11} aria-hidden="true" />
          实线=报文头已核实 · 虚线=未采样/缺引用
        </span>
      </div>

      <div className="ev-chain__flow">
        {renderNode("Prediction", predSeq, predTime, predSummary, predEvCount, "prediction")}
        {renderEdge(link1Info)}
        {renderNode(
          "Planning",
          planSeq,
          planTime,
          planSummary,
          planEvCount,
          useDownstream ? "planning" : "consumed_planning",
        )}
        {renderEdge(link2Info)}
        {renderNode("Control", ctrlSeq, ctrlTime, ctrlSummary, ctrlEvCount, "control")}
      </div>

      {useDownstream && ds && !ds.directly_consumed && ds.nearest_consumed && (
        <div className="ev-chain__nearest-hint">
          <span>
            当前 50Hz 预测 <b>#{ds.prediction_seq}</b> 落在两次 10Hz 规划之间；相邻已消费版本为{" "}
            <b>
              Prediction #{ds.nearest_consumed.prediction_seq} → Planning #
              {ds.nearest_consumed.planning_consumers[0]?.seq} → Control #
              {ds.nearest_consumed.planning_consumers[0]?.controls[0]?.seq ?? "—"} (
              {ds.nearest_consumed.planning_consumers[0]?.control_count ?? 0} 条)
            </b>
          </span>
          <button
            type="button"
            onClick={() => onSeek(ds.nearest_consumed!.prediction_t_s + 1e-6)}
          >
            跳至已消费预测 #{ds.nearest_consumed.prediction_seq}
          </button>
        </div>
      )}
    </div>
  );
}
