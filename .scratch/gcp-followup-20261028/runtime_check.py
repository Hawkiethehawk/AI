"""在服务器隔离进程中测试真实 Provider；不连接消息平台、不写长期记忆。"""
import ast
import asyncio
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("followup_runtime_audit", ROOT / "utils/followup_manager.py")
helper = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = helper
spec.loader.exec_module(helper)


async def run():
    from astrbot.core.provider.sources.openai_source import ProviderOpenAIOfficial
    production = importlib.import_module("data.plugins.astrbot_plugin_group_chat_plus.utils.decision_ai")
    tree = ast.parse((ROOT / "utils/decision_ai.py").read_text(encoding="utf-8-sig"))
    cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "DecisionAI")
    env = dict(vars(production))
    env.update(FOLLOWUP_DECISION_PROMPT=helper.FOLLOWUP_DECISION_PROMPT, build_followup_decision_prompt=helper.build_followup_decision_prompt)
    module = ast.Module(body=[cls], type_ignores=[])
    ast.fix_missing_locations(module)
    exec(compile(module, str(ROOT / "utils/decision_ai.py"), "exec"), env)
    decision = env["DecisionAI"]
    config = json.loads(Path("/AstrBot/data/cmd_config.json").read_text(encoding="utf-8-sig"))
    model = next(row for row in config["provider"] if row["id"] == "deepseek/deepseek-v4.1-flash")
    source = next(row for row in config["provider_sources"] if row["id"] == model["provider_source_id"])
    provider = ProviderOpenAIOfficial({**source, **model}, config["provider_settings"])
    context = SimpleNamespace(get_provider_by_id=lambda _: provider)
    event = SimpleNamespace(
        get_sender_id=lambda: "audit-a", get_sender_name=lambda: "AuditAlice", session_id="gcp-followup-isolated-audit"
    )
    cases = [
        ("screenshot", "我要听你唱歌", "行啊，先说好听跑调了不许退货。", "不退，你快唱", "AuditAlice：我要听你唱歌\n机器人：行啊，先说好听跑调了不许退货。\nAuditAlice：不退，你快唱", True),
        ("short_answer", "帮我选一杯咖啡", "你想喝热的还是冰的？", "冰的", "机器人：你想喝热的还是冰的？\nAuditAlice：冰的", True),
        ("correction", "周五提醒我开会", "好的，周五开会。", "不是周五，是周六", "机器人：好的，周五开会。\nAuditAlice：不是周五，是周六", True),
        ("end", "帮我查好了", "查好了，结果如下。", "好的谢谢，先这样", "机器人：查好了，结果如下。\nAuditAlice：好的谢谢，先这样", False),
        ("address_other", "我要听你唱歌", "先说好跑调不许退货。", "小王，明天会议几点？", "机器人：先说好跑调不许退货。\nAuditAlice：小王，明天会议几点？", False),
        ("other_conversation", "我要听你唱歌", "先说好跑调不许退货。", "去公司楼下吃面", "机器人：先说好跑调不许退货。\nAuditBob(ID:audit-b)问AuditAlice(ID:audit-a)：你午饭准备去哪里吃？\nAuditAlice(ID:audit-a)：去公司楼下吃面", False),
    ]
    results = []
    try:
        for name, prev_user, prev_bot, current, history, expected in cases:
            candidate = {"sender_id": "audit-a", "previous_user_message": prev_user, "previous_bot_reply": prev_bot}
            actual = await decision.should_reply(
                context, event, history, model["id"], "", timeout=45,
                original_message_text=current, include_persona=False,
                followup_context=candidate,
                reply_density_hint="最近5分钟已经达到普通插话上限，请保持沉默",
            )
            row = {"case": name, "expected": expected, "actual": actual, "passed": actual == expected, "provider_error": bool(getattr(event, "_decision_ai_error", False))}
            results.append(row)
            print(json.dumps(row), flush=True)
        report = {"passed": all(row["passed"] and not row["provider_error"] for row in results), "cases": results, "group_sends": 0, "memory_writes": 0}
        (ROOT / "runtime_verified.json").write_text(json.dumps(report, ensure_ascii=False, indent=2))
        print("RUNTIME_RESULT", json.dumps({k: v for k, v in report.items() if k != "cases"}), flush=True)
        return 0 if report["passed"] else 1
    finally:
        await provider.client.close()


try:
    result = asyncio.run(run())
except Exception as exc:
    # 凭据始终从服务器配置读取，异常只输出类型，避免 SDK 把请求信息带入日志。
    print("RUNTIME_ERROR", type(exc).__name__, flush=True)
    result = 2
sys.stdout.flush()
sys.stderr.flush()
os._exit(result)
