import pathlib, os
for root in ['/AstrBot','/app','/opt']:
    p=pathlib.Path(root)
    if p.exists():
        print('ROOT',root)
        for x in sorted(p.iterdir())[:40]: print(' ',x)
print('MATCHES')
for root in ['/AstrBot','/app','/opt']:
    p=pathlib.Path(root)
    if not p.exists(): continue
    for f in p.rglob('*.py'):
        if any(x in f.parts for x in ('data','.venv','site-packages','node_modules')): continue
        try: s=f.read_text(errors='ignore')
        except: continue
        if any(term in s for term in ('persona_pool','persona_id','platform_id','group_id','umo')):
            print(f)
            for i,line in enumerate(s.splitlines(),1):
                if any(term in line for term in ('persona_pool','persona_id','platform_id','group_id','umo')):
                    print(f'{i}: {line[:500]}')
