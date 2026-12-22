"""OSM US Layercake is a compact distribution of the same OSM tags and geometries."""
import datetime as dt
import hashlib
import json
from pathlib import Path
import sqlite3
import zlib


def text(value):
    return value[0] if isinstance(value, list) and value else value if isinstance(value, str) else None


def normalized(row):
    names = dict(row.get('names') or {})
    return {'source': 'osm', 'external_id': row['type'] + '/' + str(row['id']),
            'feature': 'admin:' + str(row['admin_level']) if row.get('admin_level') else 'place:' + str(row.get('place')),
            'source_version': str(row.get('version', '')), 'name_local': text(row.get('name')),
            'name_cn': text(names.get('zh-Hans')) or text(names.get('zh-CN')) or text(names.get('zh')),
            'name_en': text(names.get('en'))}


def valid_geometry(binary):
    from shapely import wkb
    from shapely.errors import GEOSException
    if not binary:
        return None
    try:
        geometry = wkb.loads(binary)
        if geometry is not None and not geometry.is_empty and geometry.is_valid:
            return geometry
    except (GEOSException, ValueError, TypeError):
        pass
    return None


def pack_geometry(geometry, binary):
    # OSM coordinates are integer multiples of 1e-7 degrees. Fall back to WKB
    # whenever that representation would change even one coordinate.
    import numpy as np
    import shapely
    if geometry.geom_type not in ('Polygon', 'MultiPolygon') or geometry.has_z:
        return b'W' + zlib.compress(binary, 1)
    kind, coords, offsets = shapely.to_ragged_array([geometry])
    scaled = np.rint(coords * 1e7).astype('<i4')
    if not np.array_equal(scaled / 1e7, coords):
        return b'W' + zlib.compress(binary, 1)
    delta = np.diff(scaled, axis=0, prepend=np.zeros((1, 2), dtype='<i4'))
    header = np.array([int(kind), len(offsets), *(len(a) for a in offsets)], dtype='<i4')
    packed = header.tobytes() + b''.join(a.astype('<i4').tobytes() for a in offsets)
    return b'D' + zlib.compress(packed + delta.astype('<i4').tobytes(), 1)


def unpack_geometry(binary):
    import numpy as np
    import shapely
    raw = zlib.decompress(binary[1:])
    if binary[:1] == b'W':
        return shapely.from_wkb(raw)
    values = np.frombuffer(raw, dtype='<i4')
    start = 2 + values[1]
    offsets = []
    for length in values[2:start]:
        offsets.append(values[start:start+length])
        start += length
    coords = np.cumsum(values[start:].reshape(-1, 2), axis=0, dtype='<i4') / 1e7
    return shapely.from_ragged_array(shapely.GeometryType(values[0]), coords, tuple(offsets))[0]


def ensure_index(request, downloads, directory):
    directory.mkdir(parents=True, exist_ok=True)
    today = dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%d')
    registry = json.loads(Path(request['layercake_registry']).read_text())
    registry_hash = hashlib.sha256(json.dumps(registry['countries'], sort_keys=True).encode()).hexdigest()
    meta_path = directory / 'index.meta.json'
    old = json.loads(meta_path.read_text()) if meta_path.exists() else {}
    database = directory / 'index.sqlite'
    known = set(registry['known_ids'])
    if request.get('cache_only'):
        if not database.exists() or old.get('registry') != registry_hash or not known.issubset(set(old.get('known_ids', []))):
            raise ValueError('OSM 缓存索引与当前国家目录不一致')
        return database, old
    if old.get('checked_on') == today and old.get('registry') == registry_hash and known.issubset(set(old.get('known_ids', []))) and database.exists():
        return database, old
    versions = {}
    for layer in ('boundaries', 'settlements'):
        url = 'https://data.openstreetmap.us/layercake/' + layer + '.parquet'
        probe = downloads.get(url, directory / 'probe.bin', headers={'Range': 'bytes=0-3'})
        headers = downloads.last_headers
        length = int(headers['Content-Range'].split('/')[-1])
        signature = {'etag': headers['ETag'], 'bytes': length, 'last_modified': headers.get('Last-Modified')}
        target = directory / (layer + '.parquet')
        previous = directory / (layer + '.meta.json')
        cached = json.loads(previous.read_text()) if previous.exists() else {}
        if not target.exists() or target.stat().st_size != length or cached.get('etag') != signature['etag']:
            downloads.get(url, target, headers={'Range': 'bytes=0-'})
            previous.write_text(json.dumps(signature))
        versions[layer] = signature
    if old.get('versions') == versions and old.get('registry') == registry_hash and known.issubset(set(old.get('known_ids', []))) and database.exists():
        old['checked_on'] = today
        meta_path.write_text(json.dumps(old))
        return database, old
    return build_index(directory, registry, versions, today)


def build_index(directory, registry, versions, today):
    import pyarrow as pa
    import pyarrow.compute as pc
    import pyarrow.parquet as pq
    from shapely import prepared
    from shapely.strtree import STRtree
    database = directory / 'index.sqlite'
    meta_path = directory / 'index.meta.json'
    known = set(registry['known_ids'])
    registry_hash = hashlib.sha256(json.dumps(registry['countries'], sort_keys=True).encode()).hexdigest()
    invalid_roots = []
    invalid_boundaries = {}
    boundaries = pq.ParquetFile(directory / 'boundaries.parquet')
    roots_by_id = {str(c['osm_id']): c['iso'] for c in registry['countries'] if c.get('osm_id')}
    wanted = {c['iso'] for c in registry['countries']}
    roots = {}
    columns = ['type', 'id', 'boundary', 'admin_level', 'ISO3166-1:alpha2', 'geometry']
    for batch in boundaries.iter_batches(batch_size=1024, columns=columns):
        for row in batch.to_pylist():
            iso = roots_by_id.get(str(row['id'])) if row['type'] == 'relation' else None
            if not iso and row.get('ISO3166-1:alpha2') in wanted:
                iso = row['ISO3166-1:alpha2']
            if not iso or row.get('boundary') != 'administrative':
                continue
            if not str(row.get('admin_level') or '').isdigit():
                continue
            geometry = valid_geometry(row.get('geometry'))
            if geometry is None:
                invalid_roots.append(iso)
                continue
            preferred = row['type'] == 'relation' and str(row['id']) in roots_by_id
            if iso not in roots or preferred:
                roots[iso] = (row['type'] + '/' + str(row['id']), int(row['admin_level'] or 2), geometry, row['geometry'])
    if not roots:
        raise ValueError('OSM 专题文件没有可识别的国家根节点')
    isos = list(roots)
    root_shapes = [roots[iso][2] for iso in isos]
    root_index = STRtree(root_shapes)
    root_prepared = [prepared.prep(g) for g in root_shapes]
    root_by_key = {v[0]: iso for iso, v in roots.items()}
    temp = directory / 'index.new.sqlite'
    temp.unlink(missing_ok=True)
    db = sqlite3.connect(temp)
    db.executescript('PRAGMA page_size=1024; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; CREATE TABLE records(key TEXT PRIMARY KEY,country TEXT,payload TEXT,geometry BLOB); CREATE INDEX country_idx ON records(country); CREATE TABLE roots(country TEXT PRIMARY KEY,key TEXT,level INTEGER,geometry BLOB);')
    for iso, (key, level, geometry, binary) in roots.items():
        db.execute('INSERT INTO roots VALUES(?,?,?,?)', (iso, key, level, binary))
    def add(row, is_boundary):
        if is_boundary and (row.get('boundary') != 'administrative' or not str(row.get('admin_level', '')).isdigit()):
            return
        record = normalized(row)
        if is_boundary:
            record['native_level'] = int(row['admin_level'])
        geometry = valid_geometry(row.get('geometry'))
        if geometry is None:
            if is_boundary and str(row['id']) in known:
                invalid_boundaries[record['external_id']] = record.get('name_local')
            return
        key = record['external_id']
        iso = root_by_key.get(key)
        if not iso:
            candidates = [int(i) for i in root_index.query(geometry) if root_prepared[int(i)].covers(geometry)]
            if candidates:
                iso = isos[min(candidates, key=lambda i: root_shapes[i].area)]
        db.execute('INSERT OR REPLACE INTO records VALUES(?,?,?,?)', (key, iso, json.dumps(record, ensure_ascii=False), pack_geometry(geometry, row['geometry'])))
    for batch in boundaries.iter_batches(batch_size=512):
        for row in batch.to_pylist():
            add(row, True)
        db.commit()
    settlements = pq.ParquetFile(directory / 'settlements.parquet')
    ids = pa.array([int(id_) for id_ in known if id_.isdigit()], type=pa.int64())
    for batch in settlements.iter_batches(batch_size=8192):
        matched = batch.filter(pc.is_in(batch.column(batch.schema.get_field_index('id')), value_set=ids))
        for row in matched.to_pylist():
            add(row, False)
        db.commit()
    db.close()
    temp.replace(database)
    meta = {'invalid_boundaries': invalid_boundaries, 'compressed': True, 'invalid_roots': sorted(set(invalid_roots)), 'provider': 'OpenStreetMap US Layercake', 'versions': versions, 'checked_on': today, 'registry': registry_hash, 'known_ids': sorted(known)}
    meta_path.write_text(json.dumps(meta))
    return database, meta


def collect(request, downloads, cache, out, emit):
    from shapely import wkb
    directory = cache.parent.parent / 'layercake'
    database, meta = ensure_index(request, downloads, directory)
    def decode(binary):
        return unpack_geometry(binary) if meta.get('compressed') else wkb.loads(binary)
    db = sqlite3.connect(database)
    try:
        root = db.execute('SELECT key,level,geometry FROM roots WHERE country=?', (request['country'],)).fetchone()
        if not root:
            return {'provider': meta['provider'], 'versions': meta['versions'], 'root_missing': True, 'records': 0, 'sequence': 0, 'latest': 0}
        records = {key: (json.loads(payload), decode(binary)) for key, payload, binary in db.execute('SELECT key,payload,geometry FROM records WHERE country=?', (request['country'],))}
        known = set(request.get('osm_ids', []))
        # A present source object outside the expected root is a conflict, never a silent deletion.
        for id_ in known:
            for kind in ('node', 'way', 'relation'):
                key = kind + '/' + id_
                if key in records:
                    continue
                row = db.execute('SELECT payload,geometry FROM records WHERE key=?', (key,)).fetchone()
                if not row and key in meta.get('invalid_boundaries', {}):
                    records[key] = ({'source': 'osm', 'external_id': key, 'name_local': meta['invalid_boundaries'][key], 'issue': 'OSM 对象存在但边界几何无效'}, None)
                if row:
                    value = json.loads(row[0]); value['issue'] = 'OSM 对象的国家归属或边界与本地不同'
                    records[key] = (value, None)
        polygons = [(r, g) for r, g in records.values() if r.get('native_level') and g is not None]
        places = [(r, g) for r, g in records.values() if not r.get('native_level') or g is None]
        root_record = {'external_id': root[0], 'native_level': root[1], 'source': 'osm'}
        # Index membership already proves full containment in this exact country geometry.
        count = emit(request, polygons, places, root_record, wkb.loads(root[2]), out, country_verified=True)
        return {'provider': meta['provider'], 'versions': meta['versions'], 'timestamp': meta['versions']['boundaries']['last_modified'], 'records': count, 'sequence': 0, 'latest': 0}
    finally:
        db.close()
