import { readVersionState, recordGlobalVersion } from './GlobalVersion';
import type { Pool, PoolConnection } from 'mysql2/promise';
import { PatchService } from './PatchService';
import {
    capture,
    record,
    registerAuto,
    assertClean,
} from './DataHistoryService';
import {
    readPackages,
    applyPortableRows,
    repairDerived,
    PackageEntry,
    checksum,
    flushExports,
    readSnapshotManifest,
} from './DataFiles';

export class DataDistributionService {
    constructor(
        private pool: Pool,
        private legacy: PatchService,
    ) {}
    private async localVersions(db: any = this.pool) {
        const [versions]: any = await db.query(
            'SELECT scope,version FROM data_version',
        );
        if (!versions.some((v: any) => Number(v.scope) === 3)) {
            const base =
                versions.find((v: any) => Number(v.scope) === 1) ||
                (await readSnapshotManifest())?.versions.find(
                    (v: any) => Number(v.scope) === 1,
                );
            if (base)
                versions.push({ scope: 3, version: Number(base.version) });
        }
        return versions;
    }
    private async inspect(db: any = this.pool) {
        const versions = await this.localVersions(db);
        const entries = await readPackages(
            new Map(
                versions.map((v: any) => [Number(v.scope), Number(v.version)]),
            ),
        );
        const [receipts]: any = await db.query(
            'SELECT p.*,r.status FROM region_package_receipt p LEFT JOIN region_data_release r ON r.version=p.release_version',
        );
        return entries.map((entry) => {
            const current = Number(
                versions.find((v: any) => Number(v.scope) === entry.patch.scope)
                    ?.version || 0,
            );
            const receipt = receipts.find(
                (r: any) =>
                    Number(r.scope) === entry.patch.scope &&
                    Number(r.version) === entry.patch.version,
            );
            const state =
                entry.patch.version <= current
                    ? receipt?.checksum === entry.checksum &&
                      receipt?.status === 'applied'
                        ? 'applied'
                        : 'skipped'
                    : receipt?.checksum && receipt.checksum !== entry.checksum
                      ? 'changed'
                      : receipt?.status === 'rolled_back'
                        ? 'rolled_back'
                        : receipt
                          ? 'applied'
                          : 'pending';
            return {
                ...entry,
                state,
                format: entry.patch.format,
                scope: entry.patch.scope,
                version: entry.patch.version,
                description: entry.patch.description,
            };
        });
    }
    async status() {
        const old = await this.legacy.status();
        try {
            const entries = await this.inspect();
            const packages = [
                ...old.packages.map((p) => ({
                    ...p,
                    scope: 2,
                    format: 'legacy',
                })),
                ...entries.map(({ patch, ...p }) => p),
            ];
            const [outbox]: any = await this.pool.query(
                'SELECT version,last_error FROM region_data_export WHERE exported_at IS NULL ORDER BY version',
            );
            const blocked =
                old.blocked ||
                entries.some((e) =>
                    ['changed', 'rolled_back'].includes(e.state),
                );
            return {
                pending: packages.filter((p) => p.state === 'pending').length,
                blocked,
                error:
                    old.error ||
                    (blocked
                        ? '增量包已变化或对应版本已回退，请先处理发布历史'
                        : null),
                packages,
                pending_exports: outbox,
            };
        } catch (e: any) {
            return {
                ...old,
                blocked: true,
                error: `无法检查增量包: ${e.message}`,
            };
        }
    }
    async apply(expected: any[]) {
        if (
            !Array.isArray(expected) ||
            expected.some(
                (e) =>
                    !e ||
                    !Number.isInteger(e.version) ||
                    typeof e.checksum !== 'string',
            )
        )
            throw new Error('请先检查待更新数据包');
        const db = await this.pool.getConnection();
        let locked = false;
        try {
            const [[lock]]: any = await db.query(
                "SELECT GET_LOCK('region-data-patch',0) AS acquired",
            );
            if (Number(lock.acquired) !== 1)
                throw new Error('其他数据更新正在运行');
            locked = true;
            await db.beginTransaction();
            const globalBefore = await readVersionState(db);
            const portable = await this.inspect(db),
                old = await this.legacy.status();
            const pendingOld = old.packages.filter(
                    (p) => p.state === 'pending',
                ),
                pending = portable.filter((p) => p.state === 'pending');
            if (
                old.blocked ||
                portable.some((p) =>
                    ['changed', 'rolled_back'].includes(p.state),
                )
            )
                throw new Error('增量文件已变化或版本已回退');
            const key = (e: any) => `${e.version}:${e.checksum}`;
            const actual = [...pendingOld, ...pending].map(key).sort();
            if (
                JSON.stringify(expected.map(key).sort()) !==
                JSON.stringify(actual)
            )
                throw new Error('待更新的数据包已变化，请刷新');
            const applied: any[] = [];
            if (pendingOld.length) {
                const result = await this.legacy.applyIn(
                    db,
                    false,
                    pendingOld.map((p) => ({
                        version: p.version,
                        checksum: p.checksum,
                    })),
                );
                applied.push(...result.applied);
            }
            const scopes = [2, 3].sort(
                (a, b) =>
                    Math.max(
                        0,
                        ...pending
                            .filter((p) => p.scope === a)
                            .map((p) => p.version),
                    ) -
                    Math.max(
                        0,
                        ...pending
                            .filter((p) => p.scope === b)
                            .map((p) => p.version),
                    ),
            );
            for (const scope of scopes) {
                const entries = pending.filter((p) => p.scope === scope);
                if (!entries.length) continue;
                await assertClean(db, scope);
                await capture(db);
                const local = (await this.localVersions(db)).find(
                    (v: any) => Number(v.scope) === scope,
                );
                let installed = Number(local?.version || 0);
                for (const entry of entries) {
                    if (Number(entry.patch.parent_version || 0) > installed)
                        throw new Error(
                            `缺少前置增量版本: ${scope}/${entry.patch.parent_version}`,
                        );
                    await applyPortableRows(db, entry.patch, false);
                    installed = entry.version;
                }
                await repairDerived(db);
                const hash = checksum(
                    JSON.stringify(entries.map((e) => e.checksum)),
                );
                const version = await registerAuto(
                    db,
                    entries.at(-1)!.version,
                    `${scope === 2 ? '中国' : '海外'}增量包更新（${entries.length} 个）`,
                    hash,
                    'package',
                    scope,
                );
                await record(db, 'package', 'Git 数据包更新', version);
                for (const e of entries) {
                    await db.execute(
                        'INSERT INTO region_package_receipt(scope,version,checksum,release_version) VALUES(?,?,?,?)',
                        [scope, e.version, e.checksum, version],
                    );
                    applied.push(e.version);
                }
                await db.execute(
                    'INSERT INTO data_version(scope,version,checksum) VALUES(?,?,?) ON DUPLICATE KEY UPDATE version=VALUES(version),checksum=VALUES(checksum)',
                    [scope, version, hash],
                );
            }
            await recordGlobalVersion(db, globalBefore);
            await db.commit();
            return { applied };
        } catch (e) {
            await db.rollback();
            throw e;
        } finally {
            try {
                if (locked)
                    await db.query("SELECT RELEASE_LOCK('region-data-patch')");
            } finally {
                db.release();
            }
        }
    }
    async applyAll() {
        const status = await this.status();
        if (status.blocked) throw new Error(status.error || '数据包无法应用');
        return this.apply(
            status.packages
                .filter((p) => p.state === 'pending')
                .map((p) => ({ version: p.version, checksum: p.checksum })),
        );
    }
    flush() {
        return flushExports(this.pool);
    }
}
