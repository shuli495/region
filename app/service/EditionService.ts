import type { Pool, PoolConnection } from 'mysql2/promise';
import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
    auxiliary,
    manifest,
    loadEdition,
    createTable,
    workspace,
    generate,
    readLocal,
    content,
    today,
    Edition,
    Progress,
    Row,
} from './EditionFiles';
import {
    bulk,
    editionSchema,
    applyAux,
    applyRows,
    saveRows,
    restoreRows,
    setState,
    state,
} from './EditionStore';
import { align, merge, Decision, Issue, Mapping } from './EditionMerge';
import { assertClean, nextVersion, registerAuto } from './DataHistoryService';
import { readVersionState, recordGlobalVersion } from './GlobalVersion';

import { editionSettings } from './EditionSettings';
import { fetchIndex, installFiles, RemoteEdition } from './EditionDownload';

const jobLock = 'region-edition';
const requireClean = async (c: PoolConnection) => {
    await assertClean(c, 2);
    await assertClean(c, 3);
    const [[r]]: any = await c.query(
        "SELECT (SELECT COUNT(*) FROM region_change_review WHERE status='ready') reviews,(SELECT COUNT(*) FROM region_sync_job WHERE status<>'completed') china,(SELECT COUNT(*) FROM region_overseas_job WHERE status IN ('ready','suggestions','fetching','applying') OR (status='conflicts' AND snapshot_dir IS NOT NULL)) overseas",
    );
    if (Number(r.reviews) || Number(r.china) || Number(r.overseas))
        throw Error('请先完成本地同步和待发布修改');
};
async function contentsMatch(
    c: PoolConnection,
    db: DatabaseSync,
    expected: string,
    progress: Progress,
) {
    db.exec('DROP TABLE local');
    await readLocal(c, db, async () => {});
    await progress('核对写入结果', 97);
    if (content(db, 'local').digest !== expected)
        throw Error('写入后的数据摘要不一致');
}
async function history(c: PoolConnection, version: string) {
    const [[r]]: any = await c.execute(
        "SELECT * FROM region_edition_history WHERE version=? AND status='applied' ORDER BY id DESC LIMIT 1",
        [version],
    );
    return r;
}
async function baseline(
    c: PoolConnection,
    db: DatabaseSync,
    index: Edition[],
    current: Row,
    progress: Progress,
) {
    const pos = index.findIndex((r) => r.version === current.version);
    if (pos >= 0 && index[pos].digest !== current.digest)
        throw Error('已安装的发行版本被替换');
    const record = await history(c, current.version);
    if (!record && content(db, 'local').digest === current.digest) {
        createTable(db, 'base');
        db.exec('INSERT INTO base SELECT * FROM local');
    } else if (record) await restoreRows(c, db, 'base', record.id, 'baseline');
    else if (pos >= 0)
        await loadEdition(db, 'base', index.slice(0, pos + 1), progress);
    else throw Error('缺少上次发行基准');
    if (content(db, 'base').digest !== current.digest)
        throw Error('本地发行基准校验失败');
}
async function insertHistory(
    c: PoolConnection,
    previous: Row | null,
    target: Row,
    totals: Row,
    beforeHash: string | null,
    afterHash: string,
) {
    const [r]: any = await c.execute(
        "INSERT INTO region_edition_history(previous_version,version,before_hash,after_hash,before_state,after_state,totals,status) VALUES(?,?,?,?,?,?,?,'applied')",
        [
            previous?.version || null,
            target.version,
            beforeHash,
            afterHash,
            previous ? JSON.stringify(previous) : null,
            JSON.stringify(target),
            JSON.stringify(totals),
        ],
    );
    return Number(r.insertId);
}
async function markSource(
    c: PoolConnection,
    db: DatabaseSync,
    r: Edition,
    mapping: Mapping = [],
) {
    const current = {
        version: r.version,
        digest: r.digest,
        mapping,
    };
    const id = await insertHistory(
        c,
        null,
        current,
        { published: true },
        null,
        r.digest,
    );
    await saveRows(c, db, 'local', id, 'baseline');
    await setState(c, current);
}
export class EditionService {
    constructor(private pool: Pool) {}
    async setup() {
        for (const sql of editionSchema) await this.pool.query(sql);
    }
    async status() {
        let warning = '';
        const index = await manifest().catch((e: Error) => {
            warning = e.message;
            return { releases: [] as Edition[] };
        });
        const [[current]]: any = await this.pool.query(
            'SELECT version,digest FROM region_edition_state WHERE id=1',
        );
        const installedFile = index.releases.find(
            (r) => r.version === current?.version,
        );
        if (installedFile && installedFile.digest !== current.digest)
            warning = '已安装的发行版本被替换';
        const [[job]]: any = await this.pool.query(
            "SELECT token,status,step,progress,plan,last_error,IS_USED_LOCK('region-edition') IS NOT NULL running FROM region_edition_job WHERE id=1",
        );
        if (job?.status === 'running' && !Number(job.running)) {
            job.status = 'failed';
            job.last_error = '任务中断，请重新执行';
        }
        const [records]: any = await this.pool.query(
            'SELECT id,previous_version,version,totals,status,created_at FROM region_edition_history ORDER BY id DESC LIMIT 30',
        );
        return {
            warning,
            installed: current?.version || null,
            latest: index.releases.at(-1) || null,
            releases: index.releases,
            job: job || null,
            records,
            today: today(),
        };
    }
    async conflicts(token: string, page: number) {
        if (!Number.isSafeInteger(page) || page < 1) throw Error('页码错误');
        const [rows]: any = await this.pool.query(
            'SELECT id,item,decision,risk FROM region_edition_conflict WHERE token=? ORDER BY id LIMIT 50 OFFSET ?',
            [token, (page - 1) * 50],
        );
        const [[count]]: any = await this.pool.query(
            'SELECT COUNT(*) total,COUNT(*)-COUNT(decision) pending FROM region_edition_conflict WHERE token=?',
            [token],
        );
        return {
            rows,
            total: Number(count.total),
            pending: Number(count.pending),
        };
    }
    async decide(body: Row) {
        if (
            !['local', 'remote', 'custom'].includes(body.choice) ||
            typeof body.token !== 'string' ||
            (!body.all && !Number.isSafeInteger(body.id)) ||
            (body.all && body.choice === 'custom') ||
            (body.all !== undefined && typeof body.all !== 'boolean') ||
            (body.choice === 'custom' &&
                (typeof body.value !== 'string' || body.value.length > 128))
        )
            throw Error('处理方式错误');
        const [r]: any = await this.pool.execute(
            "UPDATE region_edition_conflict c JOIN region_edition_job j ON j.id=1 AND j.token=c.token SET c.decision=? WHERE j.status='preview' AND c.token=? AND " +
                (body.all ? 'c.risk=0' : 'c.id=?'),
            [
                JSON.stringify({ choice: body.choice, value: body.value }),
                body.token,
                ...(body.all ? [] : [body.id]),
            ],
        );
        return { saved: r.affectedRows };
    }
    async checkUpdates() {
        const settings = editionSettings();
        if (!settings.enabled) return;
        const { installed, job } = await this.status();
        if (!installed || Number(job?.running) || job?.status === 'preview')
            return;
        const remote = await fetchIndex(settings.url);
        if (remote.index.releases.at(-1).version <= installed) return;
        return this.run({ action: 'analyze' }, undefined, remote);
    }
    async run(body: Row, started?: () => void, remote?: RemoteEdition) {
        const action = body.action;
        if (
            ![
                'init',
                'analyze',
                'apply',
                'base',
                'update',
                'bind',
                'rollback',
                'replay',
            ].includes(action)
        )
            throw Error('数据包操作错误');
        const c = await this.pool.getConnection();
        const locks: string[] = [];
        let token = '';
        let previous: any;
        let position = 0;
        const progress: Progress = async (step, percent) => {
            position = Math.max(position, percent);
            await this.pool.execute(
                'UPDATE region_edition_job SET step=?,progress=? WHERE id=1 AND token=?',
                [step, position, token],
            );
        };
        try {
            for (const name of [
                jobLock,
                'region-full-sync',
                'region-overseas-run',
                'region-data-patch',
            ]) {
                const [[l]]: any = await c.execute(
                    'SELECT GET_LOCK(?,0) acquired',
                    [name],
                );
                if (!Number(l.acquired)) throw Error('其他数据任务正在运行');
                locks.push(name);
            }
            const [[lastJob]]: any = await c.query(
                'SELECT * FROM region_edition_job WHERE id=1',
            );
            previous = lastJob;
            if (
                action === 'apply' &&
                (!previous ||
                    previous.token !== body.token ||
                    previous.status !== 'preview')
            )
                throw Error('请先重新分析数据包');
            const current = await state(c);
            if (remote) {
                const target = remote.index.releases.at(-1);
                if (
                    !current ||
                    current.version >= target.version ||
                    previous?.status === 'preview'
                )
                    return;
                const [[rollback]]: any = await c.execute(
                    "SELECT id FROM region_edition_history WHERE status='rolled_back' AND version>=? LIMIT 1",
                    [target.version],
                );
                if (rollback) return;
                await requireClean(c);
                await installFiles(remote, current);
            }
            const index = (await manifest()).releases;
            const latest = index.at(-1);
            if (!['base', 'rollback', 'replay'].includes(action) && !latest)
                throw Error('缺少发行数据包');
            if (current && !latest && action === 'base')
                throw Error('缺少原发行清单，请先恢复发行目录');
            if (body.version !== undefined && body.version !== latest?.version)
                throw Error('发行版本已变化，请刷新');
            token = action === 'apply' ? body.token : randomUUID();
            await c.execute(
                "INSERT INTO region_edition_job(id,token,status,step,progress) VALUES(1,?,'running','准备中',0) ON DUPLICATE KEY UPDATE token=VALUES(token),status='running',step='准备中',progress=0,plan=NULL,last_error=NULL",
                [token],
            );
            started?.();
            if (action !== 'apply')
                await c.query('DELETE FROM region_edition_conflict');
            await c.beginTransaction();
            await requireClean(c);
            if (action === 'init') {
                const [[historyRows]]: any = await c.query(
                    'SELECT (SELECT count(*) FROM data_version)+(SELECT count(*) FROM region_data_release)+(SELECT count(*) FROM region_detail)+(SELECT count(*) FROM region_search) n',
                );
                if (Number(historyRows.n)) throw Error('初始化仅适用于空库');
            }
            let plan: Row;
            if (action === 'base' || action === 'update') {
                if (latest && latest.digest !== current?.digest)
                    throw Error('发行基准不一致，请先分析更新');
                if (latest && current?.version !== latest.version)
                    throw Error('请先应用最新数据包或核对本地基准');
                const mapping: Mapping = current?.mapping || [];
                const edition = await generate(
                    c,
                    action,
                    today(),
                    progress,
                    latest?.version || '',
                    mapping,
                );
                await workspace(async (db) => {
                    await loadEdition(
                        db,
                        'local',
                        [...index, edition],
                        async () => {},
                    );
                    await markSource(c, db, edition, mapping);
                });
                plan = { version: edition.version, generated: true };
            } else
                plan = await workspace(async (db) => {
                    const n = await readLocal(c, db, progress);
                    const localHash = content(db, 'local').digest;
                    if (action === 'rollback' || action === 'replay')
                        return this.replay(
                            c,
                            db,
                            action,
                            body,
                            localHash,
                            progress,
                        );
                    if (action === 'bind') {
                        const same = [...index]
                            .reverse()
                            .find((r) => r.digest === localHash);
                        if (
                            !same ||
                            (current && current.version !== same.version)
                        )
                            throw Error('当前库与发行基准不一致，无法自动关联');
                        if (!current) {
                            await loadEdition(
                                db,
                                'verified',
                                index.slice(0, index.indexOf(same) + 1),
                                progress,
                            );
                            await markSource(c, db, same);
                        }
                        return { version: same.version, bound: true };
                    }
                    if (action === 'init' && current)
                        throw Error('已有发行基准，请先检查数据库');
                    if (action === 'init' && n)
                        throw Error('初始化仅适用于空库');
                    if (!n && action !== 'init') throw Error('请先初始化数据');
                    if (current && current.version >= latest.version)
                        throw Error('当前已是最新版本');
                    let from = current;
                    if (n && !from) {
                        const same = [...index]
                            .reverse()
                            .find((r) => r.digest === localHash);
                        if (!same)
                            throw Error('缺少发行基准，无法安全合并本地修改');
                        from = {
                            version: same.version,
                            digest: same.digest,
                            mapping: [],
                        };
                        if (same === latest) {
                            await loadEdition(db, 'verified', index, progress);
                            await markSource(c, db, same);
                            return { bound: true, version: same.version };
                        }
                    }
                    if (from) await baseline(c, db, index, from, progress);
                    else createTable(db, 'base');
                    const meta = await loadEdition(
                        db,
                        'remote',
                        index,
                        progress,
                        from?.version,
                    );
                    await progress('合并本地变更', 42);
                    const target = {
                        version: latest.version,
                        digest: latest.digest,
                        mapping: [] as Mapping,
                    };
                    let totals: Row = {
                        added: latest.count,
                        changed: 0,
                        removed: 0,
                        kept: 0,
                        same: 0,
                    };
                    let issues: Issue[] = [];
                    const answers: Record<string, Decision> = {};
                    if (action === 'apply') {
                        const preview = previous.plan;
                        if (
                            preview.fileHash !== latest.sha256 ||
                            preview.localHash !== localHash ||
                            preview.digest !== latest.digest ||
                            preview.version !== latest.version ||
                            preview.from !== from?.version
                        )
                            throw Error('数据已变化，请重新分析');
                        const [rows]: any = await c.execute(
                            'SELECT item,decision FROM region_edition_conflict WHERE token=?',
                            [token],
                        );
                        for (const r of rows) {
                            if (!r.decision) throw Error('仍有冲突需要确认');
                            answers[r.item.id + '/' + r.item.field] =
                                r.decision;
                        }
                    }
                    const clean =
                        !n ||
                        (localHash === from?.digest && !from?.mapping?.length);
                    if (clean) {
                        db.exec(
                            'CREATE TABLE result AS SELECT * FROM remote;CREATE UNIQUE INDEX result_id ON result(id)',
                        );
                        if (n) {
                            const diff = db
                                .prepare(
                                    'SELECT count(*) n FROM base b JOIN remote r USING(id) WHERE b.data<>r.data',
                                )
                                .get();
                            const removed = Number(
                                db
                                    .prepare(
                                        'SELECT count(*) n FROM base b LEFT JOIN remote r USING(id) WHERE r.id IS NULL',
                                    )
                                    .get()!.n,
                            );
                            totals = {
                                ...totals,
                                changed: Number(diff!.n),
                                added: latest.count - n + removed,
                                removed,
                            };
                        }
                    } else {
                        db.exec(
                            "CREATE INDEX local_code ON local(json_extract(data,'$[1]'));CREATE INDEX local_geo ON local(json_extract(data,'$[17]'))",
                        );
                        if (action === 'apply' || remote)
                            await saveRows(c, db, 'remote', 0, 'pending');
                        target.mapping = align(db, from.mapping);
                        ({ totals, issues } = merge(db, answers));
                    }
                    const summary = {
                        version: target.version,
                        from: from?.version || null,
                        digest: target.digest,
                        localHash,
                        fileHash: latest.sha256,
                        totals,
                        conflicts: issues.length,
                    };
                    if (action === 'analyze' && (!remote || issues.length)) {
                        if (remote)
                            await c.query(
                                "DELETE FROM region_edition_chunk WHERE history_id=0 AND kind='pending'",
                            );
                        await bulk(
                            c,
                            'INSERT INTO region_edition_conflict(token,item,risk) VALUES ?',
                            issues.map((item) => [
                                token,
                                JSON.stringify(item),
                                Number(item.risk),
                            ]),
                        );
                        return summary;
                    }
                    if (
                        issues.some(
                            (item) => !answers[item.id + '/' + item.field],
                        )
                    )
                        throw Error('仍有冲突需要确认');
                    await progress('保存回退基准', 54);
                    const hash = content(db, 'result').digest;
                    const globalBefore = await readVersionState(c);
                    const before = {
                        ...from,
                        aux: await auxiliary(c),
                        versions: globalBefore,
                    };
                    const after = { ...target, aux: meta.aux };
                    const id = await insertHistory(
                        c,
                        n ? before : null,
                        after,
                        totals,
                        n ? localHash : null,
                        hash,
                    );
                    if (clean) await saveRows(c, db, 'remote', id, 'baseline');
                    else
                        await c.execute(
                            "UPDATE region_edition_chunk SET history_id=?,kind='baseline' WHERE history_id=0 AND kind='pending'",
                            [id],
                        );
                    if (n) {
                        await saveRows(c, db, 'local', id, 'before');
                        await saveRows(c, db, 'result', id, 'after');
                    }
                    const countries = await applyRows(c, db, progress, !clean);
                    await applyAux(c, countries, meta.aux, target.mapping);
                    await c.query(
                        'UPDATE region_overseas_conflict SET active=0 WHERE active=1',
                    );
                    await c.query('DELETE FROM region_overseas_proposal');
                    await c.query('DELETE FROM region_overseas_batch');
                    if (!n) {
                        for (const [i, version] of latest.versions.entries())
                            if (version)
                                await c.execute(
                                    'INSERT INTO data_version(scope,version,checksum) VALUES(?,?,?)',
                                    [i + 1, version, target.digest],
                                );
                    } else {
                        const versions: Row = {};
                        for (const scope of [2, 3]) {
                            const version = await registerAuto(
                                c,
                                await nextVersion(c),
                                '数据包 ' + target.version,
                                target.digest,
                                'edition',
                                scope,
                            );
                            versions[scope] = version;
                            await c.execute(
                                'INSERT INTO data_version(scope,version,checksum) VALUES(?,?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),checksum=VALUES(checksum)',
                                [scope, version, target.digest],
                            );
                        }
                        await c.execute(
                            'UPDATE region_edition_history SET after_state=? WHERE id=?',
                            [JSON.stringify({ ...after, versions }), id],
                        );
                    }
                    await contentsMatch(c, db, hash, progress);
                    await recordGlobalVersion(c, globalBefore);
                    await setState(c, target);
                    return summary;
                });
            if (
                action !== 'base' &&
                action !== 'update' &&
                action !== 'rollback' &&
                action !== 'replay'
            ) {
                const now = (await manifest()).releases.at(-1);
                if (now?.sha256 !== latest.sha256)
                    throw Error('发行清单已变化，请刷新');
            }
            const status =
                action === 'analyze' &&
                !plan.bound &&
                (!remote || plan.conflicts)
                    ? 'preview'
                    : 'completed';
            await c.execute(
                'UPDATE region_edition_job SET status=?,progress=100,step=?,plan=? WHERE id=1',
                [
                    status,
                    status === 'preview' ? '分析完成' : '已完成',
                    JSON.stringify(plan),
                ],
            );
            await c.commit();
            return plan;
        } catch (e: any) {
            await c.rollback();
            if (token)
                await c.execute(
                    'UPDATE region_edition_job SET status=?,plan=?,last_error=? WHERE id=1 AND token=?',
                    [
                        action === 'apply' ? 'preview' : 'failed',
                        action === 'apply'
                            ? JSON.stringify(previous.plan)
                            : null,
                        String(e.message).slice(0, 500),
                        token,
                    ],
                );
            throw e;
        } finally {
            try {
                for (const name of locks.reverse())
                    await c.execute('SELECT RELEASE_LOCK(?)', [name]);
            } finally {
                c.release();
            }
        }
    }
    private async replay(
        c: PoolConnection,
        db: DatabaseSync,
        action: string,
        body: Row,
        hash: string,
        progress: Progress,
    ) {
        const undo = action === 'rollback';
        const [[r]]: any = await c.execute(
            'SELECT * FROM region_edition_history WHERE id=? FOR UPDATE',
            [body.id],
        );
        if (
            !r?.before_state ||
            r.status !== (undo ? 'applied' : 'rolled_back') ||
            hash !== (undo ? r.after_hash : r.before_hash)
        )
            throw Error('本地数据已变化，无法回放此数据包');
        const before = await readVersionState(c);
        const { versions } = r.after_state;
        const wanted = undo
            ? { china: versions[2], overseas: versions[3] }
            : r.before_state.versions;
        if (
            before.china !== wanted.china ||
            before.overseas !== wanted.overseas
        )
            throw Error('请先回退后续本地修改');
        const installed = await state(c);
        if (installed?.version !== (undo ? r.version : r.previous_version))
            throw Error('请先回退后续本地修改');
        const next = undo ? r.before_state : r.after_state;
        await restoreRows(c, db, 'result', r.id, undo ? 'before' : 'after');
        const countries = await applyRows(c, db, progress);
        await applyAux(c, countries, next.aux, undo ? [] : next.mapping, true);
        for (const scope of [2, 3]) {
            const [[release]]: any = await c.execute(
                "SELECT * FROM region_data_release WHERE version=? AND source='edition'",
                [versions[scope]],
            );
            if (!release) throw Error('版本记录缺失');
            await c.execute(
                'UPDATE data_version SET version=?,checksum=? WHERE scope=?',
                [
                    undo ? release.parent_version : release.version,
                    undo ? release.parent_checksum : release.checksum,
                    scope,
                ],
            );
            await c.execute(
                'UPDATE region_data_release SET status=? WHERE version=?',
                [undo ? 'rolled_back' : 'applied', release.version],
            );
        }
        await contentsMatch(
            c,
            db,
            undo ? r.before_hash : r.after_hash,
            progress,
        );
        await setState(c, next);
        await recordGlobalVersion(c, before);
        await c.execute(
            'UPDATE region_edition_history SET status=? WHERE id=?',
            [undo ? 'rolled_back' : 'applied', r.id],
        );
        return { version: next.version };
    }
}
