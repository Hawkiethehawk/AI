import importlib.util
import asyncio
import logging
import sys
import types
from collections import deque
from pathlib import Path

import pytest


@pytest.fixture
def platform_ltm_helper(monkeypatch):
    package_name = "gcp_platform_ltm_compat_test"
    api = types.ModuleType("astrbot.api")
    api.logger = logging.getLogger(package_name)
    event_module = types.ModuleType("astrbot.api.event")
    event_module.AstrMessageEvent = object
    components = types.ModuleType("astrbot.api.message_components")
    for name in ("Plain", "At", "AtAll", "Image", "Face", "Reply"):
        setattr(components, name, type(name, (), {}))
    core_components = types.ModuleType("astrbot.core.message.components")
    for name in ("Video", "Record", "File"):
        setattr(core_components, name, type(name, (), {}))

    package = types.ModuleType(package_name)
    package.__path__ = [str(Path(__file__).parents[1])]
    utils = types.ModuleType(f"{package_name}.utils")
    utils.__path__ = [str(Path(__file__).parents[1] / "utils")]
    for name, module in {
        "astrbot": types.ModuleType("astrbot"),
        "astrbot.api": api,
        "astrbot.api.event": event_module,
        "astrbot.api.message_components": components,
        "astrbot.core": types.ModuleType("astrbot.core"),
        "astrbot.core.message": types.ModuleType("astrbot.core.message"),
        "astrbot.core.message.components": core_components,
        package_name: package,
        f"{package_name}.utils": utils,
    }.items():
        monkeypatch.setitem(sys.modules, name, module)

    for name in ("astrbot", "astrbot.api", "astrbot.core", "astrbot.core.message"):
        sys.modules[name].__path__ = []

    module_name = f"{package_name}.utils.platform_ltm_helper"
    path = Path(__file__).parents[1] / "utils" / "platform_ltm_helper.py"
    spec = importlib.util.spec_from_file_location(module_name, path)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, module_name, module)
    spec.loader.exec_module(module)
    return module.PlatformLTMHelper


def test_reads_current_group_context_records_and_image_caption(platform_ltm_helper):
    helper = platform_ltm_helper
    record = "[Alice/12:00:00]: [Image: a red bicycle]"
    group_context = types.SimpleNamespace(
        raw_records={"group:1": deque([record])},
        cfg=lambda event: {"image_caption": True},
    )
    context = types.SimpleNamespace(
        get_all_stars=lambda: [
            types.SimpleNamespace(
                name="astrbot",
                star_cls=types.SimpleNamespace(group_chat_context=group_context),
            )
        ]
    )
    event = types.SimpleNamespace(unified_msg_origin="group:1")

    resolved = helper._get_platform_ltm(context)
    assert resolved is group_context
    assert helper._get_session_chats(resolved)["group:1"] == deque([record])
    assert helper._try_extract_caption(
        resolved, "group:1", "Alice", "[图片]", "12:00:00"
    ) == (True, "[图片内容: a red bicycle]")


def test_exact_record_id_avoids_reusing_another_image(platform_ltm_helper):
    helper = platform_ltm_helper
    records = deque([
        "[Alice/12:00:00]: [Image: red bicycle]",
        "[Alice/12:00:00]: [Image: blue car]",
    ])
    group_context = types.SimpleNamespace(
        raw_records={"group:1": records},
        _record_ids={"group:1": deque(["image-a", "image-b"])},
        cfg=lambda event: {"image_caption": True},
    )
    context = types.SimpleNamespace(get_all_stars=lambda: [types.SimpleNamespace(
        name="astrbot", star_cls=types.SimpleNamespace(group_chat_context=group_context)
    )])
    event = types.SimpleNamespace(
        unified_msg_origin="group:1",
        get_extra=lambda key, default=None: "image-a",
    )
    assert asyncio.run(helper.extract_image_caption_from_platform(
        context, event, "[图片]"
    )) == (True, "[图片内容: red bicycle]")
    event.get_extra = lambda key, default=None: default
    assert asyncio.run(helper.extract_image_caption_from_platform(
        context, event, "[图片]"
    )) == (False, None)
