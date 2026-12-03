"""Apply the user's 13 explicit album choices using saved official metadata only."""
import copy
import hashlib
import json
import sys
import unicodedata
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
ROOT = Path(r'E:/LLM-Sandbox/Codex/artifacts/apple-music-art-20261020/data')
SELECTION_CODE = 'ABAAAAAAAAAAA'
EXCLUDED_ORIGINAL = 'comehelpglo - god im sad as shit'
EXPECTED_CHOICES = {
    1: ('48421d8a0b85', 'A', 1734423625),
    2: ('d5a1c834c9ea', 'B', 1536079689),
    3: ('f35f31022fd2', 'A', 1817541343),
    4: ('76c5d624b3ac', 'A', 333567595),
    5: ('fb006d8c7f99', 'A', 567302377),
    6: ('08e9eab3279c', 'A', 368559138),
    7: ('8199336e4f79', 'A', 1345062256),
    8: ('7fb6ae39d84f', 'A', 1603714484),
    9: ('12c81625bc8e', 'A', 1868663438),
    10: ('46e2a39a0a46', 'A', 6795216520),
    11: ('9861f08e0d43', 'A', 1829565505),
    12: ('8cddf26cce19', 'A', 483191368),
    13: ('67e5f1bcbddd', 'A', 1754022805),
}


def norm(value):
    value = unicodedata.normalize('NFKC', value).casefold().replace('’', "'")
    return ''.join(c for c in value if c.isalnum())


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


input_paths = [ROOT / name for name in ['catalog_matches.json', 'version_selection_map.json', 'visual_equivalence_map.json']]
input_provenance = {path.name: {'path': str(path), 'sha256': digest(path)} for path in input_paths}
source = json.loads(input_paths[0].read_text(encoding='utf-8'))
selection_map = json.loads(input_paths[1].read_text(encoding='utf-8'))
visual_map = json.loads(input_paths[2].read_text(encoding='utf-8'))
visual_by_id = {collection_id: group for group in visual_map['groups'] for collection_id in group['equivalent_collection_ids']}
assert len(SELECTION_CODE) == 13 and len(selection_map['groups']) == 13
assert len(source['tracks']) == source['summary']['unique_tracks'] == 130

selections = []
selection_by_original = {}
for group in sorted(selection_map['groups'], key=lambda group: group['number']):
    number = group['number']
    label = SELECTION_CODE[number - 1]
    option = next(option for option in group['options'] if option['label'] == label)
    assert (group['group_id'], label, option['collectionId']) == EXPECTED_CHOICES[number], f'Unexpected numbered choice {number}'
    entry = {'number': number, 'group_id': group['group_id'], 'artist': group['artist'], 'label': label,
             'collectionId': option['collectionId'], 'collectionName': option['collectionName'],
             'equivalent_collection_ids': option.get('equivalent_collection_ids', [option['collectionId']]),
             'matched_tracks': option['matched_tracks'], 'affected_tracks': group['tracks'],
             'cover_sha256': option.get('cover_sha256'), 'collectionViewUrl': option['collectionViewUrl'],
             'source_url': option['source_url']}
    assert set(group['tracks']).issubset(option['matched_tracks']), f'Selected option does not contain all group tracks: {number}'
    selections.append(entry)
    for original in group['tracks']:
        assert original not in selection_by_original
        selection_by_original[original] = entry

selected_fields = ['collectionId', 'collectionName', 'artworkUrl100', 'collectionViewUrl', 'trackViewUrl', 'trackId',
                   'trackCount', 'releaseDate', 'artistId', 'score', 'matched_artist', 'matched_track', 'source_url',
                   'artist_match', 'title_match', 'equivalent_collection_ids', 'official_alias_evidence']
candidate_fields = ['collectionId', 'collectionName', 'artworkUrl100', 'collectionViewUrl', 'trackViewUrl', 'trackId',
                    'trackCount', 'releaseDate', 'artistId', 'score', 'source_url', 'artist_match', 'title_match', 'official_alias_evidence']
confirmed_tracks = []
excluded_tracks = []
for provisional in source['tracks']:
    row = copy.deepcopy(provisional)
    if row['original'] == EXCLUDED_ORIGINAL:
        row.update({'catalog_status_before_exclusion': row['status'], 'status': 'excluded_by_user',
                    'excluded_reason': '用户明确要求排除；不纳入作品与专辑计权。',
                    'requires_album_confirmation': False, 'requires_version_confirmation': False,
                    'selected_album_is_provisional': False})
        excluded_tracks.append(row)
        continue
    choice = selection_by_original.get(row['original'])
    target_id = choice['collectionId'] if choice else row['collectionId']
    equivalent = visual_by_id.get(target_id)
    allowed_ids = set(choice['equivalent_collection_ids'] if choice else [target_id])
    if equivalent:
        assert allowed_ids.issubset(equivalent['equivalent_collection_ids'])
        target_id = equivalent['canonical_collectionId']
        allowed_ids = set(equivalent['equivalent_collection_ids'])
    candidates = [candidate for candidate in row['candidate_albums']
                  if candidate['collectionId'] in allowed_ids and candidate['score'] == 1.0
                  and candidate['title_match'] == 'exact' and norm(candidate['trackName']) == norm(row['title'])
                  and (norm(candidate['artistName']) == norm(row['artist']) or
                       (candidate.get('artistId') is not None and candidate.get('official_alias_evidence') and
                        candidate['official_alias_evidence']['same_official_artistId'] == candidate['artistId']))]
    assert candidates, f'No exact saved official candidate for selected album: {row["original"]}'
    candidates.sort(key=lambda candidate: candidate['collectionId'] != target_id)
    actual_candidate = candidates[0]
    row['provisional_selected'] = {key: provisional.get(key) for key in selected_fields}
    row['confirmed_catalog_candidate'] = copy.deepcopy(actual_candidate)
    row.update({key: actual_candidate.get(key) for key in candidate_fields})
    row.update({'matched_artist': actual_candidate['artistName'], 'matched_track': actual_candidate['trackName'],
                'equivalent_collection_ids': sorted(allowed_ids), 'collectionId': target_id,
                'status': 'high_confidence_track', 'requires_album_confirmation': False,
                'requires_version_confirmation': False, 'selected_album_is_provisional': False,
                'versions_confirmed': True, 'album_assignment': 'user_confirmed_album_version'})
    if equivalent:
        representative = next(entry for entry in equivalent['catalog_entries'] if entry['collectionId'] == target_id)
        row.update({key: representative.get(key) for key in ['collectionName', 'artworkUrl100', 'collectionViewUrl', 'releaseDate', 'trackCount']})
        row['visual_equivalence_evidence'] = copy.deepcopy(equivalent)
    row.pop('review_group_id', None)
    row['confirmation'] = {'method': 'explicit_album_version_choice' if choice else 'accepted_original_album_policy',
                           'group_number': choice['number'] if choice else None,
                           'group_id': choice['group_id'] if choice else None,
                           'label': choice['label'] if choice else None,
                           'selected_collectionId': target_id, 'actual_catalog_collectionId': actual_candidate['collectionId'],
                           'source_url': actual_candidate['source_url']}
    confirmed_tracks.append(row)

assert len(excluded_tracks) == 1 and excluded_tracks[0]['original'] == EXCLUDED_ORIGINAL
assert len(confirmed_tracks) == 129
assert len({(row['artist'], row['title']) for row in confirmed_tracks}) == 129
assert all(not row['requires_version_confirmation'] and not row['requires_album_confirmation'] and not row['selected_album_is_provisional'] for row in confirmed_tracks)
assert all(row['collectionId'] == 1536079689 for row in confirmed_tracks if row['original'] in selections[1]['affected_tracks'])

groups = defaultdict(list)
for row in confirmed_tracks:
    groups[row['collectionId']].append(row)
albums = []
for collection_id, tracks in groups.items():
    first = tracks[0]
    albums.append({'collectionId': collection_id, 'collectionName': first['collectionName'], 'artist': first['matched_artist'],
                   'count': len(tracks), 'weight': len(tracks), 'source_occurrences': sum(len(row['source_lines']) for row in tracks),
                   'artworkUrl100': first['artworkUrl100'], 'collectionViewUrl': first['collectionViewUrl'],
                   'tracks': [row['title'] for row in tracks], 'source_lines': [row['source_line'] for row in tracks],
                   'all_high_confidence': True, 'versions_confirmed': True,
                   'equivalent_collection_ids': sorted({other for row in tracks for other in row['equivalent_collection_ids']})})
albums.sort(key=lambda album: (-album['count'], album['artist'], album['collectionName']))
assert sum(album['count'] for album in albums) == 129
assert len(albums) == len({row['collectionId'] for row in confirmed_tracks})

now = datetime.now(timezone.utc).isoformat()
summary = {'source_file': source['summary']['source_file'], 'source_nonempty_lines': 131, 'unique_tracks': 130,
           'source_unique_track_count': 130, 'selected_track_count': 129, 'excluded_track_count': 1,
           'duplicate_tracks': source['summary']['duplicate_tracks'], 'selected_album_count': len(albums),
           'total_weight': 129, 'status_counts': dict(Counter(row['status'] for row in confirmed_tracks)),
           'versions_confirmed': True, 'dataset_final': True, 'metadata_coverage_complete_for_selected_tracks': True,
           'selection_code': SELECTION_CODE, 'confirmed_group_count': 13, 'confirmed_group_track_count': len(selection_by_original),
           'assignment_policy': 'User selected 02 B and all other numbered options A, accepted the original formal album preference, and explicitly excluded comehelpglo.',
           'source': source['summary']['source'], 'created_at': now}
selection_output = {'selection_code': SELECTION_CODE, 'interpretation': '02 B; 01 and 03-13 A', 'versions_confirmed': True,
                    'selections': selections, 'excluded_tracks': [{'original': EXCLUDED_ORIGINAL, 'reason': excluded_tracks[0]['excluded_reason']}],
                    'inputs': input_provenance, 'created_at': now}
confirmed_output = {'summary': summary, 'source_unique_track_count': 130, 'source_nonempty_line_count': 131,
                    'selected_track_count': 129, 'selection_code': SELECTION_CODE, 'selections': selections,
                    'tracks': confirmed_tracks, 'excluded_tracks': excluded_tracks, 'albums': albums,
                    'inputs': input_provenance}
outputs = {'confirmed_matches.json': confirmed_output,
           'confirmed_album_weights.json': {'summary': summary, 'selection_code': SELECTION_CODE, 'selections': selections, 'albums': albums},
           'user_album_selections.json': selection_output}
for filename, value in outputs.items():
    (ROOT / filename).write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
for path in input_paths:
    assert digest(path) == input_provenance[path.name]['sha256'], f'Input unexpectedly changed: {path}'
print(json.dumps({'selected_tracks': len(confirmed_tracks), 'selected_albums': len(albums), 'total_weight': sum(a['count'] for a in albums), 'excluded_tracks': len(excluded_tracks), 'selections': [(s['number'], s['label'], s['collectionId']) for s in selections], 'outputs': [str(ROOT / name) for name in outputs]}, ensure_ascii=False, indent=2))
