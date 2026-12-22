const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');
const {
    readVersionState,
    recordGlobalVersion,
    currentGlobalVersion,
    globalVersionPage,
    restoreGlobalHistory,
    setupGlobalVersionSchema,
} = require('../dist/app/service/GlobalVersion');
const enabled = Boolean(
    process.env.MCA_TEST_PORT || process.env.MCA_TEST_SOCKET,
);

async function fixture(run) {
    const mysql = require('mysql2/promise');
    const options = {
        user: 'root',
        ...(process.env.MCA_TEST_PORT
            ? { host: '127.0.0.1', port: Number(process.env.MCA_TEST_PORT) }
            : { socketPath: process.env.MCA_TEST_SOCKET }),
    };
    const admin = await mysql.createConnection(options);
    const database = `region_global_test_${process.pid}_${Date.now()}`;
    await admin.query(`CREATE DATABASE ${database}`);
    const pool = mysql.createPool({ ...options, database, connectionLimit: 3 });
    try {
        for (const sql of fs
            .readFileSync('data/schema/region.sql', 'utf8')
            .split(';')
            .filter((sql) => sql.trim()))
            await pool.query(sql);
        const history = new DataHistoryService(pool);
        await history.setup();
        await run(pool, history);
    } finally {
        await pool.end();
        await admin.query(`DROP DATABASE ${database}`);
        await admin.end();
    }
}
async function publish(db, scope, version) {
    const [[parent]] = await db.query(
        'SELECT version FROM data_version WHERE scope=?',
        [scope],
    );
    await db.execute(
        "INSERT INTO region_data_release(version,scope,title,source,status,parent_version) VALUES(?,?,?,'manual','applied',?)",
        [version, scope, `update ${version}`, parent?.version ?? null],
    );
    await db.execute(
        'INSERT INTO data_version(scope,version) VALUES(?,?) ON DUPLICATE KEY UPDATE version=VALUES(version)',
        [scope, version],
    );
}
async function seed(pool, history) {
    await pool.query(
        'INSERT INTO data_version(scope,version) VALUES(2,100),(3,200)',
    );
    await history.locked(async () => {});
}
const page = (pool) => globalVersionPage(pool);
const count = async (pool) => (await page(pool)).records.length;

test(
    'rollback cancels its original total version; replay restores its ID and cross-scope rollback keeps the other modification',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await seed(pool, history);
            await history.locked((db) => publish(db, 3, 201)); // V2: overseas update.
            await history.locked((db) => publish(db, 2, 101)); // V3: China update.
            assert.equal(Number((await currentGlobalVersion(pool)).version), 3);
            await history.replay(101, 'rollback');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 2);
            assert.equal(await count(pool), 3, 'rollback never creates V4');
            assert.equal((await page(pool)).records[0].status, 'rolled_back');
            await history.replay(101, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 3);
            assert.equal(await count(pool), 3, 'replay restores V3');
            await history.replay(201, 'rollback');
            const current = await currentGlobalVersion(pool);
            assert.equal(
                Number(current.version),
                3,
                'China V3 remains effective when overseas V2 is cancelled',
            );
            assert.deepEqual(current.effective_versions, {
                china: 101,
                overseas: 200,
            });
            assert.deepEqual(
                [current.china_version, current.overseas_version],
                [101, 201],
                'original snapshot is immutable',
            );
            const node = (await page(pool)).records.find(
                (row) => Number(row.version) === 3,
            );
            assert.deepEqual(
                node.linked_versions.map((row) => [row.scope, row.version]),
                [
                    [2, 101],
                    [3, 200],
                ],
            );
            await history.replay(101, 'rollback');
            assert.equal(
                Number((await currentGlobalVersion(pool)).version),
                1,
                'skip cancelled V2',
            );
            await history.replay(201, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 2);
            await history.replay(101, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 3);
            await history.replay(101, 'rollback');
            await history.locked((db) => publish(db, 2, 102));
            assert.equal(
                Number((await currentGlobalVersion(pool)).version),
                4,
                'a new modification gets a new ID, not cancelled V3',
            );
            await assert.rejects(
                history.replay(101, 'apply'),
                /只能回退当前版本/,
            );
            await history.locked(async () => {});
            assert.equal(await count(pool), 4, 'no-op generates no version');
        }),
);

test(
    'two modifications in a batch produce two single-scope totals and all records roll back atomically',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await history.locked(async () => {});
            assert.equal(await count(pool), 0);
            await seed(pool, history);
            await history.locked(async (db) => {
                await publish(db, 2, 101);
                await publish(db, 3, 201);
            });
            const records = (await page(pool)).records;
            assert.equal(records.length, 3);
            assert.deepEqual(
                records
                    .slice(0, 2)
                    .map((row) => row.changes.map((change) => change.scope)),
                [[3], [2]],
            );
            assert.deepEqual(
                [records[1].china_version, records[1].overseas_version],
                [101, 200],
            );
            assert.deepEqual(
                [records[0].china_version, records[0].overseas_version],
                [101, 201],
            );
            await assert.rejects(
                history.locked(async (db) => {
                    await publish(db, 2, 102);
                    throw new Error('abort');
                }),
                /abort/,
            );
            assert.equal(await count(pool), 3);
            const db = await pool.getConnection();
            try {
                await db.beginTransaction();
                const before = await readVersionState(db);
                await publish(db, 2, 103);
                await recordGlobalVersion(db, before);
                await db.rollback();
                assert.equal(await count(pool), 3);
                assert.deepEqual(await readVersionState(db), {
                    china: 101,
                    overseas: 201,
                });
            } finally {
                db.release();
            }
            const seen = [];
            let after = 0,
                more;
            do {
                const batch = await globalVersionPage(pool, {
                    limit: 1,
                    after_version: after,
                });
                seen.push(...batch.records.map((row) => Number(row.version)));
                after = batch.next_after_version;
                more = batch.has_more;
            } while (more);
            assert.deepEqual(seen, [3, 2, 1]);
        }),
);

test(
    'rolling back to no child version and replaying never allocates a new total',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await history.locked((db) => publish(db, 2, 100));
            await history.replay(100, 'rollback');
            assert.equal(await currentGlobalVersion(pool), null);
            assert.equal(await count(pool), 1);
            await history.replay(100, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 1);
            assert.equal(await count(pool), 1);
        }),
);

test(
    'old rollback V4 is removed and the two original overseas totals keep their IDs',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await pool.query('DROP TABLE region_global_version');
            await pool.query(
                'CREATE TABLE region_global_version(version BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,china_version INT UNSIGNED,overseas_version INT UNSIGNED,changes JSON,created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)',
            );
            await pool.query(
                'INSERT INTO data_version(scope,version) VALUES(2,2026102600),(3,2026102800)',
            );
            await pool.query(`INSERT INTO region_data_release(version,scope,title,source,status,parent_version,created_at,applied_at,rolled_back_at) VALUES
        (2026102800,3,'卢森堡','overseas','applied',2026102797,'2026-10-28 02:05:34','2026-10-28 02:05:34',NULL),
        (2026102900,3,'印度','overseas','rolled_back',2026102800,'2026-10-28 20:42:52','2026-10-28 20:42:52','2026-10-29 02:00:00')`);
            const initial = [
                {
                    scope: 2,
                    version: 2026102600,
                    action: 'initial',
                    title: '',
                    release_version: null,
                },
                {
                    scope: 3,
                    version: 2026102797,
                    action: 'initial',
                    title: '',
                    release_version: null,
                },
            ];
            for (const [version, overseas, changes] of [
                [1, 2026102797, initial],
                [
                    2,
                    2026102800,
                    [
                        {
                            scope: 3,
                            version: 2026102800,
                            action: 'publish',
                            title: '卢森堡',
                            release_version: 2026102800,
                        },
                    ],
                ],
                [
                    3,
                    2026102900,
                    [
                        {
                            scope: 3,
                            version: 2026102900,
                            action: 'publish',
                            title: '印度',
                            release_version: 2026102900,
                        },
                    ],
                ],
                [
                    4,
                    2026102800,
                    [
                        {
                            scope: 3,
                            version: 2026102800,
                            action: 'rollback',
                            title: '印度',
                            release_version: 2026102900,
                        },
                    ],
                ],
            ])
                await pool.execute(
                    'INSERT INTO region_global_version(version,china_version,overseas_version,changes) VALUES(?,2026102600,?,?)',
                    [version, overseas, JSON.stringify(changes)],
                );
            await setupGlobalVersionSchema(pool);
            await history.locked(restoreGlobalHistory);
            const records = (await page(pool)).records;
            assert.deepEqual(
                records.map((row) => [Number(row.version), row.status]),
                [
                    [3, 'rolled_back'],
                    [2, 'applied'],
                    [1, 'applied'],
                ],
            );
            assert.equal(Number((await currentGlobalVersion(pool)).version), 2);
            await history.locked(restoreGlobalHistory);
            assert.deepEqual(
                (await page(pool)).records,
                records,
                'migration is idempotent',
            );
            const options = await history.releases();
            assert.deepEqual(
                options.map((row) => [row.version, Number(row.global_version)]),
                [
                    [2026102900, 3],
                    [2026102800, 2],
                ],
            );
            await history.replay(2026102900, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 3);
            assert.equal(await count(pool), 3);
        }),
);

test(
    'snapshot-only initialization restores publication history without creating rollback versions',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await pool.query(
                'INSERT INTO data_version(scope,version) VALUES(2,100),(3,200)',
            );
            await history.locked(async () => {});
            await pool.query(
                "INSERT INTO region_data_release(version,scope,title,source,status,parent_version) VALUES(201,3,'overseas','overseas','rolled_back',200)",
            );
            await history.locked(restoreGlobalHistory);
            assert.equal(await count(pool), 2);
            assert.equal(Number((await currentGlobalVersion(pool)).version), 1);
            assert.equal((await page(pool)).records[0].status, 'rolled_back');
        }),
);

test('total version pagination rejects invalid cursors before reading the database', async () => {
    const pool = {
        query() {
            throw new Error('unexpected query');
        },
    };
    for (const query of [
        { limit: 0 },
        { limit: 101 },
        { limit: 1.5 },
        { after_version: -1 },
        { after_version: 'bad' },
    ])
        await assert.rejects(globalVersionPage(pool, query), /分页参数错误/);
});

test(
    'consecutive child releases in one transaction each receive a total version',
    { skip: !enabled },
    () =>
        fixture(async (pool, history) => {
            await seed(pool, history);
            await history.locked(async (db) => {
                await publish(db, 2, 101);
                await publish(db, 2, 102);
            });
            const records = (await page(pool)).records;
            assert.deepEqual(
                records.map((row) => [
                    Number(row.version),
                    row.release_version,
                ]),
                [
                    [3, 102],
                    [2, 101],
                    [1, null],
                ],
            );
            await history.replay(102, 'rollback');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 2);
            await history.replay(101, 'rollback');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 1);
            await history.replay(101, 'apply');
            await history.replay(102, 'apply');
            assert.equal(Number((await currentGlobalVersion(pool)).version), 3);
            assert.equal(await count(pool), 3);
        }),
);
