export async function register() {
    if (
        process.env.NEXT_RUNTIME !== 'nodejs' ||
        process.env.NEXT_PHASE === 'phase-production-build'
    )
        return;
    const { adminToken } = await import('./config/AdminToken');
    adminToken();
    if (!process.env.MINE_MYSQL_HOST) return;
    const { CronJob } = await import('cron');
    const { initialize } = await import('./app/service/Runtime');
    const { default: version } = await import('./app/service/VersionService');
    const state = globalThis as typeof globalThis & {
        regionSchedule?: boolean;
    };
    if (state.regionSchedule) return;
    state.regionSchedule = true;
    let nextCheck = 0;
    const run = () => {
        void initialize()
            .then(async () => {
                const state = await version.fullSync.status();
                await version.distribution.flush().catch(console.error);
                if (state.running || state.empty) return;
                if (Date.now() >= nextCheck) {
                    nextCheck = Date.now() + 3600000;
                    void version.editions.checkUpdates().catch(console.error);
                }
                return Promise.all([
                    process.env.REGION_VERSION_CHECK_ENABLED === 'true'
                        ? version.checkNewVersion().catch(console.error)
                        : undefined,
                    process.env.OVERSEAS_SYNC_ENABLED === 'true'
                        ? version.overseas.run().catch(console.error)
                        : undefined,
                ]);
            })
            .catch(console.error);
    };
    new CronJob('0 * * * * *', run, null, true, 'Asia/Shanghai');
    run();
}
