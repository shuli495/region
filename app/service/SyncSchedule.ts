import type { Pool, PoolConnection } from 'mysql2/promise';

export const SCHEDULE_SCHEMA = `CREATE TABLE IF NOT EXISTS region_sync_schedule (
    id TINYINT UNSIGNED PRIMARY KEY,
    settings JSON NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export const defaultSchedule = {
    chinaMonth: 1,
    chinaDay: 10,
    chinaHour: 2,
    chinaRetryHours: 1,
    overseasHours: 24,
    osmDays: 7,
    overseasRetryHours: 1,
};
export type CalendarRule = {
    frequency: 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';
    time: string;
    date: string;
    weekday: number;
    day: number;
    month: number;
};
export type SyncSchedule = typeof defaultSchedule & {
    china?: CalendarRule;
    geonames?: CalendarRule;
    osm?: CalendarRule;
};

export function validateRule(value: unknown): CalendarRule {
    const r = value as CalendarRule;
    if (
        !r ||
        !['once', 'daily', 'weekly', 'monthly', 'yearly'].includes(
            r.frequency,
        ) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time) ||
        !Number.isInteger(r.weekday) ||
        r.weekday < 0 ||
        r.weekday > 6 ||
        !Number.isInteger(r.day) ||
        r.day < 1 ||
        r.day > 31 ||
        !Number.isInteger(r.month) ||
        r.month < 1 ||
        r.month > 12 ||
        (r.frequency === 'once' &&
            (!/^\d{4}-\d{2}-\d{2}$/.test(r.date) ||
                !Number.isFinite(Date.parse(r.date)) ||
                new Date(r.date).toISOString().slice(0, 10) !== r.date)) ||
        (r.frequency === 'yearly' &&
            r.day > new Date(Date.UTC(2024, r.month, 0)).getUTCDate())
    )
        throw new Error('同步日期或执行时间无效');
    return {
        frequency: r.frequency,
        time: r.time,
        date: r.date,
        weekday: r.weekday,
        day: r.day,
        month: r.month,
    };
}

// Calendar arithmetic uses Shanghai wall time, independent of the server timezone.
export function calendarOccurrence(
    rule: CalendarRule,
    now = new Date(),
    next = true,
): Date | null {
    const local = new Date(now.getTime() + 8 * 3600000);
    const [hour, minute] = rule.time.split(':').map(Number);
    if (rule.frequency === 'once') {
        const date = new Date(`${rule.date}T${rule.time}:00+08:00`);
        return (next ? date > now : date <= now) ? date : null;
    }
    for (let offset = 0; offset <= 1461; offset++) {
        const day = new Date(
            Date.UTC(
                local.getUTCFullYear(),
                local.getUTCMonth(),
                local.getUTCDate() + (next ? offset : -offset),
            ),
        );
        if (rule.frequency === 'weekly' && day.getUTCDay() !== rule.weekday)
            continue;
        if (
            ['monthly', 'yearly'].includes(rule.frequency) &&
            day.getUTCDate() !== rule.day
        )
            continue;
        if (rule.frequency === 'yearly' && day.getUTCMonth() + 1 !== rule.month)
            continue;
        const date = new Date(
            day.getTime() + (hour - 8) * 3600000 + minute * 60000,
        );
        if (next ? date > now : date <= now) return date;
    }
    return null;
}

export function nextOverseasSync(schedule: SyncSchedule, now = new Date()) {
    return schedule.geonames
        ? (calendarOccurrence(schedule.geonames, now) ?? new Date(NaN))
        : new Date(now.getTime() + schedule.overseasHours * 3600000);
}

export function describeRule(rule: CalendarRule, t: (s: string) => string) {
    const prefix =
        rule.frequency === 'once'
            ? rule.date
            : rule.frequency === 'weekly'
              ? `${t('每周')} ${t(['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][rule.weekday])}`
              : rule.frequency === 'monthly'
                ? `${t('每月')} ${rule.day}`
                : rule.frequency === 'yearly'
                  ? `${t('每年')} ${rule.month}/${rule.day}`
                  : t('每日');
    return `${prefix} ${rule.time}`;
}

export function validateSchedule(value: unknown): SyncSchedule {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('同步定时设置格式错误');
    const input = value as Record<string, unknown>;
    const bounds: Record<keyof typeof defaultSchedule, [number, number]> = {
        chinaMonth: [1, 12],
        chinaDay: [1, 31],
        chinaHour: [0, 23],
        chinaRetryHours: [1, 168],
        overseasHours: [1, 720],
        osmDays: [1, 365],
        overseasRetryHours: [1, 168],
    };
    for (const [key, [min, max]] of Object.entries(bounds)) {
        const n = input[key];
        if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max)
            throw new Error(`同步定时设置 ${key} 必须为 ${min}–${max} 的整数`);
    }
    const result = Object.fromEntries(
        Object.keys(bounds).map((key) => [key, input[key]]),
    ) as SyncSchedule;
    // 年度时间每年均须有效，不接受 2 月 29 日。
    if (
        result.chinaDay >
        new Date(Date.UTC(2025, result.chinaMonth, 0)).getUTCDate()
    )
        throw new Error('中国同步日期无效');
    for (const key of ['china', 'geonames', 'osm'] as const)
        if (input[key] !== undefined) result[key] = validateRule(input[key]);
    return result;
}

export async function readSchedule(
    pool: Pool | PoolConnection,
): Promise<SyncSchedule> {
    const [[row]]: any = await pool.query(
        'SELECT settings FROM region_sync_schedule WHERE id=1',
    );
    if (!row)
        return {
            ...defaultSchedule,
            osmDays: Number(process.env.OVERSEAS_OSM_INTERVAL_DAYS) || 7,
        };
    return validateSchedule(
        typeof row.settings === 'string'
            ? JSON.parse(row.settings)
            : row.settings,
    );
}

export async function saveSchedule(pool: Pool, input: unknown) {
    const settings = validateSchedule(input);
    const db = await pool.getConnection();
    try {
        await db.beginTransaction();
        await db.execute(
            'INSERT INTO region_sync_schedule(id,settings) VALUES(1,?) ON DUPLICATE KEY UPDATE settings=VALUES(settings)',
            [JSON.stringify(settings)],
        );
        await db.execute(
            `UPDATE region_overseas_job SET next_run_at=GREATEST(UTC_TIMESTAMP(),TIMESTAMPADD(HOUR,IF(status='completed',?,?),updated_at)),updated_at=updated_at WHERE status IN ('completed','failed','conflicts','waiting_quota')`,
            [settings.overseasHours, settings.overseasRetryHours],
        );
        if (settings.geonames) {
            const next = nextOverseasSync(settings);
            await db.execute(
                "UPDATE region_overseas_job SET next_run_at=?,updated_at=updated_at WHERE status IN ('pending','completed')",
                [
                    Number.isFinite(next.getTime())
                        ? next
                        : new Date('9999-12-31T00:00:00Z'),
                ],
            );
        }
        await db.commit();
        return settings;
    } catch (error) {
        await db.rollback();
        throw error;
    } finally {
        db.release();
    }
}

// 后台每分钟检查一次，将到期时间对齐到下一次检查。
export function nextScheduleTick(value: Date | string, now = new Date()) {
    return new Date(
        Math.ceil(Math.max(new Date(value).getTime(), now.getTime()) / 60000) *
            60000,
    ).toISOString();
}

export function nextChinaSync(
    schedule: SyncSchedule,
    currentVersion: number,
    pending?: { status: string; updated_at: string | Date } | null,
    now = new Date(),
) {
    if (pending) {
        const due =
            pending.status === 'failed'
                ? new Date(
                      new Date(pending.updated_at).getTime() +
                          schedule.chinaRetryHours * 3600000,
                  )
                : now;
        return nextScheduleTick(due, now);
    }
    if (schedule.china)
        return calendarOccurrence(schedule.china, now)?.toISOString() ?? null;
    const currentDate =
        currentVersion > 99999999
            ? Math.floor(currentVersion / 100)
            : currentVersion;
    const shanghaiYear = Number(
        new Intl.DateTimeFormat('en', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
        }).format(now),
    );
    let year = Math.max(shanghaiYear, Math.floor(currentDate / 10000));
    const deadline = () =>
        year * 10000 + schedule.chinaMonth * 100 + schedule.chinaDay;
    if (currentDate >= deadline()) year++;
    const due = new Date(
        Date.UTC(
            year,
            schedule.chinaMonth - 1,
            schedule.chinaDay,
            schedule.chinaHour - 8,
        ),
    );
    return nextScheduleTick(due, now);
}
