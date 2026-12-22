'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Icon from './Icon';
import { useI18n } from './I18n';

export default function VersionSelect({
    value,
    releases,
    invalid,
    onChange,
}: {
    value: string;
    releases: {
        version: number | string;
        title: string;
        created_at?: string;
        global_version?: number | string | null;
    }[];
    invalid: boolean;
    onChange: (value: string) => void;
}) {
    const { t } = useI18n();
    const id = useId();
    const input = useRef<HTMLInputElement>(null);
    const [open, setOpen] = useState(false);
    // A selected value is not a search query. Reopening always shows every release.
    const [query, setQuery] = useState<string | null>(null);
    const [active, setActive] = useState(-1);
    const options = query
        ? releases.filter((r) => String(r.version).includes(query))
        : releases;
    const listId = `${id}-versions`;
    const optionId = (index: number) => `${id}-version-${index}`;
    useEffect(() => {
        if (open && active >= 0)
            document
                .getElementById(optionId(active))
                ?.scrollIntoView({ block: 'nearest' });
    }, [open, active, id]);
    function openAll() {
        setQuery(null);
        setActive(-1);
        setOpen(true);
    }
    function choose(version: number | string) {
        onChange(String(version));
        setOpen(false);
        setQuery(null);
        setActive(-1);
        input.current?.focus();
    }
    return (
        <div
            className="version-select"
            onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    setOpen(false);
                    setQuery(null);
                    setActive(-1);
                }
            }}
        >
            <div className="version-select-control">
                <input
                    ref={input}
                    role="combobox"
                    aria-label={t('按版本号筛选')}
                    aria-expanded={open}
                    aria-controls={listId}
                    aria-autocomplete="list"
                    aria-activedescendant={
                        open && options[active] ? optionId(active) : undefined
                    }
                    type="text"
                    inputMode="numeric"
                    maxLength={10}
                    autoComplete="off"
                    placeholder={t('选择或输入版本号')}
                    value={value}
                    aria-invalid={invalid || undefined}
                    aria-describedby={
                        invalid ? 'release-filter-error' : undefined
                    }
                    onFocus={(event) => {
                        openAll();
                        event.currentTarget.select();
                    }}
                    onClick={() => {
                        if (!open) openAll();
                    }}
                    onChange={(event) => {
                        const text = event.target.value.trim();
                        onChange(text);
                        setQuery(text);
                        setActive(-1);
                        setOpen(true);
                    }}
                    onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (
                            event.key === 'ArrowDown' ||
                            event.key === 'ArrowUp'
                        ) {
                            event.preventDefault();
                            if (!open) {
                                openAll();
                                setActive(
                                    releases.length
                                        ? event.key === 'ArrowDown'
                                            ? 0
                                            : releases.length - 1
                                        : -1,
                                );
                            } else if (options.length)
                                setActive(
                                    event.key === 'ArrowDown'
                                        ? (active + 1) % options.length
                                        : active < 0
                                          ? options.length - 1
                                          : (active - 1 + options.length) %
                                            options.length,
                                );
                        } else if (event.key === 'Enter' && open) {
                            event.preventDefault();
                            if (options[active])
                                choose(options[active].version);
                            else setOpen(false);
                        } else if (event.key === 'Escape' && open) {
                            event.preventDefault();
                            setOpen(false);
                            setQuery(null);
                            setActive(-1);
                        }
                    }}
                />
                <button
                    type="button"
                    aria-label={t('展开全部版本')}
                    aria-expanded={open}
                    aria-controls={listId}
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                        if (open) {
                            setOpen(false);
                            setQuery(null);
                        } else {
                            input.current?.focus();
                            openAll();
                        }
                    }}
                >
                    <Icon name="chevronDown" />
                </button>
            </div>
            {open && (
                <div
                    className="version-select-options"
                    id={listId}
                    role="listbox"
                    aria-label={t('可选版本')}
                >
                    {options.map((release, index) => (
                        <div
                            key={release.version}
                            id={optionId(index)}
                            role="option"
                            aria-selected={String(release.version) === value}
                            className={active === index ? 'highlighted' : ''}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => choose(release.version)}
                        >
                            <strong className="version-select-label">
                                <span>{release.version}</span>
                                {release.global_version != null && (
                                    <span className="badge">
                                        {release.created_at
                                            ? new Date(
                                                  release.created_at,
                                              ).toLocaleDateString()
                                            : 'V' + release.global_version}
                                    </span>
                                )}
                            </strong>
                            <small>{release.title}</small>
                        </div>
                    ))}
                    {!options.length && (
                        <p className="muted" role="status">
                            {t('没有匹配版本，可继续输入版本号')}
                        </p>
                    )}
                </div>
            )}
        </div>
    );
}
