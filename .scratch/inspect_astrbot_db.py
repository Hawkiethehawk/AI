import sqlite3, pathlib, json
p=pathlib.Path('/home/ubuntu/astrbot/data/data_v4.db')
con=sqlite3.connect(p)
rows=con.execute("select name, sql from sqlite_master where type='table' order by name").fetchall()
for name,sql in rows:
    print('TABLE',name)
    print(sql[:1000])
print('--- CANDIDATE ROWS ---')
for name,sql in rows:
    if any(x in name.lower() for x in ('persona','profile','route','session','platform','message','config','group')):
        try:
            cols=[r[1] for r in con.execute(f'pragma table_info("{name}")').fetchall()]
            print('COLUMNS',name,cols)
            data=con.execute(f'select * from "{name}" limit 20').fetchall()
            for row in data:
                out=[]
                for c,v in zip(cols,row):
                    if isinstance(v,(bytes,bytearray)): v=f'<bytes:{len(v)}>'
                    s=str(v)
                    if any(secret in c.lower() for secret in ('key','token','password','secret','cookie','content','message','prompt')): s=f'<redacted:{len(s)}>'
                    out.append(f'{c}={s[:300]}')
                print(' ROW', ' | '.join(out))
        except Exception as e: print('ERR',name,str(e))
