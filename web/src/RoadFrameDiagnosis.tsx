import { useRef, useState } from "react";
import { humanizeReportText } from "./reportAdapter";
import { createPortal } from "react-dom";

type FrameResult = {
  riskLevel: "low" | "medium" | "high" | "unknown";
  conclusion: string;
  thought: string;
  mode?: "model" | "fallback";
};

export function RoadFrameDiagnosis({
  frameTime, connected, pending, result, error, onRequest,
}: {
  frameTime?: number;
  connected: boolean;
  pending: boolean;
  result: FrameResult | null;
  error: string | null;
  onRequest: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [requestedTime, setRequestedTime] = useState<number | null>(null);
  const risk = { low: "低", medium: "中", high: "高", unknown: "未知" };
  return (
    <>
      <button
        type="button" className="road-frame-action"
        disabled={!connected || frameTime == null || pending}
        onClick={() => {
          if (frameTime == null) return;
          setRequestedTime(frameTime);
          dialog.current?.showModal();
          onRequest();
        }}
      >
        {connected ? "诊断当前帧" : "正在连接帧诊断"}
      </button>
      {createPortal(
        <dialog ref={dialog} className="ads-road-archive" aria-label="当前帧诊断">
          <header>
            <h2>当前帧诊断</h2>
            <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
          </header>
          <p>车辆遥测 · {requestedTime?.toFixed(2)} s</p>
          <div aria-live="polite">
            {pending ? <p>正在诊断…</p> : error ? <p role="alert">{error}</p> : result ? (
              <>
                <h3>{risk[result.riskLevel]}风险</h3>
                <p>{humanizeReportText(result.conclusion)}</p>
                <details>
                  <summary>分析依据</summary>
                  <p>{humanizeReportText(result.thought)}</p>
                </details>
                <p>{result.mode === "model" ? "模型诊断" : "本地分析"}</p>
              </>
            ) : !connected ? <p>后端连接已断开。恢复连接后可重新诊断。</p> : null}
          </div>
        </dialog>, document.body,
      )}
    </>
  );
}
