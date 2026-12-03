#!/usr/bin/env python3
"""Update cloud AstrBot and NapCat installations from official sources."""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path("/home/ubuntu/.local/share/agent-updater")
STATE = Path("/home/ubuntu/.local/state/agent-updater")
ASTRBOT_DIR = Path("/home/ubuntu/astrbot")
ASTRBOT_COMPOSE = ASTRBOT_DIR / "compose.yml"
NAPCAT_ROOT = Path("/home/ubuntu/Napcat/opt/QQ/resources/app")
NAPCAT_TARGET = NAPCAT_ROOT / "app_launcher/napcat"
NAPCAT_SERVICE = "napcat.service"
NAPCAT_MARKER = STATE / "napcat-release"
REPOSITORY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_.-]+$")
RELEASE_TAG = re.compile(
    r"^v?(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)"
    r"(?:-(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)"
    r"(?:\.(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*))*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)


def fail(message: str) -> "NoReturn":
    print(message, file=sys.stderr)
    raise SystemExit(1)


def run(command: list[str], *, timeout: int = 120, check: bool = True) -> subprocess.CompletedProcess[str]:
    try:
        result = subprocess.run(
            command, text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            timeout=timeout, check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"timeout: {' '.join(command)}") from exc
    if check and result.returncode != 0:
        raise RuntimeError(
            f"command failed ({result.returncode}): {' '.join(command)}\n{result.stdout[-3000:].strip()}"
        )
    return result


def semver(value: str) -> str:
    if not RELEASE_TAG.fullmatch(value):
        raise RuntimeError(f"invalid release tag: {value!r}")
    return value[1:] if value.startswith("v") else value


def validate_repository(repository: str) -> None:
    if not isinstance(repository, str) or not REPOSITORY.fullmatch(repository) or repository.split("/", 1)[1] in (".", ".."):
        raise RuntimeError("Invalid GitHub repository")


def official_json(url: str) -> dict:
    request = urllib.request.Request(
        url, headers={"Accept": "application/vnd.github+json", "User-Agent": "hawkie-agent-updater"}
    )
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler())
        with opener.open(request, timeout=30) as response:
            return json.load(response)
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        raise RuntimeError(f"official GitHub request failed: {url}") from exc


def is_github_rate_limit(error: BaseException | None) -> bool:
    if not isinstance(error, urllib.error.HTTPError) or error.code not in (403, 429):
        return False
    headers = error.headers
    if headers and (headers.get("X-RateLimit-Remaining", "").strip() == "0" or
                    (error.code == 429 and headers.get("Retry-After"))):
        return True
    try:
        body = json.loads(error.read(65536))
        message = body.get("message") if isinstance(body, dict) else None
        return isinstance(message, str) and bool(re.search(
            r"\brate limit (?:exceeded|reached)\b|\bexceeded (?:a )?(?:secondary )?rate limit\b|"
            r"\bsecondary rate limit\b.*\b(?:exceeded|reached)\b|\btoo many requests\b", message, re.I
        ))
    except (OSError, ValueError, TypeError):
        return False


class NoReleaseRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


def official_release_redirect(repository: str) -> str:
    validate_repository(repository)
    url = f"https://github.com/{repository}/releases/latest"
    request = urllib.request.Request(url, headers={"User-Agent": "hawkie-agent-updater"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), NoReleaseRedirect())
    try:
        with opener.open(request, timeout=30):
            raise RuntimeError("GitHub latest release did not return a redirect")
    except urllib.error.HTTPError as error:
        try:
            if error.code not in (301, 302, 303, 307, 308):
                raise RuntimeError("GitHub latest release redirect request failed") from error
            location = error.headers.get("Location") if error.headers else None
        finally:
            error.close()
    except (urllib.error.URLError, TimeoutError) as error:
        raise RuntimeError("GitHub latest release redirect request failed") from error
    if not isinstance(location, str) or re.search(r"[\x00-\x20\x7f]", location):
        raise RuntimeError("GitHub latest release redirect location is invalid")
    try:
        target = urllib.parse.urlsplit(location)
    except ValueError as error:
        raise RuntimeError("GitHub latest release redirect location is invalid") from error
    if target.scheme or target.netloc:
        if target.scheme != "https" or target.netloc.lower() != "github.com":
            raise RuntimeError("GitHub latest release redirect is not on github.com")
    elif not location.startswith("/") or location.startswith("//"):
        raise RuntimeError("GitHub latest release redirect location is invalid")
    prefix = f"/{repository}/releases/tag/"
    if target.query or target.fragment or not target.path.startswith(prefix):
        raise RuntimeError("GitHub latest release redirect repository or tag is invalid")
    tag = target.path[len(prefix):]
    if not RELEASE_TAG.fullmatch(tag):
        raise RuntimeError("GitHub latest release redirect repository or tag is invalid")
    return semver(tag)


def latest_release(repository: str) -> str:
    validate_repository(repository)
    try:
        payload = official_json(f"https://api.github.com/repos/{repository}/releases/latest")
    except RuntimeError as error:
        if is_github_rate_limit(error.__cause__):
            return official_release_redirect(repository)
        raise
    if not isinstance(payload, dict):
        raise RuntimeError("GitHub release response is not an object")
    tag = payload.get("tag_name")
    if not isinstance(tag, str):
        raise RuntimeError(f"GitHub release has no tag: {repository}")
    return semver(tag)


def timestamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")


def write_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(path.name + f".{os.getpid()}.tmp")
    temp.write_text(content, encoding="utf-8")
    os.replace(temp, path)


def astrbot_current() -> str:
    result = run(["/usr/bin/docker", "inspect", "--format", "{{.Config.Image}}", "astrbot"], check=False)
    match = re.search(r":v?(\d+\.\d+\.\d+)(?:[-+][0-9A-Za-z.-]+)?$", result.stdout.strip())
    return match.group(1) if result.returncode == 0 and match else "0.0.0"


def astrbot_health() -> None:
    status = run(["/usr/bin/docker", "inspect", "--format", "{{.State.Status}}", "astrbot"], check=False)
    if status.returncode != 0 or status.stdout.strip() != "running":
        raise RuntimeError("AstrBot container is not running after update")
    request = urllib.request.Request("http://127.0.0.1:6185/", method="GET")
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            if response.status >= 500:
                raise RuntimeError(f"AstrBot HTTP health returned {response.status}")
    except urllib.error.HTTPError as exc:
        if exc.code >= 500:
            raise RuntimeError(f"AstrBot HTTP health returned {exc.code}") from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        raise RuntimeError("AstrBot HTTP health check failed") from exc


def astrbot_update() -> None:
    target = latest_release("AstrBotDevs/AstrBot")
    current = astrbot_current()
    if current == target:
        astrbot_health()
        print(f"AstrBot v{current} unchanged")
        return
    if not ASTRBOT_COMPOSE.is_file():
        raise RuntimeError(f"AstrBot compose file missing: {ASTRBOT_COMPOSE}")
    original = ASTRBOT_COMPOSE.read_text(encoding="utf-8")
    pattern = re.compile(r"(?m)^(\s*(?:image:\s*|\"image\"\s*:\s*\")soulter/astrbot:)v?\d+\.\d+\.\d+(\"?\s*,?\s*)$")
    updated, count = pattern.subn(rf"\g<1>v{target}\g<2>", original, count=1)
    if count != 1:
        raise RuntimeError("AstrBot compose image is not a pinned official soulter/astrbot tag")
    backup = ASTRBOT_COMPOSE.with_name(f"compose.yml.agent-updater-{timestamp()}.bak")
    shutil.copy2(ASTRBOT_COMPOSE, backup)
    write_atomic(ASTRBOT_COMPOSE, updated)
    compose = ["/usr/bin/docker", "compose", "-f", str(ASTRBOT_COMPOSE)]
    try:
        run(compose + ["pull", "astrbot"], timeout=900)
        run(compose + ["up", "-d", "--no-deps", "astrbot"], timeout=180)
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            try:
                astrbot_health()
                break
            except RuntimeError:
                time.sleep(3)
        else:
            raise RuntimeError("AstrBot health check did not recover within 90 seconds")
    except Exception:
        write_atomic(ASTRBOT_COMPOSE, original)
        run(compose + ["up", "-d", "--no-deps", "astrbot"], timeout=180, check=False)
        raise
    print(f"AstrBot v{target} updated from v{current}")


def napcat_current() -> str:
    try:
        return semver(NAPCAT_MARKER.read_text(encoding="utf-8").strip())
    except (OSError, RuntimeError):
        return "unknown"


def download_shell(tag: str, destination: Path) -> None:
    url = f"https://github.com/NapNeko/NapCatQQ/releases/download/v{tag}/NapCat.Shell.zip"
    request = urllib.request.Request(url, headers={"User-Agent": "hawkie-agent-updater"})
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler())
        with opener.open(request, timeout=180) as response, destination.open("wb") as output:
            shutil.copyfileobj(response, output)
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        raise RuntimeError("NapCat official GitHub Shell package download failed") from exc
    try:
        with zipfile.ZipFile(destination) as archive:
            required = {"napcat.mjs", "loadNapCat.js", "package.json"}
            if not required.issubset(set(archive.namelist())):
                raise RuntimeError("NapCat Shell package is missing required files")
            if archive.testzip() is not None:
                raise RuntimeError("NapCat Shell package integrity check failed")
    except zipfile.BadZipFile as exc:
        raise RuntimeError("NapCat Shell package is not a valid zip") from exc


def verify_shell_archive(archive: Path) -> None:
    try:
        with zipfile.ZipFile(archive) as package:
            required = {"napcat.mjs", "loadNapCat.js", "package.json"}
            if not required.issubset(set(package.namelist())):
                raise RuntimeError("NapCat Shell package is missing required files")
            if package.testzip() is not None:
                raise RuntimeError("NapCat Shell package integrity check failed")
    except zipfile.BadZipFile as exc:
        raise RuntimeError("NapCat Shell package is not a valid zip") from exc


def napcat_health() -> None:
    result = run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "is-active", "--quiet", NAPCAT_SERVICE], check=False)
    if result.returncode != 0:
        raise RuntimeError("NapCat service is not active after update")


def napcat_update() -> None:
    target = latest_release("NapNeko/NapCatQQ")
    current = napcat_current()
    if current == target:
        napcat_health()
        print(f"NapCat v{current} unchanged")
        return
    if not NAPCAT_TARGET.is_dir():
        raise RuntimeError(f"NapCat target directory missing: {NAPCAT_TARGET}")
    cache = STATE / "cache"
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / f"NapCat.Shell-v{target}.zip"
    if not archive.is_file():
        download_shell(target, archive)
    else:
        try:
            verify_shell_archive(archive)
        except RuntimeError:
            archive.unlink()
            download_shell(target, archive)
    backup = STATE / "backups" / f"napcat-{timestamp()}"
    backup.mkdir(parents=True, exist_ok=False)
    backup_target = backup / "napcat"
    shutil.copytree(NAPCAT_TARGET, backup_target, symlinks=True)
    root_loader = NAPCAT_ROOT / "loadNapCat.js"
    if root_loader.exists():
        shutil.copy2(root_loader, backup / "loadNapCat.js")
    with tempfile.TemporaryDirectory(prefix="napcat-update-", dir=str(cache)) as temp_dir:
        extract_dir = Path(temp_dir) / "shell"
        extract_dir.mkdir()
        with zipfile.ZipFile(archive) as package:
            package.extractall(extract_dir)
        run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "stop", NAPCAT_SERVICE], timeout=60)
        try:
            run([
                "/usr/bin/rsync", "-a", "--delete",
                "--exclude=config", "--exclude=plugins", "--exclude=cache", "--exclude=logs",
                str(extract_dir) + "/", str(NAPCAT_TARGET) + "/",
            ], timeout=180)
            run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "start", NAPCAT_SERVICE], timeout=60)
            deadline = time.monotonic() + 90
            while time.monotonic() < deadline:
                try:
                    napcat_health()
                    break
                except RuntimeError:
                    time.sleep(3)
            else:
                raise RuntimeError("NapCat health check did not recover within 90 seconds")
        except Exception:
            run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "stop", NAPCAT_SERVICE], timeout=60, check=False)
            run([
                "/usr/bin/rsync", "-a", "--delete",
                "--exclude=config", "--exclude=plugins", "--exclude=cache", "--exclude=logs",
                str(backup_target) + "/", str(NAPCAT_TARGET) + "/",
            ], timeout=180, check=False)
            run(["/usr/bin/sudo", "-n", "/usr/bin/systemctl", "start", NAPCAT_SERVICE], timeout=60, check=False)
            raise
    write_atomic(NAPCAT_MARKER, f"v{target}\n")
    print(f"NapCat v{target} updated from v{current}")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("component", choices=("astrbot", "napcat"))
    parser.add_argument("action", choices=("version", "update"))
    args = parser.parse_args()
    if args.component == "astrbot":
        if args.action == "version":
            print(astrbot_current())
        else:
            astrbot_update()
    elif args.action == "version":
        print(napcat_current())
    else:
        napcat_update()


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        fail(str(exc))
