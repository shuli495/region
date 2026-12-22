const test = require('node:test');
const assert = require('node:assert/strict');
const { releaseVersionRows } = require('../dist/app/common/ReleaseVersions');

test('current total version includes unchanged China and updated overseas subversions without changing the event', () => {
    const overseas = {
        scope: 3,
        version: 2026102900,
        action: 'publish',
        title: '印度',
        release_version: 2026102900,
    };
    const global = {
        china_version: 2026102600,
        overseas_version: 2026102900,
        changes: [overseas],
    };
    assert.deepEqual(
        releaseVersionRows(global, true).map((row) => [
            row.scope,
            row.version,
            row.action,
        ]),
        [
            [2, 2026102600, 'carried'],
            [3, 2026102900, 'publish'],
        ],
    );
    assert.equal(releaseVersionRows(global, true)[1], overseas);
    assert.deepEqual(global.changes, [overseas]);
    assert.equal(releaseVersionRows(global, false), global.changes);
});

test('current snapshots preserve both changes, rollback-to-zero actions and missing subversions', () => {
    const china = { scope: 2, version: 100, action: 'publish' };
    const overseas = { scope: 3, version: 200, action: 'publish' };
    assert.deepEqual(
        releaseVersionRows(
            {
                china_version: 100,
                overseas_version: 200,
                changes: [china, overseas],
            },
            true,
        ),
        [china, overseas],
    );
    const rollback = { scope: 2, version: 0, action: 'rollback' };
    assert.deepEqual(
        releaseVersionRows(
            { china_version: 0, overseas_version: 0, changes: [rollback] },
            true,
        ),
        [rollback],
    );
    assert.deepEqual(
        releaseVersionRows(
            { china_version: 100, overseas_version: 0, changes: [china] },
            true,
        ),
        [china],
    );
});

test('each subversion belongs to its newest displayed total version across loaded pages', () => {
    const {
        releaseTimelineRows,
    } = require('../dist/app/common/ReleaseVersions');
    const china = { scope: 2, version: 2026102600, action: 'initial' };
    const totals = [
        {
            version: 3,
            china_version: 2026102600,
            overseas_version: 2026102900,
            changes: [{ scope: 3, version: 2026102900, action: 'publish' }],
        },
        {
            version: 2,
            china_version: 2026102600,
            overseas_version: 2026102800,
            changes: [{ scope: 3, version: 2026102800, action: 'publish' }],
        },
        {
            version: 1,
            china_version: 2026102600,
            overseas_version: 2026102797,
            changes: [
                china,
                { scope: 3, version: 2026102797, action: 'initial' },
            ],
        },
    ];
    const before = JSON.stringify(totals);
    const rows = releaseTimelineRows(totals, 3);
    assert.deepEqual(
        rows.map((row) => [
            row.version,
            row.versions.map((child) => child.version),
        ]),
        [
            [3, [2026102600, 2026102900]],
            [2, [2026102800]],
            [1, [2026102797]],
        ],
    );
    assert.deepEqual(
        releaseTimelineRows(totals.slice(0, 2), 3),
        rows.slice(0, 2),
    );
    assert.equal(
        JSON.stringify(totals),
        before,
        'snapshots and audit events are preserved',
    );
});

test('moved child releases keep their operations and empty historical associations are omitted', () => {
    const {
        releaseTimelineRows,
    } = require('../dist/app/common/ReleaseVersions');
    const release = { version: 100, scope: 2, status: 'applied' };
    const totals = [
        {
            version: 3,
            china_version: 100,
            overseas_version: 200,
            changes: [{ scope: 3, version: 200, action: 'publish' }],
        },
        {
            version: 2,
            china_version: 100,
            overseas_version: 0,
            changes: [
                {
                    scope: 2,
                    version: 100,
                    action: 'publish',
                    release_version: 100,
                    release,
                },
            ],
        },
    ];
    const rows = releaseTimelineRows(totals, 3);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].versions[0].release, release);
    assert.equal(rows[0].versions[0].release_version, 100);
    assert.equal(totals.length, 2);
});

test('current associations follow effective subversions after withdrawing the other scope, preserving the publication snapshot', () => {
    const global = {
        china_version: 101,
        overseas_version: 201,
        effective_versions: { china: 101, overseas: 200 },
        changes: [{ scope: 2, version: 101, action: 'publish' }],
        linked_versions: [
            {
                scope: 3,
                version: 200,
                action: 'carried',
                release_version: 200,
                release: { version: 200, status: 'applied' },
            },
        ],
    };
    const rows = releaseVersionRows(global, true);
    assert.deepEqual(
        rows.map((row) => [row.scope, row.version]),
        [
            [2, 101],
            [3, 200],
        ],
    );
    assert.equal(rows[1].release.version, 200);
    assert.equal(global.overseas_version, 201);
});
