"""Real OpenAI-compatible Tool-Calling HINT Diagnostic Agent.

Executes genuine multi-turn tool-calling reasoning using the user's configured
OpenAI-compatible API credentials. Every tool call queries the live SQLite index
and HINT executable skills; every LLM call records actual provider-reported token
usage and latency. Failures raise ``AgentDiagnosisError`` instead of silently
impersonating an agent report with offline rules.
"""

from __future__ import annotations

import json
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
from server.model_config import ModelConfigStore, classify_openai_error


class AgentDiagnosisError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


class CausalStep(BaseModel):
    model_config = ConfigDict(extra="ignore")
    stage: str = Field(min_length=1, max_length=60)
    module: str = Field(min_length=1, max_length=40)
    observation: str = Field(min_length=1, max_length=320)
    evidence_ids: list[str] = Field(default_factory=list, max_length=8)


class FinalDiagnosisPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")
    root_cause_module: str | None = Field(default=None, max_length=40)
    confidence: float = Field(default=0.5, ge=0.0, le=1.0)
    conclusion: str = Field(min_length=4, max_length=900)
    rationale: str = Field(min_length=4, max_length=2400)
    causal_chain: list[CausalStep] = Field(default_factory=list, max_length=12)
    evidence_ids: list[str] = Field(default_factory=list, max_length=20)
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
            "description": "完成证据核验后提交最终结构化故障诊断结论。所有 evidence_ids 必须来自已知证据列表。",
            "parameters": {
                "type": "object",
                "properties": {
                    "root_cause_module": {
                        "type": ["string", "null"],
                        "description": "最可能的根因模块（Prediction / Planning / Control / Perception / null 表示证据不足）",
                    },
                    "confidence": {"type": "number", "minimum": 0, "maximum": 1},
                    "conclusion": {"type": "string", "description": "一句简洁清晰的中文结论"},
                    "rationale": {"type": "string", "description": "结合工具核验结果的中文归因推理说明"},
                    "causal_chain": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "stage": {"type": "string"},
                                "module": {"type": "string"},
                                "observation": {"type": "string"},
                                "evidence_ids": {"type": "array", "items": {"type": "string"}},
                            },
                            "required": ["stage", "module", "observation"],
                        },
                    },
                    "evidence_ids": {"type": "array", "items": {"type": "string"}},
                    "recommendations": {"type": "array", "items": {"type": "string"}},
                    "limitations": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["root_cause_module", "confidence", "conclusion", "rationale", "evidence_ids", "recommendations"],
            },
        },
    },
]


SYSTEM_PROMPT = """你是基于 HINT 方法的自动驾驶多模块故障诊断智能体。
你的任务是根据真实日志的实时 STL 规约监测结果、6 项 HINT 诊断 Skills 初步发现以及你主动调用工具核实的数据，定位最可能的故障根因模块并给出有证据支撑的中文诊断报告。

核心诊断护栏（必须遵守）：
1. 必须先至少调用 1 次查询工具（例如 `trace_consumption_chain`、`get_speed_alignment_snapshot` 或 `inspect_module_window`）核实关键时刻的跨模块事实，再调用 `submit_final_diagnosis`。
2. **静止障碍物门控**：若目标位移 ≤1m 且速度 ≤0.3m/s，零条预测轨迹属于正常行为，不得据此归咎 Prediction。
3. **输出语义完整性门控**：若预测虽有轨迹但 priority=IGNORE，应高度怀疑 Prediction 输出语义污染。
4. **低速等价门控**：若规划速度与控制参考速度均 ≤0.2m/s，车辆停滞应优先核查上游 Planning 决策，不得仅因低速归咎 Control。
5. **输入头核实原则**：只有完整输入头唯一匹配（matched）才能确认消费关系；未匹配/缺引用须如实说明，不得伪造因果链。
6. **证据不足诚实原则**：若所有工具与证据均未发现明确模块故障，root_cause_module 必须填 null，并说明证据不足。
7. 所有 `evidence_ids` 必须严格从输入提供的已知证据编号（如 E0001）中选择，禁止编造编号。
8. 表达简洁、专业、面向工程师，结论先行，不要堆砌冗长客套话。"""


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

    valid_evidence_ids = {e["id"] for e in evidence_list}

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
                "detail": e["detail"],
                "target_id": e.get("target_id"),
                "seq": e.get("seq"),
            }
            for e in evidence_list[:40]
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
    llm_calls_meta: list[dict[str, Any]] = []
    total_prompt_tokens = 0
    total_completion_tokens = 0
    total_latency_ms = 0
    submitted: FinalDiagnosisPayload | None = None

    def _execute_tool(name: str, args: dict[str, Any]) -> Any:
        if name == "get_speed_alignment_snapshot":
            return get_speed_alignment_snapshot(
                db,
                info,
                float(args.get("anchor_s", start_s)),
                min(2.0, max(0.1, float(args.get("half_window_s", 0.5)))),
            )
        if name == "trace_consumption_chain":
            return trace_consumption_chain(db, info, float(args.get("t_s", start_s)))
        if name == "run_diagnostic_skill":
            sk = str(args.get("skill_name") or "")
            s0 = max(0.0, float(args.get("start_s", start_s)))
            s1 = min(float(info["duration_s"]), float(args.get("end_s", end_s)))
            if s1 < s0:
                s0, s1 = start_s, end_s
            tid = args.get("target_id", target_id)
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
                "perceived": {k: obj.get(k) for k in ("x", "y", "speed_mps", "type", "length", "width")} if obj else None,
                "prediction": {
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
        parsed = FinalDiagnosisPayload.model_validate(raw_dict)
        if parsed.root_cause_module not in ALLOWED_MODULES:
            raise AgentDiagnosisError(
                "invalid_output",
                f"模型返回了不支持的模块名称：{parsed.root_cause_module}",
            )
        bad_refs = [eid for eid in parsed.evidence_ids if eid not in valid_evidence_ids]
        if bad_refs:
            raise AgentDiagnosisError(
                "invalid_output",
                f"模型引用了不存在的证据编号：{', '.join(bad_refs)}，已拒绝采纳。",
            )
        for step in parsed.causal_chain:
            step.evidence_ids = [eid for eid in step.evidence_ids if eid in valid_evidence_ids]
        return parsed

    with OpenAI(api_key=api_key, base_url=base_url, timeout=timeout_s, max_retries=0) as client:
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
                raise AgentDiagnosisError(code, msg) from exc

            lat = int((time.perf_counter() - t0) * 1000)
            total_latency_ms += lat
            usage = getattr(response, "usage", None)
            p_tok = getattr(usage, "prompt_tokens", None) if usage else None
            c_tok = getattr(usage, "completion_tokens", None) if usage else None
            t_tok = getattr(usage, "total_tokens", None) if usage else None
            if isinstance(p_tok, int):
                total_prompt_tokens += p_tok
            if isinstance(c_tok, int):
                total_completion_tokens += c_tok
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
                            fn_args = {}
                    except ValueError as exc:
                        if fn_name == "submit_final_diagnosis":
                            raise AgentDiagnosisError(
                                "invalid_output", "模型提交的最终诊断 JSON 参数格式非法。"
                            ) from exc
                        fn_args = {}

                    if fn_name == "submit_final_diagnosis":
                        try:
                            submitted = _validate_payload(fn_args)
                        except ValidationError as exc:
                            raise AgentDiagnosisError(
                                "invalid_output", f"模型输出未通过诊断结构校验：{exc.errors()[0].get('msg', '')}"
                            ) from exc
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

                    tool_t0 = time.perf_counter()
                    try:
                        tool_out = _execute_tool(fn_name, fn_args)
                        tool_status = "completed"
                        tool_summary = _summarize_tool_output(fn_name, tool_out)
                    except Exception as exc:
                        tool_out = {"error": str(exc)}
                        tool_status = "error"
                        tool_summary = f"工具执行失败：{exc}"
                    tool_ms = int((time.perf_counter() - tool_t0) * 1000)

                    trace_entry = {
                        "step": step_idx,
                        "tool": fn_name,
                        "args": fn_args,
                        "status": tool_status,
                        "duration_ms": tool_ms,
                        "summary": tool_summary,
                    }
                    tool_calls_log.append(trace_entry)
                    if on_trace:
                        on_trace(trace_entry)

                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": tc.id,
                            "content": _compact_json(tool_out),
                        }
                    )

                if submitted is not None:
                    break
            else:
                # Model answered directly with JSON text instead of tool call
                raw_text = (assistant_msg.content or "").strip()
                parsed_direct = _try_parse_json_object(raw_text)
                if parsed_direct and "conclusion" in parsed_direct:
                    try:
                        submitted = _validate_payload(parsed_direct)
                        break
                    except ValidationError:
                        pass
                messages.append({"role": "assistant", "content": raw_text})
                messages.append(
                    {
                        "role": "user",
                        "content": "请调用 `submit_final_diagnosis` 工具提交结构化最终诊断结果。",
                    }
                )

    if submitted is None:
        raise AgentDiagnosisError("invalid_output", "模型在最大推理步数内未提交合法的结构化诊断结论。")

    return {
        "status": "completed",
        "provider": provider,
        "model": model,
        "profile_id": profile_id,
        "root_cause_module": submitted.root_cause_module,
        "confidence": round(float(submitted.confidence), 3),
        "conclusion": submitted.conclusion,
        "rationale": submitted.rationale,
        "causal_chain": [c.model_dump() for c in submitted.causal_chain],
        "evidence_ids": submitted.evidence_ids,
        "recommendations": submitted.recommendations,
        "limitations": submitted.limitations,
        "tool_calls": tool_calls_log,
        "llm_calls": llm_calls_meta,
        "usage": {
            "calls": len(llm_calls_meta),
            "prompt_tokens": total_prompt_tokens,
            "completion_tokens": total_completion_tokens,
            "total_tokens": total_prompt_tokens + total_completion_tokens,
            "total_latency_ms": total_latency_ms,
        },
    }


def _try_parse_json_object(text: str) -> dict[str, Any] | None:
    if not text:
        return None
    start = text.find("{")
    end = text.rfind("}")
    if start == -1 or end == -1 or end <= start:
        return None
    try:
        obj = json.loads(text[start : end + 1])
        return obj if isinstance(obj, dict) else None
    except ValueError:
        return None


def _summarize_tool_output(name: str, out: Any) -> str:
    if not isinstance(out, dict):
        return str(out)[:100]
    if "error" in out:
        return str(out["error"])[:120]
    if name == "get_speed_alignment_snapshot":
        anc = out.get("anchor") or {}
        return f"锚点 {out.get('anchor_s')}s：规划速度 {anc.get('plan_v_mps')} m/s，控制参考 {anc.get('control_speed_ref_mps')} m/s，实测 {anc.get('chassis_speed_mps')} m/s"
    if name == "trace_consumption_chain":
        ds = out.get("downstream") or {}
        up = out.get("upstream_receipts") or []
        statuses = " / ".join(f"{r.get('from')}→{r.get('to')}:{r.get('status')}" for r in up)
        return f"{out.get('t_s')}s 上游[{statuses}]；顺向消费={ds.get('directly_consumed')}"
    if name == "run_diagnostic_skill":
        return f"{out.get('skill')}：{out.get('status')} — {out.get('summary', '')}"[:140]
    if name == "inspect_module_window":
        return f"{out.get('module')} 窗口共 {out.get('total_messages', 0)} 条，抽样 {len(out.get('samples') or [])} 条"
    if name == "get_obstacle_forecast_detail":
        pr = out.get("prediction") or {}
        return f"目标 #{out.get('obstacle_id')} @ {out.get('t_s')}s：static={pr.get('is_static')}, priority={pr.get('priority')}, modes={pr.get('mode_count')}"
    return "已完成查询"
