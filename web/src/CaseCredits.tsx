import { useRef } from "react";

export function CaseCredits() {
  const dialog = useRef<HTMLDialogElement>(null);
  return <>
    <button className="case-credits-link" type="button" onClick={() => dialog.current?.showModal()}>
      案例来源与署名
    </button>
    <dialog className="case-credits" ref={dialog} aria-labelledby="case-credits-title">
      <form method="dialog">
        <h2 id="case-credits-title">案例来源与署名</h2>
        <h3>nuScenes 真实道路</h3>
        <p>© nuScenes / Motional。Caesar 等，nuScenes: A multimodal dataset for autonomous driving，CVPR 2020。DriveGuard 将前视相机帧转换为视频，抽样点云并对齐标注和位姿。估算字段和生成轨迹保留来源标记。</p>
        <p><a href="https://www.nuscenes.org/terms-of-use" target="_blank" rel="noreferrer">nuScenes 使用条款</a> · <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="noreferrer">CC BY-NC-SA 4.0</a></p>
        <h3>Apollo 仿真记录</h3>
        <p>Anonymous，FL4ADS，Zenodo。DriveGuard 为 Record 建立回放索引，投影局部地图，并从当前窗口重新计算诊断结果。原有历史规约单独标记。底图按各自来源署名和许可使用。</p>
        <p><a href="https://doi.org/10.5281/zenodo.19235927" target="_blank" rel="noreferrer">FL4ADS 数据记录</a> · <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">档案级 CC BY 4.0</a></p>
        <h3>录屏片尾署名</h3>
        <p>涉及哪类案例，请保留该类案例的来源、许可链接和上述处理说明。含底图或第三方素材的画面请同时保留对应素材的署名。</p>
        <button type="submit" autoFocus>关闭</button>
      </form>
    </dialog>
  </>;
}
