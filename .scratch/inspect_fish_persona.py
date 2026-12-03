import json, pathlib
base=pathlib.Path('/home/ubuntu/astrbot/data')
print('PROFILES')
for p in sorted((base/'profiles').glob('*.json')):
    try:
        d=json.loads(p.read_text(encoding='utf-8-sig'))
        if p.stem in {'d4f174de-148e-4b2a-902d-0a36653b35e2','387f801c-a6d0-41b4-ad7d-d98b3841e562'} or '小肥鱼' in str(d):
            print(p.name, json.dumps({k:v for k,v in d.items() if k in {'name','id','profile_id','description','platforms','umo','group','unified_msg_origin','enabled'}},ensure_ascii=False)[:4000])
    except Exception as e: print('ERR',p.name,str(e))
print('CONFIG FILES')
for p in sorted((base/'config').glob('abconf_*.json')):
    try:
        d=json.loads(p.read_text(encoding='utf-8-sig'))
        print(p.name, 'keys=',sorted(d.keys()))
        for k,v in d.items():
            if isinstance(v,(dict,list)) and any(s in k.lower() for s in ('profile','route','persona','platform','bot','message')):
                out=json.dumps(v,ensure_ascii=False)
                print(' ',k,out[:10000])
    except Exception as e: print('ERR',p.name,str(e))
p=base/'cmd_config.json'
if p.exists():
    print('CMD_CONFIG')
    try:
        d=json.loads(p.read_text(encoding='utf-8-sig'))
        print(json.dumps(d,ensure_ascii=False)[:30000])
    except Exception as e: print('ERR',str(e))
print('NAPCAT_PLUGIN_CONFIG')
for p in pathlib.Path('/home/ubuntu/Napcat/opt/QQ/resources/app/app_launcher/napcat/plugins/napcat-plugin-fish-jm').rglob('config.json'):
    try: print(str(p),json.dumps(json.loads(p.read_text(encoding='utf-8-sig')),ensure_ascii=False)[:10000])
    except Exception as e: print('ERR',str(e))
print('NAPCAT_PLUGIN_FILES')
for p in sorted(pathlib.Path('/home/ubuntu/Napcat/opt/QQ/resources/app/app_launcher/napcat/plugins/napcat-plugin-fish-jm').iterdir()):
    print(p.name, 'dir' if p.is_dir() else p.stat().st_size)
