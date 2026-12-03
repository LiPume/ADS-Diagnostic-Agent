"""Strict, metered nuScenes model calls. The original report and frame schemas stay intact."""
import json
import time
from contextlib import contextmanager

import httpx
from openai import OpenAI

from .cloud import BudgetTransport
from .model_config import classify_openai_error


@contextmanager
def provider_session(creds, ledger, purpose, scene):
    started = time.perf_counter()
    tokens = {}
    code = message = None
    attempted = False

    def mark_attempt(request):
        nonlocal attempted
        attempted = True

    def observe(response):
        if response.is_success:
            response.read()
            try:
                usage = response.json().get("usage") or {}
                tokens.update({k: usage.get(k) for k in ("prompt_tokens", "completion_tokens", "total_tokens")})
            except (ValueError, AttributeError):
                pass

    try:
        transport = BudgetTransport(creds["budget_state"], job=creds["budget_job"]) if "budget_state" in creds else None
        with httpx.Client(transport=transport, event_hooks={"request": [mark_attempt], "response": [observe]}) as http:
            with OpenAI(api_key=creds["api_key"], base_url=creds["base_url"], timeout=creds["timeout_s"],
                        http_client=http, max_retries=0) as client:
                yield client
    except Exception as exc:
        code, message = classify_openai_error(exc, creds["api_key"])
        raise RuntimeError(message) from None
    finally:
        if attempted:
            ledger.record_usage(profile_id=creds["id"], provider=creds["provider"], model=creds["model"],
                            purpose=purpose, scene_id=scene, latency_ms=round((time.perf_counter()-started)*1000),
                            status="failed" if code else "success", error_code=code, error_message=message, **tokens)


def diagnose_frame(upstream, frame, creds, ledger):
    if not creds:
        return upstream.fallback_diagnose(frame)
    with provider_session(creds, ledger, "road_frame", frame.scene) as client:
        result = client.chat.completions.create(
            model=creds["model"], messages=[{"role": "system", "content": "你是自动驾驶安全审计专家。"},
                                           {"role": "user", "content": upstream.build_prompt(frame)}],
            temperature=0.2, response_format={"type": "json_object"}, max_tokens=creds["max_tokens"])
        payload = json.loads(result.choices[0].message.content)
        return upstream.DiagnosisResult(riskLevel=payload["riskLevel"], thought=payload["thought"],
                                        conclusion=payload["conclusion"], mode="model", model=creds["model"])
