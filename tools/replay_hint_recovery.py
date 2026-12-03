"""Offline same-input report-path comparison. Run once per git archive in an isolated process."""
import argparse
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace as NS

args = argparse.ArgumentParser()
args.add_argument("version_root", type=Path)
args.add_argument("output", type=Path)
opts = args.parse_args()
root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(opts.version_root.resolve()))
cache = root / ".local/stability-runs/cache"
os.environ.update(AUTODRIVE_ROOT=str(root/"upstream"), ADS_RESEARCH_ROOT=str(root.parent),
                  ADS_ENABLE_MODEL="0", ADS_CACHE_DIR=str(cache), ADS_CREDENTIAL_BACKEND="file",
                  ADS_STATE_DIR=str(root/".local/recovery/state"/opts.output.stem))
import hint_agent
from server import app

config = dict(id="offline", provider="recorded-protocol", model="offline", api_key="fixture-secret",
              base_url="http://localhost", max_tokens=2048, timeout_s=15)
app._resolve_active_credentials = lambda *a: config
if hasattr(app,"_job_model"):
    app._job_model.set(config)


class Replay:
    """Archived tool decisions when available, otherwise an identical deterministic submission probe."""
    def __init__(self, **kwargs):
        self.chat = NS(completions=self)
        self.turn = 0

    def __enter__(self):
        return self

    def __exit__(self,*args):
        pass

    def create(self, **kwargs):
        self.turn += 1
        context = json.loads(kwargs["messages"][1]["content"].split("\n",1)[1])
        rows = context["available_evidence"]
        calls = []
        if archived:
            agent = archived["agent_diagnosis"]
            for old in agent["tool_calls"]:
                if old["step"] == self.turn and old["tool"] != "submit_final_diagnosis":
                    calls.append((old["tool"],old["args"]))
            if not calls:
                proposal = {k:agent[k] for k in ("root_cause_module","confidence","conclusion","rationale",
                                                   "causal_chain","evidence_ids","recommendations","limitations")}
                proposal = json.loads(json.dumps(proposal))
                old_rows = {e["id"]:e for e in archived["evidence"]}
                def match(ref):
                    e=old_rows.get(ref,{})
                    hits=[r["id"] for r in rows if all(r.get(k)==e.get(k) for k in ("source","module","seq","target_id"))
                          and abs(r["t_s"]-e.get("t_s",-1)) < (0.1 if e.get("seq") is not None else 0.001)]
                    return hits[0] if len(hits)==1 else "unavailable-archived-reference"
                for item in [proposal]+proposal["causal_chain"]:
                    item["evidence_ids"]=[match(i) for i in item["evidence_ids"]]
                calls.append(("submit_final_diagnosis",proposal))
        elif self.turn==1:
            calls.append(("inspect_module_window",dict(module="Planning",start_s=start,end_s=end)))
        else:
            # A protocol fixture, independent of evaluator labels. Repeat a malformed chain on correction.
            anomaly=next((e for e in rows if e["module"] in ("Prediction","Planning","Control")),None)
            mod=anomaly["module"] if anomaly else None
            ids=[anomaly["id"]] if anomaly else []
            chain=[dict(module="Control" if mod!="Control" else "Prediction",stage="测试环节",
                        observation="用于验证结构错误分流。",evidence_ids=ids)] if ids else []
            calls.append(("submit_final_diagnosis",dict(root_cause_module=mod,confidence=.5,
                conclusion="协议回归测试提交。",rationale="基于本轮返回的日志观测。",evidence_ids=ids,
                recommendations=[],causal_chain=chain)))
        msg=NS(content=None,tool_calls=[NS(id=f"call-{self.turn}-{i}",function=NS(name=n,arguments=json.dumps(a)))
                                       for i,(n,a) in enumerate(calls)])
        return NS(choices=[NS(message=msg)],usage=None)


hint_agent.OpenAI=Replay
history = json.loads((root / "docs/hint-recovery/archived_submissions.json").read_text())
rows=[]
for sid in [f"scene{i:02}" for i in range(1,13)]+[next(p.stem for p in cache.glob("import-6b*.sqlite"))]:
    archived=history.get(sid)
    meta=app.store.metadata(sid)
    if archived and archived["record_sha256"] != meta["record_sha256"]:
        raise ValueError(f"Record checksum changed for {sid}")
    window=archived["window"] if archived else dict(start_s=0.,end_s=meta["duration_s"],target_id=None)
    start,end=window["start_s"],window["end_s"]
    token=json.dumps(dict(mode="agent",**window))
    result=dict(scene=sid,record_sha256=meta["record_sha256"],window=window,
                stimulus="archived calls and final fields" if archived else "protocol fixture",
                fresh_paid_tokens=0,archived_usage=archived["agent_diagnosis"]["usage"] if archived else None)
    try:
        report=app.run_job(sid,token,lambda *a:None,lambda:False)
        agent=report["agent_diagnosis"]
        result.update(report=True,candidates=[c["module"] for c in report["candidates"]],
                      root=agent["root_cause_module"],agent_status=agent["status"],
                      reason=agent.get("limitations"),evidence=len(report["evidence"]))
    except RuntimeError as exc:
        result.update(report=False,root=None,reason=str(exc))
    trace=app._trace_snapshot(token)
    result.update(analysis_completed=any(s["id"]=="evidence" and s["status"]=="done" for s in trace["steps"]),
                  log_tool_calls=sum(t["tool"]!="submit_final_diagnosis" for t in trace["tool_calls"]))
    rows.append(result)
opts.output.write_text(json.dumps(rows,ensure_ascii=False,indent=2)+"\n")
