import type { Pool } from 'mysql2/promise';
import {
    readSnapshotManifest,
    importSnapshot,
    flushExports,
} from './DataFiles';
import { DataDistributionService } from './DataDistributionService';

export const FULL_SYNC_SCHEMA = `CREATE TABLE IF NOT EXISTS region_full_sync (
    id TINYINT PRIMARY KEY,status VARCHAR(24) NOT NULL,step VARCHAR(64),online TINYINT NOT NULL DEFAULT 0,
    progress JSON,summary JSON,last_error TEXT,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
const parse = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
export class FullSyncService {
    constructor(
        private pool: Pool,
        private distribution: DataDistributionService,
    ) {}
    async setup() {
        await this.pool.query(FULL_SYNC_SCHEMA);
    }
    async status() {
        const [[row]]: any = await this.pool.query(
            'SELECT j.*,(SELECT COUNT(*) FROM region) AS region_count FROM (SELECT 1 AS id) s LEFT JOIN region_full_sync j ON j.id=s.id',
        );
        const { region_count, ...job } = row;
        const [[lock]]: any = await this.pool.query(
            "SELECT IS_USED_LOCK('region-full-sync') IS NOT NULL AS running",
        );
        const m = await readSnapshotManifest();
        return {
            empty: Number(region_count) === 0,
            regions: Number(region_count),
            running: Number(lock.running) === 1,
            snapshot_available: Boolean(m),
            snapshot_generated_at: m?.generated_at,
            job:
                job.id !== null
                    ? {
                          ...job,
                          progress: parse(job.progress),
                          summary: parse(job.summary),
                      }
                    : null,
        };
    }
    async run(started?: () => void) {
        const lease = await this.pool.getConnection();
        let locked = false;
        const progress: any = {};
        try {
            const [[lock]]: any = await lease.query(
                "SELECT GET_LOCK('region-full-sync',0) AS acquired",
            );
            if (Number(lock.acquired) !== 1) {
                if (started) throw new Error('同步中');
                return;
            }
            locked = true;
            const [[previous]]: any = await lease.query(
                'SELECT * FROM region_full_sync WHERE id=1',
            );
            if (
                previous &&
                ['failed', 'partial', 'running'].includes(previous.status) &&
                !Boolean(previous.online)
            )
                Object.assign(progress, parse(previous.progress) || {});
            await lease.execute(
                "INSERT INTO region_full_sync(id,status,step,online,progress) VALUES(1,'running','准备全量数据',?,?) ON DUPLICATE KEY UPDATE status='running',step=VALUES(step),online=VALUES(online),progress=VALUES(progress),last_error=NULL",
                [false, JSON.stringify(progress)],
            );
            started?.();
            const step = async (text: string) => {
                await lease.execute(
                    'UPDATE region_full_sync SET step=?,progress=? WHERE id=1',
                    [text, JSON.stringify(progress)],
                );
            };
            const [[count]]: any = await lease.query(
                'SELECT COUNT(*) AS n FROM region',
            );
            if (!Number(count.n)) {
                await step('导入仓库全量数据');
                const manifest = await readSnapshotManifest();
                if (!manifest)
                    throw new Error(
                        '旧版导入缺少快照 manifest.json，请在「数据同步 → 数据包」使用 release.json 初始化新库',
                    );
                const db = await this.pool.getConnection();
                let importLocked = false;
                try {
                    const [[l]]: any = await db.query(
                        "SELECT GET_LOCK('region-data-patch',0) AS acquired",
                    );
                    if (Number(l.acquired) !== 1)
                        throw new Error('其他更新正在运行');
                    importLocked = true;
                    await db.beginTransaction();
                    await importSnapshot(db, manifest);
                    await db.commit();
                } catch (e) {
                    await db.rollback();
                    throw e;
                } finally {
                    try {
                        if (importLocked)
                            await db.query(
                                "SELECT RELEASE_LOCK('region-data-patch')",
                            );
                    } finally {
                        db.release();
                    }
                }
            }
            progress.initialized = true;
            await step('应用尚未安装的 Git 数据包');
            await this.distribution.applyAll();
            progress.packages = true;
            await step('写出可提交的增量数据包');
            await flushExports(this.pool);
            const [[finalCount]]: any = await lease.query(
                'SELECT COUNT(*) AS n FROM region',
            );
            const summary = {
                regions: Number(finalCount.n),
            };
            await lease.execute(
                'UPDATE region_full_sync SET status=?,step=?,progress=?,summary=?,last_error=? WHERE id=1',
                [
                    'completed',
                    '全部数据同步完成',
                    JSON.stringify(progress),
                    JSON.stringify(summary),
                    null,
                ],
            );
            return summary;
        } catch (e: any) {
            if (!locked) throw e;
            await lease.execute(
                "UPDATE region_full_sync SET status='failed',last_error=?,progress=? WHERE id=1",
                [
                    String(e.message || e).slice(0, 4000),
                    JSON.stringify(progress),
                ],
            );
            throw e;
        } finally {
            try {
                if (locked)
                    await lease.query(
                        "SELECT RELEASE_LOCK('region-full-sync')",
                    );
            } finally {
                lease.release();
            }
        }
    }
}
