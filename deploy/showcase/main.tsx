import { useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ProjectSite } from "./App";
import TerrainBackdrop from "./TerrainBackdrop";
import type { ShowcaseTerrainPreset } from "./terrain-presets";
import { ViewTransitionStage } from "./ViewTransitionStage";
import "./cockpit/cockpit.css";
import "./product/product.css";
import "./styles.css";
import "./password.css";

const workbench = "/driveguard/app?cockpit=1&source=apollo&scene=demo-offset";
const session = "/driveguard/session";
const noop = () => {};

function ShowcaseEntry() {
  const [preset, setPreset] = useState<ShowcaseTerrainPreset>("hidden");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);

  async function enter() {
    setError("");
    try {
      if ((await fetch(session, {cache: "no-store"})).ok) {
        window.location.assign(workbench);
        return;
      }
    } catch {
      setError("暂时无法连接工作台，请稍后重试。");
    }
    if (!dialog.current?.open) dialog.current?.showModal();
    input.current?.focus();
  }

  async function unlock(event: FormEvent) {
    event.preventDefault();
    if (busy || !input.current) return;
    setBusy(true);
    setError("");
    try {
      const result = await fetch(session, {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({password: input.current.value})});
      if (result.ok) {
        input.current.value = "";
        window.location.assign(workbench);
      } else {
        setError(result.status === 401 ? "密码不正确，请重新输入。" :
          result.status === 429 ? "尝试次数过多，请稍后再试。" : "暂时无法进入工作台，请稍后重试。");
        input.current.select();
      }
    } catch {
      setError("连接失败，请重试。");
    } finally { setBusy(false); }
  }

  return <>
    <TerrainBackdrop view="showcase" preset={preset} risk="unknown" />
    <ViewTransitionStage phase="site" cockpit={null} onTransitionComplete={noop}
      site={<ProjectSite onOpenDemo={enter} onTerrainPresetChange={setPreset} playOpening={false}
        onOpeningComplete={noop} active ctaLabel="进入工作台" />} />
    <dialog className="dg-password" ref={dialog} aria-labelledby="dg-title"
      onClose={() => { if (input.current) input.current.value = ""; }}>
      <form onSubmit={unlock}>
        <h2 id="dg-title">进入工作台</h2>
        <label htmlFor="dg-password">访问密码</label>
        <input ref={input} id="dg-password" type="password" autoComplete="current-password" required />
        {error && <p role="alert">{error}</p>}
        <footer><button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" disabled={busy}>{busy ? "验证中…" : "进入"}</button></footer>
      </form>
    </dialog>
  </>;
}
createRoot(document.getElementById("root")!).render(<ShowcaseEntry />);
