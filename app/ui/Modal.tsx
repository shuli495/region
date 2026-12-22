'use client';

import { useEffect, useRef } from 'react';

let openModals = 0;
let restorePageScroll: (() => void) | undefined;

export default function Modal({
    children,
    close,
    busy,
    wide = false,
    label,
    className = '',
}: {
    children: React.ReactNode;
    close: () => void;
    busy: boolean;
    wide?: boolean;
    label: string;
    className?: string;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const startedOnBackdrop = useRef(false);
    useEffect(() => {
        if (openModals++ === 0) {
            const body = document.body;
            const root = document.documentElement;
            const scrollY = window.scrollY;
            const previous = { position: body.style.position, top: body.style.top, width: body.style.width, overflow: root.style.overflow };
            body.style.position = 'fixed';
            body.style.top = `-${scrollY}px`;
            body.style.width = '100%';
            root.style.overflow = 'hidden';
            restorePageScroll = () => {
                body.style.position = previous.position;
                body.style.top = previous.top;
                body.style.width = previous.width;
                root.style.overflow = previous.overflow;
                window.scrollTo(0, scrollY);
            };
        }
        const dialog = ref.current;
        dialog?.showModal();
        return () => {
            dialog?.close();
            if (--openModals === 0) {
                restorePageScroll?.();
                restorePageScroll = undefined;
            }
        };
    }, []);
    function outside(event: React.MouseEvent<HTMLDialogElement> | React.PointerEvent<HTMLDialogElement>) {
        const box = event.currentTarget.getBoundingClientRect();
        return event.target === event.currentTarget && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
    }
    return (
        <dialog
            ref={ref}
            className={`modal ${wide ? 'wide' : ''} ${className}`}
            aria-labelledby={label}
            onPointerDown={(event) => { startedOnBackdrop.current = outside(event); }}
            onClick={(event) => {
                if (!busy && startedOnBackdrop.current && outside(event)) close();
                startedOnBackdrop.current = false;
            }}
            onCancel={(event) => {
                event.preventDefault();
                if (!busy) close();
            }}
        >
            {children}
        </dialog>
    );
}
