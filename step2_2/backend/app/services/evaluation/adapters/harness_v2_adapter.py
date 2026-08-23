from __future__ import annotations

import json
import time
from typing import Any
from urllib.parse import urlsplit, urlunsplit
from uuid import uuid4

import httpx

from app.services.evaluation.adapters.base import TargetAdapter
from app.services.evaluation.adapters.http_adapter import _DEFAULT_SSE_MAPPING, _consume, _ms
from app.services.evaluation.types import AgentResponse, ToolCall, TraceStep


def _runs_endpoint(endpoint: str) -> str:
    value = endpoint.rstrip("/")
    if value.endswith("/api/v2/harness/runs"):
        return value
    parsed = urlsplit(value)
    if parsed.path not in ("", "/"):
        raise ValueError("Harness V2 endpoint must be an origin or end with /api/v2/harness/runs")
    return urlunsplit((parsed.scheme, parsed.netloc, "/api/v2/harness/runs", "", ""))


class HarnessV2Adapter(TargetAdapter):
    """Runs one evaluation sample as one Harness V2 Run/Attempt and consumes its event ledger."""

    async def invoke(self, input_payload: dict[str, Any]) -> AgentResponse:
        started = time.perf_counter()
        response = AgentResponse(succeeded=False)
        if not self.endpoint:
            response.error = "缺少 Harness V2 endpoint"
            return response
        try:
            runs_url = _runs_endpoint(self.endpoint)
        except ValueError as exc:
            response.error = str(exc)
            return response

        prompt_field = str(self.config.get("prompt_field", "prompt"))
        prompt = input_payload.get(prompt_field)
        if prompt is None:
            prompt = json.dumps(input_payload, ensure_ascii=False)
        evaluation_attempt_id = str(uuid4())
        metadata = {
            **(self.config.get("metadata") or {}),
            "nonInteractive": bool(self.config.get("non_interactive", True)),
            "evaluationAttemptId": evaluation_attempt_id,
        }
        spec: dict[str, Any] = {
            "profile": self.config.get("profile", "native"),
            "input": {**input_payload, "prompt": str(prompt)},
            "metadata": metadata,
            "workspace": self.config.get("workspace") or {"isolation": "copy", "retain": True},
        }
        for key in ("projectId", "model", "tools", "skills", "mcp", "workspace", "sandbox", "budget", "verification"):
            config_key = "project_id" if key == "projectId" else key
            if config_key in self.config:
                spec[key] = self.config[config_key]

        headers = {str(k): str(v) for k, v in (self.config.get("headers") or {}).items()}
        headers.setdefault("Accept", "application/json")
        timeout = float(self.config.get("timeout_seconds", 180))
        chunks: list[str] = []
        tool_calls: list[ToolCall] = []
        trace: list[TraceStep] = []
        step = 0
        terminal_type: str | None = None
        workspace_provenance: dict[str, Any] | None = None

        try:
            async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
                created = await client.post(runs_url, headers=headers, json=spec)
                if created.status_code >= 400:
                    response.error = f"Harness create failed HTTP {created.status_code}: {created.text[:500]}"
                    response.latency_ms = _ms(started)
                    return response
                run = created.json()
                run_id = run.get("runId")
                if not isinstance(run_id, str) or not run_id:
                    response.error = "Harness create response is missing runId"
                    response.latency_ms = _ms(started)
                    return response
                events_url = f"{runs_url}/{run_id}/events?after=0"
                stream_headers = {**headers, "Accept": "text/event-stream"}
                async with client.stream("GET", events_url, headers=stream_headers) as stream:
                    if stream.status_code >= 400:
                        detail = (await stream.aread()).decode("utf-8", "replace")
                        response.error = f"Harness events failed HTTP {stream.status_code}: {detail[:500]}"
                        response.latency_ms = _ms(started)
                        return response
                    async for line in stream.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        payload = line[5:].strip()
                        if not payload or payload == "[DONE]":
                            continue
                        try:
                            event = json.loads(payload)
                        except json.JSONDecodeError:
                            continue
                        step = _consume(event, _DEFAULT_SSE_MAPPING, chunks, tool_calls, trace, step, response)
                        if event.get("type") == "workspace.isolated" and isinstance(event.get("payload"), dict):
                            workspace_provenance = event["payload"]
                        if event.get("type") in {"run.completed", "run.failed", "run.cancelled"}:
                            terminal_type = str(event["type"])
        except (httpx.HTTPError, ValueError, TypeError) as exc:
            response.error = f"Harness V2 request failed: {exc}"
            response.latency_ms = _ms(started)
            return response

        response.output_text = "".join(chunks).strip()
        response.output = response.output or {"text": response.output_text}
        response.output.setdefault("evaluation_attempt_id", evaluation_attempt_id)
        if workspace_provenance:
            response.output.setdefault("workspace", workspace_provenance)
        response.tool_calls = tool_calls
        response.trace_steps = [*trace, TraceStep(step_index=step, phase="final", decision=terminal_type or "missing_terminal")]
        response.latency_ms = _ms(started)
        response.succeeded = terminal_type == "run.completed" and not response.error
        if terminal_type is None:
            response.error = "Harness event stream ended without a terminal event"
        elif terminal_type != "run.completed" and not response.error:
            response.error = f"Harness terminated with {terminal_type}"
        return response
