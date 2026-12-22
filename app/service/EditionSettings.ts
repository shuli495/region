import { randomUUID } from 'node:crypto';
import { parseEnv } from 'node:util';
const fs = process.getBuiltinModule('fs');
const path = process.getBuiltinModule('path');

export type EditionSettings = { enabled: boolean; url: string };
const configFile = () => path.join(process.cwd(), '.env.local');

function readFile() {
    try {
        return fs.readFileSync(
            /* turbopackIgnore: true */ configFile(),
            'utf8',
        );
    } catch (error: any) {
        if (error.code === 'ENOENT') return '';
        throw Error('无法读取 .env.local，请检查文件权限');
    }
}

export function editionSettings(): EditionSettings {
    const values = parseEnv(readFile());
    const enabled =
        values.REGION_AUTO_UPDATE_ENABLED ??
        process.env.REGION_AUTO_UPDATE_ENABLED;
    const url = values.REGION_UPDATE_URL ?? process.env.REGION_UPDATE_URL ?? '';
    return { enabled: enabled !== 'false', url: url.trim() };
}

export function saveEditionSettings({ enabled, url }: EditionSettings) {
    if (typeof enabled !== 'boolean' || typeof url !== 'string')
        throw Error('自动更新设置格式错误');
    url = url.trim();
    if (url) {
        const parsed = URL.parse(url);
        if (
            !parsed ||
            parsed.protocol !== 'https:' ||
            parsed.username ||
            parsed.password ||
            /[\s#$?'"\\\x00-\x1f\x60]/.test(url) ||
            url.length > 2048
        )
            throw Error('请输入有效的 HTTPS 数据包目录地址');
    }
    const values = new Map([
        ['REGION_AUTO_UPDATE_ENABLED', String(enabled)],
        ['REGION_UPDATE_URL', url],
    ]);
    const original = readFile();
    const newline = original.includes('\r\n') ? '\r\n' : '\n';
    const missing = new Set(values.keys());
    // Consume quoted multiline values as a whole, including unrelated settings.
    const assignment =
        /^([ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*)("(?:\\.|[^"\\])*"|'[^']*'|\x60[^\x60]*\x60|[^#\r\n]*?)(?=[ \t]*(?:#|$))/gm;
    let output = original.replace(assignment, (line, prefix, key) => {
        if (!values.has(key)) return line;
        missing.delete(key);
        return prefix + values.get(key);
    });
    for (const key of missing) {
        if (output && !output.endsWith('\n')) output += newline;
        output += key + '=' + values.get(key) + newline;
    }
    const file = configFile();
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temp, output, { flag: 'wx', mode: 0o600 });
        fs.renameSync(temp, file);
    } catch {
        fs.rmSync(temp, { force: true });
        throw Error('无法保存 .env.local，请检查目录写入权限');
    }
    return { enabled, url };
}
