import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { decodeReportV2, type ReportV2 } from "../features/diagnosis/contracts";
import { fmt, scenePath, url, useResource } from "./data";
import type { History, Scene } from "./data";

export function RoadSources({ sceneId }: { sceneId: string }) {
  const info = useResource<Scene>(scenePath(sceneId));
  const s = info?.value;
  const status =
    s?.integrity === "complete"
      ? "资产齐备"
      : s?.integrity === "partial"
        ? "部分缺失"
        : s?.integrity === "unavailable"
          ? "资产缺失"
          : "";
  return (
    <p className="road-provenance">
      <b>
        nuScenes 道路风险分析
        {s ? " · " + fmt(s.duration_s, 1) + " s · " + status : ""}
      </b>
      <br />
      速度、制动、油门和转向根据位姿估算。车道和规划路径由转换工具生成。
      {s && (
        <>
          <br />
          前视视频 {s.capabilities.has_video ? "可用" : "缺失"} · LiDAR{" "}
          {s.capabilities.has_lidar ? "可用" : "缺失"}
        </>
      )}
    </p>
  );
}
export function useRoadSelection(sceneId: string, live: ReportV2 | null) {
  const [saved, setSaved] = useState<{
    sceneId: string;
    live: ReportV2 | null;
    value: ReportV2;
  } | null>(null);
  useEffect(() => setSaved(null), [sceneId, live]);
  return {
    report:
      saved?.sceneId === sceneId && saved.live === live ? saved.value : live,
    show: (value: ReportV2) => setSaved({ sceneId, live, value }),
    clear: () => setSaved(null),
  };
}
export function RoadArchive({
  sceneId,
  onSelect,
}: {
  sceneId: string;
  onSelect: (r: ReportV2) => void;
}) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const history = useResource<History>(
    open ? scenePath(sceneId) + "/reports" : null,
  );
  const row = useResource<{ scene_id: string; report: unknown }>(
    open && id ? "reports/" + encodeURIComponent(id) : null,
  );
  const archived = row?.value;
  useEffect(() => {
    if (open && dialog.current && !dialog.current.open)
      dialog.current.showModal();
  }, [open]);
  return (
    <>
      <button
        className="cockpit-nav__return"
        onClick={() => {
          setOpen(true);
          setId("");
          setError("");
        }}
      >
        报告档案
      </button>
      {open &&
        createPortal(
          <dialog
            className="ads-road-archive"
            ref={dialog}
            aria-label="道路场景报告档案"
            onClose={() => setOpen(false)}
          >
            <header>
              <h2>道路场景报告档案</h2>
              <button onClick={() => dialog.current?.close()}>关闭</button>
            </header>
            <p>全场景诊断完成后，报告自动保存在本机。</p>
            {history?.error && <p role="alert">{history.error}</p>}
            <label>
              已保存的报告{" "}
              <select
                aria-label="已保存的道路报告"
                value={id}
                onChange={(e) => {
                  setError("");
                  setId(e.target.value);
                }}
              >
                <option value="">选择记录</option>
                {history?.value?.reports.map((r) => (
                  <option key={r.id} value={r.id}>
                    {new Date(r.created_at).toLocaleString()} · {r.mode} ·{" "}
                    {r.id.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            {!history && <p>正在读取记录…</p>}
            {history?.value && !history.value.reports.length && (
              <p>此场景暂无保存的报告。</p>
            )}
            {row?.error && <p role="alert">{row.error}</p>}
            {error && <p role="alert">{error}</p>}
            {archived && archived.scene_id === sceneId && (
              <div className="ads-archive-actions">
                <button
                  onClick={() => {
                    try {
                      const value = decodeReportV2(archived.report);
                      onSelect(value);
                      dialog.current?.close();
                    } catch (e) {
                      setError(e instanceof Error ? e.message : String(e));
                    }
                  }}
                >
                  在驾驶舱打开
                </button>
                <a
                  href={url("reports/" + encodeURIComponent(id) + "/export")}
                  download
                >
                  导出 JSON
                </a>
              </div>
            )}
          </dialog>,
          document.body,
        )}
    </>
  );
}
