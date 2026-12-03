import csv
import hashlib
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from difflib import SequenceMatcher

sys.stdout.reconfigure(encoding='utf-8')

ROOT = Path(r'E:/LLM-Sandbox/Codex/artifacts/apple-music-art-20261020/data')
SOURCE = Path(r'D:/Downloads/My Apple Music Library (1).txt')
CACHE = ROOT / 'apple-api-cache'
ROOT.mkdir(parents=True, exist_ok=True)
CACHE.mkdir(parents=True, exist_ok=True)
LAST_REQUEST = 0


def norm(text):
    text = unicodedata.normalize('NFKC', text).casefold().replace('’', "'")
    return ''.join(c for c in text if c.isalnum())


def title_base(text):
    text = re.sub(r'\s*[\[(](?:feat\.?|featuring)\s.*?[\])]', '', text, flags=re.I)
    return norm(text)


def loose_title(text):
    text = re.sub(r'\s*[\[(](?:remaster(?:ed)?(?:\s+\d{4})?|japanese bonus track)[\])]', '', text, flags=re.I)
    text = re.sub(r'\s*[-–]\s*(?:\d{4}\s+)?remaster(?:ed)?\b.*', '', text, flags=re.I)
    return title_base(text)


def artist_score(original, actual):
    a, b = norm(original), norm(actual)
    if a == b:
        return 1.0
    original_parts = [norm(x) for x in re.split(r'\s+(?:&|and|feat\.?)\s+', original, flags=re.I)]
    actual_parts = [norm(x) for x in re.split(r'\s+(?:&|and|feat\.?)\s+', actual, flags=re.I)]
    if any(x == b for x in original_parts) or any(x == a for x in actual_parts):
        return 0.94
    return SequenceMatcher(None, a, b).ratio()


visual_equivalences = {}
visual_equivalence_groups = []
stable_visual_file = ROOT / 'visual_equivalence_map.json'
if stable_visual_file.exists():
    saved_visual = json.loads(stable_visual_file.read_text(encoding='utf-8-sig'))
    for evidence in saved_visual.get('groups', []):
        entries = evidence['catalog_entries']
        for entry in entries:
            image_path = Path(entry['image_path'])
            if not image_path.is_file() or hashlib.sha256(image_path.read_bytes()).hexdigest() != evidence['cover_sha256']:
                raise ValueError(f'Persisted visual equivalence evidence unavailable or changed: {image_path}')
        representative = next(c for c in entries if c['collectionId'] == evidence['canonical_collectionId'])
        visual_equivalence_groups.append(evidence)
        for collection_id in evidence['equivalent_collection_ids']:
            visual_equivalences[collection_id] = {'representative': representative, 'evidence': evidence}
selection_evidence_file = ROOT / 'version_selection_map.json'
if selection_evidence_file.exists():
    selection_evidence = json.loads(selection_evidence_file.read_text(encoding='utf-8-sig'))
    same_visual = defaultdict(list)
    for group in selection_evidence.get('groups', []):
        for option in group.get('options', []):
            image_path = Path(option.get('image_path') or '')
            expected_sha = option.get('cover_sha256')
            if not expected_sha or not image_path.is_file():
                continue
            actual_sha = hashlib.sha256(image_path.read_bytes()).hexdigest()
            if actual_sha != expected_sha:
                raise ValueError(f'Existing cover SHA mismatch: {image_path}')
            key = (norm(group['artist']), norm(option['collectionName']), actual_sha)
            same_visual[key].append(option)
    for (_, _, cover_sha), options in same_visual.items():
        unique_options = {c['collectionId']: c for c in options}
        if len(unique_options) < 2:
            continue
        ordered = sorted(unique_options.values(), key=lambda c: (-len(c.get('matched_tracks', [])), c.get('releaseDate') or '9999', c['collectionId']))
        representative = ordered[0]
        evidence = {'canonical_collectionId': representative['collectionId'], 'collectionName': representative['collectionName'],
                    'equivalent_collection_ids': sorted(unique_options), 'cover_sha256': cover_sha,
                    'evidence_file': str(selection_evidence_file), 'image_paths': [c['image_path'] for c in ordered],
                    'catalog_entries': [{k: c.get(k) for k in ['collectionId', 'collectionName', 'artistName', 'artworkUrl100', 'collectionViewUrl', 'releaseDate', 'trackCount', 'source_url', 'image_path']} for c in ordered]}
        new_ids = set(evidence['equivalent_collection_ids'])
        visual_equivalence_groups = [old for old in visual_equivalence_groups if not new_ids.intersection(old['equivalent_collection_ids'])]
        visual_equivalence_groups.append(evidence)
        for collection_id in unique_options:
            visual_equivalences[collection_id] = {'representative': representative, 'evidence': evidence}

if visual_equivalence_groups:
    stable_visual_file.write_text(json.dumps({'policy': 'Same normalized album title and verified identical existing cover bytes form one visual album. Preserve catalog IDs and canonicalize selected cover weights.', 'groups': visual_equivalence_groups}, ensure_ascii=False, indent=2), encoding='utf-8')

exclusion_file = ROOT / 'recording_variant_exclusions.json'
recording_exclusions = {}
if exclusion_file.exists():
    recording_exclusions = {c['excluded_collectionId']: c for c in json.loads(exclusion_file.read_text(encoding='utf-8'))['exclusions']}


def canonical_album_option(candidate):
    option = dict(candidate)
    equivalent = visual_equivalences.get(candidate['collectionId'])
    if equivalent:
        representative = equivalent['representative']
        option.update({key: representative.get(key) for key in ['collectionId', 'collectionName', 'artworkUrl100', 'collectionViewUrl', 'releaseDate', 'trackCount']})
        option.update({'equivalent_collection_ids': equivalent['evidence']['equivalent_collection_ids'],
                       'visual_equivalence_evidence': equivalent['evidence'], 'cover_sha256': equivalent['evidence']['cover_sha256']})
    else:
        option['equivalent_collection_ids'] = [candidate['collectionId']]
    return option


def fetch(term, phase):
    global LAST_REQUEST
    params = {'term': term, 'entity': 'song', 'limit': 200, 'country': 'us', 'media': 'music'}
    url = 'https://itunes.apple.com/search?' + urllib.parse.urlencode(params)
    cache_file = CACHE / (hashlib.sha256(url.encode()).hexdigest()[:20] + '.json')
    if cache_file.exists():
        return json.loads(cache_file.read_text(encoding='utf-8'))
    time.sleep(max(0, 3.4 - (time.monotonic() - LAST_REQUEST)))
    LAST_REQUEST = time.monotonic()
    result = {'source_url': url, 'term': term, 'phase': phase, 'fetched_at': datetime.now(timezone.utc).isoformat()}
    try:
        request = urllib.request.Request(url, headers={'User-Agent': 'AppleMusicPlaylistArtworkStudy/1.0'})
        with urllib.request.urlopen(request, timeout=18) as response:
            result['response'] = json.load(response)
            result['status'] = response.status
    except (urllib.error.URLError, TimeoutError, ValueError) as exc:
        result.update({'status': 'error', 'error': str(exc), 'response': {'resultCount': 0, 'results': []}})
    cache_file.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf-8')
    return result


rows = []
seen = {}
source_lines = SOURCE.read_text(encoding='utf-8-sig').splitlines()
for number, original in enumerate(source_lines, 1):
    if not original.strip():
        continue
    if ' - ' not in original:
        raise ValueError(f'Unrecognized line {number}: {original}')
    artist, title = original.split(' - ', 1)
    key = (artist.strip(), title.strip())
    if key in seen:
        seen[key]['source_lines'].append(number)
        continue
    row = {'source_line': number, 'source_lines': [number], 'original': original,
           'artist': artist.strip(), 'title': title.strip()}
    rows.append(row)
    seen[key] = row

artists = list(dict.fromkeys(r['artist'] for r in rows))
catalogs = {}


def candidates(row, responses):
    results = {}
    for response in responses:
        for track in response['response']['results']:
            if track.get('kind') != 'song':
                continue
            actual_title = track.get('trackName', '')
            actual_artist = track.get('artistName', '')
            a_score = artist_score(row['artist'], actual_artist)
            artist_match_type = 'exact' if a_score == 1 else 'collaboration'
            alias_evidence = None
            if norm(row['artist']) == 'mgk' and norm(actual_artist) == 'machinegunkelly':
                source_catalog = catalogs.get(row['artist'], {})
                proven_artist_ids = {t.get('artistId') for t in source_catalog.get('response', {}).get('results', []) if norm(t.get('artistName', '')) == norm(row['artist']) and t.get('artistId')}
                if track.get('artistId') in proven_artist_ids:
                    a_score = 1.0
                    artist_match_type = 'official_artist_id_alias'
                    alias_evidence = {'source_artist': row['artist'], 'catalog_artist': actual_artist, 'same_official_artistId': track['artistId'], 'source_artist_evidence_url': source_catalog['source_url'], 'alias_track_evidence_url': response['source_url']}
            exact = norm(row['title']) == norm(actual_title)
            equivalent = title_base(row['title']) == title_base(actual_title)
            loose = loose_title(row['title']) == loose_title(actual_title)
            if a_score < .90 or not (exact or equivalent or loose):
                continue
            t_score = 1.0 if exact else (.99 if equivalent else .94)
            score = round(a_score * .35 + t_score * .65, 4)
            candidate = {key: track.get(key) for key in ['trackId', 'trackName', 'artistName', 'artistId', 'collectionName', 'collectionId', 'artworkUrl100', 'collectionViewUrl', 'trackViewUrl', 'trackCount', 'releaseDate', 'primaryGenreName', 'isStreamable', 'collectionArtistName', 'collectionExplicitness', 'trackExplicitness']}
            candidate.update({'score': score, 'title_match': 'exact' if exact else ('feat_normalized' if equivalent else 'version_normalized'), 'artist_match': artist_match_type, 'source_url': response['source_url']})
            if alias_evidence:
                candidate['official_alias_evidence'] = alias_evidence
            existing = results.get(track.get('trackId'))
            if existing is None or existing['score'] < score:
                results[track.get('trackId')] = candidate
    return sorted(results.values(), key=lambda c: -c['score'])


for index, artist in enumerate(artists, 1):
    catalogs[artist] = fetch(artist, 'artist')
    if index == 1 or index % 10 == 0 or index == len(artists):
        print(f'artist_search {index}/{len(artists)}: {artist}; results={catalogs[artist]["response"]["resultCount"]}', flush=True)
        (ROOT / 'progress.json').write_text(json.dumps({'phase': 'artist_search', 'done': index, 'total': len(artists), 'artist': artist}, ensure_ascii=False), encoding='utf-8')
        partial = []
        for row in rows:
            if row['artist'] not in catalogs:
                continue
            options = candidates(row, [catalogs[row['artist']]])
            options.sort(key=lambda c: (c['score'], not bool(re.search(r' - Single$| - EP$|deluxe|remaster|live|bonus', c.get('collectionName') or '', re.I)), -(int((c.get('releaseDate') or '9999-01-01')[:4]))), reverse=True)
            selected = options[0] if options else {}
            partial.append({**row, **selected, 'matched_artist': selected.get('artistName'), 'matched_track': selected.get('trackName'), 'status': 'provisional' if selected else 'pending_fallback', 'candidate_albums': options})
        (ROOT / 'catalog_partial.json').write_text(json.dumps({'phase': 'artist_search', 'done': index, 'total': len(artists), 'tracks': partial}, ensure_ascii=False, indent=2), encoding='utf-8')


responses_by_artist = {a: [catalogs[a]] for a in artists}
supplement_files = list(ROOT.glob('manual_official_lookup_*.json'))
for supplement_file in supplement_files:
    supplement = json.loads(supplement_file.read_text(encoding='utf-8-sig'))
    for artist in artists:
        proven_artist_ids = {t.get('artistId') for t in catalogs[artist]['response']['results'] if norm(t.get('artistName', '')) == norm(artist) and t.get('artistId')}
        if any(artist_score(artist, t.get('artistName', '')) >= .9 or (norm(artist) == 'mgk' and norm(t.get('artistName', '')) == 'machinegunkelly' and t.get('artistId') in proven_artist_ids) for t in supplement.get('response', {}).get('results', []) if t.get('kind') == 'song'):
            responses_by_artist[artist].append(supplement)
missing = [row for row in rows if not candidates(row, responses_by_artist[row['artist']]) or max(c['score'] for c in candidates(row, responses_by_artist[row['artist']])) < .999]
print(f'after_artist_search: matched={len(rows)-len(missing)}, missing={len(missing)}', flush=True)
for index, row in enumerate(missing, 1):
    response = fetch(row['artist'] + ' ' + row['title'], 'artist_title')
    responses_by_artist[row['artist']].append(response)
    print(f'title_search {index}/{len(missing)}: {row["original"]}; results={response["response"]["resultCount"]}', flush=True)

still_missing = [row for row in rows if not candidates(row, responses_by_artist[row['artist']])]
for index, row in enumerate(still_missing, 1):
    title_without_feature = re.sub(r'\s*[\[(](?:feat\.?|featuring)\s.*?[\])]', '', row['title'], flags=re.I)
    term = ' '.join(''.join(c if c.isalnum() or c.isspace() else ' ' for c in row['artist'] + ' ' + title_without_feature).split())
    if term == row['artist'] + ' ' + row['title']:
        continue
    response = fetch(term, 'normalized_artist_title')
    responses_by_artist[row['artist']].append(response)
    print(f'normalized_search {index}/{len(still_missing)}: {term}; results={response["response"]["resultCount"]}', flush=True)

all_candidates = {r['source_line']: candidates(r, responses_by_artist[r['artist']]) for r in rows}
coverage = Counter()
for row_candidates in all_candidates.values():
    for collection_id in {c['collectionId'] for c in row_candidates if c['score'] >= .999}:
        coverage[collection_id] += 1


def album_rank(c):
    name = c.get('collectionName') or ''
    single = bool(re.search(r' - Single\s*$', name, re.I))
    ep = bool(re.search(r' - EP\s*$', name, re.I))
    live = bool(re.search(r'\blive\b|acoustic|instrumental|karaoke|tribute|reimagined', name, re.I))
    deluxe = bool(re.search(r'deluxe|expanded|anniversary|bonus|remaster|special edition|repack|complete edition', name, re.I))
    compilation = bool(re.search(r'greatest hits|best of|essentials|anthology|now that|compilation|studio album collection', name, re.I)) or c.get('collectionArtistName') == 'Various Artists'
    # Artist/title identity is mandatory. Within exact matches, favor a standard
    # studio album over its single/EP/live/deluxe release as requested by the user.
    identity = c['score']
    album_class = 0 if single else (1 if ep else 2)
    release_digits = re.sub(r'\D', '', (c.get('releaseDate') or '9999-12-31')[:10])
    earliest_release = -int(release_digits or '99991231')
    return (identity, not live, not compilation, album_class, not deluxe, earliest_release, coverage[c['collectionId']], c.get('trackCount') or 0)


matches = []
for row in rows:
    options = sorted(all_candidates[row['source_line']], key=album_rank, reverse=True)
    out = dict(row)
    out['candidate_albums'] = options
    if options:
        selection_options = [c for c in options if c['collectionId'] not in recording_exclusions] or options
        if not re.search(r'\bfeat\.?|\bfeaturing\b', row['title'], re.I):
            plain_collection_options = [c for c in selection_options if not re.search(r'\bfeat\.?|\bfeaturing\b', c.get('collectionName') or '', re.I)]
            if plain_collection_options:
                selection_options = plain_collection_options
        selected = selection_options[0]
        out.update({key: selected.get(key) for key in ['collectionName', 'collectionId', 'artworkUrl100', 'collectionViewUrl', 'trackViewUrl', 'score', 'source_url', 'trackId', 'trackCount', 'releaseDate', 'artistId', 'official_alias_evidence']})
        out.update({'matched_artist': selected['artistName'], 'matched_track': selected['trackName'], 'title_match': selected['title_match'], 'artist_match': selected['artist_match'],
                    'status': 'high_confidence_track' if selected['score'] >= .999 else 'version_or_collaboration_review',
                    'album_assignment': 'provisional_preferred_official_album_pending_version_review',
                    'selected_album_is_provisional': True})
        if selected['collectionId'] in visual_equivalences:
            out['selected_catalog_before_visual_merge'] = dict(selected)
            canonical = canonical_album_option(selected)
            out.update({key: canonical.get(key) for key in ['collectionId', 'collectionName', 'artworkUrl100', 'collectionViewUrl', 'releaseDate', 'trackCount', 'equivalent_collection_ids', 'visual_equivalence_evidence', 'cover_sha256']})
            out['canonical_collection_source_url'] = visual_equivalences[selected['collectionId']]['representative'].get('source_url')
    else:
        out.update({'status': 'unmatched', 'score': None, 'collectionName': None, 'collectionId': None, 'artworkUrl100': None})
    matches.append(out)


def artwork_identity(url):
    return re.sub(r'/\d+x\d+[^/]*$', '', (url or '').split('?')[0])


def option_signature(c):
    equivalent = visual_equivalences.get(c.get('collectionId'))
    if equivalent:
        return (norm(c.get('collectionName') or ''), 'sha256:' + equivalent['evidence']['cover_sha256'])
    return (norm(c.get('collectionName') or ''), artwork_identity(c.get('artworkUrl100')))


def is_compilation(c):
    # The user prefers the original formal album over best-ofs and album boxes.
    return bool(re.search(r'greatest hits|best of|essentials|anthology|now that|compilation|studio album collection|soundtrack|songs from|music from', c.get('collectionName') or '', re.I)) or c.get('collectionArtistName') == 'Various Artists'


review_rows = []
excluded_variants = []
for row in matches:
    options = row['candidate_albums']
    if not options:
        row['requires_album_confirmation'] = False
        row['requires_version_confirmation'] = False
        continue
    eligible = [c for c in options if c['collectionId'] not in recording_exclusions] or options
    best_identity = max(c['score'] for c in eligible)
    identical = [c for c in eligible if c['score'] == best_identity]
    excluded = [dict(c, recording_exclusion=recording_exclusions.get(c['collectionId'])) for c in options if c['collectionId'] in recording_exclusions or c['score'] < best_identity]
    # A featured single can misleadingly retain the plain original track title.
    # Do not silently substitute it when the source line does not name that feat.
    if not re.search(r'\bfeat\.?|\bfeaturing\b', row['title'], re.I):
        feature_collection_variants = [c for c in identical if re.search(r'\bfeat\.?|\bfeaturing\b', c.get('collectionName') or '', re.I)]
        if feature_collection_variants and any(c not in feature_collection_variants for c in identical):
            identical = [c for c in identical if c not in feature_collection_variants]
            excluded.extend(feature_collection_variants)
    if excluded:
        excluded_variants.append({'source_line': row['source_line'], 'original': row['original'], 'reason': 'Weaker artist/title or different explicit performance version; excluded from primary album choices', 'candidates': excluded})
    formal = [c for c in identical if not re.search(r' - Single\s*$', c.get('collectionName') or '', re.I)]
    if formal:
        identical = formal
    full_albums = [c for c in identical if not re.search(r' - EP\s*$', c.get('collectionName') or '', re.I)]
    displaced_eps = [c for c in identical if re.search(r' - EP\s*$', c.get('collectionName') or '', re.I)] if full_albums else []
    if full_albums:
        identical = full_albums
    # Same album title and same original artwork file represents one visible
    # option; preserve all underlying IDs for audit rather than asking twice.
    deduped = {}
    for c in sorted(identical, key=lambda c: c.get('releaseDate') or '9999'):
        original_collection_id = c['collectionId']
        c = canonical_album_option(c)
        signature = option_signature(c)
        if signature not in deduped:
            deduped[signature] = c
        elif original_collection_id not in deduped[signature]['equivalent_collection_ids']:
            deduped[signature]['equivalent_collection_ids'].append(original_collection_id)
    primary = [c for c in deduped.values() if not is_compilation(c)]
    secondary = [c for c in deduped.values() if is_compilation(c)]
    secondary.extend(dict(c, equivalent_collection_ids=[c['collectionId']]) for c in displaced_eps)
    if not primary:
        primary, secondary = secondary, []
    ambiguous = len(primary) > 1
    row['requires_album_confirmation'] = ambiguous
    row['requires_version_confirmation'] = ambiguous
    if ambiguous or secondary:
        review_rows.append({'row': row, 'primary': primary, 'secondary': secondary})

# Album candidates shared by multiple tracks form one review group. This lets
# the user choose once for a standard/deluxe/re-recorded album family.
components = []
for item in review_rows:
    signatures = {option_signature(c) for c in item['primary']}
    overlapping = [component for component in components if component['artist'] == item['row']['artist'] and signatures & component['signatures']]
    if overlapping:
        component = overlapping[0]
        component['items'].append(item)
        component['signatures'] |= signatures
        for other in overlapping[1:]:
            component['items'].extend(other['items'])
            component['signatures'] |= other['signatures']
            components.remove(other)
    else:
        components.append({'artist': item['row']['artist'], 'signatures': signatures, 'items': [item]})

review_groups = []
for component in components:
    option_maps = {'options': {}, 'secondary': {}}
    for item in component['items']:
        for input_key, output_key in [('primary', 'options'), ('secondary', 'secondary')]:
            for c in item[input_key]:
                signature = option_signature(c)
                if signature not in option_maps[output_key]:
                    option_maps[output_key][signature] = {key: c.get(key) for key in ['collectionId', 'collectionName', 'artistName', 'artworkUrl100', 'collectionViewUrl', 'releaseDate', 'trackCount', 'source_url', 'equivalent_collection_ids', 'visual_equivalence_evidence', 'cover_sha256']}
                    option_maps[output_key][signature]['matched_tracks'] = []
                    option_maps[output_key][signature]['matched_source_lines'] = []
                choice = option_maps[output_key][signature]
                if item['row']['original'] not in choice['matched_tracks']:
                    choice['matched_tracks'].append(item['row']['original'])
                    choice['matched_source_lines'].append(item['row']['source_line'])
    group_tracks = list(dict.fromkeys(item['row']['original'] for item in component['items']))
    identity = component['artist'] + '|' + '|'.join(sorted(str(c['collectionId']) for c in option_maps['options'].values()))
    review_groups.append({'group_id': hashlib.sha256(identity.encode()).hexdigest()[:12], 'artist': component['artist'],
                          'tracks': group_tracks, 'track_count': len(group_tracks),
                          'requires_confirmation': any(item['row']['requires_album_confirmation'] for item in component['items']),
                          'options': list(option_maps['options'].values()), 'secondary': list(option_maps['secondary'].values())})
    if review_groups[-1]['requires_confirmation']:
        for item in component['items']:
            item['row']['review_group_id'] = review_groups[-1]['group_id']
            item['row']['requires_version_confirmation'] = True
review_groups.sort(key=lambda group: (-group['requires_confirmation'], -group['track_count'], group['artist']))
review_summary = {'groups_total': len(review_groups), 'groups_requiring_confirmation': sum(g['requires_confirmation'] for g in review_groups),
                  'tracks_requiring_album_confirmation': sum(r.get('requires_album_confirmation', False) for r in matches),
                  'tracks_requiring_version_confirmation': sum(r.get('requires_version_confirmation', False) for r in matches),
                  'secondary_only_groups': sum(not g['requires_confirmation'] for g in review_groups),
                  'partial': True, 'versions_confirmed': False,
                  'visual_equivalence_groups': visual_equivalence_groups,
                  'recording_exclusions': list(recording_exclusions.values()),
                  'policy': 'Single-to-formal-album preference is authorized. Multiple formal album versions remain provisional until the user confirms. Different performer/title versions are excluded from primary options.'}
(ROOT / 'album_version_review.json').write_text(json.dumps({'summary': review_summary, 'groups': review_groups, 'excluded_performance_variants': excluded_variants}, ensure_ascii=False, indent=2), encoding='utf-8')

groups = defaultdict(list)
for row in matches:
    if row.get('collectionId'):
        groups[row['collectionId']].append(row)
albums = []
for collection_id, tracks in groups.items():
    first = tracks[0]
    albums.append({'collectionId': collection_id, 'collectionName': first['collectionName'], 'artist': first['matched_artist'],
                   'count': len(tracks), 'source_occurrences': sum(len(t['source_lines']) for t in tracks), 'artworkUrl100': first['artworkUrl100'],
                   'collectionViewUrl': first['collectionViewUrl'], 'tracks': [t['title'] for t in tracks],
                   'source_lines': [t['source_line'] for t in tracks], 'all_high_confidence': all(t['status'] == 'high_confidence_track' for t in tracks)})
albums.sort(key=lambda a: (-a['count'], a['artist'], a['collectionName']))
summary = {'source_file': str(SOURCE), 'source_nonempty_lines': len([x for x in source_lines if x.strip()]), 'unique_tracks': len(rows),
           'artists': len(artists), 'duplicate_tracks': [r for r in rows if len(r['source_lines']) > 1],
           'status_counts': dict(Counter(r['status'] for r in matches)), 'selected_album_count': len(albums),
           'source': 'Apple public iTunes Search API; US storefront',
           'assignment_policy': 'Provisional formal studio album preference; multiple formal album versions require user confirmation. Original playlist album version is not provided by input.',
           'version_review': review_summary,
           'versions_confirmed': False,
           'dataset_final': False, 'metadata_coverage_complete': not any(r['status'] == 'unmatched' for r in matches),
           'api_cache_files': len(list(CACHE.glob('*.json'))), 'created_at': datetime.now(timezone.utc).isoformat()}
summary['manual_official_lookup_files'] = [f.name for f in supplement_files]
(ROOT / 'catalog_matches.json').write_text(json.dumps({'summary': summary, 'tracks': matches, 'albums': albums}, ensure_ascii=False, indent=2), encoding='utf-8')
(ROOT / 'unmatched_tracks.json').write_text(json.dumps({'summary': {'unmatched_count': sum(r['status'] == 'unmatched' for r in matches), 'source': summary['source'], 'coverage_complete': False}, 'tracks': [r for r in matches if r['status'] == 'unmatched']}, ensure_ascii=False, indent=2), encoding='utf-8')
(ROOT / 'album_weights.json').write_text(json.dumps({'summary': summary, 'albums': albums}, ensure_ascii=False, indent=2), encoding='utf-8')
fields = ['source_line', 'source_lines', 'original', 'artist', 'title', 'matched_artist', 'matched_track', 'collectionName', 'collectionId', 'artworkUrl100', 'collectionViewUrl', 'score', 'status', 'album_assignment', 'source_url', 'candidate_albums']
with (ROOT / 'catalog_matches.tsv').open('w', encoding='utf-8-sig', newline='') as output:
    writer = csv.DictWriter(output, fieldnames=fields, delimiter='\t', extrasaction='ignore')
    writer.writeheader()
    for row in matches:
        writer.writerow({**row, 'source_lines': json.dumps(row['source_lines']), 'candidate_albums': json.dumps(row['candidate_albums'], ensure_ascii=False)})
(ROOT / 'progress.json').write_text(json.dumps({'phase': 'complete', **summary}, ensure_ascii=False, indent=2), encoding='utf-8')
print(json.dumps(summary, ensure_ascii=False, indent=2), flush=True)
print('Top albums:', flush=True)
for album in albums[:15]:
    print(f'{album["count"]:2} {album["artist"]} - {album["collectionName"]}', flush=True)
print('Review or unmatched:', flush=True)
for row in matches:
    if row['status'] != 'high_confidence_track':
        print(f'{row["status"]}: {row["original"]} => {row.get("matched_artist")} / {row.get("matched_track")} / {row.get("collectionName")}', flush=True)
