import React, { useState, useRef, useLayoutEffect, useEffect, useCallback, useId } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, Check } from 'lucide-react';

const SAFE_MARGIN = 8;
const GAP = 4;
const MAX_MENU_HEIGHT = 280;
const MIN_MENU_WIDTH = 180;

export function AppSelect({
    value,
    onChange,
    options = [],
    id,
    ariaLabel,
    ariaLabelledBy,
    disabled = false,
    className = '',
    placeholder = 'Select...',
}) {
    const [isOpen, setIsOpen] = useState(false);
    const [highlightedIndex, setHighlightedIndex] = useState(-1);
    const [menuStyle, setMenuStyle] = useState(null);

    const triggerRef = useRef(null);
    const menuRef = useRef(null);
    const optionRefs = useRef([]);
    const listboxId = useId();

    const selectedIndex = options.findIndex((opt) => opt.value === value);
    const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : null;

    const closeMenu = useCallback((restoreFocus = false) => {
        setIsOpen(false);
        setHighlightedIndex(-1);
        setMenuStyle(null);
        if (restoreFocus) {
            triggerRef.current?.focus();
        }
    }, []);

    const updatePosition = useCallback(() => {
        const trigger = triggerRef.current;
        if (!trigger) return;

        const rect = trigger.getBoundingClientRect();
        const vpWidth = window.visualViewport?.width ?? window.innerWidth;
        const vpHeight = window.visualViewport?.height ?? window.innerHeight;

        if (rect.bottom < 0 || rect.top > vpHeight || rect.right < 0 || rect.left > vpWidth) {
            closeMenu(false);
            return;
        }

        const maxWidth = Math.max(120, vpWidth - SAFE_MARGIN * 2);
        const width = Math.min(Math.max(rect.width, MIN_MENU_WIDTH), maxWidth);
        const left = Math.min(Math.max(rect.left, SAFE_MARGIN), vpWidth - width - SAFE_MARGIN);

        const spaceBelow = vpHeight - rect.bottom - GAP - SAFE_MARGIN;
        const spaceAbove = rect.top - GAP - SAFE_MARGIN;
        const desiredHeight = Math.min(MAX_MENU_HEIGHT, options.length * 44 + 10);

        if (spaceBelow >= desiredHeight || spaceBelow >= spaceAbove) {
            setMenuStyle({
                position: 'fixed',
                top: `${Math.round(rect.bottom + GAP)}px`,
                bottom: 'auto',
                left: `${Math.round(left)}px`,
                width: `${Math.round(width)}px`,
                maxHeight: `${Math.round(Math.min(MAX_MENU_HEIGHT, Math.max(120, spaceBelow)))}px`,
            });
        } else {
            setMenuStyle({
                position: 'fixed',
                top: 'auto',
                bottom: `${Math.round(vpHeight - rect.top + GAP)}px`,
                left: `${Math.round(left)}px`,
                width: `${Math.round(width)}px`,
                maxHeight: `${Math.round(Math.min(MAX_MENU_HEIGHT, Math.max(120, spaceAbove)))}px`,
            });
        }
    }, [closeMenu, options.length]);

    useLayoutEffect(() => {
        if (!isOpen) return;
        updatePosition();
    }, [isOpen, updatePosition]);

    useEffect(() => {
        if (!isOpen) return;

        let rafId = null;
        const scheduleUpdate = () => {
            if (rafId !== null) return;
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                updatePosition();
            });
        };

        window.addEventListener('scroll', scheduleUpdate, true);
        window.addEventListener('resize', scheduleUpdate);
        const vv = window.visualViewport;
        if (vv) {
            vv.addEventListener('resize', scheduleUpdate);
            vv.addEventListener('scroll', scheduleUpdate);
        }

        const handlePointerDown = (e) => {
            if (
                triggerRef.current?.contains(e.target) ||
                menuRef.current?.contains(e.target)
            ) {
                return;
            }
            closeMenu(false);
        };

        document.addEventListener('pointerdown', handlePointerDown);

        return () => {
            if (rafId !== null) window.cancelAnimationFrame(rafId);
            window.removeEventListener('scroll', scheduleUpdate, true);
            window.removeEventListener('resize', scheduleUpdate);
            if (vv) {
                vv.removeEventListener('resize', scheduleUpdate);
                vv.removeEventListener('scroll', scheduleUpdate);
            }
            document.removeEventListener('pointerdown', handlePointerDown);
        };
    }, [isOpen, updatePosition, closeMenu]);

    useEffect(() => {
        if (isOpen && highlightedIndex >= 0) {
            optionRefs.current[highlightedIndex]?.scrollIntoView({ block: 'nearest' });
        }
    }, [isOpen, highlightedIndex]);

    const openMenu = useCallback(
        (preferredIndex) => {
            if (disabled || options.length === 0) return;
            const nextIdx =
                typeof preferredIndex === 'number'
                    ? preferredIndex
                    : selectedIndex >= 0
                        ? selectedIndex
                        : 0;
            setHighlightedIndex(nextIdx);
            setIsOpen(true);
        },
        [disabled, options.length, selectedIndex]
    );

    const commitSelection = useCallback(
        (opt) => {
            if (!opt) return;
            onChange(opt.value);
            closeMenu(true);
        },
        [onChange, closeMenu]
    );

    const handleTriggerClick = (e) => {
        if (disabled) return;
        e.preventDefault();
        if (isOpen) {
            closeMenu(false);
        } else {
            openMenu();
        }
    };

    const handleKeyDown = (e) => {
        if (disabled) return;

        if (!isOpen) {
            if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                openMenu(selectedIndex >= 0 ? selectedIndex : 0);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                openMenu(selectedIndex >= 0 ? selectedIndex : options.length - 1);
            }
            return;
        }

        if (e.key === 'Escape') {
            e.preventDefault();
            closeMenu(true);
        } else if (e.key === 'Tab') {
            closeMenu(false);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHighlightedIndex((prev) => (prev + 1) % options.length);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHighlightedIndex((prev) => (prev - 1 + options.length) % options.length);
        } else if (e.key === 'Home') {
            e.preventDefault();
            setHighlightedIndex(0);
        } else if (e.key === 'End') {
            e.preventDefault();
            setHighlightedIndex(options.length - 1);
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (highlightedIndex >= 0 && options[highlightedIndex]) {
                commitSelection(options[highlightedIndex]);
            } else {
                closeMenu(true);
            }
        }
    };

    const baseTriggerClasses =
        'inline-flex items-center justify-between gap-2 w-full min-w-0 min-h-[44px] sm:min-h-0 px-3 py-2 rounded-xl border border-slate-300 bg-white text-base sm:text-sm text-slate-900 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 disabled:opacity-50 disabled:cursor-not-allowed';

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                id={id}
                role="combobox"
                aria-haspopup="listbox"
                aria-expanded={isOpen}
                aria-controls={isOpen ? listboxId : undefined}
                aria-activedescendant={
                    isOpen && highlightedIndex >= 0
                        ? `${listboxId}-opt-${highlightedIndex}`
                        : undefined
                }
                aria-label={ariaLabel}
                aria-labelledby={ariaLabelledBy}
                disabled={disabled}
                onClick={handleTriggerClick}
                onKeyDown={handleKeyDown}
                className={className ? `${baseTriggerClasses} ${className}` : baseTriggerClasses}
            >
                <span className={`truncate text-left flex-1 min-w-0 ${selectedOption ? '' : 'text-slate-400'}`}>
                    {selectedOption ? selectedOption.label : placeholder}
                </span>
                <ChevronDown
                    aria-hidden="true"
                    className={`w-4 h-4 shrink-0 text-slate-500 transition-transform duration-150 ${isOpen ? 'rotate-180' : ''}`}
                />
            </button>

            {isOpen &&
                menuStyle &&
                createPortal(
                    <div
                        ref={menuRef}
                        id={listboxId}
                        role="listbox"
                        aria-label={ariaLabel}
                        aria-labelledby={ariaLabelledBy}
                        style={menuStyle}
                        className="z-50 no-print bg-white rounded-xl border border-slate-200 shadow-lg py-1 overflow-y-auto overscroll-contain focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                    >
                        {options.map((opt, idx) => {
                            const isSelected = opt.value === value;
                            const isHighlighted = idx === highlightedIndex;
                            return (
                                <button
                                    key={String(opt.value)}
                                    ref={(el) => {
                                        optionRefs.current[idx] = el;
                                    }}
                                    id={`${listboxId}-opt-${idx}`}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    onMouseEnter={() => setHighlightedIndex(idx)}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        commitSelection(opt);
                                    }}
                                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 min-h-[44px] sm:min-h-[36px] text-left text-base sm:text-sm transition-colors cursor-pointer ${isSelected
                                            ? 'bg-emerald-50 text-emerald-800 font-medium'
                                            : isHighlighted
                                                ? 'bg-slate-100 text-slate-900'
                                                : 'text-slate-700 hover:bg-slate-50'
                                        }`}
                                >
                                    <span className="truncate min-w-0">{opt.label}</span>
                                    {isSelected && (
                                        <Check aria-hidden="true" className="w-4 h-4 shrink-0 text-emerald-600" />
                                    )}
                                </button>
                            );
                        })}
                    </div>,
                    document.body
                )}
        </>
    );
}

export default AppSelect;
