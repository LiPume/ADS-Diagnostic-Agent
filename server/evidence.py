"""Report-local, append-only identifiers for observations produced by the log readers."""

from __future__ import annotations

import math
import re
from typing import Any

# A matched header establishes consumption. A normal sample, a safety violation,
# or a missing upstream reference alone cannot locate a faulty module.
ROOT_SIGNALS = {
    "Prediction": {
        "prediction_static_motion", "prediction_moving_empty", "prediction_error",
        "prediction_output_integrity", "prediction_probability",
        "prediction_timeliness",
    },
    "Planning": {
        "planning_status", "planning_empty_trajectory", "planning_accel_bounds",
        "planning_time_order",
    },
    "Control": {"control_tracking", "control_actuation", "control_lateral_error"},
}
MESSAGE_KIND = {
    "Prediction": "prediction", "Planning": "planning", "Control": "control",
    "Localization": "ego", "Chassis": "chassis", "Perception": "objects", "STL": "ego",
}


def display_speeds(text: str) -> str:
    """Render speed literals in prose; leave accelerations and JSON fields intact."""
    return re.sub(
        r"(?<![\d.])([+−-]?\d+(?:\.\d+)?)\s*(?:m/s|米/秒)(?![²2a-zA-Z0-9/]|\^2)",
        lambda m: f"{float(m[1].replace('−', '-')) * 3.6:.1f} km/h", text,
    )


class EvidenceRegistry:
    def __init__(self, scene_id: str, start: float, end: float, target: int | None, *, origin_ns: int | None = None):
        self.origin_ns = int(origin_ns) if origin_ns is not None else None
        self.scene_id = scene_id
        self.start = start
        self.end = end
        self.target = target
        self.rows: list[dict[str, Any]] = []
        self.by_id: dict[str, dict[str, Any]] = {}
        self._by_key: dict[tuple, dict[str, Any]] = {}

    def contains_time(self, value: Any) -> bool:
        return isinstance(value, (float, int)) and math.isfinite(value) and self.start - 1e-6 <= value <= self.end + 1e-6

    def register(self, observation: dict, *, call: dict | None = None) -> str | None:
        if self.origin_ns is not None and observation.get("record_ns") is not None:
            # A rounded display timestamp can seek to the preceding message.
            exact_time = (int(observation["record_ns"]) - self.origin_ns) / 1_000_000_000
            observation = dict(observation, t_s=exact_time)
        scene_id = observation.get("scene_id", self.scene_id)
        target = observation.get("target_id")
        if scene_id != self.scene_id or not self.contains_time(observation.get("t_s")):
            return None
        if self.target is not None and target is not None and self.target != target:
            return None
        edge = observation.get("receipt")
        if edge and not self.contains_time(edge["t_s"]):
            return None
        fields = ("rule_id", "skill", "source", "module", "target_id", "seq", "record_ns", "t_s", "horizon_s")
        key = (scene_id, *(observation.get(k) for k in fields), edge and edge["record_ns"])
        item = self._by_key.get(key)
        if item is None:
            eid = f"E{len(self.rows) + 1:04d}"
            kind = observation.get("message_kind") or MESSAGE_KIND.get(observation["module"])
            item = dict(observation, scene_id=scene_id, id=eid, message_kind=kind)
            self._by_key[key] = self.by_id[eid] = item
            self.rows.append(item)
        if call is not None:
            provenance = item.setdefault("tool_observations", [])
            if call not in provenance:
                provenance.append(call)
        return item["id"]

    def resolve(self, ids: list[str]) -> list[dict]:
        missing = [eid for eid in ids if eid not in self.by_id]
        if missing:
            raise ValueError(f"模型引用了不存在的证据编号：{', '.join(missing)}。")
        return [self.by_id[eid] for eid in ids]


def _supports_step(item: dict, module: str) -> bool:
    edge = item.get("receipt") or {}
    return item["module"] == module or edge.get("from", "").capitalize() == module


class IncompleteAttribution(ValueError):
    """Registered observations do not establish the proposed interpretation."""


class SubmissionMismatch(IncompleteAttribution):
    """The agent can correct the structure using already registered evidence."""


def _validate_transfers(stages: list[tuple[str, list[dict]]], anchors: set[str]) -> None:
    # Follow specific producer/consumer messages across adjacent stages. A
    # receipt for another prediction on the same road is not a causal link.
    reachable = anchors
    for (source, before), (dest, after) in zip(stages, stages[1:]):
        if source == dest:
            continue
        producers = {e["record_ns"] for e in before if not e.get("receipt") and e.get("record_ns")}
        consumers = {e["record_ns"] for e in after if not e.get("receipt") and e.get("record_ns")}
        next_messages = set()
        for item in before + after:
            edge = item.get("receipt")
            if not edge or (edge["from"].capitalize(), edge["to"].capitalize()) != (source, dest):
                continue
            if reachable and edge["record_ns"] not in reachable or producers and edge["record_ns"] not in producers:
                continue
            if not consumers or edge["consumer_record_ns"] in consumers:
                next_messages.add(edge["consumer_record_ns"])
        if not next_messages:
            raise IncompleteAttribution("跨模块因果环节缺少对应报文的唯一消费引用。")
        reachable = next_messages


def validate_citations(registry: EvidenceRegistry, payload, tool_log: list[dict]) -> None:
    cited = registry.resolve(payload.evidence_ids)
    root = payload.root_cause_module
    stages = [(s.module, registry.resolve(s.evidence_ids)) for s in payload.causal_chain]
    faults = [item for item in cited if item["module"] == root
              and item["source"] in ROOT_SIGNALS.get(root, set()) and item.get("record_ns")
              and item.get("message_kind") == MESSAGE_KIND.get(root)]
    if root and not faults:
        raise IncompleteAttribution("根因缺少对应模块的可回放异常证据。")
    if root and stages and stages[0][0] != root:
        raise SubmissionMismatch("因果链源头与所报根因不一致。")
    for module, items in stages:
        if not items or not all(_supports_step(item, module) for item in items):
            raise SubmissionMismatch("因果环节缺少对应模块或已核实传递的证据。")
    if root and stages and not any(e in stages[0][1] for e in faults):
        raise SubmissionMismatch("源头环节没有引用对应的异常消息。")
    _validate_transfers(stages, {f["record_ns"] for f in faults})
    stage_ids = {e["id"] for _, items in stages for e in items}
    if root and any(not _supports_step(e, root) and e["id"] not in stage_ids for e in cited):
        raise SubmissionMismatch("根因引用了与模块及已核实传递链无关的证据。")
    targets = {e.get("target_id") for e in cited + [e for _, items in stages for e in items]}
    if root and len(targets - {None}) > 1:
        raise IncompleteAttribution("单一根因引用了不同目标的证据。")
    verified = {e["tool"] for e in tool_log if e["status"] == "completed" and e.get("evidence_ids")}
    if not verified:
        if not root and not stages and not cited and any(e["status"] == "no_observations" for e in tool_log):
            return
        raise IncompleteAttribution("尚无成功返回可回放观测的日志工具核验。")


def tool_observations(name: str, out: dict, summary: str) -> list[dict]:
    """Create observations only from the returned server data, never tool arguments."""
    rows = []

    def append(module, ref, detail, **extra):
        if not ref or not ref.get("record_ns") or ref.get("t_s") is None:
            return
        rows.append(dict(module=module, source=name, title=summary.split("：")[0],
                         detail=detail, t_s=ref["t_s"], record_ns=str(ref["record_ns"]),
                         seq=ref.get("seq"), **extra))

    if name == "run_diagnostic_skill":
        return [dict(f, detail=display_speeds(f["detail"])) for f in out.get("findings", []) if f.get("record_ns")]
    if name == "trace_consumption_chain":
        for edge in out.get("upstream_receipts", []):
            if edge.get("status") != "matched":
                continue
            ref = dict(t_s=edge["consumer_t_s"], record_ns=edge["consumer_record_ns"], seq=edge["consumer_seq"])
            append(edge["to"].capitalize(), ref,
                   f"{edge['from']} #{edge['seq']} → {edge['to']} #{edge['consumer_seq']}，输入消息头唯一匹配。",
                   receipt=dict(edge))
        # The current messages are still usable observations in a sampling gap.
        for kind in ("prediction", "planning", "control"):
            ref = out["messages"].get(kind)
            if ref and ref.get("fresh"):
                append(kind.capitalize(), ref, f"核对该帧 {kind} 消息 #{ref.get('seq')}。")
    elif name == "inspect_module_window":
        module = out["module"].capitalize()
        for row in out.get("samples", []):
            append(module, row, f"{module} 消息 #{row.get('seq')}，已抽样核查原始字段。", observation=row)
    elif name == "get_speed_alignment_snapshot":
        sample = out.get("anchor") or {}
        for kind, ref in sample.get("message_refs", {}).items():
            module, field = {"planning": ("Planning", "plan_v_mps"), "control": ("Control", "control_speed_ref_mps"),
                             "chassis": ("Chassis", "chassis_speed_mps"), "ego": ("Localization", "chassis_speed_mps")}[kind]
            value = sample.get(field)
            if value is not None:
                append(module, ref, f"速度对齐查询，消息 #{ref.get('seq')} 的车速为 {value * 3.6:.1f} km/h。",
                       observation={field: value})
    elif name == "get_obstacle_forecast_detail":
        for key, module in (("prediction", "Prediction"), ("perceived", "Perception")):
            obs = out.get(key)
            if obs:
                append(module, obs["message"], summary, target_id=out["obstacle_id"], observation=obs)
    return rows
