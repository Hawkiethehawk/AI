import hashlib
import io
import json
import os
from pathlib import Path
import tarfile
import urllib.request

os.umask(0o077)
stage = Path('/home/ubuntu/astrbot/.staging/learning-20261028')
stage.mkdir(parents=True, exist_ok=True, mode=0o700)
targets = {
    'astrbot_plugin_self_learning': ('NickCharlie', 'cef208d24d0d5cbf25356320508406f98ae6997d'),
    'astrbot_plugin_livingmemory': ('lxfight-s-Astrbot-Plugins', 'da8c25f8d53c4f94659362fc0cc93162d1bddb11'),
    'astrbot_plugin_group_chat_plus': ('Him666233', 'aa97e0e35a18733e73db753238dd2a3021446e42'),
}
for name, (owner, sha) in targets.items():
    dest = stage / name
    if dest.exists():
        assert (dest / 'metadata.yaml').exists(), name
        print('staged_already', name, flush=True)
        continue
    url = f'https://codeload.github.com/{owner}/{name}/tar.gz/{sha}'
    request = urllib.request.Request(url, headers={'User-Agent': 'AstrBot maintenance'})
    blob = urllib.request.urlopen(request, timeout=60).read()
    unpack = stage / (name + '-unpack')
    unpack.mkdir(mode=0o700)
    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as tar:
        for member in tar.getmembers():
            resolved = (unpack / member.name).resolve()
            assert resolved.is_relative_to(unpack.resolve()), member.name
            assert not member.issym() and not member.islnk(), member.name
        tar.extractall(unpack, filter='data')
    children = list(unpack.iterdir())
    assert len(children) == 1 and children[0].is_dir()
    children[0].rename(dest)
    unpack.rmdir()
    print('staged', name, sha, hashlib.sha256(blob).hexdigest(), flush=True)
print('staging_complete', str(stage), flush=True)
