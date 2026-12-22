const paths = {
    settings:
        'M9.5 2h5l.6 2.7 1.7 1 2.6-.8 2.5 4.3-2 1.9v1.8l2 1.9-2.5 4.3-2.6-.8-1.7 1-.6 2.7h-5l-.6-2.7-1.7-1-2.6.8-2.5-4.3 2-1.9v-1.8l-2-1.9 2.5-4.3 2.6.8 1.7-1L9.5 2Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0',
    clock: 'M12 8v4l3 2 M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
    refresh:
        'M20 7v5h-5 M4 17v-5h5 M6 7a7 7 0 0 1 12-1l2 3 M18 17a7 7 0 0 1-12 1l-2-3',
    globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2c5 5 5 15 0 20-5-5-5-15 0-20',
    history: 'M3 4v5h5 M3 9a9 9 0 1 1 0 6 M12 7v5l3 2',
    list: 'M8 6h13 M8 12h13 M8 18h13 M3 6h.01 M3 12h.01 M3 18h.01',
    key: 'M14 7a5 5 0 1 1-10 0 5 5 0 0 1 10 0 M12 11l9 9 M18 17l3-3 M15 14l3-3',
    chart: 'M4 3v17h17 M8 15v-4 M13 15V7 M18 15V4',
    plus: 'M12 5v14 M5 12h14',
    arrow: 'M5 12h14 M13 6l6 6-6 6',
    down: 'M12 5v14 M6 13l6 6 6-6',
    chevronDown: 'm6 9 6 6 6-6',
    caretDown: 'M6 9h12l-6 7Z',
    external: 'M7 17 17 7 M7 7h10v10',
    grid: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
    circle: 'M20 12a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
};

export type IconName = keyof typeof paths;

export default function Icon({
    name,
    className = '',
}: {
    name: IconName;
    className?: string;
}) {
    return (
        <svg
            className={`icon ${className}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
        >
            <path d={paths[name]} />
        </svg>
    );
}
