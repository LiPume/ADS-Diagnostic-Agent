"""Materialize the approved Autodrive checkout and the unified DriveGuard cockpit locally."""
from __future__ import annotations

import argparse
import shutil
import subprocess
from pathlib import Path

PRODUCT = Path(__file__).resolve().parents[1]
REVISION = "50de09110f7636a1756923258289ee93bf5d4383"


def insert(path: Path, anchor: str, replacement: str) -> None:
    source = path.read_text(encoding="utf-8")
    if source.count(anchor) != 1:
        raise ValueError(f"Unsupported frontend revision at {path.name}: {anchor!r}")
    path.write_text(source.replace(anchor, replacement), encoding="utf-8")


def prepare(upstream: Path, output: Path) -> None:
    upstream, output = upstream.resolve(), output.resolve()
    if output == upstream or upstream in output.parents or output in upstream.parents:
        raise ValueError("The generated frontend must be separate from the original checkout")
    local_root = (PRODUCT / ".local").resolve()
    if local_root not in output.parents:
        raise ValueError("Use a directory inside product-v1/.local for generated source")
    revision = subprocess.check_output(
        ["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True
    ).strip()
    if revision != REVISION:
        raise ValueError(f"Expected the tested Autodrive revision {REVISION}, found {revision}")

    # Clean stale generated product files before copying fresh tracked sources
    product_dst = output / "src/product"
    if product_dst.exists():
        shutil.rmtree(product_dst)

    tracked = subprocess.check_output(
        ["git", "-C", str(upstream), "ls-files", "-z", "--", "frontend"]
    )
    for raw_path in tracked.split(b"\0"):
        if not raw_path:
            continue
        rel = Path(raw_path.decode())
        destination = output / rel.relative_to("frontend")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(upstream / rel, destination)

    shutil.copytree(PRODUCT / "web/src", product_dst, dirs_exist_ok=True)

    # 1. Mount unified single-product root in main.tsx
    insert(
        output / "src/main.tsx",
        'import App from "./App"',
        'import App from "./product/ProductRoot"',
    )

    # 2. Export reusable nuScenes types & canvas helpers from App.tsx while keeping App.test.ts 100% intact
    app = output / "src/App.tsx"
    insert(app, '"ws://localhost:8080/ws"', 'window.location.origin.replace(/^http/, "ws") + "/ws"')
    insert(app, '"http://localhost:8080"', "window.location.origin")
    api = output / "src/features/diagnosis/api.ts"
    insert(api,
           '  if (!response.ok) throw new Error(`诊断任务${action}失败：HTTP ${response.status}`);',
           """  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.detail === "string" ? error.detail : `诊断任务${action}失败：HTTP ${response.status}`);
  }""")
    for target in (
        "type TelemetryFrame = {",
        "type PerceptionObject = {",
        "type PerceptionFrame = {",
        "type DatasetMeta = {",
        "type DiagnosisResult = {",
        "type MapViewport = ",
        "function useMapCanvas(",
    ):
        insert(app, target, "export " + target)

    # 2b. Allow ProductRoot to customize the hero CTA label ("进入工作台") while keeping upstream App.test.ts defaults intact!
    insert(
        app,
        "  restoreScrollTop?: number | null;\n};",
        "  restoreScrollTop?: number | null;\n  ctaLabel?: string;\n};",
    )
    insert(
        app,
        "  restoreScrollTop = null,\n}: ProjectSiteProps)",
        '  restoreScrollTop = null,\n  ctaLabel = "进入效果展示",\n}: ProjectSiteProps)',
    )
    insert(
        app,
        '<button className="primary-cta" type="button" onClick={onOpenDemo}>进入效果展示 <ArrowDownRight size={18} /></button>',
        '<button className="primary-cta" type="button" onClick={onOpenDemo}>{ctaLabel} <ArrowDownRight size={18} /></button>',
    )
    insert(
        output / "src/cockpit/types.ts",
        "  riskEventsFile?: string;\n};",
        '  riskEventsFile?: string;\n  apolloLabel?: string;\n  subtitle?: string;\n  durationS?: number | null;\n  reportCount?: number;\n  sourceKind?: "nuscenes" | "apollo";\n  category?: "real_road" | "sim_fault" | "user_import";\n};',
    )
    insert(
        output / "src/cockpit/scene-labels.ts",
        'export function sceneDisplayName(scene: Pick<SceneManifestEntry, "id" | "label">): string {\n  return SCENE_DISPLAY_NAMES[scene.id as keyof typeof SCENE_DISPLAY_NAMES] ?? "未命名场景";\n}',
        'export function sceneDisplayName(scene?: (Pick<SceneManifestEntry, "id" | "label"> & { apolloLabel?: string }) | null): string {\n  if (!scene) return "未命名场景";\n  if (scene.apolloLabel) return scene.apolloLabel;\n  return SCENE_DISPLAY_NAMES[scene.id as keyof typeof SCENE_DISPLAY_NAMES] ?? "未命名场景";\n}',
    )

    # 4. Extend CockpitNav with optional stage navigation center & archive action slot
    nav = output / "src/cockpit/CockpitNav.tsx"
    insert(
        nav,
        "type CockpitNavProps = {",
        "type CockpitNavProps = {\n  navCenter?: React.ReactNode;\n  extraActions?: React.ReactNode;",
    )
    insert(
        nav,
        "{ onReturnSite, onContact }",
        "{ onReturnSite, onContact, navCenter, extraActions }",
    )
    insert(
        nav,
        '<div className="cockpit-nav__actions">',
        '{navCenter}<div className="cockpit-nav__actions">{extraActions}',
    )

    # 5. Extend SceneEntryScreen with optional filter/upload toolbar, caption subtitle, heading override, and scene item preview badge
    entry = output / "src/cockpit/SceneEntryScreen.tsx"
    insert(
        entry,
        "import type { RefObject } from \"react\";",
        'import type { ReactNode, RefObject } from "react";',
    )
    insert(
        entry,
        "  onSceneSelect: (sceneKey: string) => void;\n};",
        "  onSceneSelect: (sceneKey: string) => void;\n  heading?: { index: string; line1: string; line2: string };\n  captionSubtitle?: string;\n  railToolbar?: ReactNode;\n  renderSceneBadge?: (scene: SceneManifestEntry) => ReactNode;\n};",
    )
    insert(
        entry,
        "  onSceneSelect,\n}: SceneEntryScreenProps)",
        "  onSceneSelect,\n  heading,\n  captionSubtitle,\n  railToolbar,\n  renderSceneBadge,\n}: SceneEntryScreenProps)",
    )
    insert(
        entry,
        """          <TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>01 / 场景入口</TextReveal>
          <LineReveal tag="h1" label="选择一段真实路况，开始证据回放" enabled={motionReady} lines={[
            <>选择一段真实路况，</>,
            <em>开始证据回放</em>,
          ]} />""",
        """          <TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>{heading?.index ?? "01 / 场景入口"}</TextReveal>
          <LineReveal tag="h1" label={heading ? `${heading.line1}${heading.line2}` : "选择一段真实路况，开始证据回放"} enabled={motionReady} lines={[
            <>{heading?.line1 ?? "选择一段真实路况，"}</>,
            <em>{heading?.line2 ?? "开始证据回放"}</em>,
          ]} />""",
    )
    insert(
        entry,
        "          <div className=\"cockpit-video-caption\" aria-hidden=\"true\">\n            <strong>{sceneDisplayName(scenes.find((scene) => scene.id === selectedSceneKey) ?? scenes[0])}</strong>\n          </div>",
        '          <div className="cockpit-video-caption" aria-hidden="true">\n            <div>\n              <strong>{sceneDisplayName(scenes.find((scene) => scene.id === selectedSceneKey) ?? scenes[0])}</strong>\n              {captionSubtitle ? <p className="cockpit-video-caption__sub">{captionSubtitle}</p> : null}\n            </div>\n          </div>',
    )
    insert(
        entry,
        '<div className="scene-rail cockpit-glass-panel" aria-label="可选场景">',
        '<div className="scene-rail cockpit-glass-panel" aria-label="可选场景" data-cockpit-wheel-trap="">',
    )
    insert(
        entry,
        "          {active ? (",
        "          {railToolbar}\n          {active ? (",
    )
    insert(
        entry,
        "                <strong>{sceneDisplayName(scene)}</strong>\n                <Play size={13} fill=\"currentColor\" aria-hidden=\"true\" />",
        "                {renderSceneBadge ? (\n                  <span className=\"scene-rail__item-rich\">\n                    <strong>{sceneDisplayName(scene)}</strong>\n                    {renderSceneBadge(scene)}\n                  </span>\n                ) : (\n                  <strong>{sceneDisplayName(scene)}</strong>\n                )}\n                <Play size={13} fill=\"currentColor\" aria-hidden=\"true\" />",
    )

    # 6. Extend LiveAnalysisScreen & GlobalDiagnosisScreen with dynamic stage label, optional heading override & unified timeline footer
    live = output / "src/cockpit/LiveAnalysisScreen.tsx"
    insert(live, "  highRiskObjects: number;", "  highRiskObjects: number;\n  overviewLabels?: [string, string];")
    insert(live, "<span>高危目标<strong>", '<span>{monitoring.overviewLabels?.[0] ?? "高危目标"}<strong>')
    insert(live, "<span>中危目标<strong>", '<span>{monitoring.overviewLabels?.[1] ?? "中危目标"}<strong>')
    insert(
        live,
        "  onSceneSelect: (sceneKey: string) => void;\n};",
        "  onSceneSelect: (sceneKey: string) => void;\n  heading?: { index: string; line1: string; line2: string };\n  stageLabel?: { title: string; badge: string };\n  stageFooter?: ReactNode;\n};",
    )
    insert(
        live,
        "  onSceneSelect,\n}: LiveAnalysisScreenProps)",
        "  onSceneSelect,\n  heading,\n  stageLabel,\n  stageFooter,\n}: LiveAnalysisScreenProps)",
    )
    insert(
        live,
        '        <div><TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>02 / 实时解析</TextReveal><LineReveal tag="h2" label="多模态证据，逐帧同步" enabled={motionReady} lines={[<>多模态证据，<em>逐帧同步</em></>]} /></div>',
        '        <div><TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>{heading?.index ?? "02 / 实时解析"}</TextReveal><LineReveal tag="h2" label={heading ? `${heading.line1}${heading.line2}` : "多模态证据，逐帧同步"} enabled={motionReady} lines={[<>{heading?.line1 ?? "多模态证据，"}<em>{heading?.line2 ?? "逐帧同步"}</em></>]} /></div>',
    )
    insert(
        live,
        '<div className="cockpit-panel-label"><span>带框前视回放</span><strong>时间轴连续</strong></div>',
        '<div className="cockpit-panel-label"><span>{stageLabel?.title ?? "带框前视回放"}</span><strong>{stageLabel?.badge ?? "时间轴连续"}</strong></div>',
    )
    insert(
        live,
        '<div ref={videoSlotRef} className="cockpit-video-slot cockpit-video-slot--analysis" />',
        '<div ref={videoSlotRef} className={`cockpit-video-slot cockpit-video-slot--analysis ${stageFooter ? "has-stage-footer" : ""}`} />{stageFooter}',
    )
    insert(
        live,
        '<div ref={evidenceSlotRef} className="cockpit-evidence-stack cockpit-persistent-evidence-slot" />',
        '<div ref={evidenceSlotRef} className="cockpit-evidence-stack cockpit-persistent-evidence-slot" data-cockpit-wheel-trap="" />',
    )
    insert(
        live,
        '<aside className="cockpit-monitor cockpit-glass-panel" aria-label="实时监测">',
        '<aside className="cockpit-monitor cockpit-glass-panel" aria-label="实时监测" data-lenis-prevent-wheel="" data-cockpit-wheel-trap="">',
    )

    # The shared nuScenes report contract requires a numeric confidence. Apollo
    # reports have a model self-assessment only when an agent actually returned one.
    workspace = output / "src/features/diagnosis/AnalysisWorkspace.tsx"
    insert(workspace, "  const { analysis } = report;", """  const { analysis } = report;
  const apollo = report.meta.data_version.startsWith("apollo-report-");
  const modelRated = report.meta.generation.mode === "model-grounded";""")
    insert(workspace, "Object.entries(analysis.risk_profile).map(",
           'Object.entries(analysis.risk_profile).filter(([key]) => key !== "confidence" || !apollo || modelRated).map(')
    insert(workspace, "{scoreLabels[key as keyof typeof scoreLabels]}",
           '{apollo && key === "confidence" ? "模型自评" : scoreLabels[key as keyof typeof scoreLabels]}')
    insert(workspace, "% 置信</strong>", '% {apollo ? "模型自评" : "置信"}</strong>')

    diag = output / "src/cockpit/GlobalDiagnosisScreen.tsx"
    insert(
        diag,
        "  diagnosisSlot: ReactNode;\n};",
        "  diagnosisSlot: ReactNode;\n  heading?: { index: string; line1: string; line2: string };\n  stageLabel?: { title: string; badge: string };\n  stageFooter?: ReactNode;\n};",
    )
    insert(
        diag,
        "  diagnosisSlot,\n}: GlobalDiagnosisScreenProps)",
        "  diagnosisSlot,\n  heading,\n  stageLabel,\n  stageFooter,\n}: GlobalDiagnosisScreenProps)",
    )
    insert(
        diag,
        '        <div><TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>03 / 全域诊断</TextReveal><LineReveal tag="h2" label="从关键帧，追溯完整因果链" enabled={motionReady} lines={[<>从关键帧，<em>追溯完整因果链</em></>]} /></div>',
        '        <div><TextReveal tag="p" className="cockpit-screen__index" enabled={motionReady}>{heading?.index ?? "03 / 全域诊断"}</TextReveal><LineReveal tag="h2" label={heading ? `${heading.line1}${heading.line2}` : "从关键帧，追溯完整因果链"} enabled={motionReady} lines={[<>{heading?.line1 ?? "从关键帧，"}<em>{heading?.line2 ?? "追溯完整因果链"}</em></>]} /></div>',
    )
    insert(
        diag,
        '<div className="cockpit-panel-label"><span>风险证据回放</span><strong>检测框开启</strong></div>',
        '<div className="cockpit-panel-label"><span>{stageLabel?.title ?? "风险证据回放"}</span><strong>{stageLabel?.badge ?? "检测框开启"}</strong></div>',
    )
    insert(
        diag,
        '<div ref={videoSlotRef} className="cockpit-video-slot cockpit-video-slot--diagnosis" />',
        '<div ref={videoSlotRef} className={`cockpit-video-slot cockpit-video-slot--diagnosis ${stageFooter ? "has-stage-footer" : ""}`} />{stageFooter}',
    )
    insert(
        diag,
        '<div className="cockpit-diagnosis__action cockpit-glass-panel" aria-label="诊断任务">{active ? diagnosisSlot : null}</div>',
        '<div className="cockpit-diagnosis__action cockpit-glass-panel" aria-label="诊断任务" data-lenis-prevent-wheel="" data-cockpit-wheel-trap="">{active ? diagnosisSlot : null}</div>',
    )

    # 6b. Bulletproof inner-panel wheel trap so scrolling inside 01/02/03 panels NEVER chains out and snaps to 03/04
    scroll_hook = output / "src/cockpit/useCockpitScroll.ts"
    insert(
        scroll_hook,
        "function excludedWheelTarget(event: WheelEvent, root: HTMLElement) {",
        """function trapInnerPanelWheel(event: WheelEvent, root: HTMLElement) {
  const target = event.target instanceof Element ? event.target : null;
  const trap = target?.closest<HTMLElement>("[data-cockpit-wheel-trap]");
  if (!trap || !root.contains(trap)) return false;
  let node: HTMLElement | null = target instanceof HTMLElement ? target : target?.parentElement ?? null;
  while (node && (node === trap || trap.contains(node))) {
    const style = window.getComputedStyle(node);
    const scrollableY = style.overflowY === "auto" || style.overflowY === "scroll";
    const maxScroll = node.scrollHeight - node.clientHeight;
    if (scrollableY && maxScroll > 1) {
      const canScroll = event.deltaY > 0 ? node.scrollTop < maxScroll - 1 : node.scrollTop > 1;
      if (canScroll) return true;
    }
    if (node === trap) break;
    node = node.parentElement;
  }
  if (event.cancelable) event.preventDefault();
  return true;
}

function excludedWheelTarget(event: WheelEvent, root: HTMLElement) {""",
    )
    insert(
        scroll_hook,
        """      if (
        event.defaultPrevented || !event.cancelable || !vertical || modified ||
        excludedWheelTarget(event, root) || ownsWheelGesture(event, root)
      ) return;""",
        """      if (event.defaultPrevented || !vertical || modified) return;
      if (trapInnerPanelWheel(event, root)) return;
      if (
        !event.cancelable ||
        excludedWheelTarget(event, root) || ownsWheelGesture(event, root)
      ) return;""",
    )

    # 7. Extend ReportScreen with optional top actions, provenance slot, and evidence selection callback
    rep = output / "src/features/diagnosis/ReportScreen.tsx"
    insert(
        rep,
        "import type { RefObject } from \"react\";",
        'import type { ReactNode, RefObject } from "react";',
    )
    insert(
        rep,
        "  onRerunDiagnosis: () => void;\n};",
        "  onRerunDiagnosis: () => void;\n  extraTopActions?: ReactNode;\n  beforeAnalysisSlot?: ReactNode;\n  onSelectEvidenceId?: (id: string) => void;\n};",
    )
    insert(
        rep,
        "  onRerunDiagnosis,\n}: ReportScreenProps)",
        "  onRerunDiagnosis,\n  extraTopActions,\n  beforeAnalysisSlot,\n  onSelectEvidenceId,\n}: ReportScreenProps)",
    )
    insert(
        rep,
        "    setSelectedEvidenceId(evidence.id);\n    setReturnEvidenceTime(evidence.start_time);\n  }, [report]);",
        "    setSelectedEvidenceId(evidence.id);\n    setReturnEvidenceTime(evidence.start_time);\n    onSelectEvidenceId?.(evidence.id);\n  }, [onSelectEvidenceId, report]);",
    )
    insert(
        rep,
        '<div className="cockpit-report__actions">',
        '<div className="cockpit-report__actions">{extraTopActions}',
    )
    insert(
        rep,
        "          <AnalysisWorkspace",
        "          {beforeAnalysisSlot}\n          <AnalysisWorkspace",
    )

    # 8. Extend CockpitExperience to wire customStagePlayer (for persistent Three.js Apollo stage),
    #    screen navigation requests, and all optional unified slots while keeping default tests intact!
    exp = output / "src/cockpit/CockpitExperience.tsx"
    insert(
        exp,
        "  onScreenChange?: (screen: CockpitScreen) => void;\n};",
        """  onScreenChange?: (screen: CockpitScreen) => void;
  navCenter?: ReactNode;
  navExtraActions?: ReactNode;
  entryHeading?: { index: string; line1: string; line2: string };
  liveHeading?: { index: string; line1: string; line2: string };
  diagnosisHeading?: { index: string; line1: string; line2: string };
  entryCaptionSubtitle?: string;
  entryRailToolbar?: ReactNode;
  renderSceneBadge?: (scene: SceneManifestEntry) => ReactNode;
  liveStageLabel?: { title: string; badge: string };
  liveStageFooter?: ReactNode;
  diagnosisStageLabel?: { title: string; badge: string };
  diagnosisStageFooter?: ReactNode;
  reportExtraTopActions?: ReactNode;
  reportBeforeAnalysisSlot?: ReactNode;
  onSelectReportEvidenceId?: (id: string) => void;
  navigateRequest?: { screen: CockpitScreen; version: number } | null;
  customStagePlayer?: (args: {
    activeScreen: CockpitScreen;
    slots: Record<CockpitScreen, RefObject<HTMLElement | null>>;
    seekTime: number | null;
    seekVersion: number;
  }) => ReactNode;
};""",
    )
    insert(
        exp,
        "  onScreenChange,\n}: CockpitExperienceProps)",
        """  onScreenChange,
  navCenter,
  navExtraActions,
  entryHeading,
  liveHeading,
  diagnosisHeading,
  entryCaptionSubtitle,
  entryRailToolbar,
  renderSceneBadge,
  liveStageLabel,
  liveStageFooter,
  diagnosisStageLabel,
  diagnosisStageFooter,
  reportExtraTopActions,
  reportBeforeAnalysisSlot,
  onSelectReportEvidenceId,
  navigateRequest,
  customStagePlayer,
}: CockpitExperienceProps)""",
    )
    # Fix rerun state commit even when activeScreen is already 'diagnosis'
    insert(
        exp,
        "const rerunPendingRef = useRef(false);",
        "const [rerunPending, setRerunPending] = useState(false);",
    )
    insert(
        exp,
        "    rerunPendingRef.current = true;",
        "    setRerunPending(true);",
    )
    insert(
        exp,
        '    if (!rerunPendingRef.current || activeScreen !== "diagnosis") return;\n    rerunPendingRef.current = false;',
        '    if (!rerunPending || activeScreen !== "diagnosis") return;\n    setRerunPending(false);',
    )
    insert(
        exp,
        "[activeScreen, onRerunDiagnosis]);",
        "[rerunPending, activeScreen, onRerunDiagnosis]);",
    )
    insert(
        exp,
        "  const slots: Record<CockpitScreen, RefObject<HTMLElement | null>> = {",
        """  const handledNavVersionRef = useRef(0);
  useEffect(() => {
    if (!navigateRequest || navigateRequest.version === handledNavVersionRef.current) return;
    const targetScreen = navigateRequest.screen;
    if (targetScreen === "report" && !report) return;
    handledNavVersionRef.current = navigateRequest.version;
    handleScreenIntent(targetScreen);
    handleScreenChange(targetScreen);
    requestAnimationFrame(() => {
      const node = rootRef.current?.querySelector<HTMLElement>(`[data-cockpit-screen="${targetScreen}"]`);
      node?.scrollIntoView({ behavior: cockpitScrollBehavior(), block: "start" });
    });
  }, [navigateRequest, report, handleScreenChange, handleScreenIntent]);

  const slots: Record<CockpitScreen, RefObject<HTMLElement | null>> = {""",
    )
    insert(
        exp,
        "<CockpitNav onReturnSite={onReturnSite} onContact={onContact} />",
        "<CockpitNav onReturnSite={onReturnSite} onContact={onContact} navCenter={navCenter} extraActions={navExtraActions} />",
    )
    insert(
        exp,
        "        videoSlotRef={entryVideoSlotRef}\n        onSceneSelect={onSceneSelect}\n      />",
        "        videoSlotRef={entryVideoSlotRef}\n        onSceneSelect={onSceneSelect}\n        heading={entryHeading}\n        captionSubtitle={entryCaptionSubtitle}\n        railToolbar={entryRailToolbar}\n        renderSceneBadge={renderSceneBadge}\n      />",
    )
    insert(
        exp,
        "        historySlot={historySlot}\n        onSceneSelect={onSceneSelect}\n      />",
        "        historySlot={historySlot}\n        onSceneSelect={onSceneSelect}\n        heading={liveHeading}\n        stageLabel={liveStageLabel}\n        stageFooter={liveStageFooter}\n      />",
    )
    insert(
        exp,
        "        diagnosisSlot={diagnosisSlot}\n      />",
        "        diagnosisSlot={diagnosisSlot}\n        heading={diagnosisHeading}\n        stageLabel={diagnosisStageLabel}\n        stageFooter={diagnosisStageFooter}\n      />",
    )
    insert(
        exp,
        "          onRerunDiagnosis={handleRerunDiagnosis}\n        />",
        "          onRerunDiagnosis={handleRerunDiagnosis}\n          extraTopActions={reportExtraTopActions}\n          beforeAnalysisSlot={reportBeforeAnalysisSlot}\n          onSelectEvidenceId={onSelectReportEvidenceId}\n        />",
    )
    insert(
        exp,
        """      <PersistentScenePlayer
        sceneKey={selectedSceneKey}
        src={sceneVideoSrc}
        activeScreen={activeScreen}
        slots={slots}
        scrollRootRef={rootRef}
        showDetections={activeScreen !== "entry"}
        objects={objects}
        videoRef={videoRef}
        seekTime={seekTime}
        seekVersion={seekVersion}
      />""",
        """      {customStagePlayer ? (
        customStagePlayer({ activeScreen, slots, seekTime, seekVersion })
      ) : (
        <PersistentScenePlayer
          sceneKey={selectedSceneKey}
          src={sceneVideoSrc}
          activeScreen={activeScreen}
          slots={slots}
          scrollRootRef={rootRef}
          showDetections={activeScreen !== "entry"}
          objects={objects}
          videoRef={videoRef}
          seekTime={seekTime}
          seekVersion={seekVersion}
        />
      )}""",
    )

    insert(
        output / "index.html",
        "<title>Autodrive 智驾诊断 Demo</title>",
        "<title>智驾卫士 DriveGuard · 统一自动驾驶故障诊断与可视化分析平台</title>",
    )
    print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, default=PRODUCT / "upstream")
    parser.add_argument("--output", type=Path, default=PRODUCT / ".local/frontend")
    args = parser.parse_args()
    prepare(args.upstream, args.output)
