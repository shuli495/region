const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EditionService } = require('../dist/app/service/EditionService');
const { installFiles } = require('../dist/app/service/EditionDownload');
const { manifest } = require('../dist/app/service/EditionFiles');

test('automatic edition checks respect configuration, previews and file integrity', async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edition-download-'));
    const previous = process.env;
    t.mock.method(process, 'cwd', () => dir);
    process.env = {
        ...previous,
        REGION_RELEASE_DIRECTORY: dir,
        REGION_UPDATE_URL: 'https://mirror.example/repo/data',
        REGION_AUTO_UPDATE_ENABLED: 'false',
    };
    t.after(async () => {
        process.env = previous;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const full = path.join(__dirname, '../data/full');
    const index = JSON.parse(
        await fs.readFile(path.join(full, 'release.json'), 'utf8'),
    );
    const base = index.releases[0];
    const latest = index.releases.at(-1);
    let corrupt = true;
    const requests = t.mock.method(global, 'fetch', async (url) => {
        assert.ok(
            url.href.startsWith('https://mirror.example/repo/data/full/'),
        );
        const name = path.basename(url.pathname);
        if (name !== 'release.json' && corrupt) return new Response('bad');
        return new Response(await fs.readFile(path.join(full, name)));
    });
    const service = new EditionService(null);
    const status = { installed: base.version, job: { status: 'completed' } };
    service.status = async () => status;
    service.run = async (_, __, remote) => installFiles(remote, base);
    await service.checkUpdates();
    delete process.env.REGION_AUTO_UPDATE_ENABLED;
    status.job.status = 'preview';
    await service.checkUpdates();
    assert.equal(requests.mock.callCount(), 0);
    status.job.status = 'completed';
    await assert.rejects(service.checkUpdates(), /校验失败/);
    assert.equal((await manifest()).releases.length, 0);
    corrupt = false;
    await service.checkUpdates();
    assert.deepEqual(await manifest(), index);
    const count = requests.mock.callCount();
    await service.checkUpdates();
    status.installed = latest.version;
    await service.checkUpdates();
    assert.equal(requests.mock.callCount(), count + 2);
});

test('admin settings persist only the two edition keys and apply on the next check', async (t) => {
    const { handle } = require('../dist/app/service/Http');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'edition-config-'));
    t.mock.method(process, 'cwd', () => dir);
    const previous = process.env;
    const adminToken = crypto.randomUUID();
    process.env = { ...previous, REGION_ADMIN_TOKEN: adminToken };
    t.after(async () => {
        process.env = previous;
        await fs.rm(dir, { recursive: true, force: true });
    });
    const file = path.join(dir, '.env.local');
    const other =
        '# note\r\nOTHER="line\r\nREGION_UPDATE_URL=inside\r\nend"\r\n';
    await fs.writeFile(
        file,
        other + 'REGION_AUTO_UPDATE_ENABLED=true # toggle\r\n',
    );
    const request = (body, token = adminToken) =>
        handle(
            new Request('https://example.org/version/editions/settings', {
                method: body ? 'POST' : 'GET',
                headers: { Authorization: 'Bearer ' + token },
                body: JSON.stringify(body),
            }),
            'version',
        );
    const settings = { enabled: false, url: 'https://example.org/data' };
    assert.equal((await request(settings, 'wrong')).status, 401);
    assert.equal((await request({ ...settings, OTHER: 'bad' })).status, 200);
    assert.deepEqual((await (await request()).json()).data, settings);
    const saved = await fs.readFile(file, 'utf8');
    assert.equal(
        saved,
        other +
            'REGION_AUTO_UPDATE_ENABLED=false # toggle\r\nREGION_UPDATE_URL=https://example.org/data\r\n',
    );
    await new EditionService(null).checkUpdates();
    assert.equal((await request({ enabled: true, url: '' })).status, 200);
    assert.deepEqual((await (await request()).json()).data, {
        enabled: true,
        url: '',
    });
});
