import sqlite3, json
con=sqlite3.connect('/home/ubuntu/astrbot/data/data_v4.db')
con.row_factory=sqlite3.Row
print('ROUTE PREFS')
for r in con.execute('select scope,scope_id,"key",value from preferences where "key" like "%routing%" or "key" like "%persona%" or "key" like "%session_service%" order by scope,scope_id,"key"'):
    val=r['value']
    print(r['scope'],r['scope_id'],r['key'],str(val)[:12000])
print('RECENT CONVERSATIONS')
for r in con.execute('select created_at,updated_at,platform_id,user_id,title,persona_id from conversations order by updated_at desc limit 300'):
    print(dict(r))
print('SESSION ALIASES')
for r in con.execute('select umo,auto_name,user_alias from umo_aliases order by umo'):
    print(dict(r))
