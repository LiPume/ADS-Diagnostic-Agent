import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, Download, ExternalLink, History as HistoryIcon, X } from "lucide-react";
import { humanizeReportText } from "./reportAdapter";
import { decodeReportV2, type ReportV2 } from "../features/diagnosis/contracts";
import { fmt, scenePath, url, useResource } from "./data";
import type { History, Report } from "./data";

export function UnifiedReportArchive({
  sceneId,
  sceneSource,
  sceneDisplayName,
  revision = 0,
  onOpenRoadReport,
  onOpenApolloReport,
}: {
  sceneId: string;
  sceneSource: "nuscenes" | "apollo";
  sceneDisplayName: string;
  revision?: number;
  onOpenRoadReport: (report: ReportV2) => void;
  onOpenApolloReport: (report: Report, historical: History["historical"]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [error, setError] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);

  const history = useResource<History>(
    open && sceneId ? scenePath(sceneId) + "/reports" : null,
    revision,
  );
  const savedRow = useResource<Report & { report?: unknown }>(
    open && selectedId ? "reports/" + encodeURIComponent(selectedId) : null,
    revision,
  );

  useEffect(() => {
    setSelectedId("");
    setError("");
  }, [sceneId]);

  useEffect(() => {
    if (open && dialogRef.current && !dialogRef.current.open) {
      dialogRef.current.showModal();
    }
  }, [open]);

  const reports = history?.value?.reports ?? [];
  const historicalRuns = history?.value?.historical ?? [];
  const activeSaved =
    savedRow?.value && savedRow.value.scene_id === sceneId
      ? savedRow.value
      : null;

  return (
    <>
      <button
        type="button"
        className="cockpit-nav__return"
        onClick={() => {
          setOpen(true);
          setError("");
        }}
      >
        <Archive size={14} aria-hidden="true" />
        报告档案
      </button>
      {open &&
        createPortal(
          <dialog
            ref={dialogRef}
            className="ads-modal-dialog"
            aria-label="诊断报告档案"
            onClose={() => setOpen(false)}
          >
            <header className="ads-modal-header">
              <div>
                <span className="ads-modal-kicker">
                  {sceneSource === "apollo" ? "Apollo 仿真故障案例" : "nuScenes 真实道路场景"}
                </span>
                <h2>{sceneDisplayName} · 报告档案</h2>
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
              <p className="ads-modal-lead">
                每次完成的诊断结果均自动保存在本机 SQLite 档案库中，可随时在驾驶舱「04 / 诊断报告」中重新打开并回放证据，或导出原始 JSON。
              </p>

              {history?.error && <p className="ads-inline-alert" role="alert">{history.error}</p>}
              {history?.value?.history_warning && (
                <p className="ads-inline-alert" role="alert">{history.value.history_warning}</p>
              )}

              <label className="ads-modal-field">
                <span>已保存的本机诊断报告（{reports.length} 份）</span>
                <select
                  aria-label="已保存的诊断报告"
                  value={selectedId}
                  onChange={(e) => {
                    setError("");
                    setSelectedId(e.target.value);
                  }}
                >
                  <option value="">选择历史诊断记录…</option>
                  {reports.map((r) => (
                    <option key={r.id} value={r.id}>
                      {new Date(r.created_at).toLocaleString()} · {r.mode} · {r.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>

              {!history && <p className="ads-modal-muted">正在读取本机档案库…</p>}
              {history?.value && reports.length === 0 && (
                <p className="ads-modal-muted">当前场景暂无本机生成的报告。可在「03 / 全域诊断」启动诊断。</p>
              )}
              {savedRow?.error && <p className="ads-inline-alert" role="alert">{savedRow.error}</p>}
              {error && <p className="ads-inline-alert" role="alert">{error}</p>}

              {activeSaved && (
                <div className="ads-archive-preview">
                  <p className="ads-archive-preview__conclusion">{humanizeReportText(activeSaved.conclusion)}</p>
                  <div className="ads-archive-actions">
                    <button
                      type="button"
                      className="ads-btn-primary"
                      onClick={() => {
                        try {
                          if (sceneSource === "nuscenes") {
                            const v2 = decodeReportV2(activeSaved.report);
                            onOpenRoadReport(v2);
                          } else {
                            onOpenApolloReport(activeSaved, historicalRuns);
                          }
                          dialogRef.current?.close();
                        } catch (e) {
                          setError(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      <ExternalLink size={14} aria-hidden="true" />
                      在驾驶舱打开
                    </button>
                    <a
                      className="ads-btn-secondary"
                      href={url("reports/" + encodeURIComponent(selectedId) + "/export")}
                      download
                    >
                      <Download size={14} aria-hidden="true" />
                      导出 JSON
                    </a>
                  </div>
                </div>
              )}

              {sceneSource === "apollo" && historicalRuns.length > 0 && (
                <section className="ads-frozen-history-box" aria-label="冻结历史实验结果">
                  <div className="ads-frozen-history-box__head">
                    <HistoryIcon size={14} aria-hidden="true" />
                    <strong>冻结研究档案 · 历史 HINT 实验结果（只读对照）</strong>
                  </div>
                  <p className="ads-modal-muted">
                    以下结果来自离线冻结研究归档，不混入当前本机规则诊断结论：
                  </p>
                  {historicalRuns.map((h, idx) => (
                    <div key={idx} className="ads-frozen-history-item">
                      <div className="ads-frozen-history-item__row">
                        <span className="ads-chip ads-chip--amber">
                          历史模型定位：{h.module ?? "未定位"}
                        </span>
                        {h.verification_status && (
                          <span className="ads-chip">核验状态：{h.verification_status}</span>
                        )}
                      </div>
                      <p>{h.summary ?? "归档未记录摘要"}</p>
                      <small>
                        来源：<code>{h.source}</code> · SHA-256：{fmt(null).replace("缺失", "")}
                        <code>{h.sha256?.slice(0, 16)}…</code>
                      </small>
                    </div>
                  ))}
                </section>
              )}
            </div>
          </dialog>,
          document.body,
        )}
    </>
  );
}
