const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { planOverseas } = require('../dist/app/service/OverseasPlan');
const {
    OverseasSyncService,
} = require('../dist/app/service/OverseasSyncService');
const { OverseasQuota, digest } = require('../dist/app/service/OverseasQuota');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');

const country = { id: 1, level_type: 210, depth: 1 };
const locals = [
    {
        id: 2,
        parent_id: 1,
        level_type: 310,
        geo_names_id: 1001,
        name_en: 'Province',
        lat: null,
        lng: null,
    },
    {
        id: 3,
        parent_id: 2,
        level_type: 620,
        geo_names_id: 1002,
        name_en: 'County',
        lat: null,
        lng: null,
    },
];
const sources = [
    {
        source: 'geonames',
        external_id: '1001',
        feature: 'ADM1',
        parent_is_country: true,
        name_en: 'New Province',
    },
    {
        source: 'geonames',
        external_id: '1002',
        feature: 'ADM2',
        parent: 'geonames:1001',
        name_en: 'County',
    },
    {
        source: 'geonames',
        external_id: '1003',
        feature: 'ADM2',
        parent: 'geonames:1001',
        name_en: 'New County',
    },
];

test('conflict fingerprints survive JSON object key reordering without changing quota account identities', () => {
    assert.equal(
        digest({ levels: { a: 1, b: 2 }, owners: {} }),
        digest({ owners: {}, levels: { b: 2, a: 1 } }),
    );
    const hash = (v) =>
        require('node:crypto')
            .createHash('sha256')
            .update(JSON.stringify(v))
            .digest('hex');
    assert.equal(digest('overseas-download'), hash('overseas-download'));
    assert.equal(
        digest(['geonames', 'account', 'pool']),
        hash(['geonames', 'account', 'pool']),
    );
});

test('legacy metadata rounding does not look like a user edit; actual coordinate edits still conflict', () => {
    const local = { ...locals[0], name_en: 'Imported', lat: 9.267521850000001 };
    const remote = { ...sources[0], name_en: 'Imported', lat: 9.3 };
    const link = {
        source: 'geonames',
        external_id: '1001',
        region_id: 2,
        baseline: { ...local, lat: 9.26752185 },
    };
    const plan = planOverseas(country, [local], [remote], [link]);
    assert.equal(plan.conflicts.length, 0);
    assert.equal(plan.changes[0].fields.lat, 9.3);
    assert.equal(
        planOverseas(country, [{ ...local, lat: 9.26 }], [remote], [link])
            .conflicts[0].kind,
        'local_changed',
    );
});

test('overseas reconciliation keeps identities, infers country-specific levels and never guesses missing parents', () => {
    const plan = planOverseas(country, locals, sources, []);
    assert.equal(plan.conflicts.length, 0);
    assert.ok(
        plan.changes.some(
            (c) => c.id === 2 && c.fields.name_en === 'New Province',
        ),
    );
    assert.equal(plan.changes.find((c) => !c.id).level_type, 620);
    assert.equal(plan.changes.find((c) => !c.id).parent, 2);
    const broken = planOverseas(
        country,
        locals,
        [...sources.slice(0, 2), { ...sources[2], parent: undefined }],
        [],
    );
    assert.ok(broken.conflicts.some((c) => c.kind === 'parent'));
    const deleted = planOverseas(
        country,
        locals,
        [{ source: 'geonames', external_id: '1001', deleted: true }],
        [],
    );
    assert.equal(deleted.changes.length, 0);
    assert.equal(deleted.conflicts[0].detail.can_delete, false);
    const invalid = planOverseas(
        country,
        locals,
        [...sources.slice(0, 2), { ...sources[2], name_en: '' }],
        [],
    );
    const decision = invalid.conflicts.find((c) => c.kind === 'mapping');
    assert.ok(decision);
    const ignored = planOverseas(
        country,
        locals,
        [...sources.slice(0, 2), { ...sources[2], name_en: '' }],
        [],
        {},
        [{ ...decision, action: 'keep_local' }],
    );
    assert.equal(ignored.conflicts.length, 0);
    assert.equal(
        ignored.changes.filter((c) => !c.id).length,
        0,
        'ignored invalid addition must never be inserted',
    );
});

test('overseas reconciliation detects local edits, ambiguous untyped OSM identities and stale decisions', () => {
    const baseline = { ...locals[0], name_en: 'Imported' };
    const local = { ...locals[0], name_en: 'Local' };
    const link = {
        source: 'geonames',
        external_id: '1001',
        region_id: 2,
        baseline,
    };
    const plan = planOverseas(country, [local], [sources[0]], [link]);
    assert.equal(plan.conflicts[0].kind, 'local_changed');
    const c = plan.conflicts[0];
    const kept = planOverseas(country, [local], [sources[0]], [link], {}, [
        { ...c, action: 'keep_local' },
    ]);
    assert.equal(kept.conflicts.length, 0);
    assert.equal(kept.changes.length, 0);
    const stale = planOverseas(
        country,
        [{ ...local, name_en: 'Another edit' }],
        [sources[0]],
        [link],
        {},
        [{ ...c, action: 'keep_local' }],
    );
    assert.equal(stale.conflicts.length, 1);
    const ambiguous = planOverseas(
        country,
        [{ id: 2, parent_id: 1, level_type: 310, osm_id: '42' }],
        [
            {
                source: 'osm',
                external_id: 'relation/42',
                feature: 'admin:4',
                parent_is_country: true,
                name_local: 'A',
            },
            {
                source: 'osm',
                external_id: 'node/42',
                feature: 'place:city',
                parent_is_country: true,
                name_local: 'B',
            },
        ],
        [],
    );
    assert.equal(ambiguous.changes.length, 0);
    assert.equal(ambiguous.conflicts.length, 2);
});

test('existing populated places update attributes without inferring administrative moves from points', () => {
    const local = { ...locals[1], geo_names_id: 1009, level_type: 410 };
    const remote = {
        source: 'geonames',
        external_id: '1009',
        feature: 'PPL',
        name_en: 'Current town',
        lat: 40,
        lng: 20,
        issue: '无法唯一确定 GeoNames 行政父级',
    };
    const plan = planOverseas(country, [locals[0], local], [remote], []);
    assert.equal(plan.conflicts.length, 0);
    assert.equal(plan.changes[0].fields.parent_id, local.parent_id);
    assert.equal(plan.changes[0].fields.level_type, local.level_type);
    assert.equal(plan.changes[0].fields.name_en, 'Current town');
    assert.equal(
        planOverseas(
            country,
            [local],
            [{ ...remote, issue: 'OSM 对象的国家归属或边界与本地不同' }],
            [],
        ).changes.length,
        0,
    );
});

const enabled =
    process.env.OVERSEAS_TEST_PORT ||
    process.env.MCA_TEST_SOCKET ||
    process.env.MCA_TEST_PORT;
test(
    'MySQL: overseas restart, idempotency, conflicts, independent version rollback and durable credit limits',
    { skip: !enabled },
    async () => {
        const mysql = require('mysql2/promise');
        const connection = process.env.OVERSEAS_TEST_PORT
            ? {
                  host: '127.0.0.1',
                  port: Number(process.env.OVERSEAS_TEST_PORT),
                  user: 'root',
              }
            : {
                  socketPath: process.env.MCA_TEST_PORT
                      ? undefined
                      : process.env.MCA_TEST_SOCKET,
                  ...(process.env.MCA_TEST_PORT
                      ? {
                            host: '127.0.0.1',
                            port: Number(process.env.MCA_TEST_PORT),
                        }
                      : {}),
                  user: 'root',
              };
        const admin = await mysql.createConnection(connection);
        const database = `overseas_test_${process.pid}_${Date.now()}`;
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'region-overseas-test-'),
        );
        const envKeys = [
            'OVERSEAS_DATA_DIR',
            'OVERSEAS_COUNTRIES',
            'GEONAMES_USERNAME',
            'GEONAMES_TOTAL_CREDITS',
            'GEONAMES_CREDIT_POOL',
        ];
        const old = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
        let pool;
        try {
            await admin.query(`CREATE DATABASE ${database}`);
            pool = mysql.createPool({
                ...connection,
                database,
                connectionLimit: 12,
                supportBigNumbers: true,
                bigNumberStrings: true,
            });
            const schema = await fs.readFile(
                process.env.OVERSEAS_TEST_SCHEMA || 'data/schema/region.sql',
                'utf8',
            );
            for (const sql of schema.split(';').filter((s) => s.trim()))
                await pool.query(sql);
            const history = new DataHistoryService(pool);
            await history.setup();
            await pool.query(
                "INSERT INTO region(id,code,parent_id,level_type,depth,name_en,name_local) VALUES(1,'100',NULL,210,1,'Albania','AL'),(2,'1001000000000',1,310,2,'Province',NULL),(3,'1001100000000',2,620,3,'County',NULL),(10,'296',NULL,210,1,'China','CN'),(11,'110000',10,310,2,'China Province',NULL)",
            );
            await pool.query(
                'INSERT INTO region_detail(region_id,geo_names_id) VALUES(2,1001),(3,1002)',
            );
            await pool.query(
                'INSERT INTO data_version(scope,version) VALUES(2,2026102600)',
            );
            process.env.OVERSEAS_DATA_DIR = directory;
            process.env.OVERSEAS_COUNTRIES = 'AL';
            process.env.GEONAMES_USERNAME = '';
            let fail = true,
                geoDownloads = 0,
                countyName = 'County';
            const collector = async (request, target) => {
                const geoPath = path.join(target, 'geonames.jsonl');
                if (
                    !(await fs.access(geoPath).then(
                        () => true,
                        () => false,
                    ))
                ) {
                    geoDownloads++;
                    await fs.writeFile(
                        geoPath,
                        [
                            {
                                source: 'geonames',
                                external_id: '783754',
                                country: 'AL',
                                is_country: true,
                                name_en: 'Albania',
                                lat: 41,
                                lng: 20,
                                region_code: 'ALB',
                                phone_code: '355',
                            },
                            ...sources,
                        ]
                            .map((r) =>
                                JSON.stringify(
                                    r.external_id === '1002'
                                        ? { ...r, name_en: countyName }
                                        : r,
                                ),
                            )
                            .join('\n') + '\n',
                    );
                }
                await fs.writeFile(
                    path.join(target, 'download-bytes.txt'),
                    '42',
                );
                if (fail) throw new Error('模拟 OSM 下载中断');
                const osmPath = path.join(target, 'osm.jsonl');
                await fs.writeFile(osmPath, '');
                const { createHash } = require('node:crypto');
                const hash = async (p) =>
                    createHash('sha256')
                        .update(await fs.readFile(p))
                        .digest('hex');
                await fs.writeFile(
                    path.join(target, 'manifest.json'),
                    JSON.stringify({
                        sources: {
                            geonames: {
                                date: '2026-10-25',
                                sha256: await hash(geoPath),
                            },
                            osm: { sequence: 1, sha256: await hash(osmPath) },
                        },
                    }),
                );
            };
            let service = new OverseasSyncService(pool, collector);
            await service.setup();
            await service.run(true, 'AL');
            assert.equal((await service.status()).jobs[0].status, 'failed');
            const failedBatch = (await new OverseasSyncService(pool).status())
                .progress;
            assert.equal(failedBatch.total, 1);
            assert.equal(failedBatch.processed, 1);
            assert.equal(failedBatch.failed, 1);
            assert.equal(failedBatch.current, null);
            assert.equal(
                (
                    await pool.query('SELECT name_en FROM region WHERE id=2')
                )[0][0].name_en,
                'Province',
            );
            fail = false;
            service = new OverseasSyncService(pool, collector);
            await service.run(true, 'AL');
            assert.equal((await service.status()).jobs[0].status, 'ready');
            const retried = (await service.status()).progress;
            assert.equal(retried.ready, 1);
            assert.equal(retried.failed, 0);
            const publishReady = async () => {
                const review = (await history.reviews()).find(
                    (r) => r.id === 'overseas:AL',
                );
                if (review) await service.recheck('AL', review.fingerprint);
            };
            await publishReady();
            let status = await service.status();
            assert.equal(
                status.jobs[0].status,
                'completed',
                JSON.stringify(status.jobs[0]),
            );
            assert.equal(
                geoDownloads,
                1,
                'completed source download survives restart',
            );
            assert.equal(
                status.running,
                false,
                'idle database lock must not be interpreted as running',
            );
            const firstVersion = status.jobs[0].release_version;
            assert.ok(firstVersion);
            const [[rootDetail]] = await pool.query(
                'SELECT r.name_local,d.* FROM region r JOIN region_detail d ON d.region_id=r.id WHERE r.id=1',
            );
            assert.equal(rootDetail.name_local, 'AL');
            assert.equal(Number(rootDetail.lat), 41);
            assert.equal(rootDetail.region_code, 'ALB');
            const [[created]] = await pool.query(
                "SELECT * FROM region WHERE code='gn:1003'",
            );
            assert.equal(created.parent_id, 2);
            assert.equal(created.depth, 3);
            assert.equal(
                (
                    await pool.query(
                        'SELECT version FROM data_version WHERE scope=2',
                    )
                )[0][0].version,
                2026102600,
            );
            assert.equal(
                (
                    await pool.query(
                        'SELECT scope FROM region_data_release WHERE version=?',
                        [firstVersion],
                    )
                )[0][0].scope,
                3,
            );
            await history.replay(firstVersion, 'rollback');
            assert.equal(
                (
                    await pool.query('SELECT name_en FROM region WHERE id=2')
                )[0][0].name_en,
                'Province',
            );
            assert.equal(
                Number(
                    (
                        await pool.query(
                            "SELECT COUNT(*) n FROM region WHERE code='gn:1003'",
                        )
                    )[0][0].n,
                ),
                0,
            );
            await assert.rejects(service.run(true, 'AL'), /已回退/);
            await history.replay(firstVersion, 'apply');
            const [[reapplied]] = await pool.query(
                "SELECT id FROM region WHERE code='gn:1003'",
            );
            assert.equal(reapplied.id, created.id);
            await service.run(true, 'AL');
            assert.equal(
                Number(
                    (
                        await pool.query(
                            'SELECT COUNT(*) n FROM region_data_release',
                        )
                    )[0][0].n,
                ),
                1,
                'unchanged snapshot creates no release',
            );
            await pool.query(
                "UPDATE region SET name_en='Local edit' WHERE id=2",
            );
            countyName = 'Confirmed county';
            await service.run(true, 'AL');
            assert.equal((await service.status()).jobs[0].status, 'conflicts');
            const attempts = (await service.status()).jobs[0].attempts;
            await pool.query(
                'UPDATE region_overseas_job SET next_run_at=UTC_TIMESTAMP()',
            );
            await service.run();
            await service.run(true);
            await service.run(true, 'AL');
            assert.equal(
                (await service.status()).jobs[0].attempts,
                attempts,
                'pending conflicts pause scheduled and immediate synchronization',
            );
            assert.equal(
                (
                    await pool.query('SELECT name_en FROM region WHERE id=3')
                )[0][0].name_en,
                'County',
                'a country batch cannot partially publish while a conflict remains',
            );
            const conflict = (await service.conflicts('AL')).find(
                (c) => c.kind === 'local_changed',
            );
            assert.ok(conflict);
            await assert.rejects(
                service.resolve({
                    country: 'AL',
                    source_key: conflict.source_key,
                    fingerprint: '0'.repeat(64),
                    action: 'keep_local',
                }),
                /已变化/,
            );
            await service.resolve({
                country: 'AL',
                source_key: conflict.source_key,
                fingerprint: conflict.fingerprint,
                action: 'keep_local',
            });
            await service.recheck('AL');
            await publishReady();
            const deadline = Date.now() + 5000;
            while (service.running && Date.now() < deadline)
                await new Promise((r) => setTimeout(r, 10));
            assert.equal(service.running, false);
            assert.equal((await service.status()).jobs[0].status, 'completed');
            assert.equal(
                (
                    await pool.query('SELECT name_en FROM region WHERE id=2')
                )[0][0].name_en,
                'Local edit',
            );
            await service.run(true, 'AL');
            assert.equal((await service.status()).jobs[0].status, 'completed');
            assert.equal(
                (
                    await pool.query('SELECT name_en FROM region WHERE id=2')
                )[0][0].name_en,
                'Local edit',
            );
            assert.equal(
                Number(
                    (
                        await pool.query(
                            'SELECT COUNT(*) n FROM region_change_log WHERE row_id IN(10,11)',
                        )
                    )[0][0].n,
                ),
                0,
            );

            process.env.GEONAMES_USERNAME = 'quota-test';
            process.env.GEONAMES_TOTAL_CREDITS = '2';
            process.env.GEONAMES_CREDIT_POOL = database;
            let calls = 0;
            const fetcher = async (url) => {
                calls++;
                return Response.json({
                    geonameId: Number(
                        new URL(url).searchParams.get('geonameId'),
                    ),
                    name: 'Example',
                    lat: 9.267521850000001,
                });
            };
            const quota = new OverseasQuota(pool, fetcher);
            assert.equal((await quota.lookup('101')).name, 'Example');
            assert.equal((await quota.lookup('101')).name, 'Example');
            assert.equal((await quota.lookup('101')).lat, 9.267521850000001);
            assert.equal(calls, 1, 'cached lookup consumes no new credits');
            const [[charged]] = await pool.query(
                "SELECT account FROM region_overseas_budget WHERE kind='api' ORDER BY id DESC LIMIT 1",
            );
            await pool.execute(
                'INSERT INTO region_overseas_limit(account,blocked_until) VALUES(?,UTC_TIMESTAMP()-INTERVAL 1 HOUR)',
                [charged.account],
            );
            const restarted = new OverseasQuota(pool, fetcher);
            const results = await Promise.all(
                Array.from({ length: 10 }, (_, n) =>
                    restarted.lookup(String(n + 200)),
                ),
            );
            assert.ok(results.filter(Boolean).length <= 1);
            assert.equal(
                calls,
                2,
                'concurrent workers never overspend the shared total',
            );
            assert.equal((await restarted.status()).api_remaining, 0);
            assert.equal(await restarted.lookup('999'), null);
            assert.equal(calls, 2);
            process.env.GEONAMES_CREDIT_POOL = database + '-missing';
            let missingCalls = 0;
            const missingQuota = new OverseasQuota(pool, async () => {
                missingCalls++;
                return Response.json(
                    { status: { value: 11, message: 'record does not exist' } },
                    { status: 404 },
                );
            });
            assert.deepEqual(await missingQuota.lookup('999'), {
                missing: true,
            });
            assert.deepEqual(await missingQuota.lookup('999'), {
                missing: true,
            });
            assert.equal(
                missingCalls,
                1,
                'a known missing ID is cached instead of failing the entire file update',
            );
        } finally {
            for (const key of envKeys)
                if (old[key] === undefined) delete process.env[key];
                else process.env[key] = old[key];
            if (pool) await pool.end();
            await admin.query(`DROP DATABASE IF EXISTS ${database}`);
            await admin.end();
            await fs.rm(directory, { recursive: true, force: true });
        }
    },
);

test('limited API credits go to missing ancestors first and do not recheck an unchanged ignored deletion', async () => {
    const previous = process.env.GEONAMES_LOOKUPS_PER_RUN;
    try {
        process.env.GEONAMES_LOOKUPS_PER_RUN = '1';
        const service = new OverseasSyncService({});
        const queried = [];
        service.quota = {
            cachedLookup: async () => undefined,
            lookup: async (id) => {
                queried.push(id);
                return null;
            },
        };
        const child = {
            source: 'geonames',
            external_id: '1002',
            deleted: true,
        };
        const parent = {
            source: 'geonames',
            external_id: '1001',
            deleted: true,
        };
        await service.supplement(
            [child, parent],
            'AL',
            [
                { geo_names_id: 1002, depth: 3 },
                { geo_names_id: 1001, depth: 2 },
            ],
            [],
        );
        assert.deepEqual(queried, ['1001']);
        queried.length = 0;
        const { digest } = require('../dist/app/service/OverseasQuota');
        await service.supplement(
            [parent],
            'AL',
            [],
            [
                {
                    source: 'geonames',
                    external_id: '1001',
                    ignored_hash: digest(parent),
                },
            ],
        );
        assert.deepEqual(queried, []);
    } finally {
        if (previous === undefined) delete process.env.GEONAMES_LOOKUPS_PER_RUN;
        else process.env.GEONAMES_LOOKUPS_PER_RUN = previous;
    }
});

test('overseas proposals isolate large shifts, replacements and dependent children', () => {
    const {
        proposeChanges,
        coordinateShiftKm,
    } = require('../dist/app/service/OverseasAdvice');
    const r = {
        source: 'osm',
        external_id: 'relation/1',
        lat: 45.04,
        lng: 141.37,
        name_local: '鬼脇',
    };
    const before = { id: 2, lat: 45.16, lng: 141.29, name_local: '鬼脇' };
    const assess = (fields) =>
        proposeChanges(
            [{ key: 'osm:relation/1', id: 2, fields }],
            [before],
            [r],
            [],
        )[0];
    assert.equal(assess({ lat: 45.04 }).category, 'attention');
    assert.equal(assess({ name_local: '新名' }).category, 'attention');
    assert.equal(assess({ lng: 141.29001 }).category, 'update');
    assert.ok(
        coordinateShiftKm({ lat: 0, lng: 179.999 }, { lng: -179.999 }) < 1,
    );
    assert.equal(
        proposeChanges(
            [{ record: r, parent: 'osm:relation/9', key: 'osm:relation/1' }],
            [],
            [r],
            [],
        )[0].category,
        'dependent',
    );
});

test('GeoNames authority uses the source hierarchy and protects legacy branches', () => {
    const rules = { authority: 'geonames', owners: { 510: 'osm' } };
    const plan = planOverseas(
        country,
        locals,
        [
            ...sources,
            {
                source: 'osm',
                external_id: 'relation/7',
                feature: 'admin:6',
                name_en: 'Obsolete',
                parent_is_country: true,
            },
        ],
        [],
        rules,
    );
    assert.equal(plan.changes.find((c) => c.id === 3).fields.level_type, 510);
    assert.equal(plan.changes.find((c) => !c.id).level_type, 510);
    assert.ok(plan.changes.every((c) => c.key.startsWith('geonames:')));
    const old = [
        {
            id: 10,
            parent_id: 1,
            level_type: 310,
            name_local: 'Metropolitan France',
        },
        { id: 11, parent_id: 10, level_type: 510, name_en: 'New Province' },
    ];
    const blocked = planOverseas(country, old, sources, [], rules);
    assert.equal(blocked.changes.length, 0);
    assert.ok(
        blocked.conflicts.some(
            (c) => c.kind === 'identity' && c.detail.candidates.includes(11),
        ),
    );
});
