from __future__ import annotations

from app.models.target import EvaluationTarget
from app.services.evaluation.adapters.base import TargetAdapter
from app.services.evaluation.adapters.cli_adapter import CliAdapter
from app.services.evaluation.adapters.http_adapter import HttpJsonAdapter, HttpSseAdapter
from app.services.evaluation.adapters.harness_v2_adapter import HarnessV2Adapter
from app.services.evaluation.adapters.mock_adapter import MockAdapter
from app.services.evaluation.adapters.openai_adapter import OpenAiAdapter


def build_adapter(target: EvaluationTarget) -> TargetAdapter:
    """按 target.adapter_type 构造适配器；配置错误必须显式失败。"""
    adapter_type = (target.adapter_type or "mock").lower()
    config = target.adapter_config or {}
    endpoint = target.endpoint

    if adapter_type in {"cli", "command", "claude_code"}:
        return CliAdapter(endpoint=endpoint, config=config)
    if adapter_type in {"openai", "openai_chat", "llm"}:
        return OpenAiAdapter(endpoint=endpoint, config=config)
    if adapter_type in {"http_sse", "sse", "http"}:  # http 历史别名 → SSE
        return HttpSseAdapter(endpoint=endpoint, config=config)
    if adapter_type in {"http_json", "rest", "json"}:
        return HttpJsonAdapter(endpoint=endpoint, config=config)
    if adapter_type in {"harness_v2", "harness", "agent_harness"}:
        return HarnessV2Adapter(endpoint=endpoint, config=config)
    if adapter_type in {"mock", "echo"}:
        return MockAdapter(endpoint=endpoint, config=config)
    # 静默回退 mock 会把接入配置错误伪装成成功评测，必须立即报错。
    raise ValueError(f"不支持的适配器类型: {adapter_type}")
