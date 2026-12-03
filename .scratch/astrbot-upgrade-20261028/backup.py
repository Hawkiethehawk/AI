import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import tarfile

os.umask(0o077)
root = Path('/home/ubuntu/astrbot')
data = root / 'data'
stamp = datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
backup = root / 'backups' / ('learning-plugins-' + stamp)
backup.mkdir(mode=0o700)
inputs = ['config', 'cmd_config.json', 'plugins/astrbot_plugin_self_learning',
          'plugin_data/astrbot_plugin_self_learning', 'plugins.json']
archive = backup / 'files.tar.gz'
with tarfile.open(archive, 'w:gz') as tar:
    for relative in inputs:
        source = data / relative
        if source.exists():
            tar.add(source, arcname=relative)
    tar.add(root / 'compose.yml', arcname='compose.yml')
with tarfile.open(archive, 'r:gz') as tar:
    members = tar.getmembers()
    assert members
    for member in members:
        if member.isfile():
            f = tar.extractfile(member)
            while f.read(1024 * 1024):
                pass
snapshot_info = {}
for rel in ('data_v4.db', 'plugin_data/astrbot_plugin_self_learning/messages.db'):
    source = data / rel
    dest = backup / 'sqlite' / rel
    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    con = sqlite3.connect('file:' + str(source) + '?mode=ro', uri=True)
    out = sqlite3.connect(dest)
    con.backup(out)
    check = out.execute('PRAGMA integrity_check').fetchone()[0]
    assert check == 'ok', (rel, check)
    info = {'integrity': check, 'bytes': dest.stat().st_size}
    if rel.endswith('messages.db'):
        info['counts'] = {t: out.execute('SELECT COUNT(*) FROM "' + t + '"').fetchone()[0]
                          for t in ('raw_messages', 'filtered_messages', 'expression_patterns')}
    out.close()
    con.close()
    snapshot_info[rel] = info
    dest.chmod(0o600)
manifest = {'created_at': datetime.datetime.now().isoformat(),
            'backup_path': str(backup), 'archive_members': len(members),
            'archive_bytes': archive.stat().st_size,
            'archive_sha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
            'sqlite': snapshot_info}
(backup / 'manifest.json').write_text(json.dumps(manifest, indent=2), encoding='utf-8')
print(json.dumps(manifest))
