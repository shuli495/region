import {
    restoreGlobalHistory,
    setupGlobalVersionSchema,
    currentGlobalVersion,
} from './GlobalVersion';
import { conflictPage, selectedConflicts } from './ConflictReview';
import {
    readSchedule,
    saveSchedule,
    nextChinaSync,
    nextScheduleTick,
} from './SyncSchedule';
import { DataHistoryService } from './DataHistoryService';
import { PatchService } from './PatchService';
import Mysql from '../../config/db/Mysql';
import { McaSyncService } from './McaSyncService';
import { OverseasSyncService } from './OverseasSyncService';
import { DataDistributionService } from './DataDistributionService';
import { FullSyncService } from './FullSyncService';

import { EditionService } from './EditionService';
class VersionService {
    editions: EditionService;
    private sync: McaSyncService;
    history: DataHistoryService;
    patches: PatchService;
    overseas: OverseasSyncService;
    distribution: DataDistributionService;
    fullSync: FullSyncService;
    async setup() {
        this.editions = new EditionService(Mysql.client);
        await this.editions.setup();
        this.sync = new McaSyncService(Mysql.client);
        await this.sync.setup();
        await setupGlobalVersionSchema(Mysql.client);
        this.history = new DataHistoryService(Mysql.client);
        this.patches = new PatchService(Mysql.client);
        await this.patches.setup();
        this.overseas = new OverseasSyncService(Mysql.client);
        await this.overseas.setup();
        this.distribution = new DataDistributionService(
            Mysql.client,
            this.patches,
        );
        this.fullSync = new FullSyncService(Mysql.client, this.distribution);
        await this.fullSync.setup();
        await this.history.locked(restoreGlobalHistory);
    }
    async checkNewVersion(immediate = false, started?: () => void) {
        return this.sync.run(new Date(), immediate, undefined, started);
    }
    async preferRemote(version: number) {
        const result = await this.sync.preferRemote(version);
        await this.sync.run(new Date(), true, { version, fingerprint: '' });
        return result;
    }
    async conflicts(version: number) {
        return this.sync.conflicts(version);
    }
    async resolve(
        version: number,
        resolutions: {
            code: string;
            action: string;
            fingerprint: string;
            target_code?: string;
        }[],
    ) {
        const result = await this.sync.resolve(version, resolutions);
        if (result.ready) void this.sync.run().catch(console.error);
        return result;
    }
    async reviewConflicts(query: any) {
        const page = await conflictPage(
            Mysql.client,
            query.source,
            String(query.key),
            query,
        );
        if (page.pending) return page;
        const [[review]]: any = await Mysql.client.execute(
            'SELECT status FROM region_change_review WHERE id=?',
            [`${query.source}:${query.key}`],
        );
        return { ...page, review_status: review?.status };
    }
    async decideConflicts(input: any) {
        const source = input.source,
            key = String(input.key);
        const items = await selectedConflicts(Mysql.client, source, key, input);
        if (
            ![
                'keep_local',
                'use_remote',
                'delete_local',
                'replace_code',
                'link',
                'reset',
            ].includes(input.action)
        )
            throw new Error('处理方式错误');
        let saved = 0;
        const failed: { key: string; message: string }[] = [];
        for (let n = 0; n < items.length; n += 500) {
            const chunk = items.slice(n, n + 500);
            const submit = (rows: any[]) =>
                source === 'mca'
                    ? this.sync.resolve(
                          Number(key),
                          rows.map((r) => ({
                              code: r.key,
                              fingerprint: r.fingerprint,
                              action: input.action,
                              target_code: input.target_code,
                              expected_action: r.expected_action,
                          })),
                      )
                    : this.overseas.resolve({
                          country: key,
                          items: rows.map((r) => ({
                              source_key: r.key,
                              fingerprint: r.fingerprint,
                              action: input.action,
                              target_id: input.target_id,
                              expected_action: r.expected_action,
                          })),
                      });
            try {
                await submit(chunk);
                saved += chunk.length;
            } catch (e: any) {
                failed.push(
                    ...chunk.map((r: any) => ({
                        key: r.key,
                        message: e.message,
                    })),
                );
            }
        }
        if (saved) {
            try {
                if (source === 'mca') await this.sync.run();
                else await this.overseas.recheck(key);
            } catch (e: any) {
                return { saved, failed, recheck_error: e.message };
            }
        }
        return { saved, failed };
    }
    async publishReview(input: any) {
        if (
            typeof input.id !== 'string' ||
            !/^[a-f0-9]{64}$/.test(input.fingerprint)
        )
            throw new Error('发布参数错误');
        const [[r]]: any = await Mysql.client.execute(
            'SELECT * FROM region_change_review WHERE id=?',
            [input.id],
        );
        if (!r || r.fingerprint !== input.fingerprint)
            throw new Error('待发布内容已变化，请重新预览');
        if (r.status === 'completed')
            return { status: 'completed', version: r.release_version };
        if (r.status !== 'ready') throw new Error('请先重新核对差异');
        if (r.source === 'manual')
            return this.history.publishReview(input.id, input.fingerprint);
        if (r.source === 'mca')
            return this.sync.run(new Date(), true, {
                version: Number(input.id.split(':')[1]),
                fingerprint: input.fingerprint,
            });
        return this.overseas.recheck(input.id.split(':')[1], input.fingerprint);
    }
    async recheckReview(input: any) {
        if (input.source === 'mca')
            return this.sync.run(new Date(), true, {
                version: Number(input.key),
                fingerprint: '',
            });
        if (input.source === 'overseas')
            return this.overseas.recheck(input.key);
        throw new Error('同步来源错误');
    }
    async saveSchedule(input: unknown) {
        return saveSchedule(Mysql.client, input);
    }
    async status() {
        const [status, edition, overseas, fullSync, schedule, reviews, legacy] =
            await Promise.all([
                this.sync.status(),
                this.editions.status(),
                this.overseas.status(),
                this.fullSync.status(),
                readSchedule(Mysql.client),
                this.history.reviews(),
                this.history.legacyStatus(),
            ]);
        const globalVersion = await currentGlobalVersion(Mysql.client);
        const now = new Date();
        const current = (status.versions as any[]).find(
            (row) => Number(row.scope) === 2,
        );
        const overseasDue = overseas.jobs
            .filter(
                (job: any) =>
                    job.eligible &&
                    Number(job.conflicts || 0) === 0 &&
                    !['ready', 'suggestions'].includes(job.status),
            )
            .map((job: any) => new Date(job.next_run_at).getTime())
            .filter(Number.isFinite);
        const chinaPause =
            process.env.REGION_VERSION_CHECK_ENABLED !== 'true'
                ? '自动同步已关闭'
                : fullSync.empty
                  ? '等待初始化数据'
                  : fullSync.running
                    ? '等待全量同步完成'
                    : status.next_job?.status === 'ready'
                      ? '待确认发布'
                      : status.next_job?.status === 'conflicts' &&
                          status.has_conflicts
                        ? '待处理冲突后继续'
                        : '';
        const overseasPause = !overseas.enabled
            ? '自动同步已关闭'
            : fullSync.empty
              ? '等待初始化数据'
              : fullSync.running
                ? '等待全量同步完成'
                : overseas.running
                  ? '同步中，完成后安排'
                  : overseas.blocked_by_rollback
                    ? '待处理版本回退'
                    : !overseasDue.length
                      ? overseas.jobs.some(
                            (job: any) => Number(job.conflicts) > 0,
                        )
                          ? '待处理冲突后继续'
                          : overseas.jobs.some(
                                  (job: any) => job.status === 'ready',
                              )
                            ? '待确认发布'
                            : '暂无同步任务'
                      : '';
        return {
            ...status,
            global_version: globalVersion || null,
            reviews,
            legacy,
            edition,
            overseas,
            fullSync,
            schedule,
            next_sync: {
                china: {
                    at: chinaPause
                        ? null
                        : nextChinaSync(
                              schedule,
                              Number(current?.version || 0),
                              status.next_job,
                              now,
                          ),
                    note: chinaPause,
                },
                overseas: {
                    at: overseasPause
                        ? null
                        : nextScheduleTick(
                              new Date(Math.min(...overseasDue)),
                              now,
                          ),
                    note: overseasPause,
                },
            },
        };
    }
}
export default new VersionService();
