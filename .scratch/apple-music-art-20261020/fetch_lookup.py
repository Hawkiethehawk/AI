import json
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
root = Path(r'E:/LLM-Sandbox/Codex/artifacts/apple-music-art-20261020/data')
for index, collection_id in enumerate(sys.argv[1:]):
    target = root / f'manual_official_lookup_{int(collection_id)}.json'
    if target.exists():
        print(f'cached: {collection_id}', flush=True)
        continue
    if index:
        time.sleep(3.4)
    url = 'https://itunes.apple.com/lookup?' + urllib.parse.urlencode({'id': collection_id, 'entity': 'song', 'country': 'us', 'explicit': 'Yes'})
    try:
        with urllib.request.urlopen(url, timeout=18) as response:
            data = {'source_url': url, 'status': response.status, 'fetched_at': datetime.now(timezone.utc).isoformat(), 'response': json.load(response)}
        target.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        albums = [r.get('collectionName') for r in data['response']['results'] if r.get('wrapperType') == 'collection']
        print(f'{collection_id}: HTTP {data["status"]}, {data["response"]["resultCount"]} results, {albums}', flush=True)
    except Exception as exc:
        print(f'{collection_id}: ERROR {exc}', flush=True)
