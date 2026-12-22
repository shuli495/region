const test = require('node:test');
const assert = require('node:assert/strict');
const {
    defaultSchedule,
    validateSchedule,
    readSchedule,
    saveSchedule,
} = require('../dist/app/service/SyncSchedule');
const { dueVersion } = require('../dist/app/service/McaSyncService');

test('schedule validates integer ranges and annual dates', () => {
    assert.deepEqual(validateSchedule(defaultSchedule), defaultSchedule);
    for (const changes of [
        { chinaMonth: 13 },
        { chinaMonth: 2, chinaDay: 29 },
        { chinaMonth: 4, chinaDay: 31 },
        { overseasHours: 0 },
        { osmDays: 1.5 },
        { chinaRetryHours: '1' },
    ])
        assert.throws(() =>
            validateSchedule({ ...defaultSchedule, ...changes }),
        );
});

test('custom annual deadline uses Shanghai time and the configured date', () => {
    const schedule = {
        ...defaultSchedule,
        chinaMonth: 12,
        chinaDay: 5,
        chinaHour: 8,
    };
    assert.equal(dueVersion(new Date('2026-12-04T23:59:00Z'), schedule), null);
    assert.equal(
        dueVersion(new Date('2026-12-05T00:00:00Z'), schedule),
        20261205,
    );
    assert.equal(dueVersion(new Date('2027-01-01T00:00:00Z'), schedule), null);
});

test('saving persists settings and reschedules overseas jobs atomically', async () => {
    const calls = [];
    let saved;
    const db = {
        beginTransaction: async () => calls.push('begin'),
        execute: async (sql, args) => {
            calls.push(sql);
            if (sql.startsWith('INSERT')) saved = JSON.parse(args[0]);
            else assert.deepEqual(args, [48, 3]);
        },
        commit: async () => calls.push('commit'),
        rollback: async () => calls.push('rollback'),
        release: () => calls.push('release'),
    };
    const pool = {
        getConnection: async () => db,
        query: async () => [[{ settings: saved }]],
    };
    const settings = {
        ...defaultSchedule,
        overseasHours: 48,
        overseasRetryHours: 3,
    };
    await saveSchedule(pool, settings);
    assert.deepEqual(await readSchedule(pool), settings);
    assert.equal(calls[0], 'begin');
    assert.deepEqual(calls.slice(-2), ['commit', 'release']);
    db.execute = async () => {
        throw new Error('write failed');
    };
    await assert.rejects(saveSchedule(pool, settings), /write failed/);
    assert.deepEqual(calls.slice(-2), ['rollback', 'release']);
});

test('next synchronization accounts for annual completion, retry delays and minute ticks', () => {
    const {
        nextChinaSync,
        nextScheduleTick,
    } = require('../dist/app/service/SyncSchedule');
    const now = new Date('2026-10-27T00:00:15Z');
    assert.equal(
        nextChinaSync(defaultSchedule, 2026102600, null, now),
        '2027-01-09T18:00:00.000Z',
    );
    // 年度时间已到，但本地尚未同步该年度版本。
    assert.equal(
        nextChinaSync(defaultSchedule, 2025011000, null, now),
        '2026-10-27T00:01:00.000Z',
    );
    const schedule = {
        ...defaultSchedule,
        chinaMonth: 12,
        chinaDay: 5,
        chinaHour: 8,
        chinaRetryHours: 3,
    };
    assert.equal(
        nextChinaSync(schedule, 2026102600, null, now),
        '2026-12-05T00:00:00.000Z',
    );
    assert.equal(
        nextChinaSync(
            schedule,
            0,
            { status: 'failed', updated_at: '2026-10-27T00:00:10Z' },
            now,
        ),
        '2026-10-27T03:01:00.000Z',
    );
    assert.equal(
        nextChinaSync(
            schedule,
            0,
            { status: 'fetching', updated_at: now },
            now,
        ),
        '2026-10-27T00:01:00.000Z',
    );
    assert.equal(
        nextScheduleTick('2026-10-26T12:00:00Z', now),
        '2026-10-27T00:01:00.000Z',
    );
    assert.equal(
        nextChinaSync(
            defaultSchedule,
            2026011000,
            null,
            new Date('2026-12-31T16:00:00Z'),
        ),
        '2027-01-09T18:00:00.000Z',
    );
});

test('calendar schedules use Shanghai minutes, skip absent dates and stop after a one-off', () => {
    const {
        calendarOccurrence,
        validateRule,
        nextOverseasSync,
    } = require('../dist/app/service/SyncSchedule');
    const rule = {
        frequency: 'daily',
        time: '08:30',
        date: '2026-10-29',
        weekday: 1,
        day: 31,
        month: 1,
    };
    const now = new Date('2026-10-28T00:30:00Z');
    assert.equal(
        calendarOccurrence(rule, now).toISOString(),
        '2026-10-29T00:30:00.000Z',
    );
    assert.equal(
        calendarOccurrence(rule, now, false).toISOString(),
        now.toISOString(),
    );
    assert.equal(
        calendarOccurrence({ ...rule, frequency: 'weekly' }, now).toISOString(),
        '2026-11-02T00:30:00.000Z',
    );
    assert.equal(
        calendarOccurrence(
            { ...rule, frequency: 'monthly' },
            new Date('2026-10-31T00:30:00Z'),
        ).toISOString(),
        '2026-12-31T00:30:00.000Z',
    );
    assert.equal(
        calendarOccurrence(
            { ...rule, frequency: 'yearly', month: 2, day: 29 },
            now,
        ).toISOString(),
        '2028-02-29T00:30:00.000Z',
    );
    const once = { ...rule, frequency: 'once' };
    assert.equal(
        calendarOccurrence(once, new Date('2026-10-30T00:00:00Z')),
        null,
    );
    assert.equal(calendarOccurrence(once, now, false), null);
    for (const change of [
        { time: '24:00' },
        { weekday: 7 },
        { frequency: 'once', date: '2026-02-30' },
        { frequency: 'yearly', month: 4, day: 31 },
    ])
        assert.throws(() => validateRule({ ...rule, ...change }));
    const schedule = {
        ...defaultSchedule,
        china: rule,
        geonames: rule,
        osm: once,
    };
    assert.deepEqual(validateSchedule(schedule), schedule);
    assert.equal(
        nextOverseasSync(schedule, now).toISOString(),
        '2026-10-29T00:30:00.000Z',
    );
});

test('saving calendar settings resets pending and completed jobs to a future occurrence', async () => {
    const calls = [];
    const db = {
        beginTransaction: async () => {},
        execute: async (sql, args) => calls.push([sql, args]),
        commit: async () => {},
        rollback: async () => {},
        release: () => {},
    };
    const rule = {
        frequency: 'once',
        time: '09:15',
        date: '2099-12-01',
        weekday: 1,
        day: 1,
        month: 1,
    };
    await saveSchedule(
        { getConnection: async () => db },
        { ...defaultSchedule, geonames: rule, osm: rule },
    );
    assert.match(calls[2][0], /pending.*completed/);
    assert.equal(calls[2][1][0].toISOString(), '2099-12-01T01:15:00.000Z');
});
