"""Build a country snapshot from free GeoNames/OSM downloads. No business DB writes."""
import datetime as dt
import fcntl
import gzip
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import shutil
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile


class Downloads:
    def __init__(self, directory, budget):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.budget = budget
        self.used = 0
        (self.directory / "download-bytes.txt").write_text("0")

    def get(self, url, target=None, headers=None):
        for attempt in range(3):
            try:
                return self._get(url, target, headers)
            except (OSError, http.client.HTTPException) as error:
                if isinstance(error, urllib.error.HTTPError) and error.code < 500 and error.code not in (408, 429):
                    raise
                if attempt == 2:
                    raise
                time.sleep(2 ** attempt)

    def _get(self, url, target=None, headers=None):
        target = Path(target) if target else self.directory / "response.tmp"
        part = target.with_suffix(target.suffix + ".part")
        checkpoint = Path(str(part) + '.meta.json')
        full = (headers or {}).get('Range') in (None, 'bytes=0-')
        previous, offset = {}, 0
        if full and part.exists() and checkpoint.exists():
            previous = json.loads(checkpoint.read_text())
            size, total = part.stat().st_size, previous.get('total', 0)
            if previous.get('url') == url and (previous.get('etag') or previous.get('modified')) and 0 < size <= total:
                offset = min(size, total - 1)
        request_headers = {"User-Agent": "region-overseas-sync/2.0", **(headers or {})}
        if offset:
            request_headers.update({'Range': 'bytes=' + str(offset) + '-', 'If-Range': previous.get('etag') or previous['modified']})
        req = urllib.request.Request(url, headers=request_headers)
        with urllib.request.urlopen(req, timeout=90) as response:
            self.last_headers = response.headers
            length = int(response.headers.get("Content-Length", "0"))
            ranged = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', response.headers.get('Content-Range', ''))
            total = int(ranged[3]) if ranged else length
            if offset and response.status == 206:
                if not ranged or int(ranged[1]) != offset or total != previous['total'] or (previous.get('etag') and response.headers.get('ETag', previous['etag']) != previous['etag']):
                    raise IOError('续传范围或来源版本不匹配')
            else:
                offset = 0
            if length > self.budget - self.used:
                raise RuntimeError("DOWNLOAD_BUDGET: 文件超过剩余下载额度")
            before = self.used
            with part.open('r+b' if offset else 'wb') as out:
                out.seek(offset)
                out.truncate()
                if full and total and (response.headers.get('ETag') or response.headers.get('Last-Modified')):
                    dump_json(checkpoint, {'url': url, 'total': total, 'etag': response.headers.get('ETag'), 'modified': response.headers.get('Last-Modified')})
                else:
                    checkpoint.unlink(missing_ok=True)
                while True:
                    chunk = response.read(min(1024 * 1024, self.budget - self.used + 1))
                    if not chunk:
                        break
                    self.used += len(chunk)
                    (self.directory / "download-bytes.txt").write_text(str(self.used))
                    if self.used > self.budget:
                        raise RuntimeError("DOWNLOAD_BUDGET: 已达到下载额度")
                    out.write(chunk)
            if length and self.used - before != length:
                raise IOError('下载不完整: 实际字节数与 Content-Length 不一致')
            if full and total and part.stat().st_size != total:
                raise IOError('下载不完整: 文件尚未达到来源完整大小')
            part.replace(target)
            checkpoint.unlink(missing_ok=True)
            return target

    def text(self, url):
        return self.get(url).read_text()


def dump_json(path, value):
    tmp = Path(str(path) + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False))
    tmp.replace(path)


def cached(downloads, url, path):
    path = Path(path)
    if not path.exists():
        downloads.get(url, path)
    return path


def zip_lines(path):
    with zipfile.ZipFile(path) as archive:
        names = [n for n in archive.namelist() if n.endswith(".txt") and Path(n).name.lower() not in ("readme.txt", "license.txt")]
        if len(names) != 1:
            raise ValueError("ZIP 文件必须包含一个 TSV 文件")
        with archive.open(names[0]) as raw:
            for line in io.TextIOWrapper(raw, encoding="utf-8"):
                yield line.rstrip("\r\n").split("\t")


def geo_record(row):
    if len(row) != 19 or not row[0].isdigit() or not re.fullmatch(r"[A-Z]{2}", row[8]):
        raise ValueError("GeoNames 主记录格式错误")
    lat, lng = float(row[4]), float(row[5])
    if not (-90 <= lat <= 90 and -180 <= lng <= 180):
        raise ValueError("GeoNames 坐标错误")
    return {"source": "geonames", "external_id": row[0], "feature": row[7],
            "country": row[8], "admin": row[10:14], "name_local": row[1],
            "lat": lat, "lng": lng, "source_version": row[18]}


def useful_geo(row, known):
    return row[6] == "A" and re.fullmatch(r"ADM[1-5]", row[7]) or row[0] in known


def geo_snapshot(request, downloads, cache, out):
    country = request["country"]
    base = request.get("geonames_url", "https://download.geonames.org/export/dump/")
    index_path = cache.parent.parent / 'geonames-index.html'
    if not index_path.exists() or dt.datetime.now().timestamp() - index_path.stat().st_mtime > 3600:
        downloads.get(base, index_path)
    index = index_path.read_text()
    dates = re.findall(r'href="modifications-(\d{4}-\d{2}-\d{2})\.txt"', index)
    if not dates:
        raise ValueError("未找到 GeoNames 增量日期")
    day = max(dates)
    country_info_path = cache.parent.parent / 'country-info.txt'
    if not country_info_path.exists() or dt.datetime.now().timestamp() - country_info_path.stat().st_mtime > 86400:
        downloads.get(base + 'countryInfo.txt', country_info_path)
    country_info = next((line.split('\t') for line in country_info_path.read_text().splitlines() if line.startswith(country + '\t')), None)
    country_root_id = country_info[16] if country_info and len(country_info) > 16 else None
    known = set(request.get("geonames_ids", []))
    if country_root_id:
        known.add(country_root_id)
    db = sqlite3.connect(cache / "geonames.sqlite")
    try:
        db.executescript("CREATE TABLE IF NOT EXISTS records(id TEXT PRIMARY KEY, payload TEXT);"
                         "CREATE TABLE IF NOT EXISTS names(id TEXT PRIMARY KEY, geo TEXT, lang TEXT, name TEXT, preferred INTEGER, historic INTEGER);"
                         "CREATE INDEX IF NOT EXISTS name_geo ON names(geo);"
                         "CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT);")
        previous = db.execute("SELECT value FROM meta WHERE key='day'").fetchone()
        previous = previous[0] if previous else None
        refreshed = db.execute("SELECT value FROM meta WHERE key='full'").fetchone()
        reset = (not previous or (dt.date.fromisoformat(day) - dt.date.fromisoformat(previous)).days not in (0, 1)
                 or not refreshed or (dt.date.fromisoformat(day) - dt.date.fromisoformat(refreshed[0])).days >= 30)
        if country_root_id and not db.execute("SELECT 1 FROM records WHERE id=?", (country_root_id,)).fetchone():
            reset = True
        deleted = {}
        def add(row):
            record = geo_record(row)
            if record["country"] == country and useful_geo(row, known):
                db.execute("INSERT OR REPLACE INTO records VALUES(?,?)", (row[0], json.dumps(record, ensure_ascii=False)))
        def add_name(row):
            if len(row) < 8 or not row[0].isdigit() or not row[1].isdigit():
                raise ValueError("GeoNames 名称记录格式错误")
            if row[2] in ("en", "zh", "zh-CN", "zh-Hans", "zh-Hant") and row[7] != "1":
                db.execute("INSERT OR REPLACE INTO names VALUES(?,?,?,?,?,?)", (row[0], row[1], row[2], row[3], int(row[4] == "1"), 0))
            else:
                db.execute("DELETE FROM names WHERE id=?", (row[0],))
        if reset:
            db.execute("DELETE FROM records")
            db.execute("DELETE FROM names")
            file = downloads.get(base + country + ".zip", cache / "country.zip")
            count = 0
            for row in zip_lines(file):
                add(row)
                count += 1
            if not count:
                raise ValueError("GeoNames 国家文件为空")
            names = downloads.get(base + "alternatenames/" + country + ".zip", cache / "names.zip")
            for row in zip_lines(names):
                add_name(row)
            db.execute("INSERT OR REPLACE INTO meta VALUES('full',?)", (day,))
        if reset or previous != day:
            global_cache = cache.parent.parent / "geonames-daily"
            global_cache.mkdir(exist_ok=True)
            for kind in ("modifications", "deletes", "alternateNamesModifications", "alternateNamesDeletes"):
                file = cached(downloads, base + kind + "-" + day + ".txt", global_cache / (kind + "-" + day + ".txt"))
                for line in file.read_text().splitlines():
                    row = line.split("\t")
                    if kind == "modifications":
                        # A record moving out of this country must disappear from its source cache.
                        record = geo_record(row)
                        if record["country"] != country or not useful_geo(row, known):
                            db.execute("DELETE FROM records WHERE id=?", (row[0],))
                        else:
                            add(row)
                    elif kind == "deletes":
                        if len(row) < 3 or not row[0].isdigit():
                            raise ValueError("GeoNames 删除记录格式错误")
                        deleted[row[0]] = row[2]
                        db.execute("DELETE FROM records WHERE id=?", (row[0],))
                    elif kind == "alternateNamesModifications":
                        add_name(row)
                    else:
                        db.execute("DELETE FROM names WHERE id=?", (row[0],))
            db.execute("INSERT OR REPLACE INTO meta VALUES('day',?)", (day,))
        db.commit()
        records = {id_: json.loads(payload) for id_, payload in db.execute("SELECT id,payload FROM records")}
        # Native admin-code tuples identify parents; names and numeric prefixes do not.
        admin_index = {}
        for record in records.values():
            if re.fullmatch(r"ADM[1-4]", record["feature"]):
                level = int(record["feature"][-1])
                key = tuple(record["admin"][:level])
                admin_index.setdefault(key, []).append(record["external_id"])
        for id_, record in records.items():
            names = list(db.execute("SELECT lang,name,preferred FROM names WHERE geo=? ORDER BY preferred DESC,CASE lang WHEN 'zh-Hans' THEN 0 WHEN 'zh-CN' THEN 1 WHEN 'zh' THEN 2 ELSE 3 END,id", (id_,)))
            for lang, name, preferred in names:
                key = "name_en" if lang == "en" else "name_cn"
                if key not in record:
                    record[key] = name
            if id_ == country_root_id:
                record['is_country'] = True
                record['name_en'] = record.get('name_en') or country_info[4]
                record['region_code'] = country_info[1]
                phones = ','.join(''.join(c for c in item if c.isdigit()) for item in country_info[12].replace(' and ', ',').split(','))
                if phones and len(phones) <= 32:
                    record['phone_code'] = phones
                out.write(json.dumps(record, ensure_ascii=False) + '\n')
                continue
            feature = record["feature"]
            level = int(feature[-1]) if re.fullmatch(r"ADM[1-5]", feature) else 5
            parents = []
            for n in range(min(level - 1, 4), 0, -1):
                if all(record["admin"][:n]):
                    parents = admin_index.get(tuple(record["admin"][:n]), [])
                    if parents:
                        break
            record["parent"] = "geonames:" + parents[0] if len(parents) == 1 else None
            record["parent_is_country"] = level == 1
            if level > 1 and len(parents) != 1:
                record["issue"] = "无法唯一确定 GeoNames 行政父级"
            out.write(json.dumps(record, ensure_ascii=False) + "\n")
        for id_ in known - records.keys():
            out.write(json.dumps({"source": "geonames", "external_id": id_, "deleted": True,
                                  "issue": deleted.get(id_, "最新国家快照没有该对象，需要核对撤销或迁移")}, ensure_ascii=False) + "\n")
        return {"date": day, "records": len(records), "baseline_rebuilt": reset}
    finally:
        db.close()


def state(downloads, url):
    text = downloads.text(url)
    seq = re.search(r"^sequenceNumber=(\d+)$", text, re.M)
    stamp = re.search(r"^timestamp=(.+)$", text, re.M)
    if not seq or not stamp:
        raise ValueError("OSM 增量状态格式错误")
    return int(seq[1]), stamp[1].replace("\\:", ":")


def osm_snapshot(request, downloads, cache, out):
    import osmium
    from osmium.replication.utils import get_replication_header
    from shapely import wkb
    from shapely.strtree import STRtree
    from shapely.geometry import Point
    index_url = request.get("osm_index_url", "https://download.geofabrik.de/index-v1-nogeom.json")
    index_file = cache.parent.parent / ("osm-index-" + dt.datetime.now(dt.timezone.utc).strftime("%Y%m%d") + ".json")
    index = json.loads(cached(downloads, index_url, index_file).read_text())
    extract = request.get("osm_extract")
    matches = [f["properties"] for f in index["features"] if
               (f["properties"].get("id") == extract if extract else request["country"] in f["properties"].get("iso3166-1:alpha2", []))]
    if len(matches) != 1 or not all(k in matches[0]["urls"] for k in ("pbf", "updates")):
        raise ValueError("无法唯一确定 OSM 地区下载包，请配置 osm_extract")
    urls = matches[0]["urls"]
    latest, timestamp = state(downloads, urls["updates"].rstrip("/") + "/state.txt")
    pbf = cache / "region.osm.pbf"
    if not pbf.exists():
        downloads.get(urls["pbf"], pbf)
    header = get_replication_header(str(pbf))
    if header.sequence is None or not header.url:
        raise ValueError("OSM PBF 缺少增量序列头")
    if header.url.rstrip("/").replace("http://", "https://") != urls["updates"].rstrip("/").replace("http://", "https://"):
        raise ValueError("OSM 快照与增量来源不匹配，请删除该国家缓存后重建")
    if latest < header.sequence:
        raise ValueError("OSM 来源序列回退，停止同步")
    if latest - header.sequence > 90:
        downloads.get(urls["pbf"], pbf)
        header = get_replication_header(str(pbf))
    target = min(latest, header.sequence + 14)
    if target > header.sequence:
        changes = osmium.MergeInputReader()
        buffered = 0
        for sequence in range(header.sequence + 1, target + 1):
            padded = f"{sequence:09d}"
            suffix = "/".join((padded[:3], padded[3:6], padded[6:])) + ".osc.gz"
            file = cached(downloads, urls["updates"].rstrip("/") + "/" + suffix, cache / (str(sequence) + ".osc.gz"))
            changes.add_file(str(file))
            buffered += file.stat().st_size
            if buffered >= request.get("osm_diff_buffer_bytes", 32 * 1024 * 1024):
                target = sequence
                break
        _, target_timestamp = state(downloads, urls["updates"].rstrip("/") + "/" + "/".join((f"{target:09d}"[:3], f"{target:09d}"[3:6], f"{target:09d}"[6:])) + ".state.txt")
        reader = osmium.io.Reader(str(pbf))
        new_header = osmium.io.Header()
        new_header.set("osmosis_replication_base_url", urls["updates"])
        new_header.set("osmosis_replication_sequence_number", str(target))
        new_header.set("osmosis_replication_timestamp", target_timestamp)
        temp = cache / "updated.osm.pbf"
        temp.unlink(missing_ok=True)
        writer = osmium.io.Writer(str(temp), new_header)
        try:
            changes.apply_to_reader(reader, writer, False)
        finally:
            reader.close()
            writer.close()
        temp.replace(pbf)
        for sequence in range(header.sequence + 1, target + 1):
            (cache / (str(sequence) + ".osc.gz")).unlink(missing_ok=True)
        header = get_replication_header(str(pbf))
    known = set(request.get("osm_ids", []))
    typed_known = set(request.get("osm_keys", []))
    typed_numbers = {key.split("/")[-1] for key in typed_known}
    polygons, places = [], []
    geometry_factory = osmium.geom.WKBFactory()
    class Handler(osmium.SimpleHandler):
        def node(self, node):
            if str(node.id) in known and node.location.valid() and ("node/" + str(node.id) in typed_known or str(node.id) not in typed_numbers):
                tags = dict(node.tags)
                if tags.get("place"):
                    places.append(({"source": "osm", "external_id": "node/" + str(node.id),
                                    "feature": "place:" + tags["place"], "source_version": str(node.version),
                                    "name_local": tags.get("name"), "name_cn": tags.get("name:zh-Hans") or tags.get("name:zh"),
                                    "name_en": tags.get("name:en"), "lat": node.location.lat, "lng": node.location.lon}, Point(node.location.lon, node.location.lat)))
        def area(self, area):
            tags = dict(area.tags)
            if tags.get("boundary") != "administrative" or not tags.get("admin_level", "").isdigit():
                return
            native = int(tags["admin_level"])
            if not 2 <= native <= 12:
                return
            id_ = ("way/" if area.from_way() else "relation/") + str(area.orig_id())
            if area.from_way() and not tags.get("name") and str(area.orig_id()) not in known:
                return
            record = {"source": "osm", "external_id": id_, "feature": "admin:" + str(native),
                      "source_version": str(area.version), "native_level": native,
                      "name_local": tags.get("name"), "name_cn": tags.get("name:zh-Hans") or tags.get("name:zh"),
                      "name_en": tags.get("name:en"), "geonames_id": tags.get("geonames:id"),
                      "country": tags.get("ISO3166-1:alpha2")}
            try:
                geometry = wkb.loads(geometry_factory.create_multipolygon(area), hex=True)
                if geometry is None or not geometry.is_valid or geometry.is_empty:
                    raise ValueError("invalid boundary")
                polygons.append((record, geometry))
            except Exception:
                if str(area.orig_id()) in known:
                    record["issue"] = "OSM 边界几何无效"
                    places.append((record, None))
    # Node location index is disk-backed to keep country extracts out of Python's heap.
    Handler().apply_file(str(pbf), locations=True, idx="sparse_file_array")
    roots = [(r, g) for r, g in polygons if r["native_level"] == 2 and
             (r["external_id"] == "relation/" + str(request.get("country_osm_id")) or r["country"] == request["country"])]
    if len(roots) != 1:
        raise ValueError("无法唯一确定目标国家 OSM 边界，不能依据下载包文件名猜测归属")
    root_record, root_geometry = roots[0]
    count = emit_osm(request, polygons, places, root_record, root_geometry, out)
    return {"sequence": header.sequence, "timestamp": str(header.timestamp), "latest": latest, "records": count}


def emit_osm(request, polygons, places, root_record, root_geometry, out, country_verified=False):
    from shapely import prepared
    from shapely.strtree import STRtree
    known = set(request.get("osm_ids", []))
    typed_known = set(request.get("osm_keys", []))
    typed_numbers = {key.split("/")[-1] for key in typed_known}
    tree = STRtree([g for _, g in polygons])
    prepared_polygons = [prepared.prep(g) for _, g in polygons]
    prepared_root = prepared.prep(root_geometry)
    seen, seen_typed = set(), set()
    for record, geometry in polygons + places:
        if record["external_id"] == root_record["external_id"]:
            continue
        if geometry is not None and not country_verified and not prepared_root.covers(geometry):
            continue
        seen.add(record["external_id"].split("/")[1])
        seen_typed.add(record["external_id"])
        if geometry is not None:
            point = geometry.representative_point()
            # Representative points are display coordinates, never proof of polygon containment.
            record.setdefault("lat", point.y)
            record.setdefault("lng", point.x)
            parents = [(r, g) for i in tree.query(geometry) for r, g in [polygons[int(i)]]
                       if r["native_level"] < record.get("native_level", 99) and
                       ((country_verified and r['external_id'] == root_record['external_id']) or prepared_polygons[int(i)].covers(geometry))]
            parents.sort(key=lambda p: (-p[0]["native_level"], p[1].area))
            if parents and (len(parents) == 1 or parents[0][0]["native_level"] != parents[1][0]["native_level"]):
                record["parent"] = "osm:" + parents[0][0]["external_id"]
                record["parent_is_country"] = parents[0][0]["external_id"] == root_record["external_id"]
            else:
                record["issue"] = "无法唯一确定 OSM 行政父级"
        out.write(json.dumps(record, ensure_ascii=False) + "\n")
    for key in typed_known - seen_typed:
        out.write(json.dumps({"source": "osm", "external_id": key, "deleted": True,
                              "issue": "最新 OSM 快照没有该类型的对象，需要核对删除或重建"}, ensure_ascii=False) + "\n")
    for id_ in known - seen - typed_numbers:
        out.write(json.dumps({"source": "osm", "external_id": "unknown/" + id_, "deleted": True,
                              "issue": "最新 OSM 快照没有该对象，可能删除、重建或移出下载范围"}, ensure_ascii=False) + "\n")
    return len(seen)


def main():
    request_path = Path(sys.argv[1])
    request = json.loads(request_path.read_text())
    if not re.fullmatch(r"[A-Z]{2}", request.get("country", "")):
        raise ValueError("国家代码错误")
    out_dir = request_path.parent
    cache = Path(request["cache_directory"])
    cache.mkdir(parents=True, exist_ok=True)
    # Reusing an immutable previous OSM file and a checksum-verified GeoNames file
    # needs no writer lock. Never mix a new manifest with old snapshot bytes.
    if request.get('cache_only') and request.get('previous_snapshot'):
        previous = Path(request['previous_snapshot'])
        if (previous / 'manifest.json').exists() and (previous / 'request.json').exists():
            old = json.loads((previous / 'request.json').read_text())
            osm = json.loads((previous / 'manifest.json').read_text())['sources']['osm']
            index = json.loads((cache.parent / 'layercake' / 'index.meta.json').read_text())
            same_ids = all(sorted(old.get(k, [])) == sorted(request.get(k, [])) for k in ('osm_ids', 'osm_keys'))
            if same_ids and not osm.get('root_missing') and old['country'] == request['country'] and osm.get('versions') == index['versions']:
                geo = json.loads((cache / 'geonames' / 'snapshot.meta.json').read_text())
                for source, file, meta in [('geonames', cache / 'geonames' / 'snapshot.jsonl', geo), ('osm', previous / 'osm.jsonl', osm)]:
                    target = out_dir / (source + '.jsonl')
                    shutil.copyfile(file, target)
                    if hashlib.sha256(target.read_bytes()).hexdigest() != meta['sha256']:
                        raise ValueError('海外快照校验失败')
                    dump_json(out_dir / (source + '.meta.json'), meta)
                dump_json(out_dir / 'manifest.json', {'sources': {'geonames': geo, 'osm': osm}, 'cache_only': True, 'download_bytes': 0})
                return
    # A crashed Node parent may leave its worker alive; the file lock protects shared caches.
    with (cache.parent / ".collector.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        downloads = Downloads(out_dir, request["download_budget"])
        manifest = {"sources": {}, "download_bytes": 0, "cache_only": bool(request.get("cache_only"))}
        try:
            sources = [('geonames', geo_snapshot)]
            if request.get('authority') == 'geonames':
                manifest['authority'] = 'geonames'
            else:
                sources.append(('osm', osm_snapshot))
            for source, collect in sources:
                directory = cache / source
                directory.mkdir(exist_ok=True)
                target = out_dir / (source + ".jsonl")
                # Completed source files remain reusable when the other source fails.
                meta = out_dir / (source + ".meta.json")
                if meta.exists() and target.exists():
                    previous_meta = json.loads(meta.read_text())
                    if not previous_meta.get('root_missing') and hashlib.sha256(target.read_bytes()).hexdigest() == previous_meta['sha256']:
                        manifest["sources"][source] = previous_meta
                        continue
                cached_output, cached_meta = directory / "snapshot.jsonl", directory / "snapshot.meta.json"
                if source == 'geonames' and request.get('cache_only'):
                    saved = json.loads(cached_meta.read_text())
                    if hashlib.sha256(cached_output.read_bytes()).hexdigest() != saved['sha256']:
                        raise ValueError('GeoNames 缓存校验失败')
                    shutil.copyfile(cached_output, target)
                    dump_json(meta, saved)
                    manifest['sources'][source] = saved
                    continue
                if source == "geonames" and request.get("geonames_scheduled") and cached_meta.exists() and cached_output.exists():
                    saved = json.loads(cached_meta.read_text())
                    due = request.get("geonames_due_at")
                    if (not due or dt.datetime.fromisoformat(saved["collected_at"]) >= dt.datetime.fromisoformat(due.replace("Z", "+00:00"))) and hashlib.sha256(cached_output.read_bytes()).hexdigest() == saved["sha256"]:
                        shutil.copyfile(cached_output, target)
                        dump_json(meta, saved)
                        manifest["sources"][source] = saved
                        continue
                if source == "osm" and cached_meta.exists() and cached_output.exists():
                    saved = json.loads(cached_meta.read_text())
                    age = dt.datetime.now(dt.timezone.utc) - dt.datetime.fromisoformat(saved["collected_at"])
                    known_hash = hashlib.sha256(json.dumps([sorted(request.get("osm_ids", [])), sorted(request.get("osm_keys", []))]).encode()).hexdigest()
                    if not request.get("osm_force") and saved.get("source_mode", "geofabrik") == request.get("osm_source", "geofabrik") and ( (not request.get("osm_due_at") or dt.datetime.fromisoformat(saved["collected_at"]) >= dt.datetime.fromisoformat(request["osm_due_at"].replace("Z", "+00:00"))) if request.get("osm_scheduled") else age.days < request.get("osm_interval_days", 7)) and saved["sequence"] == saved["latest"] and saved.get("known_ids_hash") == known_hash and hashlib.sha256(cached_output.read_bytes()).hexdigest() == saved["sha256"]:
                        shutil.copyfile(cached_output, target)
                        dump_json(meta, saved)
                        manifest["sources"][source] = saved
                        continue
                with target.with_suffix(".part").open("w") as out:
                    if source == "osm" and request.get("osm_source") == "layercake":
                        from overseas_layercake import collect as collect_layercake
                        result = collect_layercake(request, downloads, directory, out, emit_osm)
                    else:
                        result = collect(request, downloads, directory, out)
                target.with_suffix(".part").replace(target)
                result["sha256"] = hashlib.sha256(target.read_bytes()).hexdigest()
                result["collected_at"] = dt.datetime.now(dt.timezone.utc).isoformat()
                if source == "osm":
                    result["source_mode"] = request.get("osm_source", "geofabrik")
                    result["known_ids_hash"] = hashlib.sha256(json.dumps([sorted(request.get("osm_ids", [])), sorted(request.get("osm_keys", []))]).encode()).hexdigest()
                dump_json(meta, result)
                if not result.get('root_missing') and not request.get('cache_only'):
                    shutil.copyfile(target, cached_output)
                    dump_json(cached_meta, result)
                manifest["sources"][source] = result
            manifest["download_bytes"] = downloads.used
            dump_json(out_dir / "manifest.json", manifest)
        finally:
            (out_dir / "download-bytes.txt").write_text(str(downloads.used))
            if request.get('reservation_id'):
                dump_json(out_dir / 'receipt.json', {'country': request['country'], 'id': request['reservation_id'], 'used': downloads.used, 'reserved': request['download_budget']})


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
