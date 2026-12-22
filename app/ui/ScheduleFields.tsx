import { type CalendarRule, type SyncSchedule } from '../service/SyncSchedule';
import { useI18n } from './I18n';

export default function ScheduleFields({
    value,
    onChange,
}: {
    value: SyncSchedule;
    onChange: (value: SyncSchedule) => void;
}) {
    const { t } = useI18n();
    return (
        <>
            {(['china', 'geonames'] as const).map((key) => {
                const rule: CalendarRule = value[key] ?? {
                    frequency: key === 'china' ? 'yearly' : 'daily',
                    time:
                        key === 'china'
                            ? `${String(value.chinaHour).padStart(2, '0')}:00`
                            : '02:00',
                    date: '',
                    weekday: 1,
                    day: key === 'china' ? value.chinaDay : 1,
                    month: value.chinaMonth,
                };
                const update = (change: Partial<CalendarRule>) =>
                    onChange({ ...value, [key]: { ...rule, ...change } });
                return (
                    <fieldset className="schedule-fields" key={key}>
                        <legend>
                            {key === 'china' ? t('中国来源') : 'GeoNames'}
                        </legend>
                        <div className="form-grid">
                            <label>
                                {t('执行方式')}
                                <select
                                    value={
                                        value[key] || key === 'china'
                                            ? rule.frequency
                                            : 'interval'
                                    }
                                    onChange={(e) => {
                                        if (e.target.value === 'interval') {
                                            const next = { ...value };
                                            delete next[key];
                                            onChange(next);
                                        } else
                                            update({
                                                frequency: e.target
                                                    .value as CalendarRule['frequency'],
                                            });
                                    }}
                                >
                                    {key !== 'china' && (
                                        <option value="interval">
                                            {t('按间隔执行')}
                                        </option>
                                    )}
                                    {(
                                        [
                                            'once',
                                            'daily',
                                            'weekly',
                                            'monthly',
                                            'yearly',
                                        ] as const
                                    ).map((mode, i) => (
                                        <option key={mode} value={mode}>
                                            {t(
                                                [
                                                    '指定日期',
                                                    '每日',
                                                    '每周',
                                                    '每月',
                                                    '每年',
                                                ][i],
                                            )}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            {!value[key] && key !== 'china' && (
                                <label>
                                    {t('GeoNames 检查间隔（小时）')}
                                    <input
                                        type="number"
                                        required
                                        min={1}
                                        max={720}
                                        value={value.overseasHours}
                                        onChange={(e) =>
                                            onChange({
                                                ...value,
                                                overseasHours:
                                                    e.target.valueAsNumber,
                                            })
                                        }
                                    />
                                </label>
                            )}
                            {(value[key] || key === 'china') && (
                                <>
                                    {rule.frequency === 'once' && (
                                        <label>
                                            {t('同步日期')}
                                            <input
                                                type="date"
                                                required
                                                value={rule.date}
                                                onChange={(e) =>
                                                    update({
                                                        date: e.target.value,
                                                    })
                                                }
                                            />
                                        </label>
                                    )}
                                    {rule.frequency === 'weekly' && (
                                        <label>
                                            {t('星期')}
                                            <select
                                                value={rule.weekday}
                                                onChange={(e) =>
                                                    update({
                                                        weekday: Number(
                                                            e.target.value,
                                                        ),
                                                    })
                                                }
                                            >
                                                {[
                                                    '星期日',
                                                    '星期一',
                                                    '星期二',
                                                    '星期三',
                                                    '星期四',
                                                    '星期五',
                                                    '星期六',
                                                ].map((day, i) => (
                                                    <option key={day} value={i}>
                                                        {t(day)}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                    )}
                                    {rule.frequency === 'yearly' && (
                                        <label>
                                            {t('同步月份')}
                                            <input
                                                type="number"
                                                min={1}
                                                max={12}
                                                required
                                                value={rule.month}
                                                onChange={(e) =>
                                                    update({
                                                        month: e.target
                                                            .valueAsNumber,
                                                    })
                                                }
                                            />
                                        </label>
                                    )}
                                    {['monthly', 'yearly'].includes(
                                        rule.frequency,
                                    ) && (
                                        <label>
                                            {t('每月几号')}
                                            <input
                                                type="number"
                                                min={1}
                                                max={31}
                                                required
                                                value={rule.day}
                                                onChange={(e) =>
                                                    update({
                                                        day: e.target
                                                            .valueAsNumber,
                                                    })
                                                }
                                            />
                                        </label>
                                    )}
                                    <label>
                                        {t('执行时间')}
                                        <input
                                            type="time"
                                            required
                                            value={rule.time}
                                            onChange={(e) =>
                                                update({ time: e.target.value })
                                            }
                                        />
                                    </label>
                                </>
                            )}
                        </div>
                        {['monthly', 'yearly'].includes(rule.frequency) &&
                            value[key] && (
                                <p className="muted">
                                    {t('没有所选日期的月份将跳过。')}
                                </p>
                            )}
                    </fieldset>
                );
            })}
            <div className="form-grid">
                {(['chinaRetryHours', 'overseasRetryHours'] as const).map(
                    (key) => (
                        <label key={key}>
                            {t(
                                key === 'chinaRetryHours'
                                    ? '中国失败重试间隔（小时）'
                                    : '海外失败重试间隔（小时）',
                            )}
                            <input
                                type="number"
                                min={1}
                                max={168}
                                required
                                value={value[key]}
                                onChange={(e) =>
                                    onChange({
                                        ...value,
                                        [key]: e.target.valueAsNumber,
                                    })
                                }
                            />
                        </label>
                    ),
                )}
            </div>
        </>
    );
}
