"""Publish a verified snapshot only while the bot is stopped and unchanged."""
import datetime
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path('/home/ubuntu/astrbot')
JOB = ROOT / 'data/maintenance/meme-completion-20261028'
LIVE = ROOT / 'data/plugin_data/meme_manager'
PACK = 'blue-fat-fish-meme-pack'
META = LIVE / 'packs' / PACK / 'semantic_metadata.json'
INDEX = LIVE / 'semantic_indexes' / PACK
MANIFEST = INDEX / 'index_manifest.json'
STAGE = JOB / 'work'


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def unchanged(ready):
    return sha(META) == ready['source_metadata_sha256'] and sha(MANIFEST) == ready['source_manifest_sha256']


def install(source, destination):
    previous = destination.stat() if destination.exists() else None
    temp = destination.with_name(destination.name + '.publish.tmp')
    shutil.copyfile(source, temp)
    if previous:
        os.chmod(temp, previous.st_mode)
        os.chown(temp, previous.st_uid, previous.st_gid)
    os.replace(temp, destination)


ready = read(JOB / 'ready.json')
assert read(JOB / 'sync.exit.json')['exit_code'] == 0
assert ready['dimension'] == 1024 and ready['vectors'] >= 206
assert sha(STAGE / 'packs' / PACK / 'semantic_metadata.json') == ready['staged_metadata_sha256']
assert sha(STAGE / 'semantic_indexes' / PACK / 'index_manifest.json') == ready['staged_manifest_sha256']
if not unchanged(ready):
    print(json.dumps({'published': False, 'reason': 'live_changed_resync'}))
    sys.exit(3)

stopped = False
backup = ROOT / 'backups' / ('meme-caption-publish-' + datetime.datetime.now().strftime('%Y%m%d-%H%M%S'))
try:
    subprocess.run(['docker', 'stop', '-t', '15', 'astrbot'], check=True, capture_output=True)
    stopped = True
    if not unchanged(ready):
        print(json.dumps({'published': False, 'reason': 'live_changed_during_shutdown_resync'}))
        sys.exit(3)
    backup.mkdir(mode=0o700, parents=True)
    shutil.copy2(META, backup / 'metadata.before.json')
    shutil.copytree(INDEX, backup / 'index.before')
    stage_index = STAGE / 'semantic_indexes' / PACK
    new_index = ready['new_index_file']
    assert Path(new_index).name == new_index and new_index.endswith('.faiss')
    try:
        install(stage_index / new_index, INDEX / new_index)
        install(stage_index / 'index_manifest.json', MANIFEST)
        install(STAGE / 'packs' / PACK / 'semantic_metadata.json', META)
        assert sha(META) == ready['staged_metadata_sha256']
        assert sha(MANIFEST) == ready['staged_manifest_sha256']
        state = read(STAGE / 'semantic_indexes' / PACK / 'task_state.json')
        state.update(task_status='completed' if ready['caption_done'] == ready['metadata_total'] else 'completed_with_errors', task_phase='finished', mode='full', current='', active_items=[], finished_at=datetime.datetime.now(datetime.timezone.utc).isoformat())
        state_file = backup / 'task_state.after.json'
        state_file.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding='utf-8')
        install(state_file, INDEX / 'task_state.json')
    except BaseException:
        install(backup / 'metadata.before.json', META)
        old_manifest = read(backup / 'index.before/index_manifest.json')
        install(backup / 'index.before' / old_manifest['index_file'], INDEX / old_manifest['index_file'])
        install(backup / 'index.before/index_manifest.json', MANIFEST)
        raise
    result = {'published': True, 'backup': str(backup), 'merged': ready['merged'], 'conflicts': ready['conflicts'], 'vectors': ready['vectors'], 'dimension': ready['dimension'], 'metadata_total': ready['metadata_total'], 'caption_done': ready['caption_done']}
    (backup / 'published.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    (JOB / 'published.json').write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    print(json.dumps(result, ensure_ascii=False))
finally:
    if stopped:
        subprocess.run(['docker', 'start', 'astrbot'], check=True, capture_output=True)
