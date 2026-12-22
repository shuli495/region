import type { Connection, Pool, PoolConnection } from 'mysql2/promise';

type Database = Connection | PoolConnection | Pool;
type VersionChange = {
    scope: number;
    version: number;
    previous_version: number;
    action: 'initial' | 'publish';
    title: string;
    release_version: number | null;
};
export type VersionState = { china: number; overseas: number };
const scopes = [
    { scope: 2, key: 'china' },
    { scope: 3, key: 'overseas' },
] as const;
const parseChanges = (value: any): VersionChange[] =>
    typeof value === 'string' ? JSON.parse(value) : value;
export const GLOBAL_VERSION_SCHEMA = `CREATE TABLE IF NOT EXISTS region_global_version (
    version BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    china_version INT UNSIGNED NOT NULL,
    overseas_version INT UNSIGNED NOT NULL,
    changes JSON NOT NULL,
    release_version INT UNSIGNED NULL,
    status VARCHAR(16) NOT NULL DEFAULT 'applied',
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    KEY release_idx(release_version), KEY current_idx(status,version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export async function setupGlobalVersionSchema(pool: Pool) {
    await pool.query(GLOBAL_VERSION_SCHEMA);
    const [columns]: any = await pool.query(
        'SHOW COLUMNS FROM region_global_version',
    );
    if (!columns.some((column: any) => column.Field === 'release_version'))
        await pool.query(
            'ALTER TABLE region_global_version ADD COLUMN release_version INT UNSIGNED NULL, ADD KEY release_idx(release_version)',
        );
    if (!columns.some((column: any) => column.Field === 'status'))
        await pool.query(
            "ALTER TABLE region_global_version ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'applied', ADD KEY current_idx(status,version)",
        );
}

export async function readVersionState(db: Database): Promise<VersionState> {
    const [rows]: any = await db.query(
        'SELECT scope,version FROM data_version ORDER BY scope',
    );
    const version = (scope: number) =>
        Number(
            rows.find((row: any) => Number(row.scope) === scope)?.version || 0,
        );
    return { china: version(2), overseas: version(3) || version(1) };
}

const initialChanges = (state: VersionState): VersionChange[] =>
    scopes
        .filter(({ key }) => state[key])
        .map(({ scope, key }): VersionChange => ({
            scope,
            version: state[key],
            previous_version: 0,
            action: 'initial',
            title: '',
            release_version: null,
        }));

// All callers hold region-data-patch and use the data update's transaction.
async function insertVersion(
    db: Database,
    state: VersionState,
    changes: VersionChange[],
    release: any = null,
    at = new Date(),
) {
    const [[next]]: any = await db.query(
        'SELECT COALESCE(MAX(version),0)+1 AS version FROM region_global_version',
    );
    await db.execute(
        'INSERT INTO region_global_version(version,china_version,overseas_version,changes,release_version,status,created_at) VALUES(?,?,?,?,?,?,?)',
        [
            next.version,
            state.china,
            state.overseas,
            JSON.stringify(changes),
            release?.version || null,
            release?.status || 'applied',
            at,
        ],
    );
}

// Repair the old snapshot/rollback ledger without changing region data or child audit logs.
export async function restoreGlobalHistory(db: Database) {
    const [totals]: any = await db.query(
        'SELECT * FROM region_global_version ORDER BY version',
    );
    const [releases]: any = await db.query(
        "SELECT * FROM region_data_release WHERE scope IN (2,3) AND status<>'draft' ORDER BY version",
    );
    const byVersion = new Map<number, any>(
        releases.map((release: any) => [Number(release.version), release]),
    );
    const seen = new Set<number>();
    let published = false;
    let rebuild = false;
    for (const total of totals) {
        const changes: any[] = parseChanges(total.changes);
        if (changes.some((change) => change.action === 'rollback')) {
            await db.execute(
                'DELETE FROM region_global_version WHERE version=?',
                [total.version],
            );
            continue;
        }
        const edits = changes.filter((change) => change.release_version);
        if (edits.length > 1) {
            rebuild = true;
            break;
        }
        if (!edits.length) continue;
        const id = Number(edits[0].release_version);
        if (seen.has(id)) {
            await db.execute(
                'DELETE FROM region_global_version WHERE version=?',
                [total.version],
            );
            continue;
        }
        seen.add(id);
        published = true;
        await db.execute(
            'UPDATE region_global_version SET release_version=?,status=? WHERE version=?',
            [id, byVersion.get(id)?.status || total.status, total.version],
        );
    }
    if (published && !rebuild) return;
    if (!releases.length) return;
    if (rebuild) await db.execute('DELETE FROM region_global_version');
    const baseline = rebuild
        ? null
        : totals.find((total: any) =>
              parseChanges(total.changes).every(
                  (change) => change.action === 'initial',
              ),
          );
    const state = await readVersionState(db);
    for (const { scope, key } of scopes) {
        const first = releases.find(
            (release: any) => Number(release.scope) === scope,
        );
        if (first) state[key] = Number(first.parent_version || 0);
    }
    const initial = initialChanges(state);
    if (initial.length) {
        if (baseline)
            await db.execute(
                "UPDATE region_global_version SET china_version=?,overseas_version=?,changes=?,release_version=NULL,status='applied' WHERE version=?",
                [
                    state.china,
                    state.overseas,
                    JSON.stringify(initial),
                    baseline.version,
                ],
            );
        else
            await insertVersion(
                db,
                state,
                initial,
                null,
                new Date(releases[0].created_at),
            );
    }
    for (const release of releases) {
        const scope = Number(release.scope),
            key = scope === 2 ? 'china' : 'overseas';
        const previous = state[key];
        // The snapshot reflects the other child's effective state at publication.
        const snapshot = { ...state, [key]: Number(release.version) };
        await insertVersion(
            db,
            snapshot,
            [
                {
                    scope,
                    version: Number(release.version),
                    previous_version: previous,
                    action: 'publish',
                    title: release.title,
                    release_version: Number(release.version),
                },
            ],
            release,
            new Date(release.created_at),
        );
        if (release.status === 'applied') state[key] = Number(release.version);
    }
}

export async function recordGlobalVersion(db: Database, before: VersionState) {
    const after = await readVersionState(db);
    const [[latest]]: any = await db.query(
        'SELECT version FROM region_global_version ORDER BY version DESC LIMIT 1',
    );
    if (!latest && (before.china || before.overseas))
        await insertVersion(db, before, initialChanges(before));
    const changed = scopes.filter(({ key }) => before[key] !== after[key]);
    if (!changed.length) return;
    const [releases]: any = await db.query(
        `SELECT * FROM region_data_release WHERE ${changed.map(() => '(scope=? AND version BETWEEN ? AND ?)').join(' OR ')}`,
        changed.flatMap(({ scope, key }) => [
            scope,
            Math.min(before[key], after[key]),
            Math.max(before[key], after[key]),
        ]),
    );
    const releaseFor = (scope: number, version: number) =>
        releases.find(
            (release: any) =>
                Number(release.scope) === scope &&
                Number(release.version) === version,
        );
    // Importing initial datasets is a baseline, not two actual modifications.
    if (
        !latest &&
        !before.china &&
        !before.overseas &&
        changed.every(({ scope, key }) => !releaseFor(scope, after[key]))
    ) {
        await insertVersion(db, after, initialChanges(after));
        return;
    }
    const state = { ...before };
    for (const { scope, key } of changed) {
        const previous = releaseFor(scope, before[key]);
        const next = releaseFor(scope, after[key]);
        if (previous?.status === 'rolled_back') {
            state[key] = after[key];
            await db.execute(
                "UPDATE region_global_version SET status='rolled_back' WHERE release_version=?",
                [previous.version],
            );
            continue;
        }
        if (!next) {
            state[key] = after[key];
            await insertVersion(db, state, [
                {
                    scope,
                    version: after[key],
                    previous_version: before[key],
                    action: 'initial',
                    title: '',
                    release_version: null,
                },
            ]);
            continue;
        }
        const chain: any[] = [];
        let step = next;
        while (step && Number(step.version) !== before[key]) {
            chain.push(step);
            step = releaseFor(scope, Number(step.parent_version));
        }
        for (const release of chain.reverse()) {
            const previousVersion = state[key];
            state[key] = Number(release.version);
            const [[existing]]: any = await db.query(
                'SELECT version FROM region_global_version WHERE release_version=? LIMIT 1',
                [release.version],
            );
            if (existing) {
                await db.execute(
                    "UPDATE region_global_version SET status='applied' WHERE version=?",
                    [existing.version],
                );
                continue;
            }
            await insertVersion(
                db,
                state,
                [
                    {
                        scope,
                        version: state[key],
                        previous_version: previousVersion,
                        action: 'publish',
                        title: release.title,
                        release_version: Number(release.version),
                    },
                ],
                release,
            );
        }
    }
}

export async function currentGlobalVersion(db: Database) {
    const [[current]]: any = await db.query(
        "SELECT * FROM region_global_version WHERE status='applied' ORDER BY version DESC LIMIT 1",
    );
    return current
        ? { ...current, effective_versions: await readVersionState(db) }
        : null;
}

export async function globalVersionPage(pool: Pool, query: any = {}) {
    const after = Number(query.after_version || 0),
        limit = Number(query.limit ?? 20);
    if (
        !Number.isSafeInteger(after) ||
        after < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
    )
        throw new Error('分页参数错误');
    const [rows]: any = await pool.query(
        `SELECT * FROM region_global_version${after ? ' WHERE version<?' : ''} ORDER BY version DESC LIMIT ?`,
        after ? [after, limit + 1] : [limit + 1],
    );
    const records = rows
        .slice(0, limit)
        .map((row: any) => ({ ...row, changes: parseChanges(row.changes) }));
    const current = await currentGlobalVersion(pool);
    const ids = [
        ...new Set<number>([
            ...records.flatMap((row: any) =>
                row.changes
                    .map((change: VersionChange) => change.release_version)
                    .filter(Boolean),
            ),
            ...(current ? Object.values(current.effective_versions) : []),
        ]),
    ];
    const [releases]: any = ids.length
        ? await pool.query(
              'SELECT version,scope,title,status,parent_version FROM region_data_release WHERE version IN (?)',
              [ids],
          )
        : [[]];
    const releaseFor = (scope: number, version: number) =>
        releases.find(
            (release: any) =>
                Number(release.scope) === scope &&
                Number(release.version) === version,
        ) || null;
    for (const row of records) {
        for (const change of row.changes)
            change.release = releaseFor(
                change.scope,
                Number(change.release_version),
            );
        if (Number(row.version) !== Number(current?.version)) continue;
        row.effective_versions = current.effective_versions;
        row.linked_versions = scopes
            .filter(({ key }) => current.effective_versions[key])
            .map(({ scope, key }) => {
                const version = current.effective_versions[key],
                    release = releaseFor(scope, version);
                return {
                    scope,
                    version,
                    title: release?.title || '',
                    action: 'carried',
                    release_version: release?.version || null,
                    release,
                };
            });
    }
    return {
        records,
        has_more: rows.length > limit,
        next_after_version: records.at(-1)?.version ?? null,
    };
}
