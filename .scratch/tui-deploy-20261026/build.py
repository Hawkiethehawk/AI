import datetime
import hashlib
import json
import pathlib
import shutil
import tarfile

base = pathlib.Path(__file__).resolve().parent
repo = pathlib.Path(r"E:\LLM-Sandbox\Codex\artifacts\hawkie-homepage-mobile")
release = "tui-" + datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
bundle = base / release
bundle.mkdir()
static_names = ["index.html", "app.js", "core.js", "desktop-client.js", "workspace.css", "icon.png",
                "vendor/xterm.js", "vendor/xterm.css", "vendor/addon-fit.js", "vendor/addon-webgl.js"]
files = {}
for name in static_names:
    files["tui/" + name] = repo / "apps/server-hub-site/public/tui" / name
files["gateway.js"] = repo / "services/tui-gateway/gateway.js"
manifest = {"release": release, "baseline_gateway_sha256": "0fd59e8ae477aa985d6e6bd5a13b8c2185cf1bfe3800705b976dbf66146c04c9", "files": {}}
with tarfile.open(bundle / "payload.tar.gz", "w:gz") as archive:
    for name, path in files.items():
        manifest["files"][name] = hashlib.sha256(path.read_bytes()).hexdigest()
        archive.add(path, arcname=name, recursive=False)
(bundle / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
shutil.copyfile(base / "deploy.py", bundle / "deploy.py")
(base / "current-release.txt").write_text(release, encoding="utf-8")
print(json.dumps({"release": release, "bundle": str(bundle), "files": len(files), "bytes": (bundle / "payload.tar.gz").stat().st_size}))
