const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');

test('continent, country and overseas names can be edited with audit and search updates', async () => {
    for (const level of [110, 210, 310]) {
        const calls = [];
        const row = { id: 12, parent_id: null, level_type: level };
        const db = {
            execute: async (sql, values) => {
                calls.push({ sql, values });
                if (
                    sql === 'SELECT * FROM region WHERE id=?' ||
                    sql.startsWith(
                        'WITH RECURSIVE tree AS (SELECT id,parent_id,name_cn',
                    )
                )
                    return [[row]];
                if (sql === 'SELECT id,parent_id FROM region WHERE id=?')
                    return [[row]];
                if (sql.includes('COUNT(*) AS n')) return [[{ n: 1 }]];
                return [[]];
            },
            query: async (sql) => {
                calls.push({ sql });
                return [{ affectedRows: 0 }];
            },
        };
        const service = new DataHistoryService({});
        service.locked = async (action) => action(db);
        const result = await service.edit({
            action: 'update',
            id: 12,
            fields: { name_cn: '新名称' },
            reason: '修正名称',
        });
        assert.equal(result.id, 12);
        assert.ok(
            calls.some((call) => call.sql.startsWith('UPDATE region SET')),
        );
        assert.ok(
            calls.some((call) =>
                call.sql.startsWith('INSERT INTO region_search'),
            ),
        );
        assert.ok(
            calls.some((call) =>
                call.sql.startsWith('INSERT INTO region_change_log'),
            ),
        );
        assert.ok(
            !calls.some((call) =>
                call.sql.includes(
                    'WITH RECURSIVE tree AS (SELECT id,parent_id FROM',
                ),
            ),
        );
        assert.ok(
            calls.some(
                (call) => call.sql === 'ROLLBACK TO SAVEPOINT manual_preview',
            ),
        );
        assert.equal(result.pending, true);
        await assert.rejects(
            service.edit({
                action: 'update',
                id: 12,
                fields: { parent_id: 0 },
                reason: '无效父级',
            }),
            /正整数/,
        );
    }
});

test('country and overseas parent updates keep cycle checks, audit both parents and update descendants', async () => {
    for (const level_type of [210, 310]) {
        const calls = [];
        const db = {
            execute: async (sql, values) => {
                calls.push({ sql, values });
                if (sql === 'SELECT * FROM region WHERE id=?')
                    return [[{ id: 12, parent_id: 1, level_type }]];
                if (sql.startsWith('SELECT id,parent_id,name_cn,level_type'))
                    return [
                        [
                            {
                                id: 2,
                                parent_id: null,
                                name_cn: '欧洲',
                                level_type: 110,
                            },
                        ],
                    ];
                if (sql.startsWith('WITH RECURSIVE'))
                    return [
                        [
                            { id: 12, parent_id: 1 },
                            { id: 13, parent_id: 12 },
                        ],
                    ];
                if (sql.includes('COUNT(*) AS n')) return [[{ n: 1 }]];
                return [[]];
            },
            query: async (sql, values) => {
                calls.push({ sql, values });
                return [{ affectedRows: 0 }];
            },
        };
        const service = new DataHistoryService({});
        service.locked = async (action) => action(db);
        await service.edit({
            action: 'update',
            id: 12,
            fields: { parent_id: 2 },
            reason: '修正父级',
        });
        assert.ok(
            calls.some(
                (call) =>
                    call.sql.startsWith('UPDATE region SET') &&
                    call.values[0] === 2,
            ),
        );
        assert.ok(calls.some((call) => call.sql.startsWith('WITH RECURSIVE')));
        assert.ok(
            calls.some((call) =>
                call.sql.startsWith('INSERT INTO region_search'),
            ),
        );
        const scope = calls.find(
            (call) => call.sql === 'INSERT IGNORE INTO audit_scope VALUES ?',
        );
        assert.deepEqual(
            scope.values[0].map((row) => row[0]).sort((a, b) => a - b),
            [1, 2, 12, 13],
        );
        await assert.rejects(
            service.edit({
                action: 'update',
                id: 12,
                fields: { parent_id: 12 },
                reason: '循环',
            }),
            /循环/,
        );
    }
});

test('administrative codes and levels accept global region formats and reject invalid input', async () => {
    const calls = [];
    const db = {
        execute: async (sql, values) => {
            calls.push({ sql, values });
            if (sql === 'SELECT * FROM region WHERE id=?')
                return [[{ id: 1, parent_id: null, level_type: 110 }]];
            if (sql.startsWith('WITH RECURSIVE'))
                return [[{ id: 1, parent_id: null }]];
            if (sql.includes('COUNT(*) AS n')) return [[{ n: 1 }]];
            return [[]];
        },
        query: async () => [{ affectedRows: 0 }],
    };
    const service = new DataHistoryService({});
    service.locked = async (action) => action(db);
    for (const [code, level_type] of [
        ['1', 110],
        ['US-CA', 310],
        ['OSM:123', 620],
        ['110101', 610],
        ['HK', 420],
    ]) {
        await service.edit({
            action: 'update',
            id: 1,
            fields: { code, level_type },
            reason: '修正代码和层级',
        });
        assert.ok(
            calls.some(
                (call) =>
                    call.sql.startsWith('UPDATE region SET') &&
                    call.values[0] === code &&
                    call.values[1] === level_type,
            ),
        );
    }
    for (const fields of [
        { code: '' },
        { code: 'x'.repeat(33) },
        { code: 'x; DROP TABLE region' },
        { level_type: 999 },
        { level_type: 310.5 },
    ])
        await assert.rejects(
            service.edit({
                action: 'update',
                id: 1,
                fields,
                reason: '无效输入',
            }),
        );
});
