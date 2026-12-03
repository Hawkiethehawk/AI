import json
from pathlib import Path


CONFIG_DIR = Path("/AstrBot/data/config")
PLATFORM = {
    "id": "napcat",
    "type": "aiocqhttp",
    "enable": True,
    "ws_reverse_host": "0.0.0.0",
    "ws_reverse_port": 6199,
    "ws_reverse_token": "",
}


for path in sorted(CONFIG_DIR.glob("abconf_*.json")):
    data = json.loads(path.read_text(encoding="utf-8-sig"))
    platforms = data.setdefault("platform", [])
    existing = next(
        (item for item in platforms if item.get("id") == PLATFORM["id"]),
        None,
    )
    if existing is None:
        platforms.append(dict(PLATFORM))
    else:
        existing.update(PLATFORM)
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=4) + "\n",
        encoding="utf-8-sig",
    )
    print(path.name)
