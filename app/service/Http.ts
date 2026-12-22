import { timingSafeEqual } from 'node:crypto';
import { adminToken } from '../../config/AdminToken';
import { initialize } from './Runtime';
import VersionService from './VersionService';
import RegionService from './RegionService';
import Mysql from '../../config/db/Mysql';
import { ApiAccessService } from './ApiAccessService';
import { editionSettings, saveEditionSettings } from './EditionSettings';
import { publicApi } from './PublicApi';

function result(data: unknown, code = 200) {
    return Response.json(
        { code, data },
        { status: code, headers: { 'Cache-Control': 'no-store' } },
    );
}
// Respond after the worker has claimed its job, without waiting for downloads.
async function startSync(run: (started: () => void) => Promise<unknown>) {
    await new Promise<void>((resolve, reject) => {
        let started = false;
        void run(() => {
            started = true;
            resolve();
        }).then(
            () => resolve(),
            (error) => {
                if (started) console.error(error);
                else reject(error);
            },
        );
    });
    return result({ accepted: true }, 202);
}
export async function handle(request: Request, resource: 'version' | 'region') {
    if (resource === 'region') return publicApi(request);
    try {
        const url = new URL(request.url);
        const path = url.pathname
            .replace(/^\/(version|region)\/?/, '')
            .replace(/\/$/, '');
        const method = request.method;
        if (resource === 'version') {
            const actual = Buffer.from(
                request.headers.get('authorization') || '',
            );
            const token = adminToken();
            const expected = Buffer.from(
                `Bearer ${request.headers.get('x-region-token-encoding') === 'uri' ? encodeURIComponent(token) : token}`,
            );
            if (
                actual.length !== expected.length ||
                !timingSafeEqual(actual, expected)
            )
                return result({ message: '无权限，请检查管理令牌' }, 401);
            const origin = request.headers.get('origin');
            // Next.js 的内部 URL 可能使用 localhost；浏览器同源地址以 Host 为准。
            const requestOrigin = new URL(url.origin);
            requestOrigin.host = request.headers.get('host') || url.host;
            if (method !== 'GET' && origin && origin !== requestOrigin.origin)
                return result({ message: '不允许跨站修改' }, 403);
        }
        const query: any = Object.fromEntries(url.searchParams);
        if (url.searchParams.has('columns'))
            query.columns = url.searchParams.getAll('columns');
        const routes = [
            '',
            'reviews/parents',
            'reviews/map-parent',
            'reviews/archive-legacy',
            'reviews/node',
            'reviews/history',
            'reviews',
            'reviews/detail',
            'reviews/publish',
            'reviews/discard',
            'reviews/recheck',
            'reviews/conflicts',
            'reviews/decide',
            'conflicts',
            'conflicts/resolve',
            'prefer-remote',

            'releases',
            'releases/attach',
            'releases/publish',
            'releases/rollback',
            'releases/apply',
            'changes',
            'regions',
            'regions/logo',
            'regions/search',
            'api-keys',
            'api-keys/update',
            'api-keys/revoke',
            'api-keys/rotate',
            'usage',
            'overseas',
            'overseas/conflicts',
            'overseas/resolve',
            'overseas/proposals',
            'overseas/pending',
            'overseas/adopt',
            'overseas/retain',
            'overseas/keep',
            'overseas/reset',
            'full-sync',
            'editions',
            'editions/settings',
            'editions/conflicts',
            'editions/decide',
            'schedule',
        ];
        if (!routes.includes(path))
            return result({ message: '接口不存在' }, 404);
        const allowed = [
            '',
            'releases',
            'changes',
            'api-keys',
            'editions',
            'editions/settings',
            'overseas',
            'full-sync',
        ].includes(path)
            ? ['GET', 'POST']
            : [
                    'reviews/parents',
                    'reviews/node',
                    'reviews/history',
                    'reviews',
                    'reviews/detail',
                    'reviews/conflicts',
                    'conflicts',
                    'regions',
                    'regions/search',
                    'usage',
                    'overseas/conflicts',
                    'overseas/proposals',
                    'overseas/pending',
                    'editions/conflicts',
                ].includes(path)
              ? ['GET']
              : ['POST'];
        if (!allowed.includes(method))
            return result({ message: '请求方法不支持' }, 405);
        let body: any = {};
        if (method === 'POST') {
            const raw = await request.text();
            if (raw.length > 1024 * 1024)
                return result({ message: '请求过大' }, 413);
            try {
                body = raw ? JSON.parse(raw) : {};
            } catch {
                return result({ message: 'JSON格式错误' }, 400);
            }
            if (!body || typeof body !== 'object' || Array.isArray(body))
                return result({ message: '请求体必须为对象' }, 400);
        }
        if (path === 'editions/settings')
            return result(
                method === 'GET'
                    ? editionSettings()
                    : saveEditionSettings(body),
            );
        await initialize();
        const access = new ApiAccessService(Mysql.client);
        if (method === 'GET' && path === 'api-keys')
            return result(await access.keys());
        if (method === 'GET' && path === 'usage')
            return result(await access.usage(query));
        if (method === 'POST' && path === 'regions/logo')
            return result(await RegionService.setLogo(body));
        if (method === 'GET' && path === 'regions')
            return result(await RegionService.query(query));
        if (method === 'GET' && path === 'regions/search')
            return result(await RegionService.search(query));
        if (method === 'POST' && path === 'api-keys')
            return result(await access.create(body));
        if (method === 'POST' && path === 'api-keys/update')
            return result(await access.update(body));
        if (method === 'POST' && path === 'api-keys/revoke')
            return result(await access.revoke(body.id));
        if (method === 'POST' && path === 'api-keys/rotate')
            return result(await access.rotate(body.id));
        if (path === 'schedule')
            return result(await VersionService.saveSchedule(body));
        const history = VersionService.history;
        if (path === 'reviews/parents')
            return result(
                await VersionService.overseas.parentCandidates(
                    query.country,
                    query.keyword || '',
                ),
            );
        if (path === 'reviews/map-parent')
            return result(await VersionService.overseas.mapParent(body));
        if (path === 'reviews/archive-legacy')
            return result(await history.archiveLegacy());
        if (path === 'reviews/node')
            return result(await history.reviewNode(Number(query.id)));
        if (path === 'reviews/history')
            return result(await VersionService.overseas.history(query.country));
        if (path === 'reviews') return result(await history.reviews());
        if (path === 'reviews/detail')
            return result(await history.review(query));
        if (path === 'reviews/conflicts')
            return result(await VersionService.reviewConflicts(query));
        if (path === 'reviews/decide')
            return result(await VersionService.decideConflicts(body));
        if (path === 'reviews/publish')
            return result(await VersionService.publishReview(body));
        if (path === 'reviews/discard')
            return result(
                await history.discardReview(body.id, body.fingerprint),
            );
        if (path === 'reviews/recheck')
            return result(await VersionService.recheckReview(body));
        if (path === 'editions/conflicts')
            return result(
                await VersionService.editions.conflicts(
                    query.token,
                    Number(query.page || 1),
                ),
            );
        if (path === 'editions/decide')
            return result(await VersionService.editions.decide(body));
        if (path === 'editions' || path === 'full-sync') {
            if (method === 'GET')
                return result(
                    path === 'editions'
                        ? await VersionService.editions.status()
                        : await VersionService.fullSync.status(),
                );
            return await startSync((started) =>
                VersionService.editions.run(
                    path === 'full-sync' ? { action: 'init' } : body,
                    started,
                ),
            );
        }
        if (path === 'overseas') {
            if (method === 'GET')
                return result(await VersionService.overseas.status());
            if (
                body.country !== undefined &&
                (typeof body.country !== 'string' ||
                    !/^[A-Z]{2}$/.test(body.country) ||
                    ['CN', 'HK', 'MO', 'TW'].includes(body.country))
            )
                return result({ message: '海外国家代码错误' }, 400);
            return await startSync((started) =>
                VersionService.overseas.run(
                    true,
                    body.country,
                    started,
                    false,
                    body.refresh_pending === true,
                ),
            );
        }
        if (path === 'overseas/pending')
            return result(
                await VersionService.overseas.pendingSet(query.country),
            );
        if (path === 'overseas/retain')
            return result(
                await VersionService.overseas.retainUncertain(
                    body.country,
                    body.hash,
                ),
            );
        if (path === 'overseas/proposals')
            return result(
                await VersionService.overseas.proposals(
                    query.country,
                    query.category,
                    Number(query.page || 1),
                ),
            );
        if (path === 'overseas/reset')
            return result(
                await VersionService.overseas.recheck(
                    body.country,
                    undefined,
                    undefined,
                    true,
                ),
            );
        if (path === 'overseas/adopt' || path === 'overseas/keep') {
            const additional = body.additional ?? [],
                retire = body.retire ?? [];
            if (
                !Array.isArray(additional) ||
                !Array.isArray(retire) ||
                additional.length > 5000 ||
                retire.length > 100 ||
                (path === 'overseas/keep' &&
                    (additional.length || retire.length)) ||
                [body, ...additional].some(
                    (i) =>
                        !i ||
                        !['update', 'add', 'attention', 'dependent'].includes(
                            i.category,
                        ) ||
                        typeof i.hash !== 'string' ||
                        !/^[a-f0-9]{64}$/.test(i.hash) ||
                        (i.key !== undefined && typeof i.key !== 'string'),
                ) ||
                retire.some(
                    (i) =>
                        !i ||
                        typeof i.key !== 'string' ||
                        !/^[a-f0-9]{64}$/.test(i.fingerprint),
                )
            )
                throw new Error('建议参数错误');
            return result(
                await VersionService.overseas.recheck(body.country, undefined, {
                    category: body.category,
                    key: body.key,
                    hash: body.hash,
                    ...(additional.length
                        ? {
                              additional: additional.map(
                                  ({ category, key, hash }: any) => ({
                                      category,
                                      key,
                                      hash,
                                  }),
                              ),
                          }
                        : {}),
                    ...(retire.length
                        ? {
                              retire: retire.map(
                                  ({ key, fingerprint }: any) => ({
                                      key,
                                      fingerprint,
                                  }),
                              ),
                          }
                        : {}),
                    ...(path === 'overseas/keep' ? { keep: true } : {}),
                }),
            );
        }
        if (path === 'overseas/conflicts')
            return result(
                await VersionService.overseas.conflicts(query.country),
            );
        if (path === 'overseas/resolve')
            return result(await VersionService.overseas.resolve(body), 202);
        if (method === 'GET') {
            if (path === '') return result(await VersionService.status());
            if (path === 'conflicts')
                return result(
                    await VersionService.conflicts(Number(query.version)),
                );
            if (path === 'releases')
                return result(await history.releases(query));
            return result(await history.changes(query));
        }
        if (path === '') {
            if (
                body.immediate !== undefined &&
                typeof body.immediate !== 'boolean'
            )
                return result({ message: 'immediate必须为布尔值' }, 400);
            if (body.immediate)
                return await startSync((started) =>
                    VersionService.checkNewVersion(true, started),
                );
            void VersionService.checkNewVersion(false).catch(console.error);
            return result({ accepted: true }, 202);
        }
        if (path === 'changes') return result(await history.edit(body));
        if (path === 'releases')
            return result(await history.create(body.title, body.operation_ids));
        if (path === 'releases/attach')
            return result(
                await history.attach(body.version, body.operation_ids),
            );
        if (path === 'releases/publish')
            return result(await history.publish(body.version));
        if (path === 'releases/rollback' || path === 'releases/apply')
            return result(
                await history.replay(
                    body.version,
                    path.endsWith('rollback') ? 'rollback' : 'apply',
                ),
            );
        if (path === 'prefer-remote')
            return result(
                await VersionService.preferRemote(Number(body.version)),
                202,
            );
        const resolved = await VersionService.resolve(
            Number(body.version),
            body.resolutions,
        );
        return result(resolved, resolved.ready ? 202 : 200);
    } catch (error: any) {
        console.error(error);
        if (error.code || /数据库未配置/.test(error.message))
            return result(
                { message: '数据库暂不可用，请检查连接配置及建表状态' },
                503,
            );
        return result({ message: error.message || '请求失败' }, 400);
    }
}
