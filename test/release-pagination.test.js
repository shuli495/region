const test = require('node:test');
const assert = require('node:assert/strict');
const {
    DataHistoryService,
} = require('../dist/app/service/DataHistoryService');

test('total version cursor pagination decodes changes, appends older versions and detects the last page', async () => {
    const rows = [6, 5, 4, 3, 2].map((version) => ({ version }));
    const service = new DataHistoryService({
        async query(sql, params) {
            if (sql.includes("WHERE status='applied'")) return [[]];
            assert.match(sql, /FROM region_global_version/);
            const after = params.length === 2 ? params[0] : Infinity;
            return [
                rows
                    .filter((row) => row.version < after)
                    .slice(0, params.at(-1))
                    .map((row) => ({ ...row, changes: '[]' })),
            ];
        },
    });
    const first = await service.releases({ timeline: 'true', limit: 2 });
    assert.deepEqual(
        first.records.map((row) => row.version),
        [6, 5],
    );
    assert.equal(first.has_more, true);
    assert.deepEqual(first.records[0].changes, []);
    const second = await service.releases({
        timeline: 'true',
        limit: 2,
        after_version: first.next_after_version,
    });
    assert.deepEqual(
        second.records.map((row) => row.version),
        [4, 3],
    );
    const last = await service.releases({
        timeline: 'true',
        limit: 2,
        after_version: second.next_after_version,
    });
    assert.deepEqual(
        last.records.map((row) => row.version),
        [2],
    );
    assert.equal(last.has_more, false);
    const empty = await service.releases({
        timeline: 'true',
        after_version: 2,
    });
    assert.equal(empty.next_after_version, null);
    assert.equal(empty.has_more, false);
    for (const query of [
        { limit: 0 },
        { limit: 101 },
        { after_version: -1 },
        { after_version: 'oops' },
    ])
        await assert.rejects(
            service.releases({ timeline: 'true', ...query }),
            /分页参数错误/,
        );
});
