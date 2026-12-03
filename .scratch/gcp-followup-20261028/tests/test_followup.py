import ast
import asyncio
import importlib.util
import json
from pathlib import Path
import sys
import time
from datetime import datetime
from types import SimpleNamespace
from typing import Any, Dict, List, Optional, Tuple
from unittest.mock import AsyncMock, Mock

import pytest


ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("followup_under_test", ROOT / "utils/followup_manager.py")
followup_module = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = followup_module
spec.loader.exec_module(followup_module)
Manager = followup_module.FollowupWindowManager


class Event:
    def __init__(self, text="不退，你快唱", user="alice", group="g1", platform="p1", bot="bot", private=False, components=(), message_id="m1"):
        self.text, self.user, self.group = text, user, group
        self.platform, self.bot, self.private = platform, bot, private
        self.message_id = message_id
        self.message_obj = SimpleNamespace(message=list(components))
        self.session_id = "audit"

    def get_message_str(self): return self.text
    def get_sender_id(self): return self.user
    def get_sender_name(self): return self.user
    def get_group_id(self): return self.group
    def get_self_id(self): return self.bot
    def get_platform_id(self): return self.platform
    def get_platform_name(self): return "aiocqhttp"
    def is_private_chat(self): return self.private


def component(kind, **kwargs):
    return type(kind, (), kwargs)()


@pytest.fixture
def clock():
    return SimpleNamespace(now=100.0)


@pytest.fixture
def manager(clock):
    return Manager(True, 120, 3, clock=lambda: clock.now)


def seed(manager, **kwargs):
    event = Event(text="我要听你唱歌", message_id="initial", **kwargs)
    manager.record_sent(event, event.text, "行啊，先说好听跑调了不许退货。", forced=True)
    return event


@pytest.mark.parametrize("kwargs", [{"user": "bob"}, {"group": "g2"}, {"platform": "p2"}, {"bot": "bot2"}, {"private": True}])
def test_window_isolated_by_platform_bot_group_and_user(manager, kwargs):
    seed(manager)
    assert manager.prepare(Event(**kwargs), "other") == {}
    assert manager.prepare(Event(), "same")["turn"] == 1


def test_three_successful_turns_then_normal_route_and_explicit_at_can_restart(manager):
    seed(manager)
    for turn in range(1, 4):
        event = Event(message_id=f"turn-{turn}")
        candidate = manager.prepare(event, event.message_id)
        assert candidate["turn"] == turn
        assert manager.record_sent(event, event.text, f"答复{turn}", candidate=candidate)
    assert manager.prepare(Event(), "fourth") == {}
    # 同一窗口中的普通回复不能自动重置已使用的续聊预算。
    manager.record_sent(Event(), "普通话题", "普通回复")
    assert manager.prepare(Event(), "fifth") == {}
    manager.record_sent(Event(), "重新@", "重新接入", forced=True)
    assert manager.prepare(Event(), "new")["turn"] == 1


def test_deadline_anchored_to_initial_send_and_not_extended(manager, clock):
    seed(manager)
    clock.now = 219
    event = Event()
    candidate = manager.prepare(event, "near-deadline")
    assert manager.record_sent(event, "继续", "继续答复", candidate=candidate)
    clock.now = 220
    assert manager.prepare(Event(), "expired") == {}
    assert not manager.record_sent(event, "延迟回复", "不应复活窗口", candidate=candidate)


def test_reservation_prevents_overlapping_replies_and_failed_send_does_not_consume(manager):
    seed(manager)
    candidate = manager.prepare(Event(), "pending")
    assert manager.prepare(Event(), "parallel")["reason"] == "pending"
    manager.release(candidate)  # 生成或发送失败，由群消息 finally 释放。
    retry = manager.prepare(Event(), "retry")
    assert retry["turn"] == 1


@pytest.mark.parametrize("kind,attrs", [("At", {"qq": "bob"}), ("Reply", {"sender_id": "bob"}), ("Reply", {"sender_id": 0}), ("AtAll", {})])
def test_redirects_close_only_current_users_window(manager, kind, attrs):
    seed(manager)
    seed(manager, user="bob")
    event = Event(components=[component(kind, **attrs)])
    assert manager.prepare(event, "redirect")["blocked"]
    assert manager.prepare(Event(), "later") == {}
    assert manager.prepare(Event(user="bob"), "bob-next")["turn"] == 1


def test_reply_to_bot_does_not_inherit_at_inside_quote(manager):
    seed(manager)
    quoted = component("Reply", sender_id="bot", chain=[component("At", qq="bob")])
    assert manager.prepare(Event(components=[quoted]), "reply")["turn"] == 1


@pytest.mark.parametrize("text", ["不聊了", "不用回复了", "先这样吧。", "再见！"])
def test_explicit_stop_closes_window_without_reply(manager, text):
    seed(manager)
    assert manager.prepare(Event(text=text), "stop")["reason"] == "ended"
    assert manager.prepare(Event(), "later") == {}


def test_semantic_no_closes_window_but_model_failure_preserves_it(manager):
    seed(manager)
    candidate = manager.prepare(Event(), "error")
    manager.reject(candidate, error=True)
    candidate = manager.prepare(Event(), "try-again")
    assert candidate["turn"] == 1
    manager.reject(candidate)
    assert manager.prepare(Event(), "unrelated") == {}


def test_old_request_cannot_commit_or_close_replacement_window(manager):
    seed(manager)
    old = manager.prepare(Event(), "old")
    manager.record_sent(Event(), "重新@机器人", "新的回复", forced=True)
    assert not manager.record_sent(Event(), "旧消息", "迟到回复", candidate=old)
    manager.reject(old)
    assert manager.prepare(Event(), "new")["previous_bot_reply"] == "新的回复"


def test_message_arriving_before_sent_reply_is_not_a_followup(manager, clock):
    seed(manager)
    event = Event()
    event._plugin_arrival_monotonic = clock.now - 1
    assert manager.prepare(event, "predates-reply") == {}


def test_session_reset_preserves_other_groups(manager):
    seed(manager)
    seed(manager, user="bob")
    seed(manager, group="g2")
    manager.clear_session(Event())
    assert manager.prepare(Event(), "alice") == {}
    assert manager.prepare(Event(user="bob"), "bob") == {}
    assert manager.prepare(Event(group="g2"), "other-group")["turn"] == 1
    manager.clear()
    assert manager.prepare(Event(group="g2"), "after-reset") == {}


def load_class(path, class_name=None, methods=None, namespace=None):
    tree = ast.parse(path.read_text(encoding="utf-8-sig"))
    cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and (n.name == class_name if class_name else any(getattr(m, "name", "") == "_check_ai_decision" for m in n.body)))
    if methods:
        cls.body = [n for n in cls.body if getattr(n, "name", "") in methods]
    cls.decorator_list = []
    cls.bases = []
    module = ast.Module(body=[ast.ImportFrom(module="__future__", names=[ast.alias(name="annotations")], level=0), cls], type_ignores=[])
    ast.fix_missing_locations(module)
    env = {"__name__": "gcp_audit", "__builtins__": __builtins__, "asyncio": asyncio, "time": time, "datetime": datetime, "Dict": Dict, "Any": Any, "List": List, "Optional": Optional, "Tuple": Tuple, "logger": Mock(), **(namespace or {})}
    exec(compile(module, str(path), "exec"), env)
    return env[cls.name], env


@pytest.fixture
def integration(manager):
    provider = SimpleNamespace(text_chat=AsyncMock(return_value=SimpleNamespace(completion_text="yes")))
    decision, decision_env = load_class(
        ROOT / "utils/decision_ai.py", "DecisionAI", namespace={
            "sample_guard": lambda _: None,
            "AIResponseFilter": SimpleNamespace(parse_decision_response=lambda text, **_: {"normalized_answer": text}),
            "format_ai_error": lambda e, label: label,
            "FOLLOWUP_DECISION_PROMPT": followup_module.FOLLOWUP_DECISION_PROMPT,
            "build_followup_decision_prompt": followup_module.build_followup_decision_prompt,
            "DEBUG_MODE": False,
        }
    )
    decision.resolve_judgment_persona = AsyncMock(return_value={"system_prompt": "人格：喜欢安静，尽量不说话"})
    density = SimpleNamespace(get_ai_hint_text=AsyncMock(return_value="最近5分钟已达到群回复上限，请保持沉默"))
    plugin_cls, main_env = load_class(ROOT / "main.py", methods={"_check_probability_before_processing", "_check_ai_decision", "_record_followup_after_sent"}, namespace={
        "DecisionAI": decision,
        "ProbabilityManager": SimpleNamespace(get_chat_key=lambda *parts: str(parts)),
        "ReplyDensityManager": density,
        "MessageCleaner": SimpleNamespace(extract_raw_message_from_event=lambda event, **_: event.text),
    })
    plugin = plugin_cls()
    for name, value in {
        "followup_manager": manager, "keyword_smart_mode": True,
        "proactive_enabled": False, "enable_memory_injection": False,
        "humanize_mode_enabled": False, "debug_mode": False,
        "enable_dynamic_reply_probability": False, "enable_conversation_fatigue": False,
        "enable_attention_mechanism": True, "enable_reply_density_limit": True,
        "reply_density_ai_hint": True, "decision_ai_provider_id": "audit",
        "decision_ai_extra_prompt": "", "decision_ai_timeout": 3,
        "decision_ai_prompt_mode": "append", "include_sender_info": True,
        "enable_decision_ai_reasoning": False, "decision_ai_reasoning_log": False,
        "decision_ai_reasoning_log_mode": "processed", "judgment_reasoning_start_marker": "",
        "judgment_reasoning_end_marker": "", "decision_ai_include_persona": True,
        "decision_ai_persona_name": "", "config": {}, "_duplicate_blocked_messages": {},
        "context": SimpleNamespace(get_provider_by_id=lambda _: provider),
    }.items():
        setattr(plugin, name, value)
    plugin._get_processing_id = lambda event: event.message_id
    plugin._check_probability = AsyncMock(return_value=False)
    return plugin, provider, decision, density


def test_screenshot_followup_bypasses_random_and_density_but_still_semantically_judged(integration, manager):
    plugin, provider, _, density = integration
    seed(manager)
    event = Event()
    event._gcp_followup_context = manager.prepare(event, event.message_id)
    assert asyncio.run(plugin._check_probability_before_processing(event, "qq", False, "g1", False, False))
    assert asyncio.run(plugin._check_ai_decision(event, "Alice：我要听你唱歌\n机器人：跑调不许退货\nAlice：不退，你快唱", False, False, original_message_text=event.text))
    plugin._check_probability.assert_not_awaited()
    density.get_ai_hint_text.assert_not_awaited()
    request = provider.text_chat.call_args.kwargs
    assert "有限续聊" in request["system_prompt"]
    assert "人格：" not in request["system_prompt"]
    assert json.loads(request["prompt"])["current_message"] == event.text
    # 判定 yes 仍不算成功发送；下一条并发消息不能挤占预算。
    assert manager.prepare(Event(), "parallel")["reason"] == "pending"


def test_other_users_keep_original_random_filter(integration, manager):
    plugin, _, _, _ = integration
    seed(manager)
    event = Event(user="bob")
    event._gcp_followup_context = manager.prepare(event, "bob")
    assert not asyncio.run(plugin._check_probability_before_processing(event, "qq", False, "g1", False, False))
    plugin._check_probability.assert_awaited_once()


def test_ordinary_decision_still_receives_density_hint_and_persona(integration):
    plugin, provider, _, density = integration
    event = Event(user="bob")
    assert asyncio.run(plugin._check_ai_decision(event, "普通群话题", False, False, original_message_text=event.text))
    density.get_ai_hint_text.assert_awaited_once()
    request = provider.text_chat.call_args.kwargs
    assert "人格：" in request["system_prompt"]
    assert "群回复上限" in request["prompt"]


def test_semantic_no_main_path_closes_window(integration, manager):
    plugin, provider, _, _ = integration
    seed(manager)
    event = Event(text="我刚才是在跟 Bob 说话")
    event._gcp_followup_context = manager.prepare(event, event.message_id)
    provider.text_chat.return_value = SimpleNamespace(completion_text="no")
    assert not asyncio.run(plugin._check_ai_decision(event, "Alice 转向 Bob", False, False, original_message_text=event.text))
    assert manager.prepare(Event(), "later") == {}


def test_model_timeout_does_not_consume_or_close_main_window(integration, manager):
    plugin, provider, _, _ = integration
    seed(manager)
    event = Event()
    event._gcp_followup_context = manager.prepare(event, event.message_id)
    provider.text_chat.side_effect = asyncio.TimeoutError
    assert not asyncio.run(plugin._check_ai_decision(event, "继续", False, False, original_message_text=event.text))
    assert event._decision_ai_error
    assert manager.prepare(Event(), "retry")["turn"] == 1


def test_sent_callback_counts_segmented_reply_once(integration, manager):
    plugin, _, _, _ = integration
    seed(manager)
    event = Event()
    event._gcp_followup_context = manager.prepare(event, event.message_id)
    plugin._record_followup_after_sent(event, "第一段")
    plugin._record_followup_after_sent(event, "第二段")
    assert manager.prepare(Event(), "next")["turn"] == 2


@pytest.mark.parametrize("failure", ["error", "duplicate", "empty"])
def test_error_duplicate_or_empty_reply_never_opens_window(integration, manager, failure):
    plugin, _, _, _ = integration
    event = Event()
    if failure == "error":
        plugin._ai_error_message_ids = {event.message_id}
    if failure == "duplicate":
        plugin._duplicate_blocked_messages[event.message_id] = True
    plugin._record_followup_after_sent(event, "" if failure == "empty" else "错误或重复文本")
    assert manager.prepare(Event(), "later") == {}


def test_disabled_manager_does_not_change_any_route():
    manager = Manager(False)
    seed(manager)
    assert manager.prepare(Event(), "message") == {}


def test_schema_is_valid_and_window_is_opt_in():
    schema = json.loads((ROOT / "_conf_schema.json").read_text(encoding="utf-8-sig"))
    assert not schema["enable_followup_window"]["default"]
    assert schema["followup_window_seconds"]["default"] == 120
    assert schema["followup_max_turns"]["default"] == 3
