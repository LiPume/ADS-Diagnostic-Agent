"""Materialize the approved Autodrive checkout and the product extension locally."""
import argparse
import shutil
import subprocess
from pathlib import Path

PRODUCT = Path(__file__).resolve().parents[1]
REVISION = "50de09110f7636a1756923258289ee93bf5d4383"


def insert(path: Path, anchor: str, replacement: str) -> None:
    source = path.read_text()
    if source.count(anchor) != 1:
        raise ValueError(f"Unsupported frontend revision at {path.name}: {anchor!r}")
    path.write_text(source.replace(anchor, replacement))


def prepare(upstream: Path, output: Path) -> None:
    upstream, output = upstream.resolve(), output.resolve()
    if output == upstream or upstream in output.parents or output in upstream.parents:
        raise ValueError("The generated frontend must be separate from the original checkout")
    local_root = (PRODUCT / ".local").resolve()
    if local_root not in output.parents:
        raise ValueError("Use a directory inside product-v1/.local for generated source")
    revision = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
    if revision != REVISION:
        raise ValueError(f"Expected the tested Autodrive revision {REVISION}, found {revision}")
    tracked = subprocess.check_output(["git", "-C", str(upstream), "ls-files", "-z", "--", "frontend"])
    for raw_path in tracked.split(b"\0"):
        if not raw_path:
            continue
        rel = Path(raw_path.decode())
        destination = output / rel.relative_to("frontend")
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(upstream / rel, destination)
    shutil.copytree(PRODUCT / "web/src", output / "src/product", dirs_exist_ok=True)
    insert(output / "src/main.tsx", 'import App from "./App"', 'import App from "./product/ProductRoot"')
    direct = 'new URLSearchParams(window.location.search).get("source") === "nuscenes" ? "cockpit" : "site"'
    insert(output / "src/App.tsx", 'useState<ViewTransitionPhase>("site")', f"useState<ViewTransitionPhase>({direct})")
    insert(output / "src/App.tsx", "handleSceneSelection(nextScene.id, nextScene);",
           'const requested = manifest.scenes.find(s => s.id === new URLSearchParams(window.location.search).get("scene")) ?? nextScene; handleSceneSelection(requested.id, requested);')
    app = output / "src/App.tsx"
    insert(app, "const [, setConnectionStatus]", "const [connectionStatus, setConnectionStatus]")
    insert(app, "if (socketRef.current?.readyState === WebSocket.OPEN)",
           "if (socketRef.current && socketRef.current.readyState <= WebSocket.OPEN)")
    # The first StrictMode cleanup can run before the handshake. Schedule setup so that
    # a discarded mount never opens a socket or leaves a reconnect callback behind.
    insert(app, "    connectSocket();\n    return () => {",
           "    const initialConnect = window.setTimeout(connectSocket, 0);\n"
           "    return () => {\n      window.clearTimeout(initialConnect);")
    insert(app, 'setDiagnosing(true);', 'setDiagnosis(null);\n    setDiagnosing(true);')
    insert(app, '  const [error, setError] = useState<string | null>(null);',
           '  const [error, setError] = useState<string | null>(null);\n'
           '  const [sceneError, setSceneError] = useState<string | null>(null);')
    insert(app, '    setSceneLoading(true);\n    setDiagnosis(null);\n    setError(null);',
           '    setSceneLoading(true);\n    setDiagnosis(null);\n    setError(null);\n    setSceneError(null);')
    insert(app, 'setError(`读取场景', 'setSceneError(`读取场景')
    insert(app, '        errorMessage: error,', '        errorMessage: sceneError ?? error,')
    insert(app, 'if (event.key === "Escape") handleReturnSite();',
           'if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) handleReturnSite();')
    insert(app, '  const historySlot = (\n    <div className="diagnosis-history-panel">',
           '  const historySlot = (\n    <div className="diagnosis-history-panel">\n'
           '      <RoadFrameDiagnosis frameTime={currentFrame?.time} connected={connectionStatus === "connected"}\n'
           '        pending={diagnosing} result={diagnosis} error={error} onRequest={handleDiagnose} />')
    app.write_text('import { RoadFrameDiagnosis } from "./product/RoadFrameDiagnosis";\n' + app.read_text())
    for location, anchor, link in [
        ("App.tsx", '<div className="hero-actions">', '<a className="product-source-link product-hero-link" href="/?source=apollo">Apollo 故障诊断</a>'),
        ("cockpit/CockpitNav.tsx", '<div className="cockpit-nav__actions">', '<a className="product-source-link" href="/?source=apollo">Apollo 故障诊断</a>'),
    ]:
        insert(output / "src" / location, anchor, anchor + link)
    cockpit = output / "src/cockpit"
    path = cockpit / "SceneEntryScreen.tsx"
    insert(path, "import type { RefObject }", 'import { RoadSources } from "../product/RoadArchive";\nimport type { RefObject }')
    insert(path, '<div className="scene-rail__list"', '<RoadSources sceneId={selectedSceneKey}/><div className="scene-rail__list"')
    nav = cockpit / "CockpitNav.tsx"
    insert(nav, "type CockpitNavProps = {", "type CockpitNavProps = {\n  archive?: React.ReactNode;")
    insert(nav, "{ onReturnSite, onContact }", "{ onReturnSite, onContact, archive }")
    insert(nav, '<div className="cockpit-nav__actions">', '<div className="cockpit-nav__actions">{archive}')
    experience = cockpit / "CockpitExperience.tsx"
    insert(experience, "export type CockpitExperienceProps", 'import { RoadArchive, useRoadSelection } from "../product/RoadArchive";\n\nexport type CockpitExperienceProps')
    insert(experience, "  report,\n  selectedEvidenceTime,", "  report: liveReport,\n  selectedEvidenceTime,")
    insert(experience, "  const rootRef =", "  const archive = useRoadSelection(selectedSceneKey, liveReport);\n  const report = archive.report;\n  const rootRef =")
    insert(experience, "<CockpitNav onReturnSite=", "<CockpitNav archive={<RoadArchive key={selectedSceneKey} sceneId={selectedSceneKey} onSelect={archive.show}/>} onReturnSite=")
    # A report button can receive a click while the previous scroll is still settling.
    # Request state must commit even when the active screen is already 'diagnosis'.
    insert(experience, "const rerunPendingRef = useRef(false);",
           "const [rerunPending, setRerunPending] = useState(false);")
    insert(experience, "    rerunPendingRef.current = true;", "    archive.clear();\n    setRerunPending(true);")
    insert(experience, '    if (!rerunPendingRef.current || activeScreen !== "diagnosis") return;\n'
           '    rerunPendingRef.current = false;', '    if (!rerunPending || activeScreen !== "diagnosis") return;\n'
           '    setRerunPending(false);')
    insert(experience, "[activeScreen, onRerunDiagnosis]);", "[rerunPending, activeScreen, onRerunDiagnosis]);")
    insert(output / "index.html", "<title>Autodrive 智驾诊断 Demo</title>", "<title>基于智能体的自动驾驶故障诊断与可视化分析平台 V1.0</title>")
    print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--upstream", type=Path, default=PRODUCT / "upstream")
    parser.add_argument("--output", type=Path, default=PRODUCT / ".local/frontend")
    args = parser.parse_args()
    prepare(args.upstream, args.output)
