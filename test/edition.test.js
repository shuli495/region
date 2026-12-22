const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
    workspace,
    createTable,
    encode,
    decode,
    generate,
    manifest,
    validDate,
    loadEdition,
} = require('../dist/app/service/EditionFiles');
const {
    merge,
    mergeFields,
    align,
} = require('../dist/app/service/EditionMerge');
const { EditionService } = require('../dist/app/service/EditionService');
const { setupRegionSchema } = require('../dist/app/service/RegionSchema');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');
const {
    OverseasSyncService,
} = require('../dist/app/service/OverseasSyncService');
const { McaSyncService } = require('../dist/app/service/McaSyncService');

test('date editions reject invalid dates and merge distinct fields, including a retained override', () => {
    assert.ok(validDate('v20261221'));
    assert.ok(!validDate('v20260229'));
    assert.ok(!validDate('v1'));
    const original = { name_cn: 'A', name_en: 'Old' },
        local = { ...original, name_cn: 'C' };
    const once = mergeFields(
        2,
        original,
        local,
        { name_cn: 'B', name_en: 'New' },
        () => ({ choice: 'local' }),
    );
    assert.equal(once.output.name_cn, 'C');
    assert.equal(once.output.name_en, 'New');
    const twice = mergeFields(
        2,
        { name_cn: 'B', name_en: 'New' },
        once.output,
        { name_cn: 'B', name_en: 'Newest' },
        () => assert.fail('no repeat prompt'),
    );
    assert.equal(twice.output.name_cn, 'C');
    assert.equal(twice.output.name_en, 'Newest');
});

test('IDs can collide without replacing a local-only node; a remote child follows its remapped parent', async () =>
    workspace(async (db) => {
        for (const table of ['base', 'local', 'remote']) createTable(db, table);
        const add = (table, id, code, parent_id = null) =>
            db
                .prepare('insert into ' + table + ' values(?,?)')
                .run(
                    id,
                    encode({ code, parent_id, level_type: 310, detail: 0 }),
                );
        add('local', 1, 'custom');
        add('remote', 1, 'A');
        add('remote', 2, 'B', 1);
        const mapping = align(db, []);
        assert.deepEqual(mapping, [[1, 3]]);
        assert.equal(merge(db).issues.length, 0);
        const row = (id) =>
            decode(
                db.prepare('select data from result where id=?').get(id).data,
            );
        assert.equal(row(1).code, 'custom');
        assert.equal(row(2).parent_id, 3);
    }));

test(
    'MySQL: dated base, net updates, divergent edits, deletion protection, replay and stale preview',
    { skip: !process.env.MCA_TEST_PORT && !process.env.MCA_TEST_SOCKET },
    async (t) => {
        const mysql = require('mysql2/promise');
        const opts = {
            user: 'root',
            ...(process.env.MCA_TEST_PORT
                ? { host: '127.0.0.1', port: Number(process.env.MCA_TEST_PORT) }
                : { socketPath: process.env.MCA_TEST_SOCKET }),
        };
        const root = await mysql.createConnection(opts);
        const dbs = [];
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edition-test-'));
        t.mock.method(process, 'cwd', () => dir);
        const old = process.env.REGION_RELEASE_DIRECTORY;
        process.env.REGION_RELEASE_DIRECTORY = dir;
        async function database() {
            const name = 'edition_' + process.pid + '_' + Date.now();
            await root.query('create database ' + name);
            const pool = mysql.createPool({ ...opts, database: name });
            dbs.push({ name, pool });
            await setupRegionSchema(pool);
            await new DataHistoryService(pool).setup();
            await new OverseasSyncService(pool).setup();
            await new McaSyncService(pool).setup();
            const svc = new EditionService(pool);
            await svc.setup();
            return { pool, svc };
        }
        try {
            const source = await database(),
                dest = await database();
            const conn = await source.pool.getConnection();
            const emit = (kind, v) => generate(conn, kind, v, async () => {});
            await conn.query(
                "insert into region(id,parent_id,code,level_type,depth,has_children,name_cn,name_en) values(1,null,'root',110,0,1,'世界',null),(2,1,'A',310,1,0,'甲','A'),(3,1,'B',310,1,0,'乙','B')",
            );
            await conn.query(
                'insert into data_version(scope,version) values(2,2026120100),(3,2026120101)',
            );
            const base = await emit('base', 'v20261201');
            await assert.rejects(emit('update', 'v20261201'), /同一天/);
            await dest.svc.run({ action: 'init' });
            const automatic = await database();
            await automatic.svc.run({ action: 'init' });
            await dest.pool.query(
                "update region set name_cn='本地' where id=2",
            );
            await dest.pool.query(
                "insert into region(id,code,parent_id,depth,level_type,name_cn) values(4,'custom',3,2,610,'自建')",
            );
            await dest.pool.query(
                "insert into region_search values(4,3,'自建 custom')",
            );
            await dest.pool.query(
                "insert into region_logo(code,logo) values('A','https://example.org/test')",
            );
            await conn.query("update region set name_cn='中间值' where id=2");
            const firstUpdate = await emit('update', 'v20261202');
            const firstBytes = await fs.readFile(
                path.join(dir, 'patches', 'v20261202.jsonl.gz'),
            );
            assert.equal(firstUpdate.previous, base.version);
            await conn.query(
                "update region set name_cn='最终值',name_en='New',code='AA' where id=2",
            );
            await conn.query('delete from region where id=3');
            await conn.query(
                "insert into region(id,code,parent_id,depth,level_type,name_cn) values (4,'remote',1,1,310,'新地区')",
            );
            const latest = await emit('update', 'v20261203');
            const full = path.join(dir, 'full', latest.full.parts[0].file);
            assert.equal(latest.previous, firstUpdate.version);
            assert.ok(latest.full.parts.length >= 3);
            assert.deepEqual(
                await fs.readFile(path.join(dir, 'patches', firstUpdate.file)),
                firstBytes,
            );
            assert.deepEqual(
                (await fs.readdir(path.join(dir, 'patches'))).sort(),
                ['v20261202.jsonl.gz', 'v20261203.jsonl.gz'],
            );
            assert.deepEqual(
                (await fs.readdir(path.join(dir, 'full'))).sort(),
                [
                    ...latest.full.parts.map((p) => p.file),
                    'release.json',
                ].sort(),
            );
            const patches = path.join(dir, 'patches');
            await fs.rename(patches, patches + '.held');
            t.mock.method(global, 'fetch', async (url) => {
                const file = path.join(
                    dir,
                    'full',
                    path.basename(url.pathname),
                );
                return new Response(await fs.readFile(file));
            });
            process.env.REGION_RELEASE_DIRECTORY = path.join(dir, 'mirror');
            await automatic.svc.checkUpdates();
            const updated = await automatic.svc.status();
            assert.equal(updated.installed, latest.version);
            await dest.svc.checkUpdates();
            const pending = await dest.svc.status();
            assert.equal(pending.installed, base.version);
            assert.equal(pending.job.status, 'preview');
            assert.equal(pending.job.plan.conflicts, 2);
            process.env.REGION_RELEASE_DIRECTORY = dir;
            const fresh = await database();
            await fresh.svc.run({ action: 'init' });
            assert.equal((await fresh.svc.status()).installed, latest.version);
            assert.equal(
                (
                    await fresh.pool.query(
                        'select name_cn from region where id=2',
                    )
                )[0][0].name_cn,
                '最终值',
            );
            await fs.rename(patches + '.held', patches);
            await fs.rename(full, full + '.held');
            const preview = await dest.svc.run({ action: 'analyze' });
            assert.equal(preview.conflicts, 2);
            const token = (await dest.svc.status()).job.token;
            const conflicts = await dest.svc.conflicts(token, 1);
            assert.equal(
                conflicts.rows.find((r) => r.item.field === 'name_cn').item
                    .remote,
                '最终值',
            );
            assert.equal(
                (await dest.svc.decide({ choice: 'local', all: true, token }))
                    .saved,
                1,
            );
            await assert.rejects(
                dest.svc.run({ action: 'apply', token }),
                /冲突/,
            );
            await dest.svc.decide({
                choice: 'local',
                id: conflicts.rows.find((r) => r.risk).id,
                token,
            });
            await dest.svc.run({ action: 'apply', token });
            const [rows] = await dest.pool.query(
                'select * from region order by id',
            );
            assert.equal(rows.length, 5);
            assert.equal(rows[1].name_cn, '本地');
            assert.equal(rows[1].name_en, 'New');
            assert.equal(rows[3].code, 'custom');
            assert.equal(rows[4].code, 'remote');
            assert.equal(
                (await dest.pool.query('select code from region_logo'))[0][0]
                    .code,
                'AA',
            );
            const id = (await dest.svc.status()).records[0].id;
            await dest.svc.run({ action: 'rollback', id });
            assert.equal((await dest.svc.status()).installed, base.version);
            await dest.svc.run({ action: 'replay', id });
            await conn.query("update region set name_en='Another' where id=2");
            await fs.rename(full + '.held', full);
            await emit('base', 'v20261204');
            await dest.svc.run({ action: 'analyze' });
            const last = (await dest.svc.status()).job;
            assert.equal(last.plan.conflicts, 0);
            await dest.pool.query(
                "update region set name_cn='新的本地值' where id=2",
            );
            await assert.rejects(
                dest.svc.run({ action: 'apply', token: last.token }),
                /已变化/,
            );
            const index = await manifest();
            assert.equal(index.releases.at(-1).file, 'v20261204.jsonl.gz');
            const file = path.join(
                dir,
                'full',
                index.releases.at(-1).full.parts.at(-1).file,
            );
            await fs.appendFile(file, 'broken');
            await assert.rejects(
                workspace((db) =>
                    loadEdition(db, 'remote', index.releases, async () => {}),
                ),
                /文件校验失败/,
            );
            conn.release();
        } finally {
            for (const { name, pool } of dbs) {
                await pool.end();
                await root.query('drop database ' + name);
            }
            await root.end();
            if (old === undefined) delete process.env.REGION_RELEASE_DIRECTORY;
            else process.env.REGION_RELEASE_DIRECTORY = old;
            await fs.rm(dir, { recursive: true, force: true });
        }
    },
);

test('republishing preserves remapped identities and local parent links', () =>
    workspace(async (db) => {
        const { publicationKeys } = require('../dist/app/service/EditionFiles');
        createTable(db, 'local');
        const put = db.prepare('insert into local values(?,?)');
        put.run(2, encode({ code: 'custom', parent_id: null }));
        put.run(4, encode({ code: 'official', parent_id: null }));
        put.run(5, encode({ code: 'child', parent_id: 4 }));
        const pairs = [[2, 4]];
        publicationKeys(db, pairs);
        const fetch = (id) =>
            decode(
                db.prepare('select data from local where id=?').get(id).data,
            );
        assert.equal(fetch(2).code, 'official');
        assert.equal(fetch(6).code, 'custom');
        assert.equal(fetch(5).parent_id, 2);
        assert.deepEqual(pairs, [
            [2, 4],
            [6, 2],
        ]);
    }));
