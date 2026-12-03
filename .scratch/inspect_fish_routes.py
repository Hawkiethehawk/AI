import json, pathlib, re
root=pathlib.Path('/home/ubuntu/astrbot/data')
for d in [root, root/'config', root/'profiles', root/'personas', root/'data']:
    if d.exists(): print('DIR',d)
print('FILES')
for p in sorted(root.rglob('*')):
    if p.is_file() and p.stat().st_size < 2_000_000:
        s=str(p)
        if any(x in p.name.lower() for x in ('persona','profile','route','session','cmd','config')) or p.suffix in {'.json','.yaml','.yml'}:
            print(s, p.stat().st_size)
print('MATCHES')
for p in sorted(root.rglob('*')):
    if not p.is_file() or p.stat().st_size > 2_000_000: continue
    try: s=p.read_text(encoding='utf-8-sig',errors='ignore')
    except: continue
    if '纯净版小肥鱼' in s or '小肥鱼' in s or '728398929' in s:
        print('MATCH_FILE',p)
        for line in s.splitlines():
            if any(x in line for x in ('纯净版小肥鱼','小肥鱼','728398929')):
                print(' ',line[:1000])
print('PLUGIN CONFIG')
for p in [pathlib.Path('/home/ubuntu/Napcat/opt/QQ/resources/app/app_launcher/napcat/config/plugins/napcat-plugin-fish-jm/config.json'), pathlib.Path('/home/ubuntu/Napcat/opt/QQ/resources/app/app_launcher/napcat/plugins/napcat-plugin-fish-jm/README.md'), pathlib.Path('/home/ubuntu/Napcat/opt/QQ/resources/app/app_launcher/napcat/plugins/napcat-plugin-fish-jm/index.mjs')]:
    print('TARGET',p, 'exists',p.exists())
    if p.exists():
        s=p.read_text(encoding='utf-8-sig',errors='replace')
        print(s[:12000])
