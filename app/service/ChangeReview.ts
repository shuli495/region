import { createHash } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';

export const REVIEW_SCHEMA = [
    `CREATE TABLE IF NOT EXISTS region_change_review (
        id VARCHAR(96) PRIMARY KEY, source VARCHAR(16) NOT NULL, scope TINYINT NOT NULL,
        title VARCHAR(255) NOT NULL, fingerprint CHAR(64) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'ready', summary JSON NOT NULL,
        release_version INT UNSIGNED NULL,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
    `CREATE TABLE IF NOT EXISTS region_review_item (
        review_id VARCHAR(96) NOT NULL, table_name VARCHAR(32) NOT NULL, row_id INT UNSIGNED NOT NULL,
        before_data JSON NULL, after_data JSON NULL,
        PRIMARY KEY(review_id,table_name,row_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

export const parseReview = (value: any) =>
    typeof value === 'string' ? JSON.parse(value) : value;
export function reviewHash(value: any): string {
    const canonical = (v: any): any =>
        Array.isArray(v)
            ? v.map(canonical)
            : v && typeof v === 'object'
              ? Object.fromEntries(
                    Object.keys(v)
                        .sort()
                        .map((k) => [k, canonical(v[k])]),
                )
              : v;
    return createHash('sha256')
        .update(JSON.stringify(canonical(value)))
        .digest('hex');
}
export type ReviewImage = {
    table: string;
    id: number;
    before: any;
    after: any;
};
export async function reviewImages(
    db: any,
    id: string,
): Promise<ReviewImage[]> {
    const [rows] = await db.execute(
        'SELECT * FROM region_review_item WHERE review_id=? ORDER BY table_name,row_id',
        [id],
    );
    return rows.map((r: any) => ({
        table: r.table_name,
        id: Number(r.row_id),
        before: parseReview(r.before_data),
        after: parseReview(r.after_data),
    }));
}
export async function operationImages(
    db: PoolConnection,
    operation: string,
): Promise<ReviewImage[]> {
    const [rows]: any = await db.execute(
        'SELECT * FROM region_change_log WHERE operation_id=? ORDER BY id',
        [operation],
    );
    return rows.map((r: any) => ({
        table: r.table_name,
        id: Number(r.row_id),
        before: parseReview(r.before_data),
        after: parseReview(r.after_data),
    }));
}
export function mergeReviewImages(
    previous: ReviewImage[],
    changes: ReviewImage[],
) {
    const merged = new Map(previous.map((i) => [`${i.table}:${i.id}`, i]));
    for (const i of changes) {
        const key = `${i.table}:${i.id}`;
        merged.set(key, {
            ...i,
            before: merged.has(key) ? merged.get(key)!.before : i.before,
        });
    }
    return [...merged.values()].filter(
        (i) => reviewHash(i.before) !== reviewHash(i.after),
    );
}
export async function saveReview(
    db: PoolConnection,
    review: {
        id: string;
        source: string;
        scope: number;
        title: string;
        fingerprint: string;
        summary?: any;
    },
    images: ReviewImage[],
) {
    const nodes = images.filter((i) => i.table === 'region');
    const createdOrRemoved = new Set(
        nodes.filter((i) => !i.before || !i.after).map((i) => i.id),
    );
    const summary = {
        ...review.summary,
        added: nodes.filter((i) => !i.before).length,
        changed: new Set(
            images
                .filter(
                    (i) =>
                        i.before &&
                        i.after &&
                        i.table !== 'region_search' &&
                        !createdOrRemoved.has(i.id),
                )
                .map((i) => i.id),
        ).size,
        removed: nodes.filter((i) => !i.after).length,
        rows: images.length,
    };
    await db.execute(
        `INSERT INTO region_change_review(id,source,scope,title,fingerprint,summary,status)
        VALUES(?,?,?,?,?,?,'ready') ON DUPLICATE KEY UPDATE title=VALUES(title),fingerprint=VALUES(fingerprint),summary=VALUES(summary),status='ready',release_version=NULL`,
        [
            review.id,
            review.source,
            review.scope,
            review.title,
            review.fingerprint,
            JSON.stringify(summary),
        ],
    );
    await db.execute('DELETE FROM region_review_item WHERE review_id=?', [
        review.id,
    ]);
    for (let n = 0; n < images.length; n += 500)
        await db.query(
            'INSERT INTO region_review_item(review_id,table_name,row_id,before_data,after_data) VALUES ?',
            [
                images
                    .slice(n, n + 500)
                    .map((i) => [
                        review.id,
                        i.table,
                        i.id,
                        i.before === null ? null : JSON.stringify(i.before),
                        i.after === null ? null : JSON.stringify(i.after),
                    ]),
            ],
        );
    return {
        id: review.id,
        fingerprint: review.fingerprint,
        status: 'ready',
        summary,
    };
}
export async function completeReview(
    db: PoolConnection,
    id: string,
    version: number | null,
) {
    await db.execute(
        "UPDATE region_change_review SET status='completed',release_version=? WHERE id=?",
        [version, id],
    );
}
