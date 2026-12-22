import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'mysql2/promise';

export async function setupRegionSchema(pool: Pool) {
    const source = await readFile(
        /* turbopackIgnore: true */ path.join(
            process.cwd(),
            'data/schema/region.sql',
        ),
        'utf8',
    );
    if (source.startsWith('version https://git-lfs'))
        throw new Error('数据库结构文件未下载完整，请更新项目');
    for (const sql of source
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean))
        await pool.query(sql);
}
