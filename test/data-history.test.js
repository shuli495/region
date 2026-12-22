const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');

test('grouped history labels region creation, deletion and modification without misclassifying detail changes', async () => {
    const node = { id: 7, name_cn: '地区' };
    const cases = [
        {
            type: 'create',
            parts: [
                ['region', null, node],
                ['region_detail', null, { lat: 1 }],
            ],
        },
        {
            type: 'delete',
            parts: [
                ['region', node, null],
                ['region_detail', { lat: 1 }, null],
            ],
        },
        {
            type: 'update',
            parts: [['region', node, { ...node, name_cn: '新名称' }]],
        },
        { type: 'update', parts: [['region_detail', null, { lat: 1 }]] },
        { type: 'update', parts: [['region_detail', { lat: 1 }, null]] },
        { type: 'create', parts: [['region', 'null', JSON.stringify(node)]] },
        {
            type: 'update',
            parts: [
                ['region', node, null],
                ['region', null, { ...node, name_cn: '替换后' }],
            ],
        },
    ];
    for (const { type, parts } of cases) {
        const service = new DataHistoryService({
            async execute() {
                return [[{ operation_id: 'edit', row_id: 7, first_id: 1 }]];
            },
            async query(sql) {
                assert.match(sql, /FROM region_change_log/);
                return [
                    parts.map(
                        ([table_name, before_data, after_data], index) => ({
                            id: index + 1,
                            operation_id: 'edit',
                            row_id: 7,
                            table_name,
                            source: 'manual',
                            reason: '核对数据',
                            before_data,
                            after_data,
                        }),
                    ),
                ];
            },
        });
        const { records } = await service.changes({ grouped: 'true' });
        assert.equal(records.length, 1);
        assert.equal(records[0].operation_type, type, JSON.stringify(parts));
    }
});

test('grouped history resolves multilingual countries in one query, including deleted regions', async () => {
    const logs = [
        {
            id: 1,
            operation_id: 'lu-sync',
            row_id: 814812,
            table_name: 'region',
            source: 'overseas',
            reason: 'LU 海外同步',
            before_data: { id: 814812, name_en: 'Wahl' },
            after_data: null,
        },
        {
            id: 2,
            operation_id: 'lu-edit',
            row_id: 814813,
            table_name: 'region',
            source: 'overseas',
            reason: 'LU 海外同步',
            before_data: { name_en: 'Before' },
            after_data: { name_en: 'After' },
        },
        {
            id: 3,
            operation_id: 'manual',
            row_id: 3,
            table_name: 'region',
            source: 'manual',
            reason: 'LU 海外同步',
            before_data: { name_cn: '原名' },
            after_data: { name_cn: '新名' },
        },
        {
            id: 4,
            operation_id: 'china',
            row_id: 4,
            table_name: 'region',
            source: 'mca',
            reason: '国内同步任务',
            before_data: { name_cn: '省' },
            after_data: { name_cn: '新省名' },
        },
    ];
    let countryReads = 0;
    const service = new DataHistoryService({
        async execute(sql) {
            assert.match(sql, /GROUP BY operation_id,row_id/);
            return [
                logs.map((r) => ({
                    operation_id: r.operation_id,
                    row_id: r.row_id,
                    first_id: r.id,
                })),
            ];
        },
        async query(sql, params) {
            if (sql.includes('FROM region_change_log')) return [logs];
            assert.match(
                sql,
                /FROM region WHERE level_type=210 AND name_local IN/,
            );
            assert.deepEqual(params, [['LU', 'CN']]);
            countryReads++;
            return [
                [
                    { code: 'LU', name_cn: '卢森堡', name_en: 'Luxembourg' },
                    { code: 'CN', name_cn: '中国', name_en: 'China' },
                ],
            ];
        },
    });
    const page = await service.changes({ grouped: 'true' });
    assert.equal(countryReads, 1);
    assert.equal(page.records[0].display_name, 'Wahl');
    assert.deepEqual(page.records[0].country, {
        code: 'LU',
        name_cn: '卢森堡',
        name_en: 'Luxembourg',
    });
    assert.deepEqual(page.records[1].country, page.records[0].country);
    assert.equal(
        page.records[2].country,
        null,
        'manual reasons must not be misread as a country code',
    );
    assert.equal(page.records[3].country.name_en, 'China');
});

test(
    'MySQL history: manual edits, association, publish, rollback and replay restore all three tables',
    { skip: !(process.env.MCA_TEST_SOCKET || process.env.MCA_TEST_PORT) },
    async () => {
        const mysql = require('mysql2/promise');
        const options = {
            socketPath: process.env.MCA_TEST_PORT
                ? undefined
                : process.env.MCA_TEST_SOCKET,
            ...(process.env.MCA_TEST_PORT
                ? { host: '127.0.0.1', port: Number(process.env.MCA_TEST_PORT) }
                : {}),
            user: 'root',
        };
        const admin = await mysql.createConnection(options);
        const database = `history_test_${process.pid}_${Date.now()}`;
        await admin.query(`CREATE DATABASE ${database}`);
        const pool = mysql.createPool({
            supportBigNumbers: true,
            bigNumberStrings: true,
            ...options,
            database,
            connectionLimit: 3,
        });
        try {
            for (const sql of fs
                .readFileSync('data/schema/region.sql', 'utf8')
                .split(';')
                .filter((s) => s.trim()))
                await pool.query(sql);
            await pool.query(
                "INSERT INTO region(id,code,name_cn,parent_id,level_type,depth,has_children) VALUES(1,'296','中国',NULL,210,1,1),(2,'110000','省',1,310,2,1),(3,'110101','县',2,620,3,1),(4,'110101001','旧街道',3,760,4,1),(5,'110101001001','村',4,810,5,0)",
            );
            await pool.query(
                'INSERT INTO region_detail(region_id,lat,lng) VALUES(4,20,100)',
            );
            await pool.query(
                "INSERT INTO region_search(region_id,parent_id,search_text) VALUES(4,3,'旧街道')",
            );
            await pool.query(
                'INSERT INTO data_version(scope,version) VALUES(2,2026091602)',
            );
            const service = new DataHistoryService(pool);
            await service.setup();
            const snapshot = async () => {
                const data = {};
                for (const table of [
                    'region',
                    'region_detail',
                    'region_search',
                ]) {
                    [data[table]] = await pool.query(
                        `SELECT * FROM ${table} ORDER BY 1`,
                    );
                }
                return data;
            };
            const baseline = await snapshot();
            await assert.rejects(
                service.edit({
                    action: 'update',
                    id: 4,
                    fields: { parent_id: 5 },
                    reason: '循环',
                }),
                /循环/,
            );
            const first = await service.edit({
                action: 'update',
                id: 4,
                fields: { name_cn: '新街道', parent_id: 2, code: '110101002' },
                detail: { lng: 121 },
                reason: '核实更名并调整隶属',
            });
            assert.ok(first.changes > 0);
            const second = await service.edit({
                action: 'create',
                fields: {
                    code: '110101003',
                    name_cn: '新增街道',
                    level_type: 760,
                    parent_id: 3,
                },
                reason: '新增',
            });
            assert.deepEqual(
                await snapshot(),
                baseline,
                'pending edits leave live data unchanged',
            );
            const draft = await service.publishReview(
                second.review.id,
                second.review.fingerprint,
            );
            const [[village]] = await pool.query(
                'SELECT depth FROM region WHERE id=5',
            );
            assert.equal(village.depth, 4);
            const [[details]] = await pool.query(
                'SELECT lat,lng FROM region_detail WHERE region_id=4',
            );
            assert.deepEqual(details, { lat: 20, lng: 121 });
            const after = await snapshot();
            const count = (
                await service.changes({ version: draft.version, limit: 1000 })
            ).records.length;
            await service.replay(draft.version, 'rollback');
            assert.deepEqual(await snapshot(), baseline);
            const [[version]] = await pool.query(
                'SELECT version FROM data_version WHERE scope=2',
            );
            assert.equal(version.version, 2026091602);
            await service.replay(draft.version, 'apply');
            assert.deepEqual(await snapshot(), after);
            assert.equal(
                (await service.changes({ version: draft.version, limit: 1000 }))
                    .records.length,
                count,
            );
            await pool.query("UPDATE region SET name_cn='外部修改' WHERE id=4");
            await assert.rejects(
                service.replay(draft.version, 'rollback'),
                /数据已变化/,
            );
            await pool.query("UPDATE region SET name_cn='新街道' WHERE id=4");
            await assert.rejects(
                service.edit({ action: 'delete', id: 4, reason: '删除' }),
                /cascade/,
            );
            const removed = await service.edit({
                action: 'delete',
                id: 4,
                cascade: true,
                reason: '已确认删除子树',
            });
            const deletion = await service.publishReview(
                removed.review.id,
                removed.review.fingerprint,
            );
            await assert.rejects(
                service.replay(draft.version, 'rollback'),
                /当前版本/,
            );
            await service.replay(deletion.version, 'rollback');
            assert.deepEqual(await snapshot(), after);
            await service.replay(deletion.version, 'apply');
            const [[gone]] = await pool.query(
                'SELECT COUNT(*) AS n FROM region WHERE id IN (4,5)',
            );
            assert.equal(Number(gone.n), 0);
            await service.replay(deletion.version, 'rollback');
            await service.edit({
                action: 'update',
                id: 4,
                fields: { name_cn: '未归档' },
                reason: '临时修改',
            });
            await assert.rejects(
                service.replay(draft.version, 'rollback'),
                /待发布/,
            );
        } finally {
            await pool.end();
            await admin.query(`DROP DATABASE ${database}`);
            await admin.end();
        }
    },
);
