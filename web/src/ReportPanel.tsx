import { useEffect, useRef, useState } from "react";
import { Download, Play, Search } from "lucide-react";
import { fmt, scenePath, url, useJob, useResource } from "./data";
import type { Evidence, History, N, Report, Scene } from "./data";

export function JobState({
  state,
}: {
  state: Pick<
    ReturnType<typeof useJob>,
    "job" | "error" | "active" | "sending" | "cancel" | "retry"
  >;
}) {
  return (
    <div className="ads-job" role="status">
      {state.sending && <span>正在提交…</span>}
      {state.job && (
        <>
          <progress value={state.job.percent} max="100" />
          <span>
            {state.job.percent}% ·{" "}
            {(
              {
                queued: "排队中",
                complete: "已完成",
                failed: "失败",
                cancelled: "已取消",
              } as Record<string, string>
            )[state.job.stage] ?? state.job.stage}
          </span>
        </>
      )}
      {state.active && <button onClick={state.cancel}>取消任务</button>}
      {state.job?.error && <span role="alert">{state.job.error}</span>}
      {state.error && (
        <span role="alert">
          {state.error}{" "}
          {state.active && <button onClick={state.retry}>重新查询</button>}
        </span>
      )}
    </div>
  );
}
function EvidenceList({
  items,
  onSeek,
}: {
  items: Evidence[];
  onSeek: (e: Evidence) => void;
}) {
  const [limit, setLimit] = useState(8);
  return (
    <div className="ads-evidence">
      {items.slice(0, limit).map((e) => (
        <button key={e.id} onClick={() => onSeek(e)}>
          <time>{fmt(e.t_s, 3)} s</time>
          <span>
            <strong>{e.title}</strong>
            <small>
              {e.module} · {e.id} · {e.source}
            </small>
            {e.detail}
          </span>
        </button>
      ))}
      {items.length > limit && (
        <button onClick={() => setLimit((n) => n + 12)}>
          显示更多证据（共 {items.length} 条）
        </button>
      )}
      {!items.length && <p>窗口内没有触发可引用的异常。</p>}
    </div>
  );
}
export function ReportPanel({
  scene,
  start,
  end,
  target,
  onSeek,
}: {
  scene: Scene;
  start: number;
  end: number;
  target: N;
  onSeek: (e: Evidence) => void;
}) {
  const [reportId, setReportId] = useState("");
  const [revision, refresh] = useState(0);
  const [model, setModel] = useState(false);
  const remote = useResource<{ model_enabled: boolean }>("settings");
  const hist = useResource<History>(scenePath(scene.id) + "/reports", revision);
  const task = useJob<Report>();
  const seen = useRef("");
  useEffect(() => {
    const r = task.job?.report;
    if (task.job?.stage === "complete" && r?.id && r.id !== seen.current) {
      seen.current = r.id;
      setReportId(r.id);
      refresh((v) => v + 1);
    }
  }, [task.job]);
  const detail = useResource<Report>(
    reportId && reportId !== task.job?.report?.id
      ? "reports/" + encodeURIComponent(reportId)
      : null,
  );
  const report =
    task.job?.report?.id === reportId ? task.job.report : detail?.value;
  const modelReview = report?.model_review as
    | { status?: string; rationale?: string; reason?: string; model?: string }
    | undefined;
  return (
    <section className="ads-card" aria-label="诊断任务与报告">
      <div className="ads-section-title">
        <div>
          <span>证据链与报告</span>
          <h2>窗口诊断</h2>
        </div>
        <Search size={20} />
      </div>
      <div className="ads-task-actions">
        <span>
          {fmt(start)} – {fmt(end)} s ·{" "}
          {target == null ? "自动选取目标" : "目标 " + target}
        </span>
        <label>
          <input
            type="checkbox"
            checked={model}
            disabled={!remote?.value?.model_enabled}
            onChange={(e) => setModel(e.target.checked)}
          />
          模型复核
          {remote?.value?.model_enabled
            ? "（发送窗口证据，可能计费）"
            : "（未启用）"}
        </label>
        <button
          className="ads-primary"
          disabled={task.active}
          onClick={() =>
            task.start(scenePath(scene.id) + "/diagnoses", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                start_s: start,
                end_s: end,
                target_id: target,
                mode: model ? "model" : "offline",
              }),
            })
          }
        >
          <Play size={14} />
          启动诊断
        </button>
      </div>
      <JobState state={task} />
      <div className="ads-history">
        <label>
          已保存的诊断报告{" "}
          <select
            aria-label="已保存的诊断报告"
            value={reportId}
            onChange={(e) => setReportId(e.target.value)}
          >
            <option value="">选择记录</option>
            {reportId &&
              !hist?.value?.reports.some((r) => r.id === reportId) && (
                <option value={reportId}>本次生成</option>
              )}
            {hist?.value?.reports.map((r) => (
              <option key={r.id} value={r.id}>
                {new Date(r.created_at).toLocaleString()} · {r.mode} ·{" "}
                {r.id.slice(0, 6)}
              </option>
            ))}
          </select>
        </label>
      </div>
      {hist?.value?.history_warning && <p role="alert">{hist.value.history_warning}</p>}
      {hist?.error && <p role="alert">{hist.error}</p>}
      {detail?.error && <p role="alert">{detail.error}</p>}
      {report && (
        <article aria-label="本次运行诊断报告" className="ads-report">
          <header className="cockpit-report__topbar">
            <div>
              <p>
                本平台重新执行 · {new Date(report.created_at).toLocaleString()}
              </p>
              <h2>{report.scene.name} 诊断报告</h2>
            </div>
            <a
              className="ads-button"
              href={url("reports/" + encodeURIComponent(report.id) + "/export")}
              download
            >
              <Download size={14} />
              导出 JSON
            </a>
          </header>
          <div className="ads-report-grid">
            <section>
              <h3>诊断结论</h3>
              <p>{report.conclusion}</p>
              <dl>
                <dt>输入与范围</dt>
                <dd>
                  {report.scene.filename} · {fmt(report.window.start_s)}–
                  {fmt(report.window.end_s)} s ·{" "}
                  {report.window.target_id ?? "自动目标"}
                </dd>
                <dt>数据覆盖</dt>
                <dd>
                  {report.scene.completeness ?? "未记录"} ·{" "}
                  {Object.keys(report.scene.topics ?? {}).length} 个 Topic
                </dd>
                <dt>候选模块</dt>
                <dd>
                  {report.candidates
                    .map(
                      (c) => `${c.module}（${c.evidence_ids.length} 条证据）`,
                    )
                    .join("、") || "证据不足"}
                </dd>
              </dl>
              {report.trajectory_control && (
                <details>
                  <summary>
                    轨迹与控制测量（{report.trajectory_control.sample_count}{" "}
                    个样本）
                  </summary>
                  {Object.entries(report.trajectory_control.metrics).map(
                    ([k, v]) => (
                      <p key={k}>
                        {k} · {fmt(v.min)} – {fmt(v.max)} · 有效样本{" "}
                        {v.sample_count}
                      </p>
                    ),
                  )}
                </details>
              )}
              <h3>排查建议</h3>
              <ul>
                {report.recommendations.map((v) => (
                  <li key={v}>{v}</li>
                ))}
              </ul>
              <h3>分析限制</h3>
              <ul>
                {report.limitations.map((v) => (
                  <li key={v}>{v}</li>
                ))}
              </ul>
              {modelReview?.status && modelReview.status !== "disabled" && (
                <p>
                  模型复核 · {modelReview.model} ·{" "}
                  {modelReview.rationale ?? modelReview.reason}
                </p>
              )}
            </section>
            <aside>
              <h3>可回放证据 · {report.evidence.length}</h3>
              <EvidenceList
                key={report.id}
                items={report.evidence}
                onSeek={onSeek}
              />
            </aside>
          </div>
        </article>
      )}
      <details>
        <summary>
          冻结研究档案 · 历史模型运行（{hist?.value?.historical.length ?? 0}）
        </summary>
        {hist?.value?.historical.map((h, i) => (
          <div key={i}>
            <h3>{h.module ?? "未定位模块"}</h3>
            <p>{h.summary ?? "归档未记录摘要"}</p>
            <code>{h.source}</code>
            <p>SHA-256 · {h.sha256}</p>
          </div>
        ))}
      </details>
    </section>
  );
}
