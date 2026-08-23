from __future__ import annotations

import json
import time
from typing import Any

import httpx

from app.services.evaluation.adapters.base import TargetAdapter
from app.services.evaluation.adapters.mapping import build_context, get_path, render_template
from app.services.evaluation.types import AgentResponse, ToolCall, TraceStep

# 响应映射默认值：尽量兼容常见 agent 的字段命名（含 aicoding_ts 的 chunk/tool/result）
_DEFAULT_SSE_MAPPING: dict[str, Any] = {
    "event_type_path": "type",
    "text": {"on_event": ["chunk", "model.output.delta"],
             "paths": ["chunk", "content", "delta", "text", "payload.text", "payload.legacyEvent.chunk"]},
    "tool_call": {"on_event": ["tool", "tool.completed"],
                  "name_paths": ["tool", "name", "payload.tool", "payload.legacyEvent.tool"],
                  "input_paths": ["input", "args", "summary", "payload.input", "payload.legacyEvent.summary"],
                  "output_paths": ["output", "result", "detail", "payload.output", "payload.legacyEvent.detail"]},
    "final": {"on_event": ["result", "final", "run.output", "run.completed"],
              "paths": ["result", "output", "text", "payload.result", "payload.legacyEvent.result"]},
    "error": {"on_event": ["error", "run.error", "run.failed"],
              "paths": ["message", "error", "payload.reason", "payload.legacyEvent.message"]},
    "tokens": {"prompt_path": "usage.prompt_tokens", "completion_path": "usage.completion_tokens",
               "total_path": "usage.total_tokens"},
}
_DEFAULT_JSON_MAPPING: dict[str, Any] = {
    "text_paths": ["choices.0.message.content", "output_text", "answer", "result", "output", "text", "data.answer"],
    "tokens": {"prompt_path": "usage.prompt_tokens", "completion_path": "usage.completion_tokens",
               "total_path": "usage.total_tokens"},
}


def _first(obj: Any, paths: list[str]) -> Any:
    for p in paths:
        v = get_path(obj, p)
        if v not in (None, ""):
            return v
    return None


class _BaseHttpAdapter(TargetAdapter):
    def _request_args(self, input_payload: dict[str, Any]) -> tuple[str, str, dict, Any]:
        cfg = self.config
        prompt = input_payload.get(cfg.get("prompt_field", "prompt"))
        if prompt is None:
            prompt = json.dumps(input_payload, ensure_ascii=False)
        ctx = build_context(input_payload, str(prompt), cfg.get("secrets"))
        method = cfg.get("method", "POST")
        headers = render_template(cfg.get("headers") or {}, ctx)
        body_template = cfg.get("body_template")
        body = render_template(body_template, ctx) if body_template is not None else {"prompt": str(prompt)}
        return method, self.endpoint or "", {k: str(v) for k, v in headers.items()}, body


class HttpJsonAdapter(_BaseHttpAdapter):
    """通用一问一答 REST agent：发请求拿单个 JSON 响应，按映射取正文/token。

    覆盖 Dify / FastGPT / LangServe / 自建 agent。adapter_config:
    - method / headers / body_template / prompt_field / secrets / timeout_seconds
    - response_mapping: {"text_paths": [...], "tokens": {...}, "tool_calls_path": "..."}
    """

    async def invoke(self, input_payload: dict[str, Any]) -> AgentResponse:
        started = time.perf_counter()
        if not self.endpoint:
            return AgentResponse(succeeded=False, error="缺少 endpoint", latency_ms=_ms(started))
        method, url, headers, body = self._request_args(input_payload)
        mapping = {**_DEFAULT_JSON_MAPPING, **(self.config.get("response_mapping") or {})}
        try:
            async with httpx.AsyncClient(
                timeout=float(self.config.get("timeout_seconds", 120)),
                trust_env=False,
            ) as client:
                resp = await client.request(method, url, headers=headers, json=body)
        except httpx.HTTPError as exc:
            return AgentResponse(succeeded=False, error=f"请求失败: {exc}", latency_ms=_ms(started))
        if resp.status_code >= 400:
            return AgentResponse(succeeded=False, error=f"HTTP {resp.status_code}: {resp.text[:300]}", latency_ms=_ms(started))

        try:
            data = resp.json()
        except json.JSONDecodeError:
            text = resp.text.strip()
            return AgentResponse(output_text=text, output={"text": text}, latency_ms=_ms(started))

        text = _first(data, mapping.get("text_paths", [])) or ""
        tokens = mapping.get("tokens") or {}
        prompt_t = int(get_path(data, tokens.get("prompt_path", ""), 0) or 0)
        comp_t = int(get_path(data, tokens.get("completion_path", ""), 0) or 0)
        total_t = int(get_path(data, tokens.get("total_path", ""), 0) or 0) or (prompt_t + comp_t)
        return AgentResponse(
            output_text=str(text).strip(),
            output={"text": str(text), "raw": data if self.config.get("keep_raw") else None},
            prompt_tokens=prompt_t, completion_tokens=comp_t, total_tokens=total_t,
            latency_ms=_ms(started), succeeded=True,
        )


class HttpSseAdapter(_BaseHttpAdapter):
    """流式 SSE agent（如 aicoding_ts 的 /api/agent/chat）。

    逐条解析 `data: {...}` 事件，按 response_mapping 聚合 chunk/tool/result/error。
    不配 response_mapping 时用兼容多种命名的默认映射。
    """

    async def invoke(self, input_payload: dict[str, Any]) -> AgentResponse:
        started = time.perf_counter()
        response = AgentResponse(succeeded=False)
        if not self.endpoint:
            response.succeeded = False
            response.error = "缺少 endpoint"
            return response

        method, url, headers, body = self._request_args(input_payload)
        headers.setdefault("Accept", "text/event-stream")
        mapping = {**_DEFAULT_SSE_MAPPING, **(self.config.get("response_mapping") or {})}
        chunks: list[str] = []
        tool_calls: list[ToolCall] = []
        trace: list[TraceStep] = []
        step = 0
        terminal_seen = False

        try:
            async with httpx.AsyncClient(
                timeout=float(self.config.get("timeout_seconds", 180)),
                trust_env=False,
            ) as client:
                async with client.stream(method, url, headers=headers, json=body) as resp:
                    if resp.status_code >= 400:
                        txt = (await resp.aread()).decode("utf-8", "replace")
                        response.succeeded = False
                        response.error = f"HTTP {resp.status_code}: {txt[:300]}"
                        response.latency_ms = _ms(started)
                        return response
                    async for line in resp.aiter_lines():
                        if not line or not line.startswith("data:"):
                            continue
                        payload = line[5:].strip()
                        if not payload or payload == "[DONE]":
                            continue
                        try:
                            event = json.loads(payload)
                        except json.JSONDecodeError:
                            continue
                        event_type = get_path(event, mapping.get("event_type_path", "type"))
                        if event.get("schemaVersion") == "1.0":
                            terminal_seen = event_type == "run.completed" or terminal_seen
                        else:
                            terminal_seen = _matches(event_type, (mapping.get("final") or {}).get("on_event")) or terminal_seen
                        step = _consume(event, mapping, chunks, tool_calls, trace, step, response)
        except httpx.HTTPError as exc:
            response.succeeded = False
            response.error = f"请求失败: {exc}"
            response.latency_ms = _ms(started)
            return response

        response.output_text = "".join(chunks).strip()
        response.output = response.output or {"text": response.output_text}
        response.tool_calls = tool_calls
        trace.append(TraceStep(step_index=step, phase="final", decision="完成"))
        response.trace_steps = trace
        response.latency_ms = _ms(started)
        response.succeeded = terminal_seen and not response.error
        if not terminal_seen and not response.error:
            response.error = "SSE stream ended without a successful terminal event"
        return response


def _matches(value: Any, on_event: Any) -> bool:
    if isinstance(on_event, list):
        return value in on_event
    return value == on_event


def _append_final_text(chunks: list[str], value: Any) -> None:
    """Merge a terminal body without counting a repeated streamed body twice."""
    if value is None:
        return
    final_text = str(value)
    if not final_text:
        return
    streamed = "".join(chunks)
    if not streamed:
        chunks.append(final_text)
    elif final_text == streamed or final_text in streamed:
        return
    elif streamed in final_text:
        chunks[:] = [final_text]
    else:
        chunks.append(final_text)


def _consume(event, mapping, chunks, tool_calls, trace, step, response: AgentResponse) -> int:
    etype = get_path(event, mapping.get("event_type_path", "type"))

    tmap = mapping.get("text") or {}
    if _matches(etype, tmap.get("on_event")):
        paths = tmap.get("paths") or ([tmap["path"]] if tmap.get("path") else [])
        chunks.append(str(_first(event, paths) or ""))
        return step

    cmap = mapping.get("tool_call") or {}
    if _matches(etype, cmap.get("on_event")):
        name = _first(event, cmap.get("name_paths") or ([cmap["name_path"]] if cmap.get("name_path") else [])) or "tool"
        tin = _first(event, cmap.get("input_paths") or ([cmap["input_path"]] if cmap.get("input_path") else []))
        tout = _first(event, cmap.get("output_paths") or ([cmap["output_path"]] if cmap.get("output_path") else []))
        tc = ToolCall(tool_name=str(name), input=tin if isinstance(tin, dict) else {"value": tin},
                      output=tout if isinstance(tout, dict) else ({"value": tout} if tout is not None else None))
        tool_calls.append(tc)
        trace.append(TraceStep(step_index=step, phase="action", decision=f"调用工具 {tc.tool_name}",
                               tool_calls={"name": tc.tool_name, "input": tc.input}))
        return step + 1

    fmap = mapping.get("final") or {}
    if _matches(etype, fmap.get("on_event")):
        paths = fmap.get("paths") or ([fmap["path"]] if fmap.get("path") else [])
        val = _first(event, paths)
        if isinstance(val, dict):
            if event.get("schemaVersion") == "1.0":
                response.output = {
                    "result": val,
                    "provenance": {
                        "schema_version": event.get("schemaVersion"),
                        "run_id": event.get("runId"),
                        "attempt_id": event.get("attemptId"),
                        "project_id": event.get("projectId"),
                        "session_id": event.get("sessionId"),
                        "profile": get_path(event, "payload.profile"),
                        "config_hash": get_path(event, "payload.configHash"),
                    },
                }
            else:
                response.output = val
            txt = val.get("text") or val.get("content")
            if txt:
                _append_final_text(chunks, txt)
        elif val is not None:
            _append_final_text(chunks, val)
        tkmap = mapping.get("tokens") or {}
        prompt_tokens = int(get_path(event, tkmap.get("prompt_path", ""), 0)
                            or get_path(event, "payload.usage.prompt_tokens", 0)
                            or get_path(event, "payload.legacyEvent.usage.prompt_tokens", 0) or 0)
        completion_tokens = int(get_path(event, tkmap.get("completion_path", ""), 0)
                                or get_path(event, "payload.usage.completion_tokens", 0)
                                or get_path(event, "payload.legacyEvent.usage.completion_tokens", 0) or 0)
        total_tokens = int(get_path(event, tkmap.get("total_path", ""), 0)
                           or get_path(event, "payload.usage.total_tokens", 0)
                           or get_path(event, "payload.legacyEvent.usage.total_tokens", 0) or 0)
        if prompt_tokens or completion_tokens or total_tokens:
            response.prompt_tokens = prompt_tokens
            response.completion_tokens = completion_tokens
            response.total_tokens = total_tokens or (prompt_tokens + completion_tokens)
        return step

    emap = mapping.get("error") or {}
    if _matches(etype, emap.get("on_event")):
        paths = emap.get("paths") or ([emap["path"]] if emap.get("path") else [])
        response.succeeded = False
        response.error = str(_first(event, paths) or "agent error")
    return step


def _ms(started: float) -> int:
    return int((time.perf_counter() - started) * 1000)
