import { useState } from "react";
import { ArrowRight } from "lucide-react";
import { Chart, type Series } from "./Plots";
import { fmt, type Analysis, type Frame, type N, type Scene } from "./data";

const tabs = ["轨迹与净空", "预测与观测", "消息消费", "规划与控制"] as const;
type Tab = (typeof tabs)[number];
const moduleNames: Record<Tab, string> = {
  轨迹与净空: "Planning",
  预测与观测: "Prediction",
  消息消费: "跨模块",
  规划与控制: "Control",
};
const curves: Partial<Record<Tab, Series[]>> = {
  轨迹与净空: [
    { key: "clearance_m", name: "实际净空", color: "#267b67" },
    { key: "plan_clearance_m", name: "规划净空", color: "#517cc3" },
    { key: "predicted_clearance_m", name: "规划与预测净空", color: "#a66b30" },
  ],
  预测与观测: [
    { key: "prediction_error_m", name: "1 s 预测位置误差", color: "#ac6529" },
    {
      key: "prediction_error_3s_m",
      name: "3 s 预测位置误差",
      color: "#526e9c",
    },
  ],
  规划与控制: [
    { key: "plan_speed_mps", name: "规划目标", color: "#5475b0" },
    { key: "control_speed_ref", name: "控制参考", color: "#b16d2c" },
    { key: "actual_speed_mps", name: "实际速度", color: "#29806d" },
  ],
};
export function Meter({
  name,
  value,
  unit,
}: {
  name: string;
  value: N | undefined;
  unit: string;
}) {
  return (
    <div className="ads-meter">
      <small>{name}</small>
      <strong>
        {fmt(value)} <em>{value == null ? "" : unit}</em>
      </strong>
    </div>
  );
}
export function ModuleInspector({
  scene,
  frame,
  analysis,
  target,
  setTarget,
  onSeek,
  windowSlot,
  error,
}: {
  scene: Scene;
  frame?: Frame;
  analysis?: Analysis;
  target: N;
  setTarget: (id: N) => void;
  onSeek: (t: number) => void;
  windowSlot: React.ReactNode;
  error?: string;
}) {
  const [messageKind, setMessageKind] = useState("planning");
  const fields: Record<string, unknown> = {
    ego: frame?.ego, chassis: frame?.chassis, objects: frame?.objects,
    prediction: frame?.predictions, planning: frame?.planning, control: frame?.control,
    consumed_planning: frame?.consumed_planning, consumed_prediction: frame?.consumed_prediction,
  };
  const [inspect, setInspect] = useState(false);
  const [measurementsOpen, setMeasurementsOpen] = useState(false);
  const [tab, setTab] = useState<Tab>("轨迹与净空");
  const focused = target ?? analysis?.target_id ?? null;
  const prediction = frame?.predictions.find((p) => p.id === focused);
  const object = frame?.objects.find((p) => p.id === focused);
  const decisions = frame?.planning?.decisions.filter(
    (d) =>
      focused === null ||
      String(d.id) === String(focused) ||
      d.object_name === String(focused),
  );
  const curve = curves[tab];
  return (
    <section className="ads-card ads-inspector" aria-label="多模块分析工作台">
      <div className="ads-section-title">
        <h2>多模块分析工作台</h2>
        <label>
          分析目标{" "}
          <select
            aria-label="分析目标"
            value={target ?? ""}
            onChange={(e) =>
              setTarget(e.target.value === "" ? null : Number(e.target.value))
            }
          >
            <option value="">自动选择</option>
            {scene.targets?.map((id) => (
              <option key={id} value={id}>
                {id}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="ads-tabs" role="group" aria-label="分析视图">
        {tabs.map((t) => (
          <button key={t} aria-label={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
            <span>{t}</span><small>{moduleNames[t]}</small>
          </button>
        ))}
      </div>
      {error && <p role="alert">{error}</p>}
      {curve &&
        (analysis ? (
          <Chart key={tab}
            samples={analysis.samples}
            series={curve}
            unit={tab === "规划与控制" ? "m/s" : "m"}
            onSeek={onSeek}
          />
        ) : (
          <p className="ads-empty">
            {error ? "窗口数据不可用" : "正在分析所选窗口…"}
          </p>
        ))}
      {tab === "轨迹与净空" && (
        <>
          <div className="ads-facts">
            <Meter
              name="规划首点目标速度"
              value={frame?.planning?.points[0]?.v}
              unit="m/s"
            />
            <Meter
              name="规划首点目标加速度"
              value={frame?.planning?.points[0]?.a}
              unit="m/s²"
            />
            <div className="ads-meter">
              <small>当前对象决策 · {focused ?? "全部"}</small>
              <strong>
                {(decisions ?? []).map((d) => d.action).join(" / ") || "无记录"}
              </strong>
            </div>
          </div>
          <details>
            <summary>
              本帧全部规划对象决策（{frame?.planning?.decisions.length ?? 0}）
            </summary>
            {frame?.planning?.decisions.map((d, i) => (
              <p key={i}>
                {d.object_name || d.id || "未记录对象"} · {d.action}
              </p>
            ))}
          </details>
        </>
      )}
      {tab === "预测与观测" && (
        <>
          <div className="ads-facts">
            <Meter
              name={`目标 ${focused ?? "—"} 观测速度`}
              value={object?.speed_mps}
              unit="m/s"
            />
            <div className="ads-meter">
              <small>预测分类</small>
              <strong>
                {prediction?.is_static == null
                  ? "缺失"
                  : prediction.is_static
                    ? "静态"
                    : "动态"}
              </strong>
            </div>
            <div className="ads-meter">
              <small>目标地图坐标（m）</small>
              <strong>
                {fmt(object?.x, 1)} / {fmt(object?.y, 1)}
              </strong>
            </div>
          </div>
          <details>
            <summary>预测候选轨迹（{prediction?.modes.length ?? 0}）</summary>
            {prediction?.modes.map((m, i) => (
              <p key={i}>
                候选 {i + 1} · 概率 {fmt(m.probability, 3)} · {m.points.length}{" "}
                个点 · 终点 ({fmt(m.points.at(-1)?.x)},{" "}
                {fmt(m.points.at(-1)?.y)}) m
              </p>
            ))}
          </details>
        </>
      )}
      {tab === "消息消费" && (
        <>
          <div className="ads-receipts">
            {frame?.receipts.map((r, i) => (
              <div key={i}>
                <h3 aria-label={`${r.from} → ${r.to}`}>
                  <span>{r.from}</span><ArrowRight size={18} aria-hidden="true" /><span>{r.to}</span>
                </h3>
                <p className={r.status === "matched" ? "ads-receipt-status" : "ads-receipt-status ads-uncertain"}>
                  {(
                    {
                      matched: "完整输入头唯一匹配",
                      missing_header: "消费方缺少输入头",
                      unmatched: "源消息未匹配",
                      no_consumer: "缺少消费方消息",
                      ambiguous: "多条候选源消息",
                    } as Record<string, string>
                  )[r.status] ?? r.status}
                </p>
                <small>
                  源消息序号 {r.seq ?? "缺失"} · {fmt(r.t_s, 3)} s
                </small>
                {r.t_s != null && (
                  <button onClick={() => onSeek(r.t_s!)}>查看源消息</button>
                )}
              </div>
            ))}
          </div>
          {!frame?.receipts.length && <p>此时刻没有可核对的输入引用。</p>}
          <details>
            <summary>对齐消息及原始时钟</summary>
            <div className="ads-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Topic</th>
                    <th>序号</th>
                    <th>Record 相对秒</th>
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
          <details onToggle={e => setInspect(e.currentTarget.open)}>
            <summary>查看消息解析字段</summary>
            <select aria-label="解析字段选择" value={messageKind} onChange={e => setMessageKind(e.target.value)}>
              {Object.keys(fields).map(k => <option key={k} value={k}>{k}</option>)}
            </select>
            {inspect && <pre className="ads-fields">{fields[messageKind] == null ? "缺失" : JSON.stringify(fields[messageKind], null, 2)}</pre>}
          </details>
        </>
      )}
      {tab === "规划与控制" && (
        <>
          <div className="ads-facts">
            <Meter
              name="控制参考加速度"
              value={frame?.control?.accel_ref}
              unit="m/s²"
            />
            <Meter
              name="控制记录实测速度"
              value={frame?.control?.speed_actual}
              unit="m/s"
            />
            <Meter
              name="底盘速度"
              value={frame?.chassis?.speed_mps}
              unit="m/s"
            />
          </div>
          <div className="ads-facts">
            <Meter name="油门指令" value={frame?.control?.throttle} unit="%" />
            <Meter name="制动指令" value={frame?.control?.brake} unit="%" />
            <Meter name="转向指令" value={frame?.control?.steering} unit="%" />
          </div>
        </>
      )}
      <details>
        <summary>调整分析窗口{analysis ? ` · ${fmt(analysis.start_s)} – ${fmt(analysis.end_s)} s` : ""}</summary>
        {windowSlot}
      </details>
      {typeof analysis?.method === "string" && (
        <details>
          <summary>分析口径与时钟</summary>
          <p>{analysis.method}</p>
        </details>
      )}
      {analysis && (
        <details open={measurementsOpen} onToggle={(e) => setMeasurementsOpen(e.currentTarget.open)}>
          <summary>窗口逐时测量（{analysis.samples.length} 个采样点）</summary>
          {measurementsOpen && <div className="ads-table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时刻 / s</th>
                  <th>预测误差 / m</th>
                  <th>实际净空 / m</th>
                  <th>实际速度 / m/s</th>
                  <th>记录决策</th>
                </tr>
              </thead>
              <tbody>
                {analysis.samples.map((s, i) => (
                  <tr key={i}>
                    <td>
                      <button onClick={() => onSeek(s.t_s)}>
                        {fmt(s.t_s)}
                      </button>
                    </td>
                    <td>{fmt(s.prediction_error_m)}</td>
                    <td>{fmt(s.clearance_m)}</td>
                    <td>{fmt(s.actual_speed_mps)}</td>
                    <td>{s.decisions?.join(" / ") || "无记录"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>}
        </details>
      )}
    </section>
  );
}
