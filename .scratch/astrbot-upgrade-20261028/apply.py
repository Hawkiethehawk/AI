import datetime
import json
import os
from pathlib import Path
import shutil
import sqlite3

os.umask(0o077)
root = Path('/home/ubuntu/astrbot')
data = root / 'data'
stage = root / '.staging/learning-20261028'
backups = sorted((root / 'backups').glob('learning-plugins-20261028-*'))
assert backups and (backups[-1] / 'manifest.json').exists(), 'backup missing'
backup = backups[-1]
assert json.loads((backup / 'manifest.json').read_text())['sqlite']['data_v4.db']['integrity'] == 'ok'

def load(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))

def save(path, content):
    temporary = path.with_suffix(path.suffix + '.maintenance')
    temporary.write_text(json.dumps(content, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    temporary.chmod(0o600)
    temporary.replace(path)

def defaults(schema):
    return {key: defaults(value['items']) if value.get('type') == 'object' and isinstance(value.get('items'), dict)
            else value.get('default') for key, value in schema.items()}

# The container must be stopped before this script runs.
import subprocess
assert subprocess.check_output(['docker', 'inspect', '-f', '{{.State.Running}}', 'astrbot'], text=True).strip() == 'false'

for name in ('astrbot_plugin_self_learning', 'astrbot_plugin_livingmemory', 'astrbot_plugin_group_chat_plus'):
    source = stage / name
    target = data / 'plugins' / name
    assert source.exists(), 'staged source missing: ' + name
    if target.exists():
        assert name == 'astrbot_plugin_self_learning', 'unexpected existing installation: ' + name
        saved_source = backup / 'original-self-learning'
        assert not saved_source.exists()
        target.rename(saved_source)
    shutil.copytree(source, target)

path = data / 'config/astrbot_plugin_self_learning_config.json'
config = load(path)
updates = {
    'Self_Learning_Basic': {'enable_realtime_llm_filter': True},
    'Model_Configuration': {key: 'deepseek/deepseek-v4.1-flash' for key in
                            ('filter_provider_id', 'refine_provider_id', 'reinforce_provider_id')},
    'Database_Settings': {'db_type': 'sqlite'},
    'Emotion_Learning_Settings': {'enable_expression_forgetting': False},
    'Advanced_Settings': {'auto_apply_approved_persona': True},
    'Persona_Backup_Settings': {'auto_backup_enabled': True},
    'Persona_Evolution_Settings': {'auto_apply_persona_updates': True,
                                   'persona_update_backup_enabled': True},
    'Runtime_Internal_Settings': {'enable_llm_hooks': True,
                                  'llm_hook_injection_target': 'extra_user_content_parts',
                                  'enable_command_pass_through': True},
    'Integration_Settings': {'delegate_memory_to_livingmemory': False,
                             'delegate_reply_to_group_chat_plus': False,
                             'disable_local_memory_when_delegated': True,
                             'disable_local_reply_when_delegated': True},
}
for section, values in updates.items():
    config.setdefault(section, {}).update(values)
save(path, config)

provider_id = 'cloudflare_bge_m3'
account_id = '3d2bd86d23aca8d46b7d4767bea611cf'
path = data / 'cmd_config.json'
config = load(path)
assert not any(item.get('id') == provider_id for item in config.get('provider', []))
config.setdefault('provider', []).append({
    'id': provider_id, 'type': 'openai_embedding', 'provider': 'openai',
    'provider_type': 'embedding', 'enable': False, 'embedding_api_key': '',
    'embedding_api_base': 'https://api.cloudflare.com/client/v4/accounts/' + account_id + '/ai/v1',
    'embedding_model': '@cf/baai/bge-m3', 'embedding_dimensions': 1024,
    'embedding_dimensions_mode': 'never', 'timeout': 60, 'proxy': '',
})
save(path, config)

path = data / 'config/astrbot_plugin_livingmemory_config.json'
config = defaults(load(stage / 'astrbot_plugin_livingmemory/_conf_schema.json'))
config['provider_settings']['embedding_provider_id'] = provider_id
config['provider_settings']['llm_provider_id'] = 'deepseek/deepseek-v4.1-flash'
config['filtering_settings']['memory_scope_mode'] = 'session'
save(path, config)

path = data / 'config/astrbot_plugin_group_chat_plus_config.json'
config = defaults(load(stage / 'astrbot_plugin_group_chat_plus/_conf_schema.json'))
config.update({'decision_ai_provider_id': 'deepseek/deepseek-v4.1-flash',
               'enabled_groups': [], 'enable_private_chat': False,
               'enable_proactive_chat': False, 'enable_web_panel': False})
save(path, config)

# Keep both new plugins inactive until their specific prerequisites are verified.
con = sqlite3.connect(data / 'data_v4.db')
row = con.execute("SELECT id,value FROM preferences WHERE scope='global' AND scope_id='global' AND key='inactivated_plugins'").fetchone()
assert row is not None
values = json.loads(row[1])
inactive = values['val']
for plugin in ('astrbot_plugin_livingmemory', 'astrbot_plugin_group_chat_plus'):
    module_path = 'data.plugins.' + plugin + '.main'
    if module_path not in inactive:
        inactive.append(module_path)
con.execute('UPDATE preferences SET value=?,updated_at=CURRENT_TIMESTAMP WHERE id=?',
            (json.dumps(values), row[0]))
con.commit()
assert con.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
con.close()
print(json.dumps({'applied': 'self-learning 4.4.3',
                  'installed_inactive': ['LivingMemory 2.8.1', 'Group Chat Plus V1.2.3.hotfix.2 main'],
                  'embedding_provider': provider_id, 'embedding_key_present': False,
                  'backup': str(backup)}))
