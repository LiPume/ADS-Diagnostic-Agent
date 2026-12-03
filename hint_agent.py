"""Real OpenAI-compatible Tool-Calling HINT Diagnostic Agent.

Executes genuine multi-turn tool-calling reasoning using the user's configured
OpenAI-compatible API credentials. Every tool call queries the live SQLite index
and HINT executable skills; every LLM call records actual provider-reported token
usage and latency. Failures raise ``AgentDiagnosisError`` instead of silently
impersonating an agent report with offline rules.
"""

from __future__ import annotations

import json
import math
import re
import time
from typing import Any, Callable

from openai import OpenAI
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from apollo_views import replay
from hint_skills import (
    SKILL_NAMES,
    get_speed_alignment_snapshot,
    inspect_module_window,
    skill_control_compliance,
    skill_planning_feasibility,
    skill_prediction_fidelity,
    skill_prediction_output_integrity,
    skill_prediction_timeliness,
    trace_consumption_chain,
)
from server.evidence import (EvidenceRegistry, IncompleteAttribution, SubmissionMismatch,
                             display_speeds, tool_observations, validate_citations)
from server.model_config import ModelConfigStore, classify_openai_error


class AgentDiagnosisError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class CausalStep(BaseModel):
    model_config = ConfigDict(extra="forbid")
    stage: str = Field(min_length=1, max_length=60)
    module: str = Field(min_length=1, max_length=40)
    observation: str = Field(min_length=1, max_length=320)
    evidence_ids: list[str] = Field(default_factory=list, max_length=128)


class FinalDiagnosisPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    root_cause_module: str | None = Field(default=None, max_length=40)
    candidate_module: str | None = Field(default=None, max_length=40)
    confidence: float = Field(ge=0.0, le=1.0)
    conclusion: str = Field(min_length=4, max_length=900)
    rationale: str = Field(min_length=4, max_length=2400)
    causal_chain: list[CausalStep] = Field(default_factory=list, max_length=12)
    evidence_ids: list[str] = Field(default_factory=list, max_length=128)
    recommendations: list[str] = Field(default_factory=list, max_length=10)
    limitations: list[str] = Field(default_factory=list, max_length=10)


ALLOWED_MODULES = {"Prediction", "Planning", "Control", "Perception", "Localization", None}


TOOL_SCHEMAS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "get_speed_alignment_snapshot",
            "description": "获取指定时刻前后窗口内 Planning 意图速度、Control 参考速度/踏板与 Chassis 实测速度的局部对齐快照（HINT 控制合规与低速门控必查工具）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "anchor_s": {"type": "number", "description": "对齐中心时刻（秒，相对日志起点）"},
                    "half_window_s": {"type": "number", "description": "前后半窗宽度（秒），推荐 0.5", "default": 0.5},
                },
                "required": ["anchor_s"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "trace_consumption_chain",
            "description": "核验指定时刻 Prediction → Planning → Control 完整 Protobuf 输入头消费链（区分已唯一核实与未采样/缺引用）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "t_s": {"type": "number", "description": "查询时刻（秒）"},
                },
                "required": ["t_s"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "run_diagnostic_skill",
            "description": "对指定目标或缩小后的时间子窗口重跑某一项 HINT 诊断 Skill（prediction-fidelity / prediction-output-integrity / prediction-timeliness / planning-feasibility / control-compliance）。",
            "parameters": {
                "type": "object",
                "properties": {
                    "skill_name": {"type": "string", "enum": list(SKILL_NAMES[:-1])},
                    "target_id": {"type": ["integer", "null"], "description": "可选障碍物 ID"},
                    "start_s": {"type": "number", "description": "子窗口起始秒"},
                    "end_s": {"type": "number", "description": "子窗口结束秒"},
                },
                "required": ["skill_name"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "inspect_module_window",
            "description": "按时间窗口抽样查看指定模块（Prediction / Planning / Control / Chassis / Perception）的结构化报文内容。",
            "parameters": {
                "type": "object",
                "properties": {
                    "module": {"type": "string", "enum": ["Prediction", "Planning", "Control", "Chassis", "Perception"]},
                    "start_s": {"type": "number"},
                    "end_s": {"type": "number"},
                    "limit": {"type": "integer", "default": 8},
                },
                "required": ["module", "start_s", "end_s"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "get_obstacle_forecast_detail",
            "description": "查询某一时刻指定障碍物的预测候选轨迹、静态标记、priority 优先级及 +1s/+3s 事后观测中心误差。",
            "parameters": {
                "type": "object",
                "properties": {
                    "obstacle_id": {"type": "integer"},
                    "t_s": {"type": "number"},
                },
                "required": ["obstacle_id", "t_s"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "submit_final_diagnosis",
            "description": "完成证据核验后提交最终结构化故障诊断结论。所有 evidence_ids 须来自已知证据。可只报单一模块，causal_chain 可为空。若填写链，首环节必须是根因模块并引用其异常证据，后续每条跨模块边要有同一报文链的消费回执。",
            "parameters": {
                "type": "object",
                "properties": {
                    "root_cause_module": {
                        "type": ["string", "null"],
                        "description": "最可能的根因模块（Prediction / Planning / Control / Perception / null 表示证据不足）",
                    },
                    "candidate_module": {"type": ["string", "null"],
                                         "description": "根因尚待核验时可填优先排查的模块，并在 evidence_ids 引用本模块日志。"},
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "conclusion": {"type": "string", "minLength": 4, "maxLength": 900, "description": "一句简洁清晰的中文结论"},
                    "rationale": {"type": "string", "minLength": 4, "maxLength": 2400, "description": "结合工具核验结果的中文归因推理说明"},
                    "causal_chain": {
                        "type": "array", "maxItems": 12,
                        "items": {
                            "type": "object",
                            "properties": {
                                "stage": {"type": "string", "minLength": 1, "maxLength": 60},
                                "module": {"type": "string"},
                                "observation": {"type": "string", "minLength": 1, "maxLength": 320},
                                "evidence_ids": {"type": "array", "maxItems": 128, "items": {"type": "string"}},
                            },
                            "required": ["stage", "module", "observation", "evidence_ids"],
                        },
                    },
                    "evidence_ids": {"type": "array", "maxItems": 128, "items": {"type": "string"}},
                    "recommendations": {"type": "array", "maxItems": 10, "items": {"type": "string"}},
                    "limitations": {"type": "array", "maxItems": 10, "items": {"type": "string"}},
                },
                "required": ["root_cause_module", "confidence", "conclusion", "rationale", "evidence_ids", "recommendations"],
            },
        },
    },
]


SYSTEM_PROMPT = """你是基于 HINT 方法的自动驾驶多模块故障诊断智能体。
你的任务是根据真实日志的实时安全规约监测结果、6 项 HINT 模块诊断技能初步发现以及你主动调用工具核实的数据，定位最可能的故障根因模块并给出清晰易懂、有精确时刻支撑的中文诊断报告。

核心诊断护栏（必须遵守）：
1. 必须先至少调用 1 次查询工具（例如 `trace_consumption_chain`、`get_speed_alignment_snapshot` 或 `inspect_module_window`）核实关键时刻的跨模块事实，再调用 `submit_final_diagnosis`。
2. 静止障碍物门控：若目标位移 ≤1m 且速度 ≤0.3m/s，零条预测轨迹属于正常行为，不得据此归咎预测模块。
3. 输出语义完整性门控：若预测虽有轨迹但优先级被标为忽略（IGNORE），应高度怀疑预测模块输出污染。
4. 低速等价门控：若规划速度与控制参考速度均 ≤0.2m/s，车辆停滞应优先核查上游规划决策，不得仅因低速归咎控制模块。
5. 传递核实原则：只有下游完整输入头唯一匹配（matched）才能确认消息传递关系；未匹配或缺失引用须如实说明，不得伪造因果链。
6. 证据不足诚实原则：若所有工具与证据均未发现明确模块故障，root_cause_module 必须填 null，并说明证据不足。
7. 每个因果环节均须引用对应模块的证据。根因须引用该模块的异常，跨模块传递须引用两端匹配的 receipt。证据编号来自初始清单及工具实际返回的 registered_evidence。只核实本模块异常时，可仅提交本模块的证据，留空 causal_chain。推测的下游影响写入 limitations。核验不足请提交空根因，可用 candidate_module 给出有日志支持的首选排查方向。

语言与表达规范（极其重要，面向非底层协议开发者的直观报告）：
8. `root_cause_module` 和 `causal_chain[].module` 字段仍填写标准模块名（Prediction / Planning / Control / Perception / null）供程序解析；
9. 但所有面向人类阅读的文本字段（`conclusion`、`rationale`、`causal_chain[].stage`、`causal_chain[].observation`、`recommendations`、`limitations`）**必须使用通俗、直白、流畅的中文**：
   - 必须保留**精确秒数**（如「35.00 秒」「43.20 秒」「43.35 秒」）和**具体物理数值**（如「偏差 82.6 米」「车速 20.2 km/h」）以体现严谨性；
   - **禁止**直接堆砌英文代码常量、协议字段名或括号缩写（例如禁止写 NO_COLLISION、NO_STUCK、SAFE_MERGE、STOP_REASON_OBSTACLE、PLANNING_ERROR、is_static=true、priority=IGNORE、exact_ref_point_matched=false、unmatched、E0001 或 #142431 这类内部报文序号）；
   - 请直接用中文表达含义，例如：写「防碰撞安全间距」而非「NO_COLLISION」，写「停车避让决策」而非「STOP_REASON_OBSTACLE」，写「将行驶中的目标误判为静止」而非「is_static=true」，写「预测模块 / 规划模块 / 控制模块」而非英文模块名，写「目标 100」而非「#100」。"""


_JARGON_REPLACEMENTS: tuple[tuple[str, str], ...] = (
    (r"\bSTOP_REASON_OBSTACLE\b", "障碍物停车避让"),
    (r"\bSTOP_REASON_DESTINATION\b", "到达终点停车"),
    (r"\bSTOP_REASON_SIGNAL\b", "红灯停车"),
    (r"\bSTOP_REASON_STOP_SIGN\b", "停牌让行停车"),
    (r"\bPLANNING_ERROR\b", "规划器报错"),
    (r"\bNO_COLLISION\b", "防碰撞安全间距"),
    (r"\bNO_STUCK\b", "车辆无故停滞限制"),
    (r"\bSAFE_LANE_CHANGE\b", "安全变道间距"),
    (r"\bOBSTACLE_NUDGE\b", "绕障安全间距"),
    (r"\bSAFE_MERGE\b", "安全汇入间距"),
    (r"\bNO_STOP_IN_JUNCTION\b", "路口禁止停滞"),
    (r"\bRED_LIGHT_COMPLIANCE\b", "红灯合规停车"),
    (r"\bSTOP_LINE_COMPLIANCE\b", "停止线合规让行"),
    (r"is_static\s*=\s*(?:true|True)", "将目标误判为静止"),
    (r"is_static\s*=\s*(?:false|False)", "判定为运动目标"),
    (r"priority\s*=\s*IGNORE", "优先级被标为忽略"),
    (r"exact_ref_point_matched\s*=\s*(?:false|False)", "参考轨迹点未精确对齐"),
    (r"\bE-?STOP\b", "紧急制动"),
    (r"\bLEFT_NUDGE\b", "向左绕障"),
    (r"\bRIGHT_NUDGE\b", "向右绕障"),
    (r"\bSTATUS_OK\b", "正常状态"),
    (r"\bunmatched\b", "未匹配到上游指令"),
    (r"\bmissing_header\b", "缺少上游引用信息"),
    (r"\bPrediction\b", "预测模块"),
    (r"\bPlanning\b", "规划模块"),
    (r"\bControl\b", "控制模块"),
    (r"\bPerception\b", "感知模块"),
    (r"\bLocalization\b", "定位模块"),
    (r"\bSTL\b", "安全规约"),
    (r"（\s*防碰撞安全间距\s*）", ""),
    (r"\(\s*防碰撞安全间距\s*\)", ""),
)


def humanize_chinese_text(text: str) -> str:
    """Replace stray raw protocol enums/English module tags with natural Chinese while preserving timestamps & numbers."""
    out = (text or "").strip()
    if not out:
        return out
    for pattern, repl in _JARGON_REPLACEMENTS:
        out = re.sub(pattern, repl, out)
    # Clean duplicated "模块模块" or redundant brackets left after substitution
    out = re.sub(r"(预测|规划|控制|感知|定位)模块\s*模块", r"\1模块", out)
    out = re.sub(r"（\s*）|\(\s*\)", "", out)
    out = re.sub(r"\s{2,}", " ", out)
    return display_speeds(out.strip())


def _compact_json(obj: Any, max_chars: int = 4200) -> str:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    if len(raw) <= max_chars:
        return raw
    return raw[:max_chars] + "...(truncated)"


def run_hint_agent(
    *,
    db,
    info: dict[str, Any],
    start_s: float,
    end_s: float,
    target_id: int | None,
    stl_result: dict[str, Any],
    skill_bundle: dict[str, Any],
    evidence_list: list[dict[str, Any]],
    credentials: dict[str, Any],
    config_store: ModelConfigStore,
    settings: dict[str, Any],
    cancelled: Callable[[], bool],
    on_trace: Callable[[dict[str, Any]], None] | None = None,
    call_audit: list[dict] | None = None,
) -> dict[str, Any]:
    """Execute the real multi-step OpenAI-compatible HINT tool-calling agent."""
    max_steps = max(2, min(10, int(settings.get("max_agent_steps") or 6)))
    api_key = credentials["api_key"]
    base_url = credentials["base_url"]
    model = credentials["model"]
    provider = credentials["provider"]
    profile_id = credentials["id"]
    timeout_s = float(credentials.get("timeout_s") or 60.0)
    max_tokens = int(credentials.get("max_tokens") or 2048)

    registry = EvidenceRegistry(info["id"], start_s, end_s, target_id, origin_ns=info.get("start_ns"))
    for item in evidence_list:
        if registry.register(item) != item["id"]:
            raise AgentDiagnosisError("invalid_evidence", "初始证据的场景、时间窗或编号不一致。")
    evidence_list[:] = registry.rows
    # Every registered initial ID must also be available to the model.
    visible_ids = {item["id"] for item in registry.rows}

    initial_context = {
        "scene": {
            "duration_s": round(float(info.get("duration_s") or 0.0), 3),
            "completeness": info.get("completeness"),
            "missing_topics": info.get("missing_topics") or [],
            "targets": (info.get("targets") or [])[:20],
            "analysis_window_s": [round(start_s, 3), round(end_s, 3)],
            "focus_target_id": target_id,
        },
        "live_stl_monitor": {
            "applicable": stl_result.get("applicable"),
            "map_available": stl_result.get("map_available"),
            "verdict_counts": stl_result.get("verdict_counts") or {},
            "violation_interval": stl_result.get("violation_interval"),
            "violations": [
                {
                    "name": v["name"],
                    "title": v["title"],
                    "first_violation_t_s": v["first_violation_t_s"],
                    "robustness": v["robustness"],
                }
                for v in (stl_result.get("violations") or [])
            ],
        },
        "hint_skills_summary": [
            {
                "skill": s["skill"],
                "status": s["status"],
                "summary": s["summary"],
                "gates_triggered": s["gates_triggered"],
                "responsibility_hint": s["responsibility_hint"],
                "metrics": s["metrics"],
            }
            for s in skill_bundle.get("skills") or []
        ],
        "ranked_candidates": skill_bundle.get("ranked_candidates") or [],
        "available_evidence": [
            {
                "id": e["id"],
                "t_s": round(float(e["t_s"]), 4),
                "module": e["module"],
                "source": e["source"],
                "title": e["title"],
                "detail": e["detail"][:160],
                "target_id": e.get("target_id"),
                "seq": e.get("seq"),
                "record_ns": e.get("record_ns"),
            }
            for e in evidence_list
        ],
    }

    messages: list[dict[str, Any]] = [
        {"role": "system", "content": SYSTEM_PROMPT},
        {
            "role": "user",
            "content": "请基于以下当前日志的实时监测与 HINT Skills 初步结果，调用必要工具完成跨模块核验，并调用 `submit_final_diagnosis` 提交结论：\n"
            + json.dumps(initial_context, ensure_ascii=False),
        },
    ]

    tool_calls_log: list[dict[str, Any]] = []
    llm_calls_meta = call_audit if call_audit is not None else []
    total_latency_ms = 0
    correction_sent = False
    review_reason = None
    pending_links = []
    proposed_candidate = None
    submitted: FinalDiagnosisPayload | None = None

    def _execute_tool(name: str, args: dict[str, Any]) -> Any:
        if name == "get_speed_alignment_snapshot":
            return get_speed_alignment_snapshot(
                db,
                info,
                float(args.get("anchor_s", start_s)),
                min(2.0, max(0.1, float(args.get("half_window_s", 0.5)))),
                window_s=(start_s, end_s),
            )
        if name == "trace_consumption_chain":
            return trace_consumption_chain(db, info, float(args.get("t_s", start_s)))
        if name == "run_diagnostic_skill":
            sk = str(args.get("skill_name") or "")
            s0 = float(args.get("start_s", start_s))
            s1 = float(args.get("end_s", end_s))
            tid = args.get("target_id") if args.get("target_id") is not None else target_id
            tid = int(tid) if tid is not None else None
            if sk == "prediction-fidelity":
                return skill_prediction_fidelity(db, info, s0, s1, target_id=tid, settings=settings)
            if sk == "prediction-output-integrity":
                return skill_prediction_output_integrity(db, info, s0, s1, target_id=tid)
            if sk == "prediction-timeliness":
                return skill_prediction_timeliness(db, info, s0, s1, stl_result=stl_result, target_id=tid, settings=settings)
            if sk == "planning-feasibility":
                return skill_planning_feasibility(db, info, s0, s1, stl_result=stl_result, target_id=tid, settings=settings)
            if sk == "control-compliance":
                return skill_control_compliance(db, info, s0, s1, stl_result=stl_result, settings=settings)
            return {"error": f"未知 Skill：{sk}"}
        if name == "inspect_module_window":
            return inspect_module_window(
                db,
                info,
                str(args.get("module") or "Planning"),
                float(args.get("start_s", start_s)),
                float(args.get("end_s", end_s)),
                int(args.get("limit", 8)),
            )
        if name == "get_obstacle_forecast_detail":
            oid = int(args.get("obstacle_id"))
            ts = max(0.0, min(float(info["duration_s"]), float(args.get("t_s", start_s))))
            snap = replay(db, info, ts)
            pred = next((p for p in snap.get("predictions") or [] if p.get("id") == oid), None)
            obj = next((o for o in snap.get("objects") or [] if o.get("id") == oid), None)
            return {
                "t_s": round(ts, 4),
                "obstacle_id": oid,
                "perceived": {**{k: obj.get(k) for k in ("x", "y", "speed_mps", "type", "length", "width")},
                              "message": snap["messages"]["objects"]} if obj else None,
                "prediction": {
                    "message": snap["messages"]["prediction"],
                    "pred_seq": pred.get("pred_seq"),
                    "is_static": pred.get("is_static"),
                    "priority": pred.get("priority"),
                    "mode_count": len(pred.get("modes") or []),
                    "errors_1s": pred.get("errors_1s"),
                    "errors_3s": pred.get("errors_3s"),
                }
                if pred
                else None,
            }
        return {"error": f"未注册工具：{name}"}

    def _validate_payload(raw_dict: dict[str, Any]) -> FinalDiagnosisPayload:
        encoded = json.dumps(raw_dict, ensure_ascii=False)
        if (len(api_key) >= 6 and api_key in encoded) or re.search(r"\bsk-[a-zA-Z0-9_-]{20,}", encoded):
            raise AgentDiagnosisError("invalid_output", "模型回复包含敏感内容，已拒绝保存。")
        parsed = FinalDiagnosisPayload.model_validate(raw_dict)
        if parsed.root_cause_module not in ALLOWED_MODULES or parsed.candidate_module not in ALLOWED_MODULES:
            raise AgentDiagnosisError(
                "invalid_output",
                "模型返回了不支持的模块名称。",
            )
        try:
            prose = [parsed.conclusion, parsed.rationale, *parsed.limitations, *parsed.recommendations,
                     *(step.observation for step in parsed.causal_chain)]
            registry.resolve(re.findall(r"(?<![A-Za-z0-9])E[0-9]{4,}(?![0-9])", " ".join(prose)))
            validate_citations(registry, parsed, tool_calls_log)
        except IncompleteAttribution:
            raise
        except ValueError as exc:
            raise AgentDiagnosisError("invalid_output", "模型引用了不存在的证据编号或范围无效。") from exc
        if parsed.candidate_module and not any(
            e["module"] == parsed.candidate_module for e in registry.resolve(parsed.evidence_ids)
        ):
            raise SubmissionMismatch("候选模块需引用该模块的真实观测。")
        completed = {e["tool"] for e in tool_calls_log if e["status"] == "completed"}
        if not completed:
            # A successful empty query can yield an honest abstention only.
            parsed.conclusion = "所选窗口的工具查询未获得可回放观测，根因未知。"
            parsed.rationale = "请补充目标或模块日志后再次核查。"
            parsed.recommendations = ["核对时间窗和日志话题后重新诊断。"]
            parsed.limitations = ["可引用的工具观测不足。"]
        else:
            account = " ".join([parsed.conclusion, parsed.rationale] + [s.observation for s in parsed.causal_chain])
            for tool in TOOL_SCHEMAS[:-1]:
                name = tool["function"]["name"]
                if name in account and name not in completed:
                    raise SubmissionMismatch("所报工具缺少成功执行记录，请按实际工具轨迹修正。")
        refs = set(parsed.evidence_ids).union(*(s.evidence_ids for s in parsed.causal_chain))
        if not refs <= visible_ids:
            raise SubmissionMismatch("引用的编号尚未展示，请从已返回证据中选择。")
        return parsed

    def assess_submission(raw: dict, step: int) -> str | None:
        """Accept, retain a scoped hypothesis, or request one correction within the same budget."""
        nonlocal submitted, correction_sent, review_reason, pending_links, proposed_candidate
        try:
            submitted = _validate_payload(raw)
        except ValidationError:
            raise AgentDiagnosisError("invalid_output", "模型提交的诊断结构无效。") from None
        except IncompleteAttribution as exc:
            draft = FinalDiagnosisPayload.model_validate(raw)
            candidate = draft.root_cause_module or draft.candidate_module
            own = [e["id"] for e in registry.resolve(draft.evidence_ids)
                   if e["module"] == candidate]
            proposed_candidate = (
                {"module": candidate, "evidence_ids": own, "status": "hypothesis"} if own and candidate else None
            )
            if isinstance(exc, SubmissionMismatch) and not correction_sent and step < max_steps:
                correction_sent = True
                entry = {"step": step, "tool": "submit_final_diagnosis", "status": "needs_correction",
                         "args": {}, "candidate": proposed_candidate, "summary": str(exc), "duration_ms": 0}
                tool_calls_log.append(entry)
                if on_trace:
                    on_trace(entry)
                references = {
                    module: [row["id"] for row in registry.rows if row["module"] == module]
                    for module in {candidate, *(item.module for item in draft.causal_chain)}
                    if module in ALLOWED_MODULES and module
                }
                return json.dumps({
                    "error": str(exc),
                    "evidence_by_module": references,
                    "instruction": "按模块核对引用。可只提交已核实的本模块异常，留空传播链；缺少根因证据时填 null。",
                }, ensure_ascii=False)
            review_reason = str(exc)
            pending_links = [{"module": item.module, "evidence_ids": item.evidence_ids, "status": "unverified"}
                             for item in draft.causal_chain if item.module in ALLOWED_MODULES]
        return None

    with OpenAI(api_key=api_key, base_url=base_url, timeout=timeout_s, max_retries=0,
                http_client=credentials.get("http_client")) as client:
        for step_idx in range(1, max_steps + 1):
            if cancelled():
                raise InterruptedError("用户取消诊断")

            # On final step, force structured submission if not yet submitted
            tool_choice: Any = (
                {"type": "function", "function": {"name": "submit_final_diagnosis"}}
                if step_idx == max_steps
                else "auto"
            )
            t0 = time.perf_counter()
            try:
                response = client.chat.completions.create(
                    model=model,
                    temperature=0,
                    max_tokens=max_tokens,
                    messages=messages,
                    tools=TOOL_SCHEMAS,
                    tool_choice=tool_choice,
                )
            except Exception as exc:
                lat = int((time.perf_counter() - t0) * 1000)
                code, msg = classify_openai_error(exc, api_key)
                config_store.record_usage(
                    profile_id=profile_id,
                    provider=provider,
                    model=model,
                    purpose="agent_diagnosis",
                    scene_id=info.get("id"),
                    latency_ms=lat,
                    status="failed",
                    error_code=code,
                    error_message=msg,
                )
                llm_calls_meta.append({"step": step_idx, "status": "failed", "error_code": code, "latency_ms": lat})
                raise AgentDiagnosisError(code, msg) from None

            lat = int((time.perf_counter() - t0) * 1000)
            total_latency_ms += lat
            usage = getattr(response, "usage", None)
            p_tok = getattr(usage, "prompt_tokens", None) if usage else None
            c_tok = getattr(usage, "completion_tokens", None) if usage else None
            t_tok = getattr(usage, "total_tokens", None) if usage else None
            config_store.record_usage(
                profile_id=profile_id,
                provider=provider,
                model=model,
                purpose="agent_diagnosis",
                scene_id=info.get("id"),
                latency_ms=lat,
                status="success",
                prompt_tokens=p_tok,
                completion_tokens=c_tok,
                total_tokens=t_tok,
            )
            llm_calls_meta.append(
                {
                    "step": step_idx,
                    "response_id": getattr(response, "id", None),
                    "prompt_tokens": p_tok,
                    "completion_tokens": c_tok,
                    "total_tokens": t_tok,
                    "latency_ms": lat,
                }
            )

            if not getattr(response, "choices", None):
                raise AgentDiagnosisError("invalid_output", "模型返回空响应，缺少 choices 字段。")

            assistant_msg = response.choices[0].message
            tool_calls = getattr(assistant_msg, "tool_calls", None) or []

            if tool_calls:
                assistant_record = {
                    "role": "assistant",
                    "content": assistant_msg.content or "",
                    "tool_calls": [
                        {
                            "id": tc.id,
                            "type": "function",
                            "function": {
                                "name": tc.function.name,
                                "arguments": tc.function.arguments,
                            },
                        }
                        for tc in tool_calls
                    ],
                }
                messages.append(assistant_record)

                for tc in tool_calls:
                    if cancelled():
                        raise InterruptedError("用户取消诊断")
                    fn_name = tc.function.name
                    try:
                        fn_args = json.loads(tc.function.arguments or "{}")
                        if not isinstance(fn_args, dict):
                            raise ValueError("工具参数需要 JSON 对象")
                    except ValueError as exc:
                        if fn_name == "submit_final_diagnosis":
                            if not correction_sent and step_idx < max_steps:
                                correction_sent = True
                                messages.append({"role": "tool", "tool_call_id": tc.id,
                                                 "content": "提交的 JSON 无法解析。请简短重提，只引用关键证据。"})
                                continue
                            raise AgentDiagnosisError(
                                "invalid_output", "模型提交的最终诊断 JSON 参数格式非法。"
                            ) from exc
                        fn_args = None

                    if fn_name == "submit_final_diagnosis":
                        feedback = assess_submission(fn_args, step_idx)
                        if feedback:
                            messages.append({"role": "tool", "tool_call_id": tc.id, "content": feedback})
                            continue
                        if submitted is None:
                            break
                        trace_entry = {
                            "step": step_idx,
                            "tool": fn_name,
                            "args": {"root_cause_module": submitted.root_cause_module, "confidence": submitted.confidence},
                            "status": "completed",
                            "duration_ms": 0,
                            "summary": submitted.conclusion[:120],
                        }
                        tool_calls_log.append(trace_entry)
                        if on_trace:
                            on_trace(trace_entry)
                        break

                    tool_ids: list[str] = []
                    tool_t0 = time.perf_counter()
                    try:
                        _validate_tool_args(fn_name, fn_args, registry)
                        tool_out = _execute_tool(fn_name, fn_args)
                        if tool_out.get("error"):
                            raise ValueError(tool_out["error"])
                        tool_summary = _summarize_tool_output(fn_name, tool_out)
                        source_call = {"tool": fn_name, "args": fn_args, "summary": tool_summary}
                        for observation in tool_observations(fn_name, tool_out, tool_summary):
                            eid = registry.register(observation, call=source_call)
                            if eid and eid not in tool_ids:
                                tool_ids.append(eid)
                        evidence_list[:] = registry.rows
                        tool_status = "completed" if tool_ids else "no_observations"
                    except Exception as exc:
                        reason = str(exc).replace(api_key, "[已隐藏]")[:160]
                        tool_out = {"error": reason}
                        tool_status = "error"
                        tool_summary = f"工具执行失败：{reason}"
                    tool_ms = int((time.perf_counter() - tool_t0) * 1000)

                    trace_entry = {
                        "step": step_idx,
                        "tool": fn_name,
                        "args": fn_args if tool_status != "error" else {},
                        "status": tool_status,
                        "evidence_ids": tool_ids,
                        "duration_ms": tool_ms,
                        "summary": tool_summary,
                    }
                    tool_calls_log.append(trace_entry)
                    if on_trace:
                        on_trace(trace_entry)

                    refs = [{k: registry.by_id[eid].get(k) for k in
                             ("id", "module", "source", "t_s", "record_ns", "seq", "target_id", "receipt", "detail")}
                            for eid in tool_ids]
                    messages.append({
                        "role": "tool", "tool_call_id": tc.id,
                        "content": json.dumps({"status": tool_status, "registered_evidence": refs,
                                               "result_excerpt": _compact_json(tool_out)}, ensure_ascii=False),
                    })
                    visible_ids.update(tool_ids)

                if submitted is not None or review_reason:
                    break
            else:
                raw_text = (assistant_msg.content or "").strip()
                # Older compatible providers sometimes submit their final JSON as text.
                text = raw_text.removeprefix("```json").removesuffix("```").strip()
                try:
                    direct = json.loads(text)
                except ValueError:
                    direct = None
                if isinstance(direct, dict) and "root_cause_module" in direct:
                    feedback = assess_submission(direct, step_idx)
                    if feedback:
                        messages.extend([{"role": "assistant", "content": raw_text},
                                         {"role": "user", "content": feedback}])
                        continue
                    break
                messages.append({"role": "assistant", "content": raw_text})
                messages.append(
                    {
                        "role": "user",
                        "content": "请调用 `submit_final_diagnosis` 工具提交结构化最终诊断结果。",
                    }
                )

    usage_summary = {
        "calls": len(llm_calls_meta),
        **{key: sum(c[key] for c in llm_calls_meta) if llm_calls_meta and all(isinstance(c[key], int) for c in llm_calls_meta) else None
           for key in ("prompt_tokens", "completion_tokens", "total_tokens")},
        "total_latency_ms": total_latency_ms,
    }
    if submitted is None:
        if review_reason is None:
            raise AgentDiagnosisError("invalid_output", "已达推理预算，模型未提交结构化结论。")
        return {"status": "pending_verification", "provider": provider, "model": model,
                "root_cause_module": None, "confidence": None, "evidence_ids": [],
                "causal_chain": [], "candidate": proposed_candidate, "unverified_steps": pending_links, "tool_calls": tool_calls_log,
                "llm_calls": llm_calls_meta, "usage": usage_summary, "limitations": [review_reason],
                "conclusion": "已完成日志分析，根因尚待核验"}

    evidence_list[:] = registry.rows
    clean_chain = []
    for c in submitted.causal_chain:
        item = c.model_dump()
        item["stage"] = humanize_chinese_text(item.get("stage", ""))
        item["observation"] = humanize_chinese_text(item.get("observation", ""))
        clean_chain.append(item)

    return {
        "status": "completed",
        "provider": provider,
        "model": model,
        "profile_id": profile_id,
        "root_cause_module": submitted.root_cause_module,
        "candidate": {"module": submitted.candidate_module, "status": "hypothesis",
                      "evidence_ids": [e["id"] for e in registry.resolve(submitted.evidence_ids)
                                       if e["module"] == submitted.candidate_module]}
                     if submitted.candidate_module and not submitted.root_cause_module else None,
        "confidence": round(float(submitted.confidence), 3) if submitted.root_cause_module else None,
        "confidence_source": "model_self_assessment",
        "conclusion": humanize_chinese_text(submitted.conclusion),
        "rationale": humanize_chinese_text(submitted.rationale),
        "causal_chain": clean_chain,
        "evidence_ids": submitted.evidence_ids,
        "recommendations": [humanize_chinese_text(r) for r in submitted.recommendations],
        "limitations": [humanize_chinese_text(l) for l in submitted.limitations],
        "tool_calls": tool_calls_log,
        "llm_calls": llm_calls_meta,
        "usage": usage_summary,
    }


def _validate_tool_args(name: str, args: dict | None, registry: EvidenceRegistry) -> None:
    schema = next((t["function"]["parameters"] for t in TOOL_SCHEMAS if t["function"]["name"] == name), None)
    if schema is None or args is None:
        raise ValueError("工具名称或参数无效。")
    if set(args) - schema["properties"].keys() or set(schema["required"]) - args.keys():
        raise ValueError("查询参数缺失或包含未知字段。")
    for key, val in args.items():
        spec = schema["properties"][key]
        kind = spec["type"]
        if val is None and isinstance(kind, list) and "null" in kind:
            continue
        if "enum" in spec and val not in spec["enum"]:
            raise ValueError("查询参数不在允许的选项内。")
        if kind == "number" and (type(val) not in (int, float) or not math.isfinite(val)):
            raise ValueError("查询时刻与窗口须为有限数值。")
        if (kind == "integer" or isinstance(kind, list) and "integer" in kind) and type(val) is not int:
            raise ValueError("目标编号及采样条数须为整数。")
        if key in ("start_s", "end_s", "t_s", "anchor_s") and not registry.contains_time(val):
            raise ValueError("查询超出本次诊断时间窗。")
        if key in ("target_id", "obstacle_id") and registry.target is not None and registry.target != val:
            raise ValueError("查询目标与本次诊断不一致。")
    if args.get("start_s", registry.start) > args.get("end_s", registry.end):
        raise ValueError("查询窗口起点晚于终点。")


def _summarize_tool_output(name: str, out: Any) -> str:
    if not isinstance(out, dict):
        return str(out)[:100]
    if "error" in out:
        return str(out["error"])[:120]
    if name == "get_speed_alignment_snapshot":
        anc = out.get("anchor") or {}
        def speed(key):
            value = anc.get(key)
            return "无数据" if value is None else f"{value * 3.6:.1f} km/h"
        return f"在 {out.get('anchor_s'):.2f} 秒核对车速：规划目标 {speed('plan_v_mps')}，控制参考 {speed('control_speed_ref_mps')}，实测 {speed('chassis_speed_mps')}"
    if name == "trace_consumption_chain":
        ds = out.get("downstream") or {}
        up = out.get("upstream_receipts") or []
        st_map = {"matched": "已传递", "unmatched": "未匹配", "missing_header": "缺关联头", "no_consumer": "无下游"}
        m_map = {"prediction": "预测", "planning": "规划", "control": "控制"}
        statuses = "；".join(
            f"{m_map.get(r.get('from'), r.get('from'))}→{m_map.get(r.get('to'), r.get('to'))}{st_map.get(r.get('status'), '未核实')}"
            for r in up
        )
        if ds.get("ambiguous"):
            direct_txt = "上游消息标识存在歧义"
        elif ds.get("directly_consumed"):
            direct_txt = "已直接传递至下游规划"
        elif ds.get("nearest_consumed"):
            direct_txt = "相邻采样时刻有消费记录"
        else:
            direct_txt = "本帧未核实下游消费"
        return f"在 {out.get('t_s')} 秒核验传递链：{statuses}（{direct_txt}）"
    if name == "run_diagnostic_skill":
        st_zh = {"anomalous": "检出异常", "passed": "正常通过", "not_applicable": "不适用"}.get(out.get("status"), "")
        return display_speeds(f"{out.get('title') or out.get('skill')}（{st_zh}）：{out.get('summary', '')}")[:140]
    if name == "inspect_module_window":
        mod_zh = {"prediction": "预测模块", "planning": "规划模块", "control": "控制模块"}.get(str(out.get("module")).lower(), str(out.get("module")))
        return f"核查{mod_zh}时间窗，共 {out.get('total_messages', 0)} 帧记录，抽样 {len(out.get('samples') or [])} 帧"
    if name == "get_obstacle_forecast_detail":
        pr = out.get("prediction") or {}
        if not pr:
            return f"在 {out['t_s']:.2f} 秒检查目标 {out['obstacle_id']}，未查到预测消息。"
        st_txt = {True: "判定静止", False: "判定运动"}.get(pr.get("is_static"), "运动标记缺失")
        return f"在 {out.get('t_s')} 秒检查目标 {out.get('obstacle_id')}：{st_txt}，输出 {pr.get('mode_count') or 0} 条预测轨迹"
    return "已完成数据核查"
