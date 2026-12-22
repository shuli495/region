const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');
const { McaSyncService } = require('../dist/app/service/McaSyncService');
const {
    OverseasSyncService,
} = require('../dist/app/service/OverseasSyncService');
const {
    conflictPage,
    selectedConflicts,
} = require('../dist/app/service/ConflictReview');

const enabled = process.env.MCA_TEST_PORT || process.env.MCA_TEST_SOCKET;

test(
    'MySQL review: cross-page selection processes 1050 decisions in bounded batches and rejects stale decisions',
    { skip: !enabled },
    () =>
        fixture(async ({ pool, overseas }) => {
            const version =
                require('../dist/app/service/VersionService').default;
            const mysql = require('../dist/config/db/Mysql').default;
            const oldPool = mysql.client,
                oldOverseas = version.overseas;
            mysql.client = pool;
            version.overseas = overseas;
            let rechecks = 0;
            overseas.recheck = async () => {
                rechecks++;
                return { status: 'ready' };
            };
            try {
                await pool.query(
                    "INSERT INTO region_overseas_job(country_id,country_code,status) VALUES(20,'AL','conflicts') ON DUPLICATE KEY UPDATE status='conflicts'",
                );
                const rows = Array.from({ length: 1050 }, (_, i) => [
                    20,
                    `osm:node/${i + 1}`,
                    'local_changed',
                    createHash('sha256').update(String(i)).digest('hex'),
                    JSON.stringify({
                        description: '名称变化',
                        local: { id: 21, name_en: 'Before' },
                        remote: {
                            source: 'osm',
                            external_id: `node/${i + 1}`,
                            name_en: 'After',
                        },
                    }),
                ]);
                await pool.query(
                    'INSERT INTO region_overseas_conflict(country_id,source_key,kind,fingerprint,detail) VALUES ?',
                    [rows],
                );
                const page = await conflictPage(pool, 'overseas', 'AL', {
                    state: 'pending',
                });
                assert.equal(page.records.length, 50);
                assert.equal(page.total, 1050);
                assert.equal(page.pages, 21);
                const result = await version.decideConflicts({
                    source: 'overseas',
                    key: 'AL',
                    action: 'keep_local',
                    selection: 'all',
                    selection_hash: page.selection_hash,
                    filter: { state: 'pending' },
                });
                assert.equal(result.saved, 1050);
                assert.deepEqual(result.failed, []);
                assert.equal(rechecks, 1);
                const empty = await conflictPage(pool, 'overseas', 'AL', {
                    state: 'pending',
                    page: 21,
                });
                assert.equal(empty.page, 1);
                assert.equal(empty.total, 0);
                const stale = await version.decideConflicts({
                    source: 'overseas',
                    key: 'AL',
                    action: 'use_remote',
                    items: [
                        {
                            key: page.records[0].key,
                            fingerprint: page.records[0].fingerprint,
                            expected_action: null,
                        },
                    ],
                });
                assert.equal(stale.saved, 0);
                assert.equal(stale.failed.length, 1);
                const resolved = await conflictPage(pool, 'overseas', 'AL', {
                    state: 'resolved',
                });
                const undone = await version.decideConflicts({
                    source: 'overseas',
                    key: 'AL',
                    action: 'reset',
                    items: [
                        {
                            key: resolved.records[0].key,
                            fingerprint: resolved.records[0].fingerprint,
                            expected_action: 'keep_local',
                        },
                    ],
                });
                assert.equal(undone.saved, 1);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT COUNT(*) n FROM region_data_release',
                        )
                    )[0][0].n,
                    0,
                );
                assert.equal(
                    (
                        await pool.query(
                            'SELECT name_en FROM region WHERE id=21',
                        )
                    )[0][0].name_en,
                    'Province',
                );
            } finally {
                mysql.client = oldPool;
                version.overseas = oldOverseas;
            }
        }),
);
async function fixture(work) {
    const mysql = require('mysql2/promise');
    const options = process.env.MCA_TEST_PORT
        ? {
              host: '127.0.0.1',
              port: Number(process.env.MCA_TEST_PORT),
              user: 'root',
          }
        : { socketPath: process.env.MCA_TEST_SOCKET, user: 'root' };
    const admin = await mysql.createConnection(options);
    const database = `review_test_${process.pid}_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${database}`);
    const pool = mysql.createPool({ ...options, database, connectionLimit: 5 });
    try {
        for (const sql of (await fs.readFile('data/schema/region.sql', 'utf8'))
            .split(';')
            .filter((s) => s.trim()))
            await pool.query(sql);
        await pool.query(
            "INSERT INTO region(id,code,name_cn,name_en,name_local,parent_id,level_type,depth,has_children) VALUES (1,'296','中国','China','CN',NULL,210,1,1),(2,'110000','省','Province',NULL,1,310,2,1),(3,'110101','县','County',NULL,2,620,3,1),(4,'110101001','街道','Town',NULL,3,710,4,0),(20,'AL',NULL,'Albania','AL',NULL,210,1,1),(21,'AL-1',NULL,'Province',NULL,20,310,2,0)",
        );
        await pool.query(
            'INSERT INTO region_detail(region_id,geo_names_id,lat,lng) VALUES(4,NULL,20,100),(21,1001,NULL,NULL)',
        );
        await pool.query(
            "INSERT INTO region_search(region_id,parent_id,search_text) SELECT id,parent_id,CONCAT_WS(' ',name_cn,name_en,name_local,code) FROM region",
        );
        await pool.query(
            'INSERT INTO data_version(scope,version) VALUES(2,2026102600),(3,2026102601)',
        );
        const history = new DataHistoryService(pool);
        await history.setup();
        const mca = new McaSyncService(pool);
        await mca.setup();
        const overseas = new OverseasSyncService(pool);
        await overseas.setup();
        await work({ pool, history, mca, overseas });
    } finally {
        await pool.end();
        await admin.query(`DROP DATABASE ${database}`);
        await admin.end();
    }
}

test(
    'MySQL review: manual edits are isolated, merged, reversible, stale-safe and published once',
    { skip: !enabled },
    () =>
        fixture(async ({ pool, history }) => {
            const snapshot = async () => {
                const out = {};
                for (const table of [
                    'region',
                    'region_detail',
                    'region_search',
                    'data_version',
                    'region_change_log',
                    'region_data_release',
                ])
                    [out[table]] = await pool.query(
                        `SELECT * FROM ${table} ORDER BY 1`,
                    );
                return out;
            };
            const baseline = await snapshot();
            const first = await history.edit({
                action: 'update',
                id: 4,
                fields: { name_cn: '新街道' },
                detail: { lng: 121 },
                reason: '核实名称和经度',
            });
            assert.equal(first.pending, true);
            assert.deepEqual(
                await snapshot(),
                baseline,
                'saving a draft changes no live rows, logs or releases',
            );
            const reopened = await history.reviewNode(4);
            assert.equal(reopened.fields.name_cn, '新街道');
            assert.equal(
                (await history.reviewNode(3)).pending_fingerprint,
                first.review.fingerprint,
                'another node joins the same pending batch',
            );
            const second = await history.edit({
                action: 'update',
                id: 4,
                fields: { name_en: 'New town' },
                reason: '补充英文',
                draft_fingerprint: reopened.pending_fingerprint,
            });
            await assert.rejects(
                history.edit({
                    action: 'update',
                    id: 4,
                    fields: { name_cn: '过期编辑' },
                    reason: '旧窗口保存',
                    draft_fingerprint: reopened.pending_fingerprint,
                }),
                /其他操作更新/,
            );
            assert.deepEqual(await snapshot(), baseline);
            const preview = await history.review({ id: second.review.id });
            assert.equal(
                preview.records.find((r) => r.id === 4).after.name_cn,
                '新街道',
            );
            assert.equal(
                preview.records.find((r) => r.id === 4).after.name_en,
                'New town',
            );
            await assert.rejects(
                history.publishReview(
                    first.review.id,
                    first.review.fingerprint,
                ),
                /已变化/,
            );
            const published = await history.publishReview(
                second.review.id,
                second.review.fingerprint,
            );
            assert.ok(published.version);
            assert.equal(
                (
                    await pool.query('SELECT name_cn FROM region WHERE id=4')
                )[0][0].name_cn,
                '新街道',
            );
            const applied = await snapshot();
            assert.deepEqual(
                await history.publishReview(
                    second.review.id,
                    second.review.fingerprint,
                ),
                published,
            );
            assert.deepEqual(
                await snapshot(),
                applied,
                'duplicate publication is idempotent',
            );
            await history.replay(published.version, 'rollback');
            assert.deepEqual((await snapshot()).region, baseline.region);
            await history.replay(published.version, 'apply');
            assert.deepEqual((await snapshot()).region, applied.region);
            const stale = await history.edit({
                action: 'update',
                id: 4,
                fields: { name_cn: '候选名' },
                reason: '新修改',
            });
            await pool.query("UPDATE region SET name_cn='外部修改' WHERE id=4");
            await assert.rejects(
                history.publishReview(
                    stale.review.id,
                    stale.review.fingerprint,
                ),
                /数据已变化/,
            );
            assert.equal(
                (
                    await pool.query('SELECT name_cn FROM region WHERE id=4')
                )[0][0].name_cn,
                '外部修改',
            );
            await history.discardReview(
                stale.review.id,
                stale.review.fingerprint,
            );
            assert.equal((await history.reviews()).length, 0);
            const creation = await history.edit({
                action: 'create',
                fields: {
                    name_cn: '新增区划',
                    code: '110102',
                    parent_id: 2,
                    level_type: 620,
                },
                reason: '新增',
            });
            assert.equal(
                (
                    await pool.query('SELECT id FROM region WHERE id=?', [
                        creation.id,
                    ])
                )[0].length,
                0,
            );
            await history.publishReview(
                creation.review.id,
                creation.review.fingerprint,
            );
            assert.equal(
                (
                    await pool.query('SELECT name_cn FROM region WHERE id=?', [
                        creation.id,
                    ])
                )[0][0].name_cn,
                '新增区划',
            );
            const deletion = await history.edit({
                action: 'delete',
                id: 3,
                cascade: true,
                reason: '删除子树',
            });
            assert.equal(
                (await pool.query('SELECT id FROM region WHERE id IN (3,4)'))[0]
                    .length,
                2,
            );
            await history.publishReview(
                deletion.review.id,
                deletion.review.fingerprint,
            );
            assert.equal(
                (await pool.query('SELECT id FROM region WHERE id IN (3,4)'))[0]
                    .length,
                0,
            );
        }),
);

test(
    'MySQL review: domestic preview waits, scheduler cannot publish it and explicit approval applies it',
    { skip: !enabled },
    () =>
        fixture(async ({ pool, mca, history }) => {
            const version = 2026102900;
            await pool.execute(
                "INSERT INTO region_sync_job(version,source_year,status) VALUES(?,2026,'applying')",
                [version],
            );
            const rows = [
                {
                    code: '110000',
                    parent: null,
                    name: '新省名',
                    level_type: 310,
                    level: 1,
                    preserve_children: true,
                },
            ];
            const db = await pool.getConnection();
            try {
                await db.query("SELECT GET_LOCK('region-data-patch',0)");
                await mca.apply(db, rows, version);
            } finally {
                await db.query("SELECT RELEASE_LOCK('region-data-patch')");
                db.release();
            }
            const [review] = await history.reviews();
            assert.equal(review.source, 'mca');
            assert.equal(
                (
                    await pool.query('SELECT name_cn FROM region WHERE id=2')
                )[0][0].name_cn,
                '省',
            );
            await mca.run();
            assert.equal(
                (
                    await pool.query(
                        'SELECT COUNT(*) n FROM region_data_release',
                    )
                )[0][0].n,
                0,
            );
            const publishDb = await pool.getConnection();
            try {
                await publishDb.query("SELECT GET_LOCK('region-data-patch',0)");
                await mca.apply(publishDb, rows, version, review.fingerprint);
            } finally {
                await publishDb.query(
                    "SELECT RELEASE_LOCK('region-data-patch')",
                );
                publishDb.release();
            }
            assert.equal(
                (
                    await pool.query('SELECT name_cn FROM region WHERE id=2')
                )[0][0].name_cn,
                '新省名',
            );
            assert.equal(
                (
                    await pool.query(
                        'SELECT status FROM region_sync_job WHERE version=?',
                        [version],
                    )
                )[0][0].status,
                'completed',
            );
        }),
);

test(
    'MySQL review: overseas never partially publishes, bulk decisions can be undone and parent mappings recheck dependencies',
    { skip: !enabled },
    () =>
        fixture(async ({ pool, overseas, history }) => {
            const dir = await fs.mkdtemp(
                path.join(os.tmpdir(), 'region-review-snapshot-'),
            );
            const remote = {
                source: 'geonames',
                external_id: '1001',
                feature: 'ADM1',
                parent_is_country: true,
                name_en: 'New province',
            };
            const missingParent = {
                source: 'geonames',
                external_id: '1002',
                feature: 'ADM2',
                parent: 'geonames:missing',
                name_en: 'New county',
            };
            const write = async (rows) => {
                const contents =
                    rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
                await fs.writeFile(path.join(dir, 'geonames.jsonl'), contents);
                await fs.writeFile(path.join(dir, 'osm.jsonl'), '');
                const hash = (s) =>
                    createHash('sha256').update(s).digest('hex');
                await fs.writeFile(
                    path.join(dir, 'manifest.json'),
                    JSON.stringify({
                        sources: {
                            geonames: { sha256: hash(contents) },
                            osm: { sha256: hash('') },
                        },
                    }),
                );
            };
            const job = {
                country_id: 20,
                country_code: 'AL',
                name_cn: '阿尔巴尼亚',
            };
            const rules = {
                levels: { geonames: { ADM1: 310, ADM2: 620 } },
                owners: { 310: 'geonames', 620: 'geonames' },
            };
            try {
                await write([remote, missingParent]);
                await pool.execute(
                    "INSERT INTO region_overseas_job(country_id,country_code,status,snapshot_dir) VALUES(20,'AL','fetching',?) ON DUPLICATE KEY UPDATE snapshot_dir=VALUES(snapshot_dir)",
                    [dir],
                );
                await overseas.apply(job, dir, rules);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT name_en FROM region WHERE id=21',
                        )
                    )[0][0].name_en,
                    'Province',
                    'unconflicted change must wait for unresolved parent',
                );
                assert.equal(
                    (
                        await pool.query(
                            'SELECT COUNT(*) n FROM region_data_release',
                        )
                    )[0][0].n,
                    0,
                );
                let page = await conflictPage(pool, 'overseas', 'AL', {
                    state: 'pending',
                });
                assert.ok(page.total > 0);
                const selected = await selectedConflicts(
                    pool,
                    'overseas',
                    'AL',
                    {
                        selection: 'all',
                        selection_hash: page.selection_hash,
                        filter: { state: 'pending' },
                    },
                );
                await overseas.resolve({
                    country: 'AL',
                    items: selected.map((r) => ({
                        source_key: r.key,
                        fingerprint: r.fingerprint,
                        action: 'keep_local',
                    })),
                });
                await assert.rejects(
                    selectedConflicts(pool, 'overseas', 'AL', {
                        selection: 'all',
                        selection_hash: page.selection_hash,
                        filter: { state: 'pending' },
                    }),
                    /已变化/,
                );
                let r = page.records[0];
                await overseas.resolve({
                    country: 'AL',
                    source_key: r.key,
                    fingerprint: r.fingerprint,
                    action: 'reset',
                });
                assert.equal(
                    (await conflictPage(pool, 'overseas', 'AL', {})).pending,
                    page.pending,
                );
                // Mapping the shared missing parent removes the cause, rather than ignoring the child.
                await pool.execute(
                    "INSERT INTO region_overseas_parent_map(country_id,source_key,target_id) VALUES(20,'geonames:missing',21)",
                );
                await overseas.apply(job, dir, rules);
                const review = (await history.reviews()).find(
                    (r) => r.source === 'overseas',
                );
                assert.ok(review);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT name_en FROM region WHERE id=21',
                        )
                    )[0][0].name_en,
                    'Province',
                );
                await overseas.apply(job, dir, rules, review.fingerprint);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT name_en FROM region WHERE id=21',
                        )
                    )[0][0].name_en,
                    'New province',
                );
                const [newNode] = await pool.query(
                    "SELECT parent_id FROM region WHERE code='gn:1002'",
                );
                assert.equal(newNode[0].parent_id, 21);
                const duplicate = await overseas.apply(
                    job,
                    dir,
                    rules,
                    review.fingerprint,
                );
                assert.equal(duplicate.status, 'completed');
                assert.ok(duplicate.version);
                assert.ok((await overseas.history('AL')).length > 0);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT COUNT(*) n FROM region_data_release',
                        )
                    )[0][0].n,
                    1,
                );
            } finally {
                await fs.rm(dir, { recursive: true, force: true });
            }
        }),
);

test(
    'MySQL overseas suggestions lock the chosen group, publish only independent changes and preserve open differences',
    { skip: !enabled },
    () =>
        fixture(async ({ pool, overseas, history }) => {
            const dir = await fs.mkdtemp(
                path.join(os.tmpdir(), 'region-advice-'),
            );
            try {
                const rows = [
                    {
                        source: 'geonames',
                        external_id: '1001',
                        name_cn: '地名',
                        feature: 'ADM1',
                        parent_is_country: true,
                    },
                    {
                        source: 'geonames',
                        external_id: '1002',
                        feature: 'ADM2',
                        parent: 'geonames:missing',
                        name_en: 'Orphan',
                    },
                ];
                const text = rows.map((r) => JSON.stringify(r)).join('\n');
                const digest = (s) =>
                    createHash('sha256').update(s).digest('hex');
                await fs.writeFile(path.join(dir, 'geonames.jsonl'), text);
                await fs.writeFile(path.join(dir, 'osm.jsonl'), '');
                await fs.writeFile(
                    path.join(dir, 'manifest.json'),
                    JSON.stringify({
                        cache_only: true,
                        sources: {
                            geonames: { sha256: digest(text) },
                            osm: { sha256: digest('') },
                        },
                    }),
                );
                await pool.execute(
                    "INSERT INTO region_overseas_job(country_id,country_code,status,snapshot_dir) VALUES(20,'AL','fetching',?) ON DUPLICATE KEY UPDATE snapshot_dir=VALUES(snapshot_dir)",
                    [dir],
                );
                const job = { country_id: 20, country_code: 'AL' };
                const rules = {
                    levels: { geonames: { ADM1: 310, ADM2: 620 } },
                    owners: { 310: 'geonames', 620: 'geonames' },
                };
                const report = await overseas.apply(job, dir, rules);
                assert.equal(report.status, 'conflicts');
                assert.equal(report.groups.update.count, 1);
                assert.equal(report.advice.defer, 1);
                const selection = {
                    category: 'update',
                    hash: report.groups.update.hash,
                };
                await assert.rejects(
                    overseas.apply(job, dir, rules, undefined, {
                        ...selection,
                        hash: '0'.repeat(64),
                    }),
                    /建议已变化/,
                );
                const [proposal] = (await overseas.proposals('AL', 'update', 1))
                    .records;
                const keep = {
                    category: 'update',
                    key: proposal.source_key,
                    hash: proposal.fingerprint,
                    keep: true,
                };
                const kept = await overseas.apply(
                    job,
                    dir,
                    rules,
                    undefined,
                    keep,
                );
                assert.equal(kept.kept, 1);
                assert.equal(kept.changes, 0);
                assert.equal(
                    (await overseas.apply(job, dir, rules)).changes,
                    0,
                );
                assert.equal((await history.reviews()).length, 0);
                assert.equal(
                    (
                        await pool.query(
                            'SELECT name_cn FROM region WHERE id=21',
                        )
                    )[0][0].name_cn,
                    null,
                );
                await assert.rejects(
                    overseas.apply(job, dir, rules, undefined, selection),
                    /建议已变化/,
                );
                const changed = text.replace('地名', '新地名');
                await fs.writeFile(path.join(dir, 'geonames.jsonl'), changed);
                const manifestPath = path.join(dir, 'manifest.json');
                const manifest = JSON.parse(
                    await fs.readFile(manifestPath, 'utf8'),
                );
                manifest.sources.geonames.sha256 = digest(changed);
                await fs.writeFile(manifestPath, JSON.stringify(manifest));
                const updated = await overseas.apply(job, dir, rules);
                assert.equal(updated.groups.update.count, 1);
                selection.hash = updated.groups.update.hash;
                await overseas.apply(job, dir, rules, undefined, selection);
                const [preview] = await history.reviews();
                assert.deepEqual(preview.summary.selection, selection);
                const name = async () =>
                    (
                        await pool.query(
                            'SELECT name_cn FROM region WHERE id=21',
                        )
                    )[0][0].name_cn;
                assert.equal(await name(), null);
                const published = await overseas.apply(
                    job,
                    dir,
                    rules,
                    preview.fingerprint,
                    selection,
                );
                assert.ok(published.version);
                assert.equal(await name(), '新地名');
                assert.equal(
                    (await conflictPage(pool, 'overseas', 'AL', {})).pending,
                    1,
                );
                assert.equal(
                    (await overseas.proposals('AL', 'update', 1)).records
                        .length,
                    0,
                );
                assert.equal(
                    (
                        await pool.query(
                            'SELECT status FROM region_overseas_job WHERE country_id=20',
                        )
                    )[0][0].status,
                    'conflicts',
                );
            } finally {
                await fs.rm(dir, { recursive: true, force: true });
            }
        }),
);
