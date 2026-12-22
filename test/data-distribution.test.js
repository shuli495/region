const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const {
    DataHistoryService,
    capture,
    record,
    registerAuto,
    nextVersion,
} = require('../dist/app/service/DataHistoryService');
const {
    queueRelease,
    flushExports,
    exportSnapshot,
} = require('../dist/app/service/DataFiles');
const {
    DataDistributionService,
} = require('../dist/app/service/DataDistributionService');
const { FullSyncService } = require('../dist/app/service/FullSyncService');
const { PatchService } = require('../dist/app/service/PatchService');
const {
    OverseasSyncService,
} = require('../dist/app/service/OverseasSyncService');

test(
    'MySQL: Git increments are portable across IDs, immutable, replayable and skip covered versions; empty DB imports the full package atomically',
    { skip: !process.env.OVERSEAS_TEST_PORT && !process.env.MCA_TEST_SOCKET },
    async () => {
        const mysql = require('mysql2/promise');
        const options = process.env.OVERSEAS_TEST_PORT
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
        const root = await mysql.createConnection(options);
        const directory = await fs.mkdtemp(
            path.join(os.tmpdir(), 'region-distribution-'),
        );
        const names = [],
            pools = [];
        const envKeys = [
            'REGION_EXPORT_ENABLED',
            'REGION_PACKAGE_DIRECTORY',
            'REGION_FULL_DIRECTORY',
        ];
        const old = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
        try {
            process.env.REGION_EXPORT_ENABLED = 'true';
            process.env.REGION_PACKAGE_DIRECTORY = path.join(
                directory,
                'packages',
            );
            process.env.REGION_FULL_DIRECTORY = path.join(directory, 'full');
            const legacy = path.join(directory, 'legacy');
            await fs.mkdir(legacy);
            const database = async () => {
                const name = `region_distribution_${process.pid}_${names.length}_${Date.now()}`;
                names.push(name);
                await root.query(`CREATE DATABASE ${name}`);
                const pool = mysql.createPool({
                    ...options,
                    database: name,
                    connectionLimit: 10,
                });
                pools.push(pool);
                for (const sql of (
                    await fs.readFile('data/schema/region.sql', 'utf8')
                )
                    .split(';')
                    .filter((s) => s.trim()))
                    await pool.query(sql);
                await new DataHistoryService(pool).setup();
                await new OverseasSyncService(pool).setup();
                const patches = new PatchService(pool, legacy);
                await patches.setup();
                return {
                    pool,
                    history: new DataHistoryService(pool),
                    distribution: new DataDistributionService(pool, patches),
                };
            };
            const source = await database(),
                receiver = await database();
            const seed = async (pool, offset) => {
                await pool.query(
                    "INSERT INTO region(id,code,parent_id,level_type,depth,name_cn,name_local) VALUES(?,'296',NULL,210,0,'中国','CN'),(?,'110000',?,310,1,'旧省',NULL),(?,'110100',?,510,2,'旧市',NULL),(?,'100',NULL,210,0,'阿尔巴尼亚','AL'),(?,'1001000000000',?,310,1,'旧海外区',NULL)",
                    [
                        offset + 1,
                        offset + 2,
                        offset + 1,
                        offset + 3,
                        offset + 2,
                        offset + 20,
                        offset + 21,
                        offset + 20,
                    ],
                );
                await pool.query(
                    'INSERT INTO data_version(scope,version) VALUES(1,2024010100),(2,2024010100),(3,2024010100)',
                );
                await pool.execute(
                    'INSERT INTO region_detail(region_id,lat,lng) VALUES(?,?,?)',
                    [offset + 21, 9.267521850000001, 90.76974352912633],
                );
            };
            await seed(source.pool, 0);
            await seed(receiver.pool, 100);
            for (const [pool, id] of [
                [source.pool, 21],
                [receiver.pool, 121],
            ])
                await pool.execute(
                    "UPDATE region SET name_local='Court-Saint-Étienne' WHERE id=?",
                    [id],
                );
            const changed = await source.history.edit({
                action: 'update',
                id: 2,
                fields: { name_cn: '更新省名' },
                reason: '核实新名称',
            });
            const draft = await source.history.publishReview(
                changed.review.id,
                changed.review.fingerprint,
            );
            const entries = (await receiver.distribution.status()).packages;
            assert.equal(
                entries.filter((e) => e.state === 'pending').length,
                1,
            );
            await receiver.distribution.applyAll();
            const [[p]] = await receiver.pool.query(
                "SELECT id,name_cn FROM region WHERE code='110000'",
            );
            assert.equal(p.id, 102);
            assert.equal(p.name_cn, '更新省名');
            await receiver.distribution.applyAll();
            assert.equal((await receiver.history.releases()).length, 1);
            const publish = async (scope, mutate) => {
                const db = await source.pool.getConnection();
                try {
                    await db.beginTransaction();
                    await capture(db);
                    await mutate(db);
                    const v = await registerAuto(
                        db,
                        await nextVersion(db),
                        '跨环境增量验证',
                        'a'.repeat(64),
                        'test',
                        scope,
                    );
                    await record(db, 'test', '测试真实入库差异', v);
                    await db.execute(
                        'UPDATE data_version SET version=?,checksum=? WHERE scope=?',
                        [v, 'a'.repeat(64), scope],
                    );
                    await queueRelease(db, v);
                    await db.commit();
                    return v;
                } catch (e) {
                    await db.rollback();
                    throw e;
                } finally {
                    db.release();
                }
            };
            const swap = await publish(2, async (db) => {
                await db.query("UPDATE region SET code='Zswap' WHERE id=2");
                await db.query("UPDATE region SET code='110000' WHERE id=3");
                await db.query("UPDATE region SET code='110100' WHERE id=2");
            });
            await flushExports(source.pool);
            const missingParent = await database();
            await seed(missingParent.pool, 200);
            const predecessorFile = path.join(
                process.env.REGION_PACKAGE_DIRECTORY,
                '2',
                `${draft.version}.json.gz`,
            );
            await fs.rename(predecessorFile, predecessorFile + '.held');
            try {
                await assert.rejects(
                    missingParent.distribution.applyAll(),
                    /缺少前置增量版本/,
                );
                assert.equal(
                    (
                        await missingParent.pool.query(
                            "SELECT name_cn FROM region WHERE code='110000'",
                        )
                    )[0][0].name_cn,
                    '旧省',
                );
            } finally {
                await fs.rename(predecessorFile + '.held', predecessorFile);
            }
            await receiver.distribution.applyAll();
            const [[province]] = await receiver.pool.query(
                'SELECT code FROM region WHERE id=102',
            );
            const [[city]] = await receiver.pool.query(
                'SELECT code,parent_id FROM region WHERE id=103',
            );
            assert.equal(province.code, '110100');
            assert.equal(city.code, '110000');
            assert.equal(city.parent_id, 102);
            const foreign = await publish(3, (db) =>
                db.query("UPDATE region SET name_cn='新海外区' WHERE id=21"),
            );
            const properDirectory = process.env.REGION_PACKAGE_DIRECTORY;
            const blocked = path.join(directory, 'not-a-directory');
            await fs.writeFile(blocked, 'blocked');
            process.env.REGION_PACKAGE_DIRECTORY = blocked;
            await assert.rejects(flushExports(source.pool));
            const [[outbox]] = await source.pool.query(
                'SELECT exported_at,last_error FROM region_data_export WHERE version=?',
                [foreign],
            );
            assert.equal(outbox.exported_at, null);
            assert.ok(outbox.last_error);
            process.env.REGION_PACKAGE_DIRECTORY = properDirectory;
            await flushExports(source.pool);
            await receiver.distribution.applyAll();
            assert.equal(
                (
                    await receiver.pool.query(
                        'SELECT name_cn FROM region WHERE id=121',
                    )
                )[0][0].name_cn,
                '新海外区',
            );
            const foreignRelease = (await receiver.history.releases()).find(
                (r) => r.scope === 3,
            );
            await receiver.history.replay(foreignRelease.version, 'rollback');
            assert.equal((await receiver.distribution.status()).blocked, true);
            await receiver.history.replay(foreignRelease.version, 'apply');
            const accent = await publish(3, (db) =>
                db.query(
                    "UPDATE region SET name_local='Court-Saint-Etienne' WHERE id=21",
                ),
            );
            const [[accentLog]] = await source.pool.execute(
                "SELECT COUNT(*) n FROM region_change_log WHERE release_version=? AND table_name='region'",
                [accent],
            );
            assert.equal(
                Number(accentLog.n),
                1,
                'accent-only changes must be audited despite case-insensitive DB collation',
            );
            await flushExports(source.pool);
            await receiver.distribution.applyAll();
            assert.equal(
                (
                    await receiver.pool.query(
                        'SELECT name_local FROM region WHERE id=121',
                    )
                )[0][0].name_local,
                'Court-Saint-Etienne',
            );
            await source.pool.query(
                "INSERT INTO region_overseas_job(country_id,country_code,status,calibration,summary) VALUES(20,'AL','conflicts',JSON_OBJECT('levels',JSON_OBJECT()),JSON_OBJECT('conflicts',1))",
            );
            await source.pool.execute(
                "INSERT INTO region_overseas_link(source,external_id,country_id,region_id,baseline) VALUES('geonames','1001',20,21,JSON_OBJECT('parent_id',20,'lat',?))",
                [9.267521850000001],
            );
            await source.pool.query(
                "INSERT INTO region_overseas_conflict(country_id,source_key,kind,fingerprint,detail) VALUES(20,'geonames:1001','mapping',REPEAT('a',64),JSON_OBJECT('description','待核对'))",
            );
            const manifest = await exportSnapshot(source.pool);
            assert.ok(manifest.files.length >= 1);
            const legacyWorld = await database();
            await seed(legacyWorld.pool, 300);
            await legacyWorld.pool.query(
                'DELETE FROM data_version WHERE scope IN(1,3)',
            );
            await legacyWorld.pool.query(
                "UPDATE region SET name_local='Court-Saint-Étienne' WHERE id=321",
            );
            const firstForeign = path.join(
                properDirectory,
                '3',
                `${foreign}.json.gz`,
            );
            await fs.rename(firstForeign, firstForeign + '.held');
            try {
                await assert.rejects(
                    legacyWorld.distribution.applyAll(),
                    /缺少前置增量版本/,
                );
            } finally {
                await fs.rename(firstForeign + '.held', firstForeign);
            }
            await legacyWorld.distribution.applyAll();
            assert.equal(
                (
                    await legacyWorld.pool.query(
                        'SELECT name_local FROM region WHERE id=321',
                    )
                )[0][0].name_local,
                'Court-Saint-Etienne',
            );
            assert.equal((await legacyWorld.distribution.status()).pending, 0);
            const empty = await database();
            const full = new FullSyncService(empty.pool, empty.distribution);
            await full.setup();
            assert.equal((await full.status()).empty, true);
            await full.run();
            assert.equal((await full.status()).job.status, 'completed');
            assert.equal((await full.status()).regions, 5);
            const [[coordinates]] = await empty.pool.execute(
                'SELECT lat,lng FROM region_detail WHERE region_id=21',
            );
            assert.equal(coordinates.lat, 9.267521850000001);
            assert.equal(coordinates.lng, 90.76974352912633);
            const baseline = JSON.parse(
                (
                    await empty.pool.query(
                        'SELECT baseline FROM region_overseas_link',
                    )
                )[0][0].baseline,
            );
            assert.equal(baseline.parent_id, 20);
            assert.equal(baseline.lat, 9.267521850000001);
            assert.equal(
                (
                    await empty.pool.query(
                        'SELECT COUNT(*) n FROM region_overseas_conflict',
                    )
                )[0][0].n,
                1,
            );
            assert.equal(
                (
                    await empty.pool.query(
                        'SELECT status FROM region_overseas_job',
                    )
                )[0][0].status,
                'conflicts',
            );
            await full.run();
            assert.equal((await full.status()).regions, 5);
            const equal = (await empty.distribution.status()).packages;
            assert.ok(
                equal.every((e) => ['applied', 'skipped'].includes(e.state)),
            );
            await source.history.edit({
                action: 'update',
                id: 2,
                fields: { name_cn: '未发布编辑' },
                reason: '验证全量发布边界',
            });
            await assert.rejects(
                exportSnapshot(source.pool),
                /未归档修改或草稿/,
            );
            await receiver.pool.query(
                'UPDATE data_version SET version=version+1000',
            );
            assert.equal((await receiver.distribution.status()).pending, 0);
            const oldFile = path.join(
                    properDirectory,
                    '2',
                    `${draft.version}.json.gz`,
                ),
                oldBytes = await fs.readFile(oldFile);
            await fs.writeFile(oldFile, 'obsolete corrupted file');
            assert.equal((await receiver.distribution.status()).blocked, false);
            await receiver.distribution.applyAll();
            await fs.writeFile(oldFile, oldBytes);
            const first = path.join(
                    process.env.REGION_FULL_DIRECTORY,
                    manifest.files.at(-1).path,
                ),
                original = await fs.readFile(first);
            await fs.writeFile(first, Buffer.from('broken'));
            const broken = await database();
            const brokenSync = new FullSyncService(
                broken.pool,
                broken.distribution,
            );
            await brokenSync.setup();
            await assert.rejects(brokenSync.run(), /校验/);
            assert.equal(
                (await broken.pool.query('SELECT COUNT(*) n FROM region'))[0][0]
                    .n,
                0,
            );
            await fs.writeFile(first, original);
        } finally {
            for (const p of pools) await p.end();
            for (const name of names)
                await root.query(`DROP DATABASE IF EXISTS ${name}`);
            await root.end();
            for (const k of envKeys)
                if (old[k] === undefined) delete process.env[k];
                else process.env[k] = old[k];
            await fs.rm(directory, { recursive: true, force: true });
        }
    },
);
