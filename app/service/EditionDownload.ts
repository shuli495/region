import { createHash, randomUUID } from 'node:crypto';
import {
    directory,
    fileHash,
    Index,
    manifest,
    parseManifest,
    Row,
} from './EditionFiles';

const fs = process.getBuiltinModule('fs').promises;
const path = process.getBuiltinModule('path');
const defaultSource =
    'https://raw.githubusercontent.com/shuli495/region/main/data/';
export type RemoteEdition = { source: URL; index: Index };

async function download(url: URL, limit: number) {
    const response = await fetch(url, {
        cache: 'no-store',
        signal: AbortSignal.timeout(60000),
    });
    if (!response.ok || !response.body)
        throw Error(
            '下载发行文件失败 HTTP ' + response.status + ' ' + url.pathname,
        );
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > limit) {
            await reader.cancel();
            throw Error('发行文件超过大小限制');
        }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

export async function fetchIndex(url: string): Promise<RemoteEdition> {
    const source = new URL(url || defaultSource);
    if (source.protocol !== 'https:')
        throw Error('REGION_UPDATE_URL 必须使用 HTTPS');
    if (!source.pathname.endsWith('/')) source.pathname += '/';
    const raw = await download(
        new URL('full/release.json', source),
        4 * 1024 * 1024,
    );
    return { source, index: parseManifest(raw.toString('utf8')) };
}

async function replaceFile(file: string, data: Buffer | string) {
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        await fs.writeFile(temp, data);
        await fs.rename(temp, file);
    } finally {
        await fs.rm(temp, { force: true });
    }
}

export async function installFiles(
    { source, index }: RemoteEdition,
    current: Row,
) {
    const local = await manifest();
    const versions = new Map(index.releases.map((r) => [r.version, r]));
    if (
        versions.get(current.version)?.digest !== current.digest ||
        local.releases.some(
            (r) =>
                versions.get(r.version)?.digest !== r.digest ||
                versions.get(r.version)?.sha256 !== r.sha256,
        )
    )
        throw Error('远程发行链与本地版本不一致');
    const root = path.join(directory(), 'full');
    await fs.mkdir(root, { recursive: true });
    // Content-addressed parts can be reused. Publish the manifest last.
    for (const part of index.releases.at(-1).full.parts) {
        const file = path.join(root, part.file);
        if ((await fileHash(file).catch(() => '')) === part.sha256) continue;
        const data = await download(
            new URL('full/' + part.file, source),
            part.bytes,
        );
        if (
            data.length !== part.bytes ||
            createHash('sha256').update(data).digest('hex') !== part.sha256
        )
            throw Error('发行分片校验失败 ' + part.file);
        await replaceFile(file, data);
    }
    await replaceFile(
        path.join(root, 'release.json'),
        JSON.stringify(index, null, 2) + '\n',
    );
}
