"""Scoped evidence IDs, cross-module receipts and dynamic registration in a real query loop."""

import json
import sqlite3
import zlib
from types import SimpleNamespace

import pytest

import hint_agent as agent
from server.diagnosis import build_grounded_evidence
from server.evidence import EvidenceRegistry, validate_citations


def obs(**fields):
    return dict({"module": "Prediction", "source": "prediction_output_integrity", "seq": 4,
                 "t_s": 1., "record_ns": "1000000000", "target_id": 88,
                 "title": "优先级冲突", "detail": "预测标记与输出冲突"}, **fields)


def diagnosis(root, ids, stages=()):
    return agent.FinalDiagnosisPayload(root_cause_module=root, confidence=0.99, conclusion="复核结果如下",
                                      rationale="按所选窗口核查", evidence_ids=ids, causal_chain=[
                                          dict(stage="核查", module=m, evidence_ids=refs, observation="核查消息")
                                          for m, refs in stages])


def test_rule_identity_and_scope():
    rules = [dict(name=r, first_violation_t_s=1.0, first_violation_ns="1000000000", robustness=-1.)
             for r in ("NO_COLLISION", "NO_STUCK", "SAFE_MERGE", "NO_COLLISION")]
    rows = build_grounded_evidence({}, {"violations": rules}, {}, 0., 2., scene_id="scene")
    assert [r["rule_id"] for r in rows] == ["NO_COLLISION", "NO_STUCK", "SAFE_MERGE"]
    reg = EvidenceRegistry("scene", 0, 2, 88, origin_ns=0)
    assert reg.register(obs()) == reg.register(obs())
    assert reg.register(obs(seq=5)) != reg.register(obs())
    assert reg.register(obs(scene_id="other")) is None
    assert reg.register(obs(target_id=89)) is None
    assert reg.register(obs(record_ns="3000000000")) is None


def test_root_signal_not_just_existing_id_and_structured_causal_edges():
    reg = EvidenceRegistry("scene", 0, 3, 88)
    pred = reg.register(obs())
    normal = reg.register(obs(source="inspect_module_window"))
    plan = reg.register(obs(module="Planning", source="inspect_module_window", seq=5, record_ns="2000000000", t_s=2.))
    tool = [dict(tool="inspect_module_window", status="completed", evidence_ids=[normal])]
    for invalid in (diagnosis("Prediction", []), diagnosis("Control", [pred]), diagnosis("Prediction", [normal]),
                    diagnosis("Prediction", [pred], [("Prediction", [])]),
                    diagnosis("Prediction", [pred], [("Prediction", [pred]), ("Planning", [plan])]),
                    diagnosis("Prediction", [pred], [("Prediction", ["E9999"])])):
        with pytest.raises(ValueError):
            validate_citations(reg, invalid, tool)
    with pytest.raises(ValueError):
        validate_citations(reg, diagnosis("Prediction", [pred]), [])
    validate_citations(reg, diagnosis(None, []), tool)
    edge = dict(status="matched", **{"from": "prediction", "to": "planning"}, t_s=1., record_ns="1000000000",
                consumer_record_ns="2000000000")
    transfer = reg.register(obs(module="Planning", source="trace_consumption_chain", t_s=2.,
                                record_ns="2000000000", seq=5, receipt=edge))
    valid = diagnosis("Prediction", [pred, transfer], [("Prediction", [pred]), ("Planning", [plan, transfer])])
    validate_citations(reg, valid, tool)
    other = reg.register(obs(record_ns="1010000000", seq=9, t_s=1.01))
    with pytest.raises(ValueError):
        validate_citations(reg, diagnosis("Prediction", [other], [("Prediction", [other]), ("Planning", [transfer])]), tool)


def test_dynamic_query_returns_citable_exact_message(monkeypatch):
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute("create table messages(kind, ns, seq, payload)")
    ns = 1_300_000_023
    body = {"items": [{"id": 88, "priority": "IGNORE", "modes": [{}]}]}
    db.execute("insert into messages values ('prediction', ?, 14, ?)", (ns, zlib.compress(json.dumps(body).encode())))
    info = dict(id="external", start_ns=0, duration_s=2., events=[])
    evidence = []
    calls = []

    class Provider:
        def __init__(self, **kwargs):
            self.chat = SimpleNamespace(completions=self)

        def __enter__(self):
            return self

        def __exit__(self, *args):
            pass

        def create(self, **kwargs):
            last = kwargs["messages"][-1]
            if last["role"] == "user":
                name, args = "run_diagnostic_skill", {"skill_name": "prediction-output-integrity", "target_id": 88}
            else:
                entry, = json.loads(last["content"])["registered_evidence"]
                eid = entry["id"]
                assert entry["seq"] == 14 and entry["t_s"] == ns / 1e9
                name, args = "submit_final_diagnosis", diagnosis("Prediction", [eid], [("Prediction", [eid])]).model_dump()
            fn = SimpleNamespace(name=name, arguments=json.dumps(args))
            msg = SimpleNamespace(content=None, tool_calls=[SimpleNamespace(id=name, function=fn)])
            return SimpleNamespace(choices=[SimpleNamespace(message=msg)], usage=None)

    monkeypatch.setattr(agent, "OpenAI", Provider)
    result = agent.run_hint_agent(db=db, info=info, start_s=1., end_s=2., target_id=88,
                                  stl_result={}, skill_bundle={}, evidence_list=evidence,
                                  credentials=dict(api_key="local-test", base_url="http://localhost", model="test",
                                                   provider="test", id="test"),
                                  config_store=SimpleNamespace(record_usage=lambda **kw: calls.append(kw)),
                                  settings={}, cancelled=lambda: False)
    item, = evidence
    assert item["scene_id"] == info["id"] and item["id"] == result["evidence_ids"][0]
    assert item["tool_observations"][0]["tool"] == "run_diagnostic_skill"
    assert item["tool_observations"][0]["args"]["target_id"] == 88
    assert item["message_kind"] == "prediction" and int(item["record_ns"]) == ns
    assert result["confidence_source"] == "model_self_assessment"
    assert len(calls) == 2 and result["usage"]["total_tokens"] is None
    db.close()


@pytest.mark.parametrize("name,args", [
    ("inspect_module_window", {"module": "Planning", "start_s": 0., "end_s": 2.}),
    ("get_obstacle_forecast_detail", {"obstacle_id": 89, "t_s": 1.}),
    ("trace_consumption_chain", {"t_s": float("nan")}),
    ("run_diagnostic_skill", {"skill_name": "control-compliance", "scene_id": "other"}),
])
def test_query_cannot_escape_scope(name, args):
    with pytest.raises(ValueError):
        agent._validate_tool_args(name, args, EvidenceRegistry("case", 1., 2., 88))
