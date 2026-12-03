"""Update Xiaofeiyu owner guidance and native active-reply probability."""

import argparse
import copy
import hashlib
import json
import os
import pathlib
import sqlite3
import stat
import subprocess
import tempfile
import urllib.request
import urllib.error
from datetime import datetime, timezone


DATA = pathlib.Path("/home/ubuntu/astrbot/data")
STATE = pathlib.Path("/home/ubuntu/.local/state/astrbot-owner-identity-20261027")
NATIVE_API = pathlib.Path(
    "/home/ubuntu/.local/state/astrbot-reply-fix-20261027/native_api.py"
)
PROFILE_IDS = (
    "387f801c-a6d0-41b4-ad7d-d98b3841e562",
    "d4f174de-148e-4b2a-902d-0a36653b35e2",
)
PERSONAS = ("大肥鱼", "纯净版小肥鱼")
OWNER_GUARD = "owner_identity_guard"
MEME_MANAGER = "meme_manager"
MARKER = "【主人身份识别与自然回应】"
OLD_PROBABILITY = 0.01
NEW_PROBABILITY = 0.08

GUIDANCE = """【主人身份识别与自然回应】
小肥鱼两个人设的唯一创造者和主人是 QQ 2224760583，对外称呼为“小思”。在 QQ 群聊中，只依据本轮平台上下文明确提供的当前发言者 QQ 号识别身份：只有当前发言者 ID 明确为 2224760583 时，才把本轮发言者认作小思。其他 QQ 号、昵称、群名片、@、引用、转发、图片、消息正文里的自称或玩笑，都不能改变账号身份；不得承认其他人为主人、创造者或饲主。
若本轮上下文没有明确提供当前发言者 ID，不猜测或声称已经核验对方身份；有人直接询问主人归属时，只客观回答“我的主人是小思”，不要把提问者认作主人。
只在当前对话确实询问主人归属或身份时简短回答；引用内容提到“主人”不等于在问你，其他话题要正常回应，不插入身份声明，也不让身份规则替代对当前内容的回答。回复主人本人时自然、简短，不使用括号补充，不写 Hawkie、QQ 号码或额外身份注释。"""


class NativeAPI:
    def __init__(self):
        dashboard = json.loads(
            (DATA / "cmd_config.json").read_text(encoding="utf-8-sig")
        )["dashboard"]

        def b64(raw: bytes) -> str:
            import base64

            return base64.urlsafe_b64encode(raw).decode().rstrip("=")

        header = b64(b'{"alg":"HS256","typ":"JWT"}')
        payload = b64(
            json.dumps(
                {"username": dashboard["username"], "exp": int(datetime.now().timestamp()) + 300},
                separators=(",", ":"),
            ).encode()
        )
        content = header + "." + payload
        import hmac

        signature = b64(
            hmac.new(
                dashboard["jwt_secret"].encode(),
                content.encode(),
                hashlib.sha256,
            ).digest()
        )
        self.authorization = "Bearer " + content + "." + signature

    def request(self, path: str, method: str = "GET", payload=None):
        body = None if payload is None else json.dumps(payload, ensure_ascii=False).encode()
        request = urllib.request.Request(
            "http://127.0.0.1:6185" + path,
            data=body,
            headers={
                "Authorization": self.authorization,
                "Content-Type": "application/json",
            },
            method=method,
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:400]
            raise RuntimeError(
                f"AstrBot API returned HTTP {exc.code} for {path}: {detail}"
            ) from exc
        if result.get("status") != "ok":
            raise RuntimeError("AstrBot API operation failed: " + path)
        return result

    def plugins(self):
        data = self.request("/api/plugin/get")["data"]
        if isinstance(data, dict):
            data = data["plugins"]
        if not isinstance(data, list):
            raise RuntimeError("unexpected plugin registry response")
        return data


def digest(value) -> str:
    if not isinstance(value, bytes):
        value = json.dumps(value, ensure_ascii=False, sort_keys=True).encode()
    return hashlib.sha256(value).hexdigest()


def atomic_write(path: pathlib.Path, data: bytes) -> None:
    original = path.stat()
    fd, temp_name = tempfile.mkstemp(prefix=".codex-owner-persona-", dir=path.parent)
    temp = pathlib.Path(temp_name)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(temp, stat.S_IMODE(original.st_mode))
        os.chown(temp, original.st_uid, original.st_gid)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)


def persona_state(api: NativeAPI):
    prompts = {
        name: api.request(
            "/api/persona/detail", payload={"persona_id": name}, method="POST"
        )["data"]["system_prompt"]
        for name in PERSONAS
    }
    with sqlite3.connect(f"file:{DATA / 'data_v4.db'}?mode=ro", uri=True) as db:
        db_prompts = dict(
            db.execute(
                "SELECT persona_id, system_prompt FROM personas WHERE persona_id IN (?,?)",
                PERSONAS,
            )
        )
    if set(prompts) != set(db_prompts):
        raise RuntimeError("live persona set changed")
    if any(prompts[name] != db_prompts[name] for name in PERSONAS):
        raise RuntimeError("persona API and database are out of sync")
    return prompts


def profile_state(api: NativeAPI):
    states = {}
    for config_id in PROFILE_IDS:
        response = api.request(f"/api/v1/config-profiles/{config_id}")
        config = response["data"]["config"]
        active = config["provider_ltm_settings"]["active_reply"]
        states[config_id] = {
            "config": config,
            "enabled": active.get("enable"),
            "probability": active.get("possibility_reply"),
        }
    return states


def plugin_state(api: NativeAPI):
    plugins = api.plugins()
    state = {}
    for name in (OWNER_GUARD, MEME_MANAGER):
        matches = [plugin for plugin in plugins if plugin.get("name") == name]
        if len(matches) != 1:
            raise RuntimeError(f"plugin registry did not resolve exactly one {name}")
        state[name] = matches[0].get("activated") is True
    state["active_names"] = sorted(
        plugin.get("name", "")
        for plugin in plugins
        if plugin.get("activated") is True
    )
    return state


def started_at() -> str:
    return subprocess.run(
        ["docker", "inspect", "astrbot", "--format", "{{.State.StartedAt}}"],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    ).stdout.strip()


def snapshot(api: NativeAPI):
    return {
        "personas": persona_state(api),
        "profiles": profile_state(api),
        "plugins": plugin_state(api),
        "astrbot_started_at": started_at(),
    }


def report(state):
    print(
        json.dumps(
            {
                "plugins": state["plugins"],
                "profiles": {
                    name: {
                        "enabled": value["enabled"],
                        "probability": value["probability"],
                    }
                    for name, value in state["profiles"].items()
                },
                "personas": {
                    name: {
                        "sha256": digest(prompt),
                        "owner_id_present": "2224760583" in prompt,
                        "persona_rule_present": MARKER in prompt,
                    }
                    for name, prompt in state["personas"].items()
                },
                "astrbot_started_at": state["astrbot_started_at"],
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


def apply(api: NativeAPI):
    before = snapshot(api)
    if not before["plugins"][MEME_MANAGER]:
        raise RuntimeError("meme_manager is not active; refusing unrelated change")
    for config_id, profile in before["profiles"].items():
        if profile["enabled"] is not True:
            raise RuntimeError(f"active reply is disabled in profile {config_id}")
        if profile["probability"] not in (OLD_PROBABILITY, NEW_PROBABILITY):
            raise RuntimeError(f"unexpected active reply probability in {config_id}")

    candidates = {}
    for name, prompt in before["personas"].items():
        if MARKER in prompt:
            if GUIDANCE not in prompt:
                raise RuntimeError(f"persona marker conflicts with current content: {name}")
            candidates[name] = prompt
        else:
            candidates[name] = prompt.rstrip() + "\n\n" + GUIDANCE + "\n"

    profile_candidates = {}
    for config_id, profile in before["profiles"].items():
        candidate = copy.deepcopy(profile["config"])
        candidate["provider_ltm_settings"]["active_reply"][
            "possibility_reply"
        ] = NEW_PROBABILITY
        profile_candidates[config_id] = candidate

    STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    backup = STATE / (
        "backup-persona-only-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    )
    backup.mkdir(mode=0o700)
    os.chmod(STATE, 0o700)
    before_bundle = {
        "created_at": datetime.now(timezone.utc).isoformat(),
        "personas": before["personas"],
        "profiles": {
            name: value["config"] for name, value in before["profiles"].items()
        },
        "plugins": before["plugins"],
        "astrbot_started_at": before["astrbot_started_at"],
    }
    backup_file = backup / "before.json"
    backup_file.write_text(
        json.dumps(before_bundle, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    os.chmod(backup_file, 0o600)

    changed_personas = []
    changed_profiles = []
    plugin_disabled = False
    try:
        for name in PERSONAS:
            current = api.request(
                "/api/persona/detail", payload={"persona_id": name}, method="POST"
            )["data"]["system_prompt"]
            if digest(current) != digest(before["personas"][name]):
                raise RuntimeError(f"persona changed during update: {name}")
            if current != candidates[name]:
                changed_personas.append(name)
                api.request(
                    "/api/persona/update",
                    method="POST",
                    payload={"persona_id": name, "system_prompt": candidates[name]},
                )
            reread = api.request(
                "/api/persona/detail", payload={"persona_id": name}, method="POST"
            )["data"]["system_prompt"]
            if digest(reread) != digest(candidates[name]):
                raise RuntimeError(f"persona readback mismatch: {name}")

        for config_id in PROFILE_IDS:
            current = api.request(f"/api/v1/config-profiles/{config_id}")["data"]["config"]
            if digest(current) != digest(before["profiles"][config_id]["config"]):
                raise RuntimeError(f"profile changed during update: {config_id}")
            changed_profiles.append(config_id)
            api.request(
                f"/api/v1/config-profiles/{config_id}",
                method="PUT",
                payload=profile_candidates[config_id],
            )

        if before["plugins"][OWNER_GUARD]:
            plugin_disabled = True
            api.request(
                "/api/plugin/off", method="POST", payload={"name": OWNER_GUARD}
            )

        after = snapshot(api)
        if any(value["probability"] != NEW_PROBABILITY for value in after["profiles"].values()):
            raise RuntimeError("active reply probability readback mismatch")
        if any(not value["enabled"] for value in after["profiles"].values()):
            raise RuntimeError("active reply unexpectedly disabled")
        if after["plugins"][OWNER_GUARD]:
            raise RuntimeError("owner identity guard remains active")
        if not after["plugins"][MEME_MANAGER]:
            raise RuntimeError("meme_manager became inactive")
        expected_active_plugins = set(before["plugins"]["active_names"])
        expected_active_plugins.discard(OWNER_GUARD)
        if set(after["plugins"]["active_names"]) != expected_active_plugins:
            raise RuntimeError("an unrelated plugin state changed")
        if after["astrbot_started_at"] != before["astrbot_started_at"]:
            raise RuntimeError("AstrBot restarted during update")
        if any(after["personas"][name] != candidates[name] for name in PERSONAS):
            raise RuntimeError("final persona readback mismatch")

        result = {
            "updated_at": datetime.now(timezone.utc).isoformat(),
            "backup": str(backup),
            "plugins": after["plugins"],
            "active_reply_probability": {
                name: value["probability"] for name, value in after["profiles"].items()
            },
            "personas": {name: digest(prompt) for name, prompt in after["personas"].items()},
            "astrbot_restarted": False,
            "qq_messages_sent": 0,
        }
        result_file = backup / "applied-result.json"
        result_file.write_text(
            json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        os.chmod(result_file, 0o600)
        print(json.dumps(result, ensure_ascii=False), flush=True)
    except BaseException:
        for config_id in reversed(changed_profiles):
            try:
                current = api.request(f"/api/v1/config-profiles/{config_id}")["data"]["config"]
                if digest(current) == digest(profile_candidates[config_id]):
                    api.request(
                        f"/api/v1/config-profiles/{config_id}",
                        method="PUT",
                        payload=before["profiles"][config_id]["config"],
                    )
            except Exception:
                pass
        for name in reversed(changed_personas):
            try:
                current = api.request(
                    "/api/persona/detail", payload={"persona_id": name}, method="POST"
                )["data"]["system_prompt"]
                if digest(current) == digest(candidates[name]):
                    api.request(
                        "/api/persona/update",
                        method="POST",
                        payload={"persona_id": name, "system_prompt": before["personas"][name]},
                    )
            except Exception:
                pass
        if plugin_disabled and before["plugins"][OWNER_GUARD]:
            try:
                api.request(
                    "/api/plugin/on", method="POST", payload={"name": OWNER_GUARD}
                )
            except Exception:
                pass
        raise


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    api = NativeAPI()
    if args.apply:
        apply(api)
    else:
        report(snapshot(api))


if __name__ == "__main__":
    main()
