import { useEffect, useRef, useState } from "react";
import { ArrowLeft, FolderOpen, Pause, Play, Upload } from "lucide-react";
import { Bev } from "./Plots";
import { Meter, ModuleInspector } from "./ModuleInspector";
import { JobState, ReportPanel } from "./ReportPanel";
import { fmt, scenePath, useJob, useResource } from "./data";
import type { Analysis, Event, Frame, N, Report, Scene } from "./data";

function WindowControls({
  start,
  end,
  duration,
  onApply,
}: {
  start: number;
  end: number;
  duration: number;
  onApply: (s: number, e: number) => void;
}) {
  const [left, setLeft] = useState(String(start)),
    [right, setRight] = useState(String(end));
  const [error, setError] = useState("");
  useEffect(() => {
    setLeft(String(start));
    setRight(String(end));
  }, [start, end]);
  return (
    <form
      className="ads-window"
      onSubmit={(e) => {
        e.preventDefault();
        const a = Number(left),
          b = Number(right);
        if (
          !left ||
          !right ||
          !Number.isFinite(a) ||
          !Number.isFinite(b) ||
          a < 0 ||
          b < a ||
          b > duration
        ) {
          setError("时间窗应在日志范围内，终点须大于或等于起点。");
          return;
        }
        setError("");
        onApply(a, b);
      }}
    >
      <span>时间窗口</span>
      <label>
        起点 / s
        <input
          type="number"
          step="any"
          min="0"
          max={duration}
          value={left}
          onChange={(e) => setLeft(e.target.value)}
          required
        />
      </label>
      <label>
        终点 / s
        <input
          type="number"
          step="any"
          min={left || 0}
          max={duration}
          value={right}
          onChange={(e) => setRight(e.target.value)}
          required
        />
      </label>
      <button type="submit">分析窗口</button>
      <button
        type="button"
        onClick={() => {
          setError("");
          onApply(0, duration);
        }}
      >
        全场景
      </button>
      {error && <span role="alert">{error}</span>}
    </form>
  );
}

function CaseDesk({ scene }: { scene: Scene }) {
  const duration = scene.duration_s ?? 0;
  const initialTime = Math.min(duration, Math.max(0, scene.first_ego_s ?? 0));
  const [t, setT] = useState(initialTime),
    [playing, setPlaying] = useState(false),
    [rate, setRate] = useState(1);
  const [target, setTarget] = useState<N>(null);
  const [bounds, setBounds] = useState<[number, number]>([0, duration]);
  const [tab, setTab] = useState<"replay" | "diagnosis" | "data">("replay");
  const [limit, setLimit] = useState(4);
  const [report, setReport] = useState<Report>();
  const replayAnchor = useRef<HTMLElement>(null);
  const path = scenePath(scene.id);
  const frame = useResource<Frame>(path + "/frame?t_s=" + t);
  const params = new URLSearchParams({
    start_s: String(bounds[0]),
    end_s: String(bounds[1]),
  });
  if (target !== null) params.set("target_id", String(target));
  const analysis = useResource<Analysis>(path + "/analysis?" + params);
  const lastFrame = useRef<Frame | undefined>(undefined);
  if (frame?.value) lastFrame.current = frame.value;
  const shown = frame?.error ? undefined : (frame?.value ?? lastFrame.current);
  useEffect(() => {
    if (!playing || !frame?.value) return;
    if (t >= duration) {
      setPlaying(false);
      return;
    }
    const timer = window.setTimeout(
      () =>
        setT((v) => Math.min(duration, Number((v + 0.25 * rate).toFixed(6)))),
      250,
    );
    return () => window.clearTimeout(timer);
  }, [t, rate, playing, frame?.value, duration]);
  useEffect(() => {
    if (frame?.error) setPlaying(false);
  }, [frame?.error]);
  const seek = (n: number) => {
    setPlaying(false);
    setT(Math.max(0, Math.min(duration, n)));
    setTab("replay");
  };
  const jump = (e: Event, reportWindow?: Report["window"]) => {
    if (reportWindow) {
      setBounds([reportWindow.start_s, reportWindow.end_s]);
      setTarget(e.target_id ?? reportWindow.target_id ?? null);
      setLimit(4);
    } else if (e.target_id != null) {
      setTarget(e.target_id);
    }
    seek(e.t_s);
    requestAnimationFrame(() =>
      replayAnchor.current?.scrollIntoView({
        behavior: "auto",
        block: "start",
      }),
    );
  };
  const events = analysis?.value?.events ?? [];
  return (
    <>
      <div className="ads-case-heading">
        <div>
          <h1>{scene.name}</h1>
          <p>Apollo Record <span>·</span> {fmt(duration)} s <span>·</span> {scene.targets?.length ?? 0} 个观测目标</p>
        </div>
        <div className="ads-view-tabs">
          {(
            [
              ["replay", "运行回放"],
              ["diagnosis", "诊断与报告"],
              ["data", "数据详情"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              aria-pressed={tab === id}
              onClick={() => {
                setPlaying(false);
                setTab(id);
              }}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <section
        ref={replayAnchor}
        hidden={tab !== "replay"}
        className="ads-replay"
        aria-label="运行回放"
      >
        <div className="ads-replay-main">
          <Bev
            frame={shown}
            target={target ?? analysis?.value?.target_id ?? null}
            onTarget={setTarget}
          />
          <div className="ads-playbar">
            <button
              aria-label={playing ? "暂停回放" : "播放回放"}
              disabled={duration <= 0}
              onClick={() => {
                if (t >= duration) setT(0);
                setPlaying((v) => !v);
              }}
            >
              {playing ? <Pause size={17} /> : <Play size={17} />}
            </button>
            <strong>{fmt(t, 2)} s</strong>
            <input
              aria-label="Record 回放时间"
              type="range"
              min="0"
              max={duration}
              step=".01"
              value={t}
              onChange={(e) => seek(Number(e.target.value))}
            />
            <span>{fmt(duration)} s</span>
            <select
              aria-label="回放倍速"
              value={rate}
              onChange={(e) => setRate(Number(e.target.value))}
            >
              {[0.5, 1, 2, 4].map((n) => (
                <option key={n} value={n}>
                  {n}×
                </option>
              ))}
            </select>
          </div>
          {frame?.error && <p className="ads-feedback" role="alert">{frame.error}</p>}
          <section className="ads-state" aria-label="车辆状态">
            <div className="ads-section-title">
              <h3>车辆状态</h3>
              <span>{shown ? `采样 ${fmt(shown.t_s, 2)} s` : "等待读取回放帧"}</span>
            </div>
            <div className="ads-facts">
              <Meter name="定位速度" value={shown?.ego?.speed_mps} unit="m/s" />
              <Meter name="纵向加速度" value={shown?.ego?.accel_mps2} unit="m/s²" />
              <Meter name="底盘油门" value={shown?.chassis?.throttle} unit="%" />
              <Meter name="底盘制动" value={shown?.chassis?.brake} unit="%" />
              <Meter name="底盘转向" value={shown?.chassis?.steering} unit="%" />
            </div>
          </section>
        </div>
        <aside className="ads-card ads-events">
          <div className="ads-section-title">
            <h2>异常时间线</h2>
            {analysis?.value && <span className={events.length ? "ads-flag" : ""}>{events.length} 条记录</span>}
          </div>
          <p className="ads-context">分析窗口 {fmt(bounds[0])} – {fmt(bounds[1])} s</p>
          <div className="ads-event-list">
            {events.slice(0, limit).map((e, i) => (
              <button key={e.source + "-" + i} onClick={() => jump(e)}>
                <time>{fmt(e.t_s, 3)} s</time>
                <span><strong>{e.title}</strong><small>{e.module}</small></span>
              </button>
            ))}
            {!events.length && <p className="ads-empty">
              {analysis?.error ? "所选范围的事件暂不可用。" : analysis?.value ? "所选范围没有记录异常。" : "正在读取事件…"}
            </p>}
          </div>
          {events.length > limit && (
            <button className="ads-text-action" onClick={() => setLimit((n) => n + 12)}>显示更多</button>
          )}
          <div className="ads-report-preview">
            <h3>诊断结论</h3>
            {report ? (
              <>
                <p className="ads-context">
                  报告窗口 {fmt(report.window.start_s)} – {fmt(report.window.end_s)} s ·{" "}
                  {report.window.target_id == null ? "自动目标" : "目标 " + report.window.target_id}
                </p>
                <p>{report.conclusion}</p>
              </>
            ) : (
              <p>运行窗口诊断，或从已保存的报告中选择一份查看结论。</p>
            )}
            <button onClick={() => { setPlaying(false); setTab("diagnosis"); }}>
              {report ? "查看诊断报告" : "打开窗口诊断"}
            </button>
          </div>
        </aside>
        <ModuleInspector
          scene={scene}
          frame={shown}
          analysis={analysis?.value}
          target={target}
          setTarget={setTarget}
          error={analysis?.error}
          onSeek={seek}
          windowSlot={
            <WindowControls
              start={bounds[0]}
              end={bounds[1]}
              duration={duration}
              onApply={(s, e) => {
                setBounds([s, e]);
                setLimit(4);
              }}
            />
          }
        />
      </section>
      <div hidden={tab !== "diagnosis"}>
        <ReportPanel
          scene={scene}
          start={bounds[0]}
          end={bounds[1]}
          target={target}
          onSeek={jump}
          onReport={setReport}
          windowSlot={<WindowControls
          start={bounds[0]}
          end={bounds[1]}
          duration={duration}
          onApply={(a, b) => setBounds([a, b])}
          />}
        />
      </div>
      {tab === "data" && (
        <section className="ads-card" aria-label="场景数据详情">
          <h2>数据文件与消息覆盖</h2>
          <dl>
            <dt>Record 文件</dt>
            <dd>
              {scene.filename} · {fmt(scene.size_bytes == null ? null : scene.size_bytes / 1048576, 2)} MiB
            </dd>
            <dt>SHA-256</dt>
            <dd>
              <code>{scene.record_sha256 ?? "缺失"}</code>
            </dd>
            <dt>记录时长</dt>
            <dd>{fmt(duration, 3)} s</dd>
            <dt>数据完整性</dt>
            <dd>{scene.completeness}</dd>
            <dt>视频 / 点云</dt>
            <dd>
              {scene.capabilities.has_video ? "视频回放可用" : "未接入视频回放"} ·{" "}
              {scene.capabilities.has_lidar ? "点云回放可用" : "未接入点云回放"}
            </dd>
          </dl>
          <details>
            <summary>Topic 消息计数（{Object.keys(scene.topics ?? {}).length} 个）</summary>
            <div className="ads-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Topic</th>
                    <th>消息数</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(scene.topics ?? {}).map(([k, n]) => (
                    <tr key={k}>
                      <td>{k}</td>
                      <td>{n.toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
          <details>
            <summary>冻结 STL 规约监测（{scene.stl?.length ?? 0}）</summary>
            <div className="ads-table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>规约</th>
                    <th>状态</th>
                    <th>违反</th>
                    <th>鲁棒度</th>
                    <th>首次违反 / s</th>
                  </tr>
                </thead>
                <tbody>
                  {scene.stl?.map((r, i) => (
                    <tr key={i}>
                      <td>{r.name}</td>
                      <td>{r.status}</td>
                      <td>
                        {r.violated == null ? "缺失" : r.violated ? "是" : "否"}
                      </td>
                      <td>{fmt(r.robustness)}</td>
                      <td>
                        {r.t_s != null ? (
                          <button onClick={() => seek(r.t_s!)}>
                            {fmt(r.t_s, 3)}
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
        </section>
      )}
    </>
  );
}

export default function ApolloWorkspace() {
  const [revision, refresh] = useState(0);
  const catalog = useResource<{ scenes: Scene[] }>("scenes", revision);
  const [selection, setSelection] = useState(
    new URLSearchParams(location.search).get("scene") ?? "",
  );
  const imports = useJob<{ scene_id: string }>();
  const loadedImport = useRef("");
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const id = imports.job?.report?.scene_id;
    if (
      imports.job?.stage === "complete" &&
      id &&
      loadedImport.current !== imports.job.jobId
    ) {
      loadedImport.current = imports.job.jobId;
      setSelection(id);
      refresh((v) => v + 1);
    }
  }, [imports.job]);
  const entries = catalog?.value?.scenes ?? [];
  const apollo = entries.filter((s) => s.source === "apollo"),
    road = entries.filter((s) => s.source === "nuscenes");
  const active = apollo.find((s) => s.id === selection) ?? apollo[0];
  const info = useResource<Scene>(
    active ? scenePath(active.id) : null,
    revision,
  );
  const choose = (id: string) => {
    if (road.some((s) => s.id === id)) {
      location.assign("/?source=nuscenes&scene=" + encodeURIComponent(id));
      return;
    }
    setSelection(id);
    const u = new URL(location.href);
    u.searchParams.set("scene", id);
    history.replaceState(null, "", u);
  };
  return (
      <main className="ads-workspace">
        <nav className="cockpit-nav" aria-label="驾驶舱导航">
          <div className="ads-nav-content">
            <div className="cockpit-brand">
              <span className="brand-mark">
                <img src="/driveguard-mark.png" alt="" />
              </span>
              <span>智驾卫士</span>
              <small>诊断驾驶舱 V1.0</small>
            </div>
            <div className="cockpit-nav__actions">
              <a className="product-source-link" href="/?source=nuscenes">
                nuScenes 道路风险
              </a>
              <a className="product-source-link" href="/">
                <ArrowLeft size={13} />
                返回官网
              </a>
            </div>
          </div>
        </nav>
        <div className="ads-workspace-inner">
          <div className="ads-sourcebar">
            <label>
              <FolderOpen size={15} />
              场景库
              <select
                aria-label="统一场景库"
                value={active?.id ?? ""}
                onChange={(e) => choose(e.target.value)}
              >
                <optgroup label="Apollo 系统故障诊断">
                  {apollo.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="nuScenes 道路风险分析">
                  {road.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </optgroup>
              </select>
            </label>
            <button
              onClick={() => fileRef.current?.click()}
              disabled={imports.active}
            >
              <Upload size={14} />
              导入 Record
            </button>
            <input
              hidden
              ref={fileRef}
              type="file"
              aria-label="导入 Apollo Record 文件"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file)
                  void imports.start(
                    "imports?filename=" + encodeURIComponent(file.name),
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/octet-stream" },
                      body: file,
                    },
                  );
                e.target.value = "";
              }}
            />
          </div>
          <JobState state={imports} />
          {catalog?.error || info?.error ? (
            <div className="ads-card" role="alert">
              {catalog?.error ?? info?.error}
              <button onClick={() => refresh((v) => v + 1)}>重新加载</button>
            </div>
          ) : info?.value ? (
            <CaseDesk key={info.value.id} scene={info.value} />
          ) : (
            <p className="ads-card" role="status">
              {catalog?.value && !apollo.length
                ? "当前没有已建立索引的 Apollo 场景。可导入 Record 或运行离线案例库构建。"
                : "正在加载场景索引…"}
            </p>
          )}
        </div>
      </main>
  );
}
