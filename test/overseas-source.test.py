"""Exercise real libosmium PBF/diff processing without network or a business DB."""
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import unittest
import osmium
import io

spec = importlib.util.spec_from_file_location("source", Path(__file__).parents[1] / "scripts/overseas-source.py")
source = importlib.util.module_from_spec(spec)
spec.loader.exec_module(source)


class SourceTest(unittest.TestCase):
    def test_download_restart_resumes_only_the_same_etag(self):
        import http.server
        import threading
        for changed in (False, True):
            class Handler(http.server.BaseHTTPRequestHandler):
                calls = 0
                ranges = []
                def do_GET(self):
                    Handler.calls += 1
                    Handler.ranges.append((self.headers.get('Range'), self.headers.get('If-Range')))
                    first = Handler.calls == 1
                    resume = not first and not changed
                    self.send_response(206 if resume else 200)
                    self.send_header('ETag', '"v2"' if changed and not first else '"v1"')
                    self.send_header('Content-Length', '3' if resume else '6')
                    if resume:
                        self.send_header('Content-Range', 'bytes 3-5/6')
                    self.end_headers()
                    self.wfile.write(b'abc' if first else b'uvwxyz' if changed else b'def')
                def log_message(self, *args): pass
            server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    url = 'http://127.0.0.1:' + str(server.server_port) + '/file'
                    target = Path(tmp) / 'file'
                    interrupted = source.Downloads(tmp, 10)
                    with self.assertRaises(OSError):
                        interrupted._get(url, target)
                    restarted = source.Downloads(tmp, 10)
                    self.assertEqual(restarted.get(url, target).read_bytes(), b'uvwxyz' if changed else b'abcdef')
                    self.assertEqual(interrupted.used + restarted.used, 9 if changed else 6)
                    self.assertEqual(Handler.ranges[1], ('bytes=3-', '"v1"'))
            finally:
                server.shutdown()
                server.server_close()
                thread.join()

    def test_truncated_download_retries_and_charges_actual_bytes(self):
        import http.server
        import threading
        class Handler(http.server.BaseHTTPRequestHandler):
            calls = 0
            def do_GET(self):
                Handler.calls += 1
                self.send_response(200)
                self.send_header('Content-Length', '6')
                self.end_headers()
                self.wfile.write(b'abc' if Handler.calls == 1 else b'abcdef')
            def log_message(self, *args): pass
        server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                downloads = source.Downloads(tmp, 10)
                target = downloads.get('http://127.0.0.1:' + str(server.server_port) + '/file', Path(tmp) / 'file')
                self.assertEqual(target.read_bytes(), b'abcdef')
                self.assertEqual(downloads.used, 9)
                self.assertEqual(Handler.calls, 2)
        finally:
            server.shutdown()
            server.server_close()
            thread.join()

    def test_layercake_real_parquet_geometry_and_shared_cache(self):
        import pyarrow as pa
        import pyarrow.parquet as pq
        from shapely.geometry import box, Point
        spec = importlib.util.spec_from_file_location('layercake', Path(__file__).parents[1] / 'scripts/overseas_layercake.py')
        layercake = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(layercake)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = root / 'fixtures'
            fixture.mkdir()
            def boundary(id_, level, shape, iso=None):
                return {'type': 'relation', 'id': id_, 'boundary': 'administrative',
                        'admin_level': str(level), 'ISO3166-1:alpha2': iso,
                        'name': 'Area ' + str(id_), 'names': [('en', 'Area ' + str(id_))],
                        'geometry': shape.wkb, 'version': 2}
            pq.write_table(pa.Table.from_pylist([
                dict(boundary(101, 2, box(0, 0, 1, 1), 'AL'), geometry=None),
                boundary(100, 2, box(0, 0, 10, 10), 'AL'),
                dict(boundary(201, 4, box(0, 0, 5, 10)), geometry=None),
                boundary(200, 4, box(0, 0, 5, 10)),
                boundary(300, 6, box(1, 1, 2, 2)),
                boundary(400, 2, box(20, 0, 30, 10), 'XX'),
            ]), fixture / 'boundaries.parquet')
            pq.write_table(pa.Table.from_pylist([
                {'type': 'node', 'id': 500, 'place': 'town', 'name': 'Known town',
                 'names': [('en', 'Known town')], 'geometry': Point(1.5, 1.5).wkb},
                {'type': 'node', 'id': 501, 'place': 'town', 'name': 'Unknown town',
                 'names': [], 'geometry': Point(1.5, 1.5).wkb},
            ]), fixture / 'settlements.parquet')
            registry = root / 'registry.json'
            registry.write_text(json.dumps({'countries': [{'iso': 'AL', 'osm_id': '100'}, {'iso': 'XX', 'osm_id': '400'}], 'known_ids': ['500','201']}))
            class Downloads:
                calls = 0
                def get(self, url, target, headers):
                    self.calls += 1
                    file = fixture / url.split('/')[-1]
                    self.last_headers = {'Content-Range': 'bytes 0-3/' + str(file.stat().st_size), 'ETag': file.name, 'Last-Modified': 'Sun, 25 Oct 2026 00:00:00 GMT'}
                    Path(target).write_bytes(file.read_bytes()[:4] if headers['Range'] == 'bytes=0-3' else file.read_bytes())
                    return Path(target)
            downloads = Downloads()
            cache = root / 'cache' / 'AL' / 'osm'
            cache.mkdir(parents=True)
            request = {'country': 'AL', 'layercake_registry': str(registry), 'osm_ids': ['500','201'], 'osm_keys': ['node/500']}
            out = io.StringIO()
            layercake.collect(request, downloads, cache, out, source.emit_osm)
            records = {r['external_id']: r for r in map(json.loads, out.getvalue().splitlines())}
            self.assertEqual(records['relation/300']['parent'], 'osm:relation/200')
            self.assertEqual(records['node/500']['parent'], 'osm:relation/300')
            self.assertNotIn('node/501', records)
            self.assertIn('几何无效',records['relation/201']['issue'])
            self.assertNotIn('deleted',records['relation/201'])
            self.assertNotIn('relation/400', records)
            self.assertEqual(records['relation/200']['name_en'], 'Area 200')
            calls = downloads.calls
            layercake.collect(request, downloads, cache, io.StringIO(), source.emit_osm)
            self.assertEqual(downloads.calls, calls, 'shared daily index must not redownload per country')

    def test_pbf_increment_rebuilds_geometry_and_distinguishes_source_deletion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cache = root / 'cache' / 'AL' / 'osm'
            cache.mkdir(parents=True)
            vertices = [(0, 0), (10, 0), (10, 10), (0, 10),
                        (0, 0), (10, 0), (10, 10), (0, 10),
                        (1, 1), (2, 1), (2, 2), (1, 2),
                        (6, 6), (7, 6), (7, 7), (6, 7)]
            xml = '<osm version="0.6">'
            for id_, (x, y) in enumerate(vertices, 1):
                xml += f'<node id="{id_}" version="1" lat="{y}" lon="{x}"/>'
            for n in range(4):
                ids = list(range(n * 4 + 1, n * 4 + 5))
                xml += f'<way id="{n + 1}" version="1">' + ''.join(f'<nd ref="{id_}"/>' for id_ in ids + ids[:1]) + '</way>'
            for id_, level, way in [(100, 2, 1), (200, 4, 2), (300, 6, 3), (500, 6, 4)]:
                xml += f'<relation id="{id_}" version="1"><member type="way" ref="{way}" role="outer"/><tag k="type" v="boundary"/><tag k="boundary" v="administrative"/><tag k="admin_level" v="{level}"/><tag k="name" v="Area {id_}"/>'
                if level == 2:
                    xml += '<tag k="ISO3166-1:alpha2" v="AL"/>'
                xml += '</relation>'
            xml += '</osm>'
            xml_file = root / 'baseline.osm'
            xml_file.write_text(xml)
            header = osmium.io.Header()
            header.set('osmosis_replication_base_url', 'https://example.test/updates')
            header.set('osmosis_replication_sequence_number', '1')
            header.set('osmosis_replication_timestamp', '2026-10-24T00:00:00Z')
            writer = osmium.SimpleWriter(str(cache / 'region.osm.pbf'), header=header)
            class Copy(osmium.SimpleHandler):
                def node(self, n): writer.add_node(n)
                def way(self, w): writer.add_way(w)
                def relation(self, r): writer.add_relation(r)
            Copy().apply_file(str(xml_file))
            writer.close()
            import gzip
            diff = '<osmChange version="0.6"><modify><node id="10" version="2" lat="1" lon="3"/></modify><delete><relation id="500" version="2" visible="false"/></delete></osmChange>'
            fixture = root / '2.osc.gz'
            fixture.write_bytes(gzip.compress(diff.encode()))
            class Downloads:
                latest = 1
                def text(self, url):
                    if url.endswith('state.txt'):
                        return f'sequenceNumber={self.latest}\ntimestamp=2026-10-25T00\\:00\\:00Z\n'
                    raise AssertionError(url)
                def get(self, url, target=None):
                    target = Path(target)
                    if url.endswith('.json'):
                        target.write_text(json.dumps({'features': [{'properties': {'id': 'albania', 'iso3166-1:alpha2': ['AL'], 'urls': {'pbf': 'https://example.test/AL.pbf', 'updates': 'https://example.test/updates'}}}]}))
                    else:
                        assert url.endswith('000/000/002.osc.gz'), url
                        shutil.copyfile(fixture, target)
                    return target
            downloads = Downloads()
            request = {'country': 'AL', 'osm_ids': ['300', '500'], 'osm_keys': ['relation/300', 'relation/500'], 'country_osm_id': '100'}
            import io
            output = io.StringIO()
            source.osm_snapshot(request, downloads, cache, output)
            before = {r['external_id']: r for r in map(json.loads, output.getvalue().splitlines())}
            self.assertEqual(before['relation/300']['parent'], 'osm:relation/200')
            downloads.latest = 2
            output = io.StringIO()
            result = source.osm_snapshot(request, downloads, cache, output)
            after = {r['external_id']: r for r in map(json.loads, output.getvalue().splitlines())}
            self.assertEqual(result['sequence'], 2)
            self.assertEqual(after['relation/300']['source_version'], before['relation/300']['source_version'])
            self.assertNotEqual(after['relation/300']['lng'], before['relation/300']['lng'])
            self.assertTrue(after['relation/500']['deleted'])
            self.assertEqual(after['relation/300']['parent'], 'osm:relation/200')
            self.assertFalse((cache / '2.osc.gz').exists())

    def test_real_geonames_shape_and_download_limits(self):
        row = ['7603259', 'Luxor', 'Luxor', '', '25.7', '32.65', 'A', 'ADM1', 'EG', '', '28', '', '', '', '1429281', '', '350', 'Africa/Cairo', '2026-10-25']
        normalized = source.geo_record(row)
        self.assertEqual(normalized['feature'], 'ADM1')
        self.assertEqual(normalized['lat'], 25.7)
        self.assertEqual(normalized['external_id'], '7603259')
        with self.assertRaises(ValueError): source.geo_record(row[:18])
        row[4] = '100'
        with self.assertRaises(ValueError): source.geo_record(row)


if __name__ == '__main__':
    unittest.main()
