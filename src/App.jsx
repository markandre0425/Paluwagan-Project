import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
    Users,
    Calendar,
    CheckCircle2,
    AlertTriangle,
    ShieldCheck,
    Copy,
    Check,
    Play,
    RotateCcw,
    Radio,
    Lock,
    Eye,
    EyeOff,
    FileText,
    Send,
    Plus,
    Trash2,
    Settings,
    SlidersHorizontal,
    X,
    QrCode,
    Award,
    RefreshCw,
} from 'lucide-react';
import {
    getCloudMeta,
    saveCloudMeta,
    getGroupIdFromUrl,
    getMemberIdFromUrl,
    getMemberTokenFromUrl,
    generateInviteToken,
    buildMemberInviteUrl,
    createCloudGroup,
    fetchCloudGroup,
    syncCloudGroup,
    submitMemberAction,
    setOrganizerRecoveryPin,
    rotateOrganizerSession,
    unlockOrganizerWithPin,
    uploadReceiptToR2,
} from './lib/cloudflareApi.js';

// --- STORAGE KEY ---
const STORAGE_KEY = 'paluwagan_ledger_ph_v4';

// --- DETERMINISTIC SEEDED PRNG (xmur3 + Mulberry32) ---
function xmur3(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
        h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
        h = (h << 13) | (h >>> 19);
    }
    return function () {
        h = Math.imul(h ^ (h >>> 16), 2246822507);
        h = Math.imul(h ^ (h >>> 13), 3266489909);
        return (h ^= h >>> 16) >>> 0;
    };
}

function mulberry32(a) {
    return function () {
        let t = (a += 0x6d2b79f5);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function seededShuffle(list, seedStr) {
    const safeSeed = String(seedStr || 'SEED-DEFAULT');
    const seed = xmur3(safeSeed)();
    const rand = mulberry32(seed);
    const arr = [...list];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function generateSeedCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let suffix = '';
    for (let i = 0; i < 4; i++) {
        suffix += chars[Math.floor(Math.random() * chars.length)];
    }
    return `SEED-${new Date().getFullYear()}-${suffix}`;
}

function getShortHash(seedStr) {
    const h = xmur3(`sha256:${String(seedStr || '')}`)();
    return h.toString(16).toUpperCase().padStart(8, '0').slice(0, 8);
}

// --- FORMATTERS ---
function formatPHP(amount) {
    const num = Number(amount);
    const safe = Number.isFinite(num) ? num : 0;
    return new Intl.NumberFormat('en-PH', {
        style: 'currency',
        currency: 'PHP',
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
    }).format(safe);
}

function formatCountdownHMS(ms) {
    const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const totalSec = Math.floor(safeMs / 1000);
    const hrs = String(Math.floor(totalSec / 3600)).padStart(2, '0');
    const mins = String(Math.floor((totalSec % 3600) / 60)).padStart(2, '0');
    const secs = String(totalSec % 60).padStart(2, '0');
    return `${hrs}:${mins}:${secs}`;
}

function nowTimestamp() {
    return new Date().toLocaleString('en-PH', {
        month: 'short',
        day: '2-digit',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
    });
}

function getRoundDate(startDateStr, schedule, roundIndex) {
    const base = startDateStr ? new Date(`${startDateStr}T00:00:00`) : new Date();
    if (Number.isNaN(base.getTime())) return 'TBD';
    if (roundIndex > 0) {
        if (schedule === 'Daily') {
            base.setDate(base.getDate() + roundIndex);
        } else if (schedule === 'Weekly') {
            base.setDate(base.getDate() + roundIndex * 7);
        } else if (schedule === '15th/30th Semi-Monthly') {
            let year = base.getFullYear();
            let month = base.getMonth();
            let day = base.getDate();
            for (let step = 0; step < roundIndex; step++) {
                if (day < 15) {
                    day = 15;
                } else if (day < 28) {
                    const lastDay = new Date(year, month + 1, 0).getDate();
                    day = Math.min(30, lastDay);
                } else {
                    month += 1;
                    if (month > 11) {
                        month = 0;
                        year += 1;
                    }
                    day = 15;
                }
            }
            base.setFullYear(year, month, day);
        } else {
            const targetDay = base.getDate();
            base.setDate(1);
            base.setMonth(base.getMonth() + roundIndex);
            const lastDay = new Date(base.getFullYear(), base.getMonth() + 1, 0).getDate();
            base.setDate(Math.min(targetDay, lastDay));
        }
    }
    return base.toLocaleDateString('en-PH', {
        month: 'short',
        day: '2-digit',
        year: 'numeric',
    });
}

function computeLateFee(payment, contribution, rules, maxFeeCap) {
    if (!rules?.lateFeeEnabled || payment?.waived) return 0;
    if (payment?.status !== 'Late' && payment?.status !== 'Delinquent') return 0;
    const baseFee =
        rules.feeType === 'percent'
            ? Math.round((Number(contribution || 0) * Number(rules.feeAmount || 0)) / 100)
            : Number(rules.feeAmount || 0);
    if (payment.status === 'Delinquent') {
        const raw = Number(payment.lateFee || 0) > 0 ? Math.max(Number(payment.lateFee), baseFee) : maxFeeCap;
        return Math.min(raw, maxFeeCap);
    }
    return Math.min(baseFee, maxFeeCap);
}

function maskName(fullName, slotNum) {
    if (!fullName) return `Slot #${slotNum}`;
    const parts = fullName.trim().split(/\s+/);
    const first = parts[0] || '';
    const last = parts[parts.length - 1] || '';
    const maskedFirst = `${first.charAt(0)}***`;
    const maskedLast = parts.length > 1 ? ` ${last.charAt(0)}.` : '';
    return `${maskedFirst}${maskedLast} (Slot #${slotNum})`;
}

function getInitials(name) {
    if (!name) return '??';
    return name
        .trim()
        .split(/\s+/)
        .map((p) => p[0])
        .join('')
        .toUpperCase()
        .slice(0, 2);
}

const LANE_COLORS = [
    '#059669', // emerald-600
    '#0f766e', // teal-700
    '#0284c7', // sky-600
    '#334155', // slate-700
    '#d97706', // amber-600
    '#4f46e5', // indigo-600
    '#0d9488', // teal-600
    '#475569', // slate-600
];

// --- DEFAULT EMPTY STATE ---
function createInitialState() {
    const today = new Date().toISOString().slice(0, 10);
    return {
        groupName: '',
        contribution: 0,
        schedule: '15th/30th Semi-Monthly',
        startDate: today,
        organizerName: '',
        gcashNumber: '',
        mayaNumber: '',
        rules: {
            lateFeeEnabled: false,
            feeType: 'fixed',
            feeAmount: '',
            graceDays: '',
            capPercent: '',
            destination: 'Group Buffer Fund',
        },
        members: [],
        draw: {
            seed: '',
            mode: 'wheel',
            drawnAt: null,
            status: 'Pending Confirmation', // 'Pending Confirmation' | 'Locked'
            order: [],
        },
        liveRoom: {
            status: 'Scheduled', // 'Scheduled' | 'Live Now' | 'Draw Complete'
            scheduledAt: 0,
            viewerIds: [],
            reactions: { '🔥': 0, '👏': 0, '🍀': 0, '😂': 0 },
        },
        payments: {},
        auditLog: [],
    };
}

function loadSafeState() {
    const defaults = createInitialState();
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return defaults;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object') return defaults;

        const members = Array.isArray(parsed.members) ? parsed.members : defaults.members;
        const drawOrder =
            parsed.draw && Array.isArray(parsed.draw.order)
                ? parsed.draw.order
                : members.map((m) => m.id);

        return {
            ...defaults,
            ...parsed,
            rules: { ...defaults.rules, ...(parsed.rules || {}) },
            draw: { ...defaults.draw, ...(parsed.draw || {}), order: drawOrder },
            liveRoom: {
                ...defaults.liveRoom,
                ...(parsed.liveRoom || {}),
                viewerIds: Array.isArray(parsed.liveRoom?.viewerIds)
                    ? parsed.liveRoom.viewerIds
                    : defaults.liveRoom.viewerIds,
                reactions: { ...defaults.liveRoom.reactions, ...(parsed.liveRoom?.reactions || {}) },
            },
            members,
            payments: parsed.payments && typeof parsed.payments === 'object' ? parsed.payments : defaults.payments,
            auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : defaults.auditLog,
        };
    } catch {
        return defaults;
    }
}

// --- STATUS BADGE ---
function StatusBadge({ status }) {
    const styles = {
        Paid: 'bg-emerald-50 text-emerald-700 border-emerald-200',
        'For Verification': 'bg-amber-50 text-amber-800 border-amber-300',
        Unpaid: 'bg-slate-100 text-slate-700 border-slate-200',
        Late: 'bg-amber-100 text-amber-900 border-amber-300',
        Delinquent: 'bg-rose-50 text-rose-700 border-rose-200',
    };
    return (
        <span
            className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border whitespace-nowrap ${styles[status] || styles.Unpaid
                }`}
        >
            {status}
        </span>
    );
}

// --- MODAL ---
function Modal({ open, onClose, title, children, maxWidth = 'max-w-lg' }) {
    const panelRef = useRef(null);
    const previousFocusRef = useRef(null);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;

    useEffect(() => {
        if (!open) return;
        previousFocusRef.current = document.activeElement;
        const prevOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        const panel = panelRef.current;
        const getFocusable = () => {
            if (!panel) return [];
            return Array.from(
                panel.querySelectorAll(
                    'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
                )
            );
        };
        const focusable = getFocusable();
        if (focusable.length > 0) {
            focusable[0].focus();
        } else {
            panel?.focus();
        }

        const handleKey = (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                onCloseRef.current();
                return;
            }
            if (e.key === 'Tab') {
                const items = getFocusable();
                if (items.length === 0) return;
                const first = items[0];
                const last = items[items.length - 1];
                if (e.shiftKey && document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                } else if (!e.shiftKey && document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        };
        window.addEventListener('keydown', handleKey);
        return () => {
            window.removeEventListener('keydown', handleKey);
            document.body.style.overflow = prevOverflow;
            if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
                previousFocusRef.current.focus();
            }
        };
    }, [open]);

    if (!open) return null;
    return (
        <div
            className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4"
            role="dialog"
            aria-modal="true"
            aria-label={title}
        >
            <button
                type="button"
                tabIndex={-1}
                aria-label="Close modal backdrop"
                onClick={onClose}
                className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm cursor-default no-print"
            />
            <div
                ref={panelRef}
                tabIndex={-1}
                className={`relative z-10 w-full ${maxWidth} bg-white rounded-2xl shadow-xl border border-slate-200 overflow-hidden max-h-[90dvh] flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50`}
            >
                <div className="flex items-center justify-between gap-2 shrink-0 px-4 py-3.5 sm:px-5 sm:py-4 border-b border-slate-100">
                    <h3 className="text-base font-semibold text-slate-900 min-w-0 break-words">{title}</h3>
                    <button
                        type="button"
                        onClick={onClose}
                        aria-label="Close modal"
                        className="shrink-0 p-2.5 sm:p-1.5 min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 hover:bg-slate-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 cursor-pointer no-print"
                    >
                        <X className="w-5 h-5 shrink-0" />
                    </button>
                </div>
                <div className="overflow-y-auto overscroll-contain min-w-0 p-4 sm:p-5">{children}</div>
            </div>
        </div>
    );
}

// --- ORGANIZER PAYMENT QR IMAGE ---
function PaymentQR({ qrUrl, label = 'Scan with GCash or Maya' }) {
    if (!qrUrl) return null;
    return (
        <div className="flex flex-col items-center shrink-0">
            <div className="p-2.5 bg-white border-2 border-slate-200 rounded-2xl shadow-sm">
                <img
                    src={qrUrl}
                    alt={label}
                    className="w-36 h-36 object-contain rounded-lg block"
                />
            </div>
            <span className="mt-2 text-xs font-medium text-slate-500 flex items-center gap-1">
                <QrCode className="w-3.5 h-3.5 text-emerald-600" />
                {label}
            </span>
        </div>
    );
}

// --- CLIENT-SIDE IMAGE COMPRESSION (RECEIPTS & QR) ---
function compressImageToDataUrl(file, { maxDim = 640, quality = 0.68 } = {}) {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
                const canvas = document.createElement('canvas');
                canvas.width = Math.max(1, Math.round(img.width * scale));
                canvas.height = Math.max(1, Math.round(img.height * scale));
                const ctx = canvas.getContext('2d');
                if (ctx) {
                    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                    resolve(canvas.toDataURL('image/jpeg', quality));
                } else {
                    reject(new Error('Could not process image file.'));
                }
            };
            img.onerror = () => reject(new Error('Could not read image file.'));
            img.src = reader.result;
        };
        reader.onerror = () => reject(new Error('Could not read image file.'));
        reader.readAsDataURL(file);
    });
}

// --- SYNC HELPERS (OPTIMISTIC CONCURRENCY + COMPACT __KEEP__ PAYLOADS) ---
function buildCompactSyncPayload(currentState, syncedReceiptsMap, syncedQrUrl) {
    const compactPayments = {};
    for (const [paymentKey, entry] of Object.entries(currentState.payments || {})) {
        const preview = entry?.proofPreview ?? null;
        const canKeep =
            typeof preview === 'string' &&
            preview.startsWith('data:') &&
            syncedReceiptsMap.get(paymentKey) === preview;
        compactPayments[paymentKey] = canKeep ? { ...entry, proofPreview: '__KEEP__' } : entry;
    }

    const rawQr = currentState.rules?.paymentQrUrl ?? null;
    const canKeepQr =
        typeof rawQr === 'string' && rawQr.startsWith('data:') && syncedQrUrl === rawQr;
    const compactRules = canKeepQr
        ? { ...currentState.rules, paymentQrUrl: '__KEEP__' }
        : currentState.rules;

    return {
        ...currentState,
        rules: compactRules,
        payments: compactPayments,
    };
}

function mergeRemoteIntoOrganizerState(local, remote) {
    const remoteMembersById = Object.fromEntries((remote.members || []).map((m) => [m.id, m]));
    const mergedMembers = (local.members || []).map((m) => {
        const rm = remoteMembersById[m.id];
        if (!rm) return m;
        if (!m.confirmed && rm.confirmed) {
            return { ...m, confirmed: true, confirmedAt: rm.confirmedAt || m.confirmedAt };
        }
        return m;
    });

    const mergedPayments = { ...(local.payments || {}) };
    for (const [paymentKey, remotePay] of Object.entries(remote.payments || {})) {
        const localPay = mergedPayments[paymentKey];
        if (!localPay) {
            mergedPayments[paymentKey] = remotePay;
            continue;
        }
        const remoteSubmittedNew =
            remotePay.status === 'For Verification' &&
            (localPay.status === 'Unpaid' ||
                localPay.status === 'Late' ||
                localPay.status === 'Delinquent' ||
                (localPay.status === 'For Verification' &&
                    remotePay.submittedAt &&
                    remotePay.submittedAt !== localPay.submittedAt));
        if (remoteSubmittedNew) {
            mergedPayments[paymentKey] = { ...localPay, ...remotePay };
        } else if (!localPay.proofPreview && remotePay.proofPreview) {
            mergedPayments[paymentKey] = { ...localPay, proofPreview: remotePay.proofPreview };
        }
    }

    const localReactions = local.liveRoom?.reactions || {};
    const remoteReactions = remote.liveRoom?.reactions || {};
    const reactionKeys = new Set([...Object.keys(localReactions), ...Object.keys(remoteReactions)]);
    const mergedReactions = {};
    for (const emoji of reactionKeys) {
        mergedReactions[emoji] = Math.max(
            Number(localReactions[emoji] || 0),
            Number(remoteReactions[emoji] || 0)
        );
    }

    const seenLogs = new Set();
    const mergedLogs = [];
    for (const entry of [...(remote.auditLog || []), ...(local.auditLog || [])]) {
        if (!entry?.id || seenLogs.has(entry.id)) continue;
        seenLogs.add(entry.id);
        mergedLogs.push(entry);
        if (mergedLogs.length >= 500) break;
    }

    return {
        ...local,
        members: mergedMembers,
        payments: mergedPayments,
        liveRoom: { ...local.liveRoom, reactions: mergedReactions },
        auditLog: mergedLogs,
    };
}

// --- INLINE SVG SPINNING WHEEL ---
function SpinningWheel({
    pool,
    totalMembers,
    memberColorMap,
    rotation,
    spinDurationMs,
    spinStatus,
    hasDrawn,
    isAnimating,
}) {
    if (!totalMembers || totalMembers < 2) {
        return (
            <div className="py-12 text-center text-sm text-slate-500">
                Add at least 2 members to spin the wheel.
            </div>
        );
    }
    const activePool = pool && pool.length > 0 ? pool : [];
    const count = activePool.length;
    const cx = 135;
    const cy = 135;
    const r = 122;
    const sliceAngle = count > 0 ? 360 / count : 360;

    const describeArc = (idx) => {
        const startAngle = (idx * sliceAngle - 90) * (Math.PI / 180);
        const endAngle = ((idx + 1) * sliceAngle - 90) * (Math.PI / 180);
        const x1 = cx + r * Math.cos(startAngle);
        const y1 = cy + r * Math.sin(startAngle);
        const x2 = cx + r * Math.cos(endAngle);
        const y2 = cy + r * Math.sin(endAngle);
        const largeArc = sliceAngle > 180 ? 1 : 0;
        return `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${largeArc} 1 ${x2} ${y2} Z`;
    };

    const statusLabel = (() => {
        if (spinStatus?.phase === 'spinning') {
            return `Spin ${spinStatus.step} of ${spinStatus.total} — Drawing Slot #${spinStatus.slot}...`;
        }
        if (spinStatus?.phase === 'revealed') {
            return `Slot #${spinStatus.slot} drawn: ${spinStatus.winnerName}`;
        }
        if (hasDrawn && !isAnimating) {
            return `All ${totalMembers} spins complete`;
        }
        return `Ready — spins ${totalMembers} times (1 per slot)`;
    })();

    return (
        <div className="relative flex flex-col items-center justify-center py-2 gap-3">
            <div className="relative flex flex-col items-center justify-center w-full max-w-[270px]">
                <div className="z-10 -mb-2.5 w-0 h-0 border-l-[10px] border-l-transparent border-r-[10px] border-r-transparent border-t-[16px] border-t-slate-900 drop-shadow-sm" />
                <svg
                    width="270"
                    height="270"
                    viewBox="0 0 270 270"
                    className="drop-shadow-sm w-full h-auto"
                    style={{
                        transform: `rotate(${rotation}deg)`,
                        transition:
                            spinDurationMs > 0
                                ? `transform ${spinDurationMs}ms cubic-bezier(0.16, 1, 0.3, 1)`
                                : 'none',
                    }}
                    aria-label="Mystery spinning wheel"
                >
                    {count === 1 ? (
                        <g key={activePool[0].id}>
                            <circle
                                cx={cx}
                                cy={cy}
                                r={r}
                                fill={LANE_COLORS[(memberColorMap[activePool[0].id] ?? 0) % LANE_COLORS.length]}
                                stroke="#ffffff"
                                strokeWidth="2"
                            />
                            <text
                                x={cx}
                                y={cy - r * 0.56}
                                fill="#ffffff"
                                fontSize="18"
                                fontWeight="800"
                                textAnchor="middle"
                                dominantBaseline="middle"
                            >
                                ?
                            </text>
                        </g>
                    ) : (
                        activePool.map((m, idx) => {
                            const midAngle = (idx * sliceAngle + sliceAngle / 2 - 90) * (Math.PI / 180);
                            const tx = cx + r * 0.63 * Math.cos(midAngle);
                            const ty = cy + r * 0.63 * Math.sin(midAngle);
                            const textRot = idx * sliceAngle + sliceAngle / 2;
                            const colorIdx = memberColorMap[m.id] ?? idx;
                            return (
                                <g key={m.id}>
                                    <path
                                        d={describeArc(idx)}
                                        fill={LANE_COLORS[colorIdx % LANE_COLORS.length]}
                                        stroke="#ffffff"
                                        strokeWidth="2"
                                    />
                                    <text
                                        x={tx}
                                        y={ty}
                                        fill="#ffffff"
                                        fontSize="14"
                                        fontWeight="800"
                                        textAnchor="middle"
                                        dominantBaseline="middle"
                                        transform={`rotate(${textRot}, ${tx}, ${ty})`}
                                    >
                                        ?
                                    </text>
                                </g>
                            );
                        })
                    )}
                    <circle cx={cx} cy={cy} r="23" fill="#0f172a" stroke="#ffffff" strokeWidth="3" />
                    <text
                        x={cx}
                        y={cy}
                        fill="#ffffff"
                        fontSize="10"
                        fontWeight="700"
                        textAnchor="middle"
                        dominantBaseline="middle"
                    >
                        {count > 0 ? `${count} left` : 'PH'}
                    </text>
                </svg>
            </div>
            <div
                aria-live="polite"
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-2xl max-w-full text-center text-xs font-semibold border tabular-nums ${
                    spinStatus?.phase === 'revealed'
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : 'bg-white text-slate-700 border-slate-200'
                }`}
            >
                {spinStatus?.phase === 'revealed' && <Award className="w-3.5 h-3.5 text-emerald-600 shrink-0" />}
                <span>{statusLabel}</span>
            </div>
        </div>
    );
}

// --- UNIFIED WATER DUCK RACETRACK ---
function DuckRaceTrack({
    members,
    memberColorMap,
    duckProgress,
    duckBob,
    finishedRanks,
    revealedOrder,
    isAnimating,
    hasDrawn,
}) {
    if (!members || members.length < 2) {
        return (
            <div className="py-12 text-center text-sm text-slate-500">
                Add at least 2 members in Draw &amp; Setup to run the Duck Race.
            </div>
        );
    }

    const memberById = Object.fromEntries(members.map((m) => [m.id, m]));
    const trackHeaderHeight = 30;
    const laneHeight = 44;
    const arenaHeight = Math.max(196, members.length * laneHeight + trackHeaderHeight + 12);

    return (
        <div className="space-y-3">
            <div
                className="relative rounded-2xl border border-sky-200 bg-sky-100 overflow-hidden select-none"
                style={{ height: `${arenaHeight}px` }}
                aria-label={`Unified duck racetrack with ${members.length} racers`}
            >
                {/* Top Track Header */}
                <div
                    className="relative z-20 flex items-center justify-between gap-2 px-2.5 sm:px-3.5 bg-sky-200/75 border-b border-sky-300/60 text-[11px] font-semibold text-sky-900"
                    style={{ height: `${trackHeaderHeight}px` }}
                >
                    <span className="shrink-0">Start Gate</span>
                    <span className="truncate"><span className="hidden sm:inline">Water Arena • </span>{members.length} Racers</span>
                    <span className="shrink-0">Finish</span>
                </div>

                {/* Racing Pool Area */}
                <div
                    className="relative w-full"
                    style={{ height: `${arenaHeight - trackHeaderHeight}px` }}
                >
                    {/* Start Gate Zone */}
                    <div
                        className="absolute left-0 top-0 bottom-0 w-12 border-r-2 border-dashed border-sky-400/80 bg-sky-200/45 pointer-events-none"
                        aria-hidden="true"
                    />

                    {/* Checkered Finish Line */}
                    <div
                        className="absolute right-0 top-0 bottom-0 w-5 finish-checkered border-l border-slate-900/20 pointer-events-none"
                        aria-hidden="true"
                    />

                    {/* Subtle Water Lane Guides */}
                    <div className="absolute inset-0 flex flex-col pointer-events-none" aria-hidden="true">
                        {members.map((m, idx) => (
                            <div
                                key={`lane-${m.id}`}
                                className={`flex-1 ${idx > 0 ? 'border-t border-dashed border-sky-300/60' : ''}`}
                            />
                        ))}
                    </div>

                    {/* All Racers Inside One Shared Arena */}
                    <div className="absolute inset-y-0 left-1.5 right-24 sm:left-2 sm:right-32 flex flex-col">
                        {members.map((m, idx) => {
                            const pct = Math.min(100, Math.max(0, duckProgress[m.id] ?? 0));
                            const bobPx = duckBob[m.id] ?? 0;
                            const rank = finishedRanks[m.id];
                            const colorIdx = memberColorMap[m.id] ?? idx;
                            return (
                                <div key={m.id} className="relative flex-1 flex items-center">
                                    <div
                                        className="w-full flex items-center will-change-transform"
                                        style={{
                                            transform: `translate3d(${pct}%, ${bobPx.toFixed(1)}px, 0)`,
                                        }}
                                    >
                                        <div
                                            className="relative inline-flex items-center gap-1 px-1.5 sm:px-2 h-7 sm:h-8 rounded-full shadow-sm border-2 border-white text-white text-[11px] sm:text-xs whitespace-nowrap font-bold tabular-nums"
                                            style={{
                                                backgroundColor: LANE_COLORS[colorIdx % LANE_COLORS.length],
                                            }}
                                            aria-label={
                                                rank
                                                    ? `Racer #${idx + 1} finished in slot #${rank}`
                                                    : `Racer #${idx + 1}`
                                            }
                                        >
                                            <span role="img" aria-hidden="true" className="text-sm leading-none">
                                                🦆
                                            </span>
                                            <span>#{idx + 1}</span>
                                            {rank && (
                                                <span className="ml-0.5 px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-900 text-[10px] font-extrabold leading-none">
                                                    <span className="sm:hidden">#{rank}</span>
                                                    <span className="hidden sm:inline">Slot {rank}</span>
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            {/* Live Finish Strip (names reveal only as ducks cross the finish line) */}
            <div
                aria-live="polite"
                className="flex flex-wrap items-center gap-1.5 min-h-[30px] px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-xs"
            >
                {revealedOrder.length === 0 ? (
                    <span className="text-slate-500">
                        {isAnimating
                            ? 'Racers are underway — names reveal as they cross the finish line'
                            : hasDrawn
                                ? 'Replay to watch the live finish reveal'
                                : `All ${members.length} racers lined up — names reveal at the finish line`}
                    </span>
                ) : (
                    revealedOrder.map((id, idx) => {
                        const member = memberById[id];
                        if (!member) return null;
                        return (
                            <span
                                key={id}
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 border border-emerald-200 font-semibold tabular-nums"
                            >
                                <span className="font-bold">#{idx + 1}</span>
                                <span>{member.name.split(' ')[0]}</span>
                            </span>
                        );
                    })
                )}
            </div>
        </div>
    );
}

// --- MAIN APP ---
export default function App() {
    const [state, setState] = useState(() => {
        const gid = getGroupIdFromUrl();
        if (gid && getCloudMeta()?.groupId !== gid) return createInitialState();
        return loadSafeState();
    });
    const [cloudMeta, setCloudMeta] = useState(getCloudMeta);
    const [cloudStatus, setCloudStatus] = useState(() => (getCloudMeta()?.groupId ? 'synced' : 'local')); // 'local' | 'syncing' | 'synced' | 'error'
    const [urlGroupId, setUrlGroupId] = useState(() => getGroupIdFromUrl());
    const [isInitialCloudLoading, setIsInitialCloudLoading] = useState(() => Boolean(getGroupIdFromUrl()));
    const [cloudLoadError, setCloudLoadError] = useState('');
    const [confirmReset, setConfirmReset] = useState(false);
    const [confirmLockOrder, setConfirmLockOrder] = useState(false);
    const [confirmSwapMemberId, setConfirmSwapMemberId] = useState(null);
    const [isConfirmingSlot, setIsConfirmingSlot] = useState(false);
    const [isSubmittingProof, setIsSubmittingProof] = useState(false);
    const [syncRetryNonce, setSyncRetryNonce] = useState(0);
    const [urlMemberId, setUrlMemberId] = useState(() => getMemberIdFromUrl());
    const [urlMemberToken, setUrlMemberToken] = useState(() => getMemberTokenFromUrl());
    const isParticipantMode = Boolean(
        urlGroupId && !(cloudMeta?.groupId === urlGroupId && cloudMeta?.organizerToken)
    );
    const [activeTab, setActiveTab] = useState(() =>
        urlMemberId || isParticipantMode ? 'member' : loadSafeState().members.length === 0 ? 'draw' : 'live'
    ); // 'live' | 'draw' | 'ledger' | 'member'
    const [roomRole, setRoomRole] = useState(() => (isParticipantMode ? 'viewer' : 'host')); // 'host' | 'viewer'
    const [selectedRound, setSelectedRound] = useState(1);
    const [newMemberName, setNewMemberName] = useState('');
    const [nowMs, setNowMs] = useState(() => Date.now());

    // Reduced motion detection
    const [reducedMotion, setReducedMotion] = useState(false);
    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return;
        const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
        setReducedMotion(mq.matches);
        const handler = (e) => setReducedMotion(e.matches);
        mq.addEventListener?.('change', handler);
        return () => mq.removeEventListener?.('change', handler);
    }, []);

    // Draw animation states
    const [drawMode, setDrawMode] = useState(() => state.draw.mode || 'wheel');
    const [wheelRotation, setWheelRotation] = useState(0);
    const [wheelSpinDurationMs, setWheelSpinDurationMs] = useState(0);
    const [wheelPoolIds, setWheelPoolIds] = useState(null);
    const [spinStatus, setSpinStatus] = useState(null);
    const [duckProgress, setDuckProgress] = useState({});
    const [duckBob, setDuckBob] = useState({});
    const [finishedRanks, setFinishedRanks] = useState({});
    const [revealedOrder, setRevealedOrder] = useState([]);
    const [isAnimating, setIsAnimating] = useState(false);

    const memberColorMap = useMemo(
        () => Object.fromEntries(state.members.map((m, idx) => [m.id, idx])),
        [state.members]
    );

    const activeWheelPool = useMemo(() => {
        if (!wheelPoolIds) return state.members;
        const map = Object.fromEntries(state.members.map((m) => [m.id, m]));
        const resolved = wheelPoolIds.map((id) => map[id]).filter(Boolean);
        return resolved.length > 0 ? resolved : state.members;
    }, [wheelPoolIds, state.members]);

    // Refs for clean timer / RAF cancellation
    const rafRef = useRef(null);
    const timersRef = useRef([]);
    const toastTimerRef = useRef(null);
    const copiedTimerRef = useRef(null);
    const receiptInputRef = useRef(null);

    const clearAnimations = useCallback(() => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        timersRef.current.forEach((id) => clearTimeout(id));
        timersRef.current = [];
    }, []);

    useEffect(() => {
        return () => {
            clearAnimations();
            if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        };
    }, [clearAnimations]);

    // 1-second ticker for countdown
    useEffect(() => {
        const id = setInterval(() => setNowMs(Date.now()), 1000);
        return () => clearInterval(id);
    }, []);

    // Persist to localStorage (organizer mode only; warn once if quota exceeded)
    const quotaWarnedRef = useRef(false);
    useEffect(() => {
        if (isParticipantMode) return;
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
            quotaWarnedRef.current = false;
        } catch {
            if (!quotaWarnedRef.current) {
                quotaWarnedRef.current = true;
                setToast({ message: 'Browser storage full — recent changes may not persist.', tone: 'warn' });
            }
        }
    }, [state, isParticipantMode]);

    // Modals
    const [showSettingsModal, setShowSettingsModal] = useState(false);
    const [hasRecoveryPin, setHasRecoveryPin] = useState(false);
    const [recoveryPinInput, setRecoveryPinInput] = useState('');
    const [savingRecoveryPin, setSavingRecoveryPin] = useState(false);
    const [showUnlockModal, setShowUnlockModal] = useState(false);
    const [unlockGroupIdInput, setUnlockGroupIdInput] = useState('');
    const [unlockPinInput, setUnlockPinInput] = useState('');
    const [unlockError, setUnlockError] = useState('');
    const [unlocking, setUnlocking] = useState(false);
    const [reviewTarget, setReviewTarget] = useState(null);
    const [waiveTarget, setWaiveTarget] = useState(null);
    const [waiveReason, setWaiveReason] = useState('');
    const [reminderTarget, setReminderTarget] = useState(null);
    const [statementMember, setStatementMember] = useState(null);

    // Member Link tab states
    const [previewMemberId, setPreviewMemberId] = useState('');
    const [maskNames, setMaskNames] = useState(false);
    const [confirmChecked, setConfirmChecked] = useState(false);
    const [payRound, setPayRound] = useState(1);
    const [payRef, setPayRef] = useState('');
    const [payProofPreview, setPayProofPreview] = useState(null);
    const [copiedKey, setCopiedKey] = useState(null);

    // Toast
    const [toast, setToast] = useState(null);
    const showToast = useCallback((message, tone = 'success') => {
        setToast({ message, tone });
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
        toastTimerRef.current = setTimeout(() => setToast(null), 3200);
    }, []);

    const copyText = useCallback(
        async (text, key) => {
            try {
                await navigator.clipboard.writeText(text);
            } catch {
                const ta = document.createElement('textarea');
                ta.value = text;
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                document.body.removeChild(ta);
            }
            setCopiedKey(key);
            if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
            copiedTimerRef.current = setTimeout(() => setCopiedKey(null), 1800);
            showToast('Copied to clipboard');
        },
        [showToast]
    );

    // Derived values
    const orderedMembers = useMemo(() => {
        const byId = Object.fromEntries(state.members.map((m) => [m.id, m]));
        const mapped = (state.draw.order || []).map((id) => byId[id]).filter(Boolean);
        const missing = state.members.filter((m) => !(state.draw.order || []).includes(m.id));
        return [...mapped, ...missing].map((m, idx) => ({ ...m, slot: idx + 1 }));
    }, [state.members, state.draw.order]);

    const totalRounds = Math.max(1, orderedMembers.length);
    const rounds = useMemo(() => Array.from({ length: totalRounds }, (_, i) => i + 1), [totalRounds]);
    const poolPerRound = Number(state.contribution || 0) * state.members.length;
    const maxFeeCap = Math.round((Number(state.contribution || 0) * Number(state.rules.capPercent || 15)) / 100);
    const confirmedCount = orderedMembers.filter((m) => m.confirmed).length;
    const countdownMs = Math.max(0, (state.liveRoom.scheduledAt || 0) - nowMs);
    const activeGroupId = urlGroupId || cloudMeta?.groupId || null;
    const joinLink =
        typeof window !== 'undefined'
            ? activeGroupId
                ? `${window.location.origin}${window.location.pathname}?g=${encodeURIComponent(activeGroupId)}`
                : window.location.href
            : '';
    const isDrawLocked = state.draw.status === 'Locked';

    const stateRef = useRef(state);
    stateRef.current = state;
    const lastSyncedUpdatedAtRef = useRef('');
    const syncedReceiptsRef = useRef(new Map());
    const syncedQrUrlRef = useRef(null);
    const skipNextAutoSyncRef = useRef(false);
    const dirtyRef = useRef(false);
    const syncInFlightRef = useRef(false);
    const pendingSyncRef = useRef(false);

    const recordSyncedMedia = useCallback((syncedState) => {
        const nextMap = new Map();
        for (const [paymentKey, entry] of Object.entries(syncedState.payments || {})) {
            if (typeof entry?.proofPreview === 'string' && entry.proofPreview.startsWith('data:')) {
                nextMap.set(paymentKey, entry.proofPreview);
            }
        }
        syncedReceiptsRef.current = nextMap;
        const qrUrl = syncedState.rules?.paymentQrUrl || null;
        syncedQrUrlRef.current = typeof qrUrl === 'string' && qrUrl.startsWith('data:') ? qrUrl : null;
    }, []);

    // Hydrate from Cloudflare D1 when opened with ?g=<groupId> (and poll in Participant or idle Organizer mode)
    const refreshFromCloud = useCallback(
        async (targetGroupId, overrideToken = '') => {
            if (!targetGroupId) return;
            try {
                const orgToken = overrideToken || (cloudMeta?.groupId === targetGroupId ? cloudMeta.organizerToken : '');
                const memberAuth =
                    !orgToken && urlMemberId && urlMemberToken
                        ? { memberId: urlMemberId, inviteToken: urlMemberToken }
                        : null;
                const remote = await fetchCloudGroup(targetGroupId, orgToken, memberAuth);
                if (typeof remote.hasRecoveryPin === 'boolean') {
                    setHasRecoveryPin(remote.hasRecoveryPin);
                }
                lastSyncedUpdatedAtRef.current = remote.updatedAt || '';
                recordSyncedMedia(remote);
                skipNextAutoSyncRef.current = true;
                dirtyRef.current = false;
                const base = createInitialState();
                setState({
                    ...base,
                    ...remote,
                    rules: { ...base.rules, ...(remote.rules || {}) },
                    draw: { ...base.draw, ...(remote.draw || {}) },
                    liveRoom: { ...base.liveRoom, ...(remote.liveRoom || {}) },
                });
                setCloudLoadError('');
                setCloudStatus('synced');
            } catch (err) {
                setCloudStatus('error');
                setCloudLoadError(
                    err?.message || 'Could not load this group from cloud. Check your connection or link.'
                );
            } finally {
                setIsInitialCloudLoading(false);
            }
        },
        [cloudMeta, urlMemberId, urlMemberToken, recordSyncedMedia]
    );

    useEffect(() => {
        if (urlMemberId) setPreviewMemberId(urlMemberId);
        const targetGroupId = urlGroupId || cloudMeta?.groupId;
        if (!targetGroupId) return;
        if (urlGroupId) {
            setCloudStatus('syncing');
            refreshFromCloud(urlGroupId);
        }
        if (isParticipantMode) {
            const pollId = setInterval(() => refreshFromCloud(targetGroupId), 10000);
            return () => clearInterval(pollId);
        }
        const orgPollId = setInterval(() => {
            if (!dirtyRef.current && !syncInFlightRef.current) {
                refreshFromCloud(targetGroupId);
            }
        }, 15000);
        return () => clearInterval(orgPollId);
    }, [urlGroupId, urlMemberId, cloudMeta?.groupId, isParticipantMode, refreshFromCloud]);

    const resolveSyncConflict = useCallback(
        async (groupId, orgToken) => {
            const remote = await fetchCloudGroup(groupId, orgToken);
            const merged = mergeRemoteIntoOrganizerState(stateRef.current, remote);
            const remoteReceiptsMap = new Map();
            for (const [paymentKey, entry] of Object.entries(remote.payments || {})) {
                if (typeof entry?.proofPreview === 'string' && entry.proofPreview.startsWith('data:')) {
                    remoteReceiptsMap.set(paymentKey, entry.proofPreview);
                }
            }
            const remoteQrUrl =
                typeof remote.rules?.paymentQrUrl === 'string' && remote.rules.paymentQrUrl.startsWith('data:')
                    ? remote.rules.paymentQrUrl
                    : null;
            const mergedPayload = buildCompactSyncPayload(merged, remoteReceiptsMap, remoteQrUrl);
            const retryRes = await syncCloudGroup(groupId, orgToken, mergedPayload, remote.updatedAt || '');
            lastSyncedUpdatedAtRef.current = retryRes.updatedAt || remote.updatedAt || '';
            recordSyncedMedia(merged);
            skipNextAutoSyncRef.current = true;
            dirtyRef.current = false;
            setState(merged);
            setCloudLoadError('');
            setCloudStatus('synced');
            showToast('Synced new member updates');
        },
        [recordSyncedMedia, showToast]
    );

    // Debounced auto-sync to Cloudflare D1 with optimistic concurrency + 409 auto-merge
    useEffect(() => {
        if (isParticipantMode || !cloudMeta?.groupId || !cloudMeta?.organizerToken) return;
        if (skipNextAutoSyncRef.current) {
            skipNextAutoSyncRef.current = false;
            return;
        }
        dirtyRef.current = true;
        const timer = setTimeout(async () => {
            if (syncInFlightRef.current) {
                pendingSyncRef.current = true;
                return;
            }
            syncInFlightRef.current = true;
            pendingSyncRef.current = false;
            setCloudStatus('syncing');
            const groupId = cloudMeta.groupId;
            const orgToken = cloudMeta.organizerToken;
            const snapshot = stateRef.current;
            const compactPayload = buildCompactSyncPayload(
                snapshot,
                syncedReceiptsRef.current,
                syncedQrUrlRef.current
            );
            try {
                const res = await syncCloudGroup(
                    groupId,
                    orgToken,
                    compactPayload,
                    lastSyncedUpdatedAtRef.current
                );
                lastSyncedUpdatedAtRef.current = res.updatedAt || lastSyncedUpdatedAtRef.current;
                recordSyncedMedia(snapshot);
                if (stateRef.current === snapshot && !pendingSyncRef.current) {
                    dirtyRef.current = false;
                }
                setCloudStatus('synced');
            } catch (err) {
                if (err?.status === 409) {
                    try {
                        await resolveSyncConflict(groupId, orgToken);
                    } catch {
                        setCloudStatus('error');
                    }
                } else {
                    setCloudStatus('error');
                }
            } finally {
                syncInFlightRef.current = false;
                if (pendingSyncRef.current || stateRef.current !== snapshot) {
                    pendingSyncRef.current = false;
                    setSyncRetryNonce((n) => n + 1);
                }
            }
        }, 650);
        return () => clearTimeout(timer);
    }, [state, cloudMeta, isParticipantMode, syncRetryNonce, recordSyncedMedia, resolveSyncConflict]);

    const uploadInFlightRef = useRef(false);
    const autoUploadCooldownUntilRef = useRef(0);

    const handleUploadToCloud = useCallback(async ({ silent = false } = {}) => {
        if (uploadInFlightRef.current || cloudMeta?.groupId) return;
        uploadInFlightRef.current = true;
        setCloudStatus('syncing');
        const snapshot = stateRef.current;
        try {
            const meta = await createCloudGroup(snapshot);
            const syncRes = await syncCloudGroup(meta.groupId, meta.organizerToken, snapshot);
            lastSyncedUpdatedAtRef.current = syncRes.updatedAt || '';
            recordSyncedMedia(snapshot);
            const unchanged = stateRef.current === snapshot;
            skipNextAutoSyncRef.current = unchanged;
            dirtyRef.current = !unchanged;
            saveCloudMeta(meta);
            setCloudMeta(meta);
            setCloudStatus('synced');
            if (typeof window !== 'undefined') {
                const nextUrl = `${window.location.pathname}?g=${encodeURIComponent(meta.groupId)}`;
                window.history.replaceState({}, '', nextUrl);
            }
            showToast(silent ? 'Group synced to cloud automatically.' : 'Uploaded to cloud! Shareable link is ready.');
        } catch (err) {
            autoUploadCooldownUntilRef.current = Date.now() + 15_000;
            setCloudStatus('error');
            if (!silent) {
                showToast(err?.message || 'Cloud sync unavailable right now. Changes stay saved locally.', 'warn');
            }
        } finally {
            uploadInFlightRef.current = false;
        }
    }, [cloudMeta?.groupId, recordSyncedMedia, showToast]);

    const handleRetrySync = useCallback(async () => {
        if (!cloudMeta?.groupId || !cloudMeta?.organizerToken) {
            await handleUploadToCloud({ silent: false });
            return;
        }
        if (syncInFlightRef.current) return;
        syncInFlightRef.current = true;
        setCloudStatus('syncing');
        try {
            const snapshot = stateRef.current;
            const compactPayload = buildCompactSyncPayload(
                snapshot,
                syncedReceiptsRef.current,
                syncedQrUrlRef.current
            );
            const res = await syncCloudGroup(
                cloudMeta.groupId,
                cloudMeta.organizerToken,
                compactPayload,
                lastSyncedUpdatedAtRef.current
            );
            lastSyncedUpdatedAtRef.current = res.updatedAt || lastSyncedUpdatedAtRef.current;
            recordSyncedMedia(snapshot);
            dirtyRef.current = false;
            setCloudLoadError('');
            setCloudStatus('synced');
            showToast('Synced to cloud');
        } catch (err) {
            if (err?.status === 409) {
                try {
                    await resolveSyncConflict(cloudMeta.groupId, cloudMeta.organizerToken);
                    return;
                } catch {
                    // Fall through to error toast
                }
            }
            setCloudStatus('error');
            showToast('Still unable to sync to cloud. Changes stay saved locally.', 'warn');
        } finally {
            syncInFlightRef.current = false;
        }
    }, [cloudMeta, handleUploadToCloud, recordSyncedMedia, resolveSyncConflict, showToast]);

    // Auto-upload to cloud once organizer adds a group name + at least 2 members (single-flight + 15s failure cooldown)
    useEffect(() => {
        if (isParticipantMode || urlGroupId || cloudMeta?.groupId) return;
        if (state.groupName.trim().length < 2 || state.members.length < 2) return;
        if (Date.now() < autoUploadCooldownUntilRef.current) return;
        const timer = setTimeout(() => {
            handleUploadToCloud({ silent: true });
        }, 1200);
        return () => clearTimeout(timer);
    }, [isParticipantMode, urlGroupId, cloudMeta?.groupId, state.groupName, state.members.length, handleUploadToCloud]);

    const [rotatingSession, setRotatingSession] = useState(false);

    const handleSaveRecoveryPin = async (e) => {
        e.preventDefault();
        const pin = recoveryPinInput.trim();
        if (!cloudMeta?.groupId || !cloudMeta?.organizerToken) return;
        if (pin.length < 6) {
            showToast('Recovery PIN or passphrase must be at least 6 characters.', 'warn');
            return;
        }
        setSavingRecoveryPin(true);
        try {
            const res = await setOrganizerRecoveryPin(cloudMeta.groupId, cloudMeta.organizerToken, pin, {
                rotateToken: hasRecoveryPin,
            });
            if (res.organizerToken) {
                const nextMeta = { groupId: cloudMeta.groupId, organizerToken: res.organizerToken };
                saveCloudMeta(nextMeta);
                setCloudMeta(nextMeta);
                if (res.updatedAt) lastSyncedUpdatedAtRef.current = res.updatedAt;
            }
            setHasRecoveryPin(true);
            setRecoveryPinInput('');
            showToast(
                res.organizerToken
                    ? 'Recovery PIN updated & other organizer devices signed out.'
                    : 'Recovery PIN saved! You can now unlock this group on any device.'
            );
        } catch (err) {
            showToast(err.message || 'Could not save recovery PIN.', 'warn');
        } finally {
            setSavingRecoveryPin(false);
        }
    };

    const handleRotateOrganizerSession = async () => {
        if (!cloudMeta?.groupId || !cloudMeta?.organizerToken) return;
        setRotatingSession(true);
        try {
            const res = await rotateOrganizerSession(cloudMeta.groupId, cloudMeta.organizerToken);
            const nextMeta = { groupId: cloudMeta.groupId, organizerToken: res.organizerToken };
            saveCloudMeta(nextMeta);
            setCloudMeta(nextMeta);
            if (res.updatedAt) lastSyncedUpdatedAtRef.current = res.updatedAt;
            showToast('Other organizer devices have been signed out.');
        } catch (err) {
            showToast(err.message || 'Could not sign out other devices.', 'warn');
        } finally {
            setRotatingSession(false);
        }
    };

    const handleUnlockOrganizer = async (e, explicitGroupId = '') => {
        e.preventDefault();
        const targetId = (explicitGroupId || activeGroupId || unlockGroupIdInput).trim();
        const pin = unlockPinInput.trim();
        if (!targetId) {
            setUnlockError('Enter the Group ID to recover.');
            return;
        }
        if (pin.length < 6) {
            setUnlockError('Enter your 6+ character recovery PIN or passphrase.');
            return;
        }
        setUnlocking(true);
        setUnlockError('');
        try {
            const res = await unlockOrganizerWithPin(targetId, pin);
            const nextMeta = { groupId: res.groupId, organizerToken: res.organizerToken };
            saveCloudMeta(nextMeta);
            setCloudMeta(nextMeta);
            if (typeof window !== 'undefined') {
                const nextUrl = `${window.location.pathname}?g=${encodeURIComponent(res.groupId)}`;
                window.history.replaceState({}, '', nextUrl);
            }
            await refreshFromCloud(res.groupId, res.organizerToken);
            setRoomRole('host');
            setActiveTab('ledger');
            setShowUnlockModal(false);
            setShowSettingsModal(false);
            setUnlockPinInput('');
            setUnlockGroupIdInput('');
            showToast('Organizer access unlocked on this device!');
        } catch (err) {
            setUnlockError(err.message || 'Incorrect recovery PIN or passphrase.');
        } finally {
            setUnlocking(false);
        }
    };

    // Keep selected rounds in valid bounds when member count changes
    useEffect(() => {
        if (selectedRound > totalRounds) setSelectedRound(totalRounds);
        if (payRound > totalRounds) setPayRound(totalRounds);
    }, [totalRounds, selectedRound, payRound]);

    const getPayment = useCallback(
        (round, memberId) =>
            state.payments[`${round}_${memberId}`] || {
                status: 'Unpaid',
                refNumber: '',
                amount: state.contribution,
                note: '',
                submittedAt: '',
                lateFee: 0,
                waived: false,
                waiveReason: '',
                proofPreview: null,
            },
        [state.payments, state.contribution]
    );

    const roundKpis = useMemo(() => {
        let collected = 0;
        let pendingCount = 0;
        let overdueCount = 0;
        let overdueAmount = 0;
        orderedMembers.forEach((m) => {
            const p = getPayment(selectedRound, m.id);
            if (p.status === 'Paid') collected += Number(p.amount || state.contribution);
            if (p.status === 'For Verification') pendingCount += 1;
            if (p.status === 'Late' || p.status === 'Delinquent') {
                overdueCount += 1;
                const fee = computeLateFee(p, state.contribution, state.rules, maxFeeCap);
                overdueAmount += Number(state.contribution) + fee;
            }
        });
        return { collected, pendingCount, overdueCount, overdueAmount };
    }, [orderedMembers, selectedRound, getPayment, state.contribution, state.rules, maxFeeCap]);

    const appendLog = (text) => ({
        id: `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        time: nowTimestamp(),
        text,
    });

    // --- DETERMINISTIC DRAW ANIMATION (WHEEL + DUCK RACE) ---
    const executeDraw = useCallback(
        (seedToUse, modeToUse, isReplay = false) => {
            if (state.members.length < 2) {
                showToast('Add at least 2 members first', 'warn');
                return;
            }
            if (!isReplay && state.draw.status === 'Locked') {
                showToast('Payout order is locked. Only replays are allowed.', 'warn');
                return;
            }
            clearAnimations();
            setIsAnimating(true);
            setRevealedOrder([]);
            setFinishedRanks({});
            setDuckProgress({});
            setDuckBob({});
            setSpinStatus(null);
            setWheelPoolIds(null);
            setWheelSpinDurationMs(0);

            const shuffled = seededShuffle(state.members, seedToUse);
            const nextOrder = shuffled.map((m) => m.id);
            const targetOrder =
                isReplay && state.draw.order.length === state.members.length ? state.draw.order : nextOrder;
            const memberMap = Object.fromEntries(state.members.map((m) => [m.id, m]));

            setState((prev) => ({
                ...prev,
                liveRoom: { ...prev.liveRoom, status: 'Live Now' },
                draw: isReplay ? prev.draw : { ...prev.draw, mode: modeToUse, seed: seedToUse },
            }));

            const finishDraw = () => {
                setIsAnimating(false);
                setWheelPoolIds(null);
                setWheelSpinDurationMs(0);
                setRevealedOrder(targetOrder);
                setState((prev) => ({
                    ...prev,
                    members: isReplay
                        ? prev.members
                        : prev.members.map((m) => ({ ...m, confirmed: false, confirmedAt: null })),
                    draw: isReplay
                        ? prev.draw
                        : {
                            seed: seedToUse,
                            mode: modeToUse,
                            drawnAt: nowTimestamp(),
                            status: 'Pending Confirmation',
                            order: targetOrder,
                        },
                    liveRoom: { ...prev.liveRoom, status: 'Draw Complete' },
                    auditLog: isReplay
                        ? prev.auditLog
                        : [
                            appendLog(
                                `Live ${modeToUse === 'wheel' ? 'Spinning Wheel' : 'Duck Race'} draw completed (Seed: ${seedToUse}).`
                            ),
                            ...prev.auditLog,
                        ],
                }));
                showToast(isReplay ? `Replay complete (Seed: ${seedToUse})` : 'Draw complete — awaiting member confirmation');
            };

            if (modeToUse === 'wheel') {
                // Sequential N-spin draw: 1 spin per participant, removing each winner from the wheel
                const runSpinStep = (stepIdx) => {
                    if (stepIdx >= targetOrder.length) {
                        finishDraw();
                        return;
                    }
                    const remainingMembers = targetOrder
                        .slice(stepIdx)
                        .map((id) => memberMap[id])
                        .filter(Boolean);
                    const pool = seededShuffle(remainingMembers, `${seedToUse}:spin:${stepIdx}`);
                    const winnerId = targetOrder[stepIdx];
                    const winnerIdx = Math.max(0, pool.findIndex((m) => m.id === winnerId));
                    const sliceAngle = 360 / pool.length;
                    const winnerCenter = winnerIdx * sliceAngle + sliceAngle / 2;
                    const targetMod = (360 - (winnerCenter % 360)) % 360;

                    setWheelPoolIds(pool.map((m) => m.id));
                    setWheelSpinDurationMs(0);
                    setWheelRotation(0);
                    setSpinStatus({
                        step: stepIdx + 1,
                        total: targetOrder.length,
                        slot: stepIdx + 1,
                        phase: 'spinning',
                        winnerName: '',
                    });

                    const resetDelay = reducedMotion ? 10 : 35;
                    const tStart = setTimeout(() => {
                        const spinMs = reducedMotion ? 20 : pool.length === 1 ? 950 : 1450;
                        const extraTurns = pool.length === 1 ? 720 : 1080;
                        setWheelSpinDurationMs(spinMs);
                        setWheelRotation(extraTurns + targetMod);

                        const tReveal = setTimeout(() => {
                            setRevealedOrder((prev) => (prev.includes(winnerId) ? prev : [...prev, winnerId]));
                            setSpinStatus({
                                step: stepIdx + 1,
                                total: targetOrder.length,
                                slot: stepIdx + 1,
                                phase: 'revealed',
                                winnerName: memberMap[winnerId]?.name || '',
                            });

                            const pauseMs = reducedMotion ? 15 : 680;
                            const tNext = setTimeout(() => {
                                runSpinStep(stepIdx + 1);
                            }, pauseMs);
                            timersRef.current.push(tNext);
                        }, spinMs + (reducedMotion ? 10 : 50));
                        timersRef.current.push(tReveal);
                    }, resetDelay);
                    timersRef.current.push(tStart);
                };

                runSpinStep(0);
            } else {
                // Unified Duck Race via requestAnimationFrame with deterministic multi-wave surges matching targetOrder
                const rankMap = {};
                targetOrder.forEach((id, idx) => {
                    rankMap[id] = idx + 1;
                });

                if (reducedMotion) {
                    const donePct = {};
                    const zeroBob = {};
                    state.members.forEach((m) => {
                        donePct[m.id] = 100;
                        zeroBob[m.id] = 0;
                    });
                    setDuckProgress(donePct);
                    setDuckBob(zeroBob);
                    setFinishedRanks(rankMap);
                    setRevealedOrder(targetOrder);
                    const t = setTimeout(finishDraw, 180);
                    timersRef.current.push(t);
                    return;
                }

                const raceRng = mulberry32(xmur3(`${seedToUse}:race`)());
                const racerParams = {};
                state.members.forEach((m) => {
                    racerParams[m.id] = {
                        freq1: 1.6 + raceRng() * 1.4,
                        phase1: raceRng() * Math.PI * 2,
                        amp1: 4.5 + raceRng() * 4.5,
                        freq2: 3.1 + raceRng() * 2.0,
                        phase2: raceRng() * Math.PI * 2,
                        amp2: 2.0 + raceRng() * 2.5,
                        bobFreq: 0.9 + raceRng() * 0.5,
                        bobPhase: raceRng() * Math.PI * 2,
                    };
                });

                const baseDuration = 3200;
                const gapPerRank = 420;
                const totalDuration = baseDuration + (state.members.length - 1) * gapPerRank;
                const startTime = performance.now();
                const revealedSet = new Set();

                const step = (now) => {
                    const elapsed = now - startTime;
                    const nextPct = {};
                    const nextBob = {};
                    const nextRanks = {};
                    let didRevealNew = false;

                    state.members.forEach((m) => {
                        const rank = rankMap[m.id] || 1;
                        const p = racerParams[m.id];
                        const targetTime = baseDuration + (rank - 1) * gapPerRank;
                        const tNorm = Math.min(1, elapsed / targetTime);

                        if (tNorm >= 1) {
                            nextPct[m.id] = 100;
                            nextBob[m.id] = 0;
                            nextRanks[m.id] = rank;
                            if (!revealedSet.has(m.id)) {
                                revealedSet.add(m.id);
                                didRevealNew = true;
                            }
                        } else {
                            const eased = 1 - Math.pow(1 - tNorm, 1.85);
                            const envelope = Math.sin(tNorm * Math.PI);
                            const surge =
                                envelope *
                                (Math.sin(tNorm * Math.PI * p.freq1 + p.phase1) * p.amp1 +
                                    Math.sin(tNorm * Math.PI * p.freq2 + p.phase2) * p.amp2);
                            nextPct[m.id] = Math.min(99.2, Math.max(0, eased * 100 + surge));
                            nextBob[m.id] = Math.sin(elapsed * 0.008 * p.bobFreq + p.bobPhase) * 3;
                        }
                    });

                    setDuckProgress(nextPct);
                    setDuckBob(nextBob);
                    setFinishedRanks(nextRanks);
                    if (didRevealNew) {
                        setRevealedOrder(
                            Array.from(revealedSet).sort((a, b) => (rankMap[a] || 999) - (rankMap[b] || 999))
                        );
                    }

                    if (elapsed < totalDuration + 160) {
                        rafRef.current = requestAnimationFrame(step);
                    } else {
                        rafRef.current = null;
                        finishDraw();
                    }
                };

                rafRef.current = requestAnimationFrame(step);
            }
        },
        [state.members, state.draw.status, state.draw.order, clearAnimations, reducedMotion, showToast]
    );

    // --- LIVE ROOM ACTIONS ---
    const handleCountdownPreset = (seconds) => {
        setState((prev) => ({
            ...prev,
            liveRoom: {
                ...prev.liveRoom,
                status: 'Scheduled',
                scheduledAt: Date.now() + seconds * 1000,
            },
        }));
        showToast(`Countdown set to ${seconds}s`);
    };

    const handleReaction = (emoji) => {
        setState((prev) => ({
            ...prev,
            liveRoom: {
                ...prev.liveRoom,
                reactions: {
                    ...prev.liveRoom.reactions,
                    [emoji]: (prev.liveRoom.reactions[emoji] || 0) + 1,
                },
            },
        }));
        if (isParticipantMode && activeGroupId) {
            submitMemberAction(activeGroupId, { action: 'react', emoji }).catch(() => {});
        }
    };

    const handleConfirmMember = async (memberId) => {
        if (isConfirmingSlot) return;
        const member = state.members.find((m) => m.id === memberId);
        if (!member || member.confirmed) return;

        if (isParticipantMode && activeGroupId) {
            if (!urlMemberToken) {
                showToast('Use your personal invite link from the organizer to confirm.', 'warn');
                return;
            }
            setIsConfirmingSlot(true);
            try {
                const res = await submitMemberAction(activeGroupId, {
                    action: 'confirm',
                    memberId: member.id,
                    inviteToken: urlMemberToken,
                });
                setState((prev) => ({
                    ...prev,
                    members: prev.members.map((m) =>
                        m.id === memberId ? { ...m, confirmed: true, confirmedAt: res.confirmedAt || nowTimestamp() } : m
                    ),
                    auditLog: [
                        appendLog(`${member.name} confirmed assigned slot & late-fee rules.`),
                        ...prev.auditLog,
                    ],
                }));
                showToast('Slot & rules confirmed!');
            } catch (err) {
                showToast(err.message || 'Could not confirm slot', 'warn');
            } finally {
                setIsConfirmingSlot(false);
            }
            return;
        }

        setState((prev) => ({
            ...prev,
            members: prev.members.map((m) =>
                m.id === memberId ? { ...m, confirmed: true, confirmedAt: nowTimestamp() } : m
            ),
            auditLog: [
                appendLog(`${member.name} confirmed assigned slot & late-fee rules.`),
                ...prev.auditLog,
            ],
        }));
        showToast(`${member.name} confirmed slot & rules`);
    };

    const handleLockOrder = () => {
        setConfirmLockOrder(false);
        setState((prev) => ({
            ...prev,
            draw: { ...prev.draw, status: 'Locked' },
            auditLog: [
                appendLog(`Payout order LOCKED & PUBLISHED (${confirmedCount}/${orderedMembers.length} confirmed).`),
                ...prev.auditLog,
            ],
        }));
        showToast('Payout order locked & published');
    };

    // --- MEMBER SETUP ACTIONS ---
    const handleAddMember = () => {
        const name = newMemberName.trim();
        if (!name) return;
        const id = `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        setState((prev) => ({
            ...prev,
            members: [
                ...prev.members,
                {
                    id,
                    name,
                    inviteToken: generateInviteToken(),
                    confirmed: false,
                    confirmedAt: null,
                    payoutReceived: false,
                    payoutDate: null,
                    payoutHeld: false,
                },
            ],
            draw: { ...prev.draw, order: [...prev.draw.order, id] },
        }));
        setNewMemberName('');
        showToast(`${name} added`);
    };

    const handleCopyMemberInvite = (member) => {
        if (!activeGroupId) {
            showToast('Upload to Cloud in Settings first to generate shareable member links.', 'warn');
            return;
        }
        let token = member.inviteToken;
        if (!token) {
            token = generateInviteToken();
            setState((prev) => ({
                ...prev,
                members: prev.members.map((m) => (m.id === member.id ? { ...m, inviteToken: token } : m)),
            }));
        }
        const personalUrl = buildMemberInviteUrl(activeGroupId, member.id, token);
        const msg = `Hi ${member.name.split(' ')[0]}! Kasama ka po sa ${displayGroupName} (Slot #${member.slot})!\n\n• Contribution: ${formatPHP(state.contribution)} (${state.schedule})\n• Target Pot: ${formatPHP(poolPerRound)}\n\nOpen your personal Paluwagan link to confirm your slot, watch the live draw, and submit GCash/Maya references (no app needed):\n${personalUrl}`;
        copyText(msg, `member-link-${member.id}`);
    };

    const handleRemoveMember = (id) => {
        clearAnimations();
        setState((prev) => {
            const nextPayments = Object.fromEntries(
                Object.entries(prev.payments || {}).filter(([key]) => !key.endsWith(`_${id}`))
            );
            const resetUnlockedDraw = prev.draw.status !== 'Locked';
            return {
                ...prev,
                members: prev.members.filter((m) => m.id !== id),
                payments: nextPayments,
                draw: {
                    ...prev.draw,
                    ...(resetUnlockedDraw ? { seed: '', drawnAt: null } : {}),
                    order: prev.draw.order.filter((x) => x !== id),
                },
                liveRoom: {
                    ...prev.liveRoom,
                    ...(resetUnlockedDraw ? { status: 'Scheduled' } : {}),
                    viewerIds: prev.liveRoom.viewerIds.filter((x) => x !== id),
                },
            };
        });
    };

    // --- LEDGER ACTIONS ---
    const handleReviewDecision = (approve) => {
        if (!reviewTarget) return;
        const { round, member } = reviewTarget;
        const key = `${round}_${member.id}`;
        setState((prev) => {
            const existing = prev.payments[key] || { amount: prev.contribution, lateFee: 0 };
            return {
                ...prev,
                payments: {
                    ...prev.payments,
                    [key]: { ...existing, status: approve ? 'Paid' : 'Unpaid' },
                },
                auditLog: [
                    appendLog(
                        approve
                            ? `Approved Round ${round} GCash proof for ${member.name} (Ref: ${existing.refNumber}).`
                            : `Rejected Round ${round} proof for ${member.name}; returned to Unpaid.`
                    ),
                    ...prev.auditLog,
                ],
            };
        });
        setReviewTarget(null);
        showToast(approve ? 'Payment approved & marked Paid' : 'Payment rejected', approve ? 'success' : 'warn');
    };

    const handleWaiveSubmit = (e) => {
        e.preventDefault();
        if (!waiveTarget) return;
        const { round, member } = waiveTarget;
        const key = `${round}_${member.id}`;
        const reason = waiveReason.trim() || 'Emergency grace approved';
        setState((prev) => {
            const existing = prev.payments[key] || { status: 'Late', amount: prev.contribution, lateFee: prev.rules.feeAmount };
            return {
                ...prev,
                payments: {
                    ...prev.payments,
                    [key]: { ...existing, lateFee: 0, waived: true, waiveReason: reason },
                },
                auditLog: [
                    appendLog(`Waived late fee for ${member.name} (Round ${round}). Reason: ${reason}.`),
                    ...prev.auditLog,
                ],
            };
        });
        setWaiveTarget(null);
        setWaiveReason('');
        showToast('Late fee waived & logged');
    };

    const handleToggleHoldPayout = (member) => {
        setState((prev) => ({
            ...prev,
            members: prev.members.map((m) =>
                m.id === member.id ? { ...m, payoutHeld: !m.payoutHeld } : m
            ),
            auditLog: [
                appendLog(
                    member.payoutHeld
                        ? `Lifted payout hold for ${member.name}.`
                        : `Placed payout HOLD on ${member.name} due to arrears.`
                ),
                ...prev.auditLog,
            ],
        }));
        showToast(member.payoutHeld ? 'Payout hold lifted' : `Payout held for ${member.name}`, 'warn');
    };

    const handleSwapToLast = (member) => {
        setConfirmSwapMemberId(null);
        const existingOrder = stateRef.current.draw.order || [];
        const fullOrder = [
            ...existingOrder.filter((id) => stateRef.current.members.some((m) => m.id === id)),
            ...stateRef.current.members.map((m) => m.id).filter((id) => !existingOrder.includes(id)),
        ];
        if (fullOrder[fullOrder.length - 1] === member.id) {
            showToast(`${member.name} is already in the final slot`);
            return;
        }
        setState((prev) => {
            const currentFull = [
                ...(prev.draw.order || []).filter((id) => prev.members.some((m) => m.id === id)),
                ...prev.members.map((m) => m.id).filter((id) => !(prev.draw.order || []).includes(id)),
            ];
            const filtered = currentFull.filter((id) => id !== member.id);
            return {
                ...prev,
                draw: { ...prev.draw, order: [...filtered, member.id] },
                auditLog: [
                    appendLog(`Swapped ${member.name} to the FINAL payout slot (#${filtered.length + 1}).`),
                    ...prev.auditLog,
                ],
            };
        });
        showToast(`${member.name} moved to last slot`, 'warn');
    };

    const handleSetPaymentStatus = (round, member, nextStatus) => {
        const key = `${round}_${member.id}`;
        setState((prev) => {
            const existing = prev.payments[key] || {
                status: 'Unpaid',
                refNumber: '',
                amount: Number(prev.contribution),
                note: '',
                submittedAt: '',
                lateFee: 0,
                waived: false,
                waiveReason: '',
                proofPreview: null,
            };
            const cap = Math.round((Number(prev.contribution || 0) * Number(prev.rules.capPercent || 15)) / 100);
            const baseFee =
                prev.rules.feeType === 'percent'
                    ? Math.round((Number(prev.contribution || 0) * Number(prev.rules.feeAmount || 0)) / 100)
                    : Number(prev.rules.feeAmount || 0);
            const nextLateFee =
                !prev.rules.lateFeeEnabled || nextStatus === 'Paid'
                    ? 0
                    : nextStatus === 'Delinquent'
                        ? cap
                        : nextStatus === 'Late'
                            ? Math.min(baseFee, cap)
                            : existing.lateFee;
            return {
                ...prev,
                payments: {
                    ...prev.payments,
                    [key]: {
                        ...existing,
                        status: nextStatus,
                        amount: Number(prev.contribution),
                        refNumber: nextStatus === 'Paid' && !existing.refNumber ? 'CASH / DIRECT' : existing.refNumber,
                        submittedAt: nextStatus === 'Paid' && !existing.submittedAt ? nowTimestamp() : existing.submittedAt,
                        lateFee: existing.waived ? 0 : nextLateFee,
                    },
                },
                auditLog: [
                    appendLog(`Organizer marked ${member.name} (Round ${round}) as ${nextStatus}.`),
                    ...prev.auditLog,
                ],
            };
        });
        showToast(`${member.name} marked ${nextStatus}`, nextStatus === 'Paid' ? 'success' : 'warn');
    };

    const handleReleasePayout = (member, round) => {
        if (member.payoutReceived || member.payoutHeld) return;
        const releaseDate = new Date().toLocaleDateString('en-PH', {
            month: 'short',
            day: '2-digit',
            year: 'numeric',
        });
        setState((prev) => ({
            ...prev,
            members: prev.members.map((m) =>
                m.id === member.id ? { ...m, payoutReceived: true, payoutDate: releaseDate } : m
            ),
            auditLog: [
                appendLog(`Round ${round} payout pot (${formatPHP(poolPerRound)}) released to ${member.name} (Slot #${member.slot}).`),
                ...prev.auditLog,
            ],
        }));
        showToast(`Payout released to ${member.name}`);
    };

    const handleMemberSubmitProof = async (e) => {
        e.preventDefault();
        if (isSubmittingProof) return;
        const member = orderedMembers.find((m) => m.id === previewMemberId) || orderedMembers[0];
        if (!member) return;
        if (!payRef.trim()) {
            showToast('Enter your GCash/Maya reference number', 'warn');
            return;
        }

        let submittedAt = nowTimestamp();
        if (isParticipantMode && activeGroupId) {
            if (!urlMemberToken) {
                showToast('Use your personal invite link from the organizer to submit payments.', 'warn');
                return;
            }
            setIsSubmittingProof(true);
            try {
                const res = await submitMemberAction(activeGroupId, {
                    action: 'submit_payment',
                    memberId: member.id,
                    inviteToken: urlMemberToken,
                    round: payRound,
                    refNumber: payRef.trim(),
                    proofPreview: payProofPreview,
                });
                submittedAt = res.submittedAt || submittedAt;
            } catch (err) {
                showToast(err.message || 'Could not submit payment reference', 'warn');
                return;
            } finally {
                setIsSubmittingProof(false);
            }
        }

        const key = `${payRound}_${member.id}`;
        setState((prev) => ({
            ...prev,
            payments: {
                ...prev.payments,
                [key]: {
                    ...prev.payments[key],
                    status: 'For Verification',
                    refNumber: payRef.trim(),
                    amount: Number(prev.contribution),
                    note: 'Submitted via Member Portal',
                    submittedAt,
                    lateFee: prev.payments[key]?.lateFee || 0,
                    waived: prev.payments[key]?.waived || false,
                    waiveReason: prev.payments[key]?.waiveReason || '',
                    proofPreview: payProofPreview,
                },
            },
            auditLog: [
                appendLog(`${member.name} submitted Round ${payRound} payment proof (Ref: ${payRef.trim()}).`),
                ...prev.auditLog,
            ],
        }));
        setPayRef('');
        setPayProofPreview(null);
        if (receiptInputRef.current) receiptInputRef.current.value = '';
        showToast('Payment reference submitted for verification!');
    };

    const handleFilePreview = async (file) => {
        if (!file) return;
        const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
        if (!allowedTypes.includes(file.type)) {
            showToast('Please upload a PNG, JPG, or WebP receipt image.', 'warn');
            return;
        }
        if (file.size > 10 * 1024 * 1024) {
            showToast('Receipt image is too large (max 10MB).', 'warn');
            return;
        }
        if (activeGroupId) {
            const auth = isParticipantMode
                ? { memberId: urlMemberId || previewMemberId, inviteToken: urlMemberToken || '' }
                : { organizerToken: cloudMeta?.organizerToken || '' };
            try {
                const { url } = await uploadReceiptToR2(activeGroupId, file, auth);
                setPayProofPreview(url);
                showToast('Receipt uploaded to Cloudflare R2');
                return;
            } catch {
                // Fall back to compressed local preview when R2 is not enabled or offline
            }
        }
        try {
            const dataUrl = await compressImageToDataUrl(file, { maxDim: 640, quality: 0.65 });
            if (dataUrl.length > 260_000) {
                showToast('Receipt image is too large after compression. Please pick a smaller screenshot.', 'warn');
                return;
            }
            setPayProofPreview(dataUrl);
        } catch {
            showToast('Could not read receipt image.', 'warn');
        }
    };

    const handlePaymentQrUpload = async (file) => {
        if (!file) return;
        const allowedTypes = ['image/png', 'image/jpeg', 'image/webp'];
        if (!allowedTypes.includes(file.type)) {
            showToast('Please upload a PNG, JPG, or WebP QR image.', 'warn');
            return;
        }
        if (file.size > 10 * 1024 * 1024) {
            showToast('QR image is too large (max 10MB).', 'warn');
            return;
        }
        try {
            const dataUrl = await compressImageToDataUrl(file, { maxDim: 512, quality: 0.72 });
            if (dataUrl.length > 260_000) {
                showToast('QR image is too large. Please pick a smaller screenshot.', 'warn');
                return;
            }
            setState((prev) => ({
                ...prev,
                rules: { ...prev.rules, paymentQrUrl: dataUrl },
            }));
            showToast('Payment QR saved');
        } catch {
            showToast('Could not read QR image.', 'warn');
        }
    };

    const handleResetData = () => {
        clearAnimations();
        const fresh = createInitialState();
        setState(fresh);
        saveCloudMeta(null);
        setCloudMeta(null);
        setHasRecoveryPin(false);
        setRecoveryPinInput('');
        setCloudStatus('local');
        setSelectedRound(1);
        setPayRound(1);
        setPreviewMemberId('');
        setWheelRotation(0);
        setWheelSpinDurationMs(0);
        setWheelPoolIds(null);
        setSpinStatus(null);
        setDuckProgress({});
        setDuckBob({});
        setFinishedRanks({});
        setRevealedOrder([]);
        setIsAnimating(false);
        setConfirmReset(false);
        setConfirmLockOrder(false);
        setConfirmSwapMemberId(null);
        setUrlGroupId('');
        setUrlMemberId('');
        setUrlMemberToken('');
        setCloudLoadError('');
        setShowSettingsModal(false);
        if (typeof window !== 'undefined') {
            window.history.replaceState({}, '', window.location.pathname);
        }
        try {
            localStorage.removeItem(STORAGE_KEY);
        } catch {
            // Ignore
        }
        showToast('All data cleared');
    };

    const displayGroupName = state.groupName.trim() || 'Untitled Paluwagan';

    const buildInviteText = () =>
        `LIVE BUNUTAN INVITE — ${displayGroupName}\n\nSabay-sabay po tayong manood ng live ${drawMode === 'wheel' ? 'Spinning Wheel' : 'Duck Race'
        } draw!\n• Pot: ${formatPHP(poolPerRound)} (${state.members.length} slots)${state.draw.seed ? `\n• Seed Hash: #${getShortHash(state.draw.seed)}` : ''}\n\nJoin Live Draw Room (no app needed):\n${joinLink}`;

    const buildTaglishReminder = (round, member) => {
        const p = getPayment(round, member.id);
        const fee = computeLateFee(p, state.contribution, state.rules, maxFeeCap);
        const total = Number(state.contribution) + fee;
        const orgSuffix = state.organizerName ? ` (${state.organizerName})` : '';
        const gcashLine = state.gcashNumber ? `\nGCash: ${state.gcashNumber}${orgSuffix}` : '';
        const mayaLine = state.mayaNumber ? `\nMaya: ${state.mayaNumber}${orgSuffix}` : '';
        const memberLink =
            activeGroupId && member.inviteToken
                ? buildMemberInviteUrl(activeGroupId, member.id, member.inviteToken)
                : joinLink;
        return `Hi ${member.name.split(' ')[0]}! Friendly reminder lang po for ${displayGroupName} — Round ${round}:\n\n• Contribution: ${formatPHP(
            state.contribution
        )}${fee > 0 ? `\n• Capped Late Fee (${state.rules.destination}): ${formatPHP(fee)}` : ''}\n• Total Due: ${formatPHP(
            total
        )}\n• Due Date: ${getRoundDate(state.startDate, state.schedule, round - 1)}${gcashLine}${mayaLine}\n\nSubmit reference here (no app needed):\n${memberLink}\n\nSalamat po! 🙏`;
    };

    const previewMember = orderedMembers.find((m) => m.id === previewMemberId) || orderedMembers[0] || null;

    const navTabs = isParticipantMode
        ? [
            { id: 'member', label: 'My Slot & Payments', short: 'My Slot', icon: Users },
            { id: 'live', label: 'Live Draw Room', short: 'Live Draw', icon: Radio },
        ]
        : [
            { id: 'live', label: 'Live Draw Room', short: 'Live', icon: Radio },
            { id: 'draw', label: 'Draw & Setup', short: 'Setup', icon: SlidersHorizontal },
            { id: 'ledger', label: 'Organizer Ledger', short: 'Ledger', icon: FileText },
            { id: 'member', label: 'Member Link', short: 'Member', icon: Users },
        ];

    return (
        <div className="min-h-dvh bg-slate-50 text-slate-900 font-sans antialiased flex flex-col">

            {/* Header */}
            <header className="sticky top-0 z-40 bg-white/95 backdrop-blur-sm border-b border-slate-200 no-print">
                <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
                    <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3 py-3">
                        <div className="flex items-center justify-between gap-2 min-w-0">
                            <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shadow-sm shrink-0">
                                    <ShieldCheck className="w-5 h-5" />
                                </div>
                                <div className="min-w-0">
                                    <h1 className="text-base font-bold tracking-tight text-slate-900 leading-tight">
                                        Paluwagan
                                    </h1>
                                    <div className="text-xs text-slate-500 leading-tight truncate max-w-[180px] sm:max-w-[160px] lg:max-w-[240px]">{displayGroupName}</div>
                                </div>
                            </div>
                            {isParticipantMode ? (
                                <div className="md:hidden flex items-center gap-1.5 shrink-0">
                                    <button
                                        type="button"
                                        onClick={() => refreshFromCloud(urlGroupId)}
                                        aria-label="Refresh"
                                        className="inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg text-slate-700 bg-slate-100 hover:bg-slate-200 cursor-pointer"
                                    >
                                        <RefreshCw className="w-4 h-4" />
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setUnlockError('');
                                            setShowUnlockModal(true);
                                        }}
                                        className="inline-flex items-center gap-1 min-h-[44px] px-3 rounded-lg text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 cursor-pointer"
                                    >
                                        <Lock className="w-3.5 h-3.5" />
                                        Organizer
                                    </button>
                                </div>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => setShowSettingsModal(true)}
                                    aria-label="Settings"
                                    className="md:hidden shrink-0 inline-flex items-center justify-center min-h-[44px] min-w-[44px] rounded-lg text-slate-600 bg-slate-100 hover:bg-slate-200 cursor-pointer"
                                >
                                    <Settings className="w-4 h-4" />
                                </button>
                            )}
                        </div>

                        {/* Navigation (Participant Mode hides organizer-only tabs) */}
                        <nav
                            aria-label="Main navigation"
                            className="flex items-center p-1 bg-slate-100 rounded-xl border border-slate-200/70 w-full md:w-auto overflow-x-auto"
                        >
                            {navTabs.map((tab, idx) => {
                                const Icon = tab.icon;
                                const active = activeTab === tab.id;
                                return (
                                    <button
                                        key={tab.id}
                                        type="button"
                                        aria-current={active ? 'page' : undefined}
                                        onClick={() => setActiveTab(tab.id)}
                                        onKeyDown={(e) => {
                                            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                                                e.preventDefault();
                                                const nextIdx =
                                                    e.key === 'ArrowRight'
                                                        ? (idx + 1) % navTabs.length
                                                        : (idx - 1 + navTabs.length) % navTabs.length;
                                                setActiveTab(navTabs[nextIdx].id);
                                                e.currentTarget.parentElement?.children[nextIdx]?.focus();
                                            }
                                        }}
                                        className={`flex-1 md:flex-initial inline-flex flex-col sm:flex-row items-center justify-center gap-0.5 sm:gap-1.5 px-1.5 sm:px-3 py-1.5 sm:py-2 min-h-[44px] sm:min-h-0 rounded-lg text-[11px] sm:text-sm font-medium whitespace-nowrap transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50 cursor-pointer ${active
                                            ? 'bg-white text-slate-900 shadow-sm ring-1 ring-slate-200/80'
                                            : 'text-slate-600 hover:text-slate-900'
                                            }`}
                                    >
                                        <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-emerald-600' : 'text-slate-500'}`} />
                                        <span className="hidden lg:inline">{tab.label}</span>
                                        <span className="lg:hidden">{tab.short}</span>
                                    </button>
                                );
                            })}
                        </nav>

                        <div className="hidden md:flex items-center gap-2 shrink-0">
                            {isParticipantMode ? (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => refreshFromCloud(urlGroupId)}
                                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 whitespace-nowrap cursor-pointer"
                                    >
                                        <RefreshCw className="w-3.5 h-3.5" />
                                        Refresh
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setUnlockError('');
                                            setShowUnlockModal(true);
                                        }}
                                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-semibold text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                                    >
                                        <Lock className="w-3.5 h-3.5 text-slate-500" />
                                        Organizer
                                    </button>
                                </>
                            ) : (
                                <button
                                    type="button"
                                    onClick={() => setShowSettingsModal(true)}
                                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium text-slate-700 bg-white border border-slate-200 hover:bg-slate-50 whitespace-nowrap cursor-pointer"
                                >
                                    <Settings className="w-4 h-4 text-slate-500" />
                                    Settings
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            </header>

            <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 sm:py-8">
                {isInitialCloudLoading && (
                    <div
                        role="status"
                        aria-live="polite"
                        className="mb-5 px-4 py-3 rounded-xl bg-white border border-slate-200 shadow-sm flex items-center gap-2.5 text-sm text-slate-700"
                    >
                        <RefreshCw className="w-4 h-4 text-emerald-600 motion-safe:animate-spin" aria-hidden="true" />
                        Loading group ledger from cloud...
                    </div>
                )}

                {!isInitialCloudLoading && cloudLoadError && (
                    <div
                        role="alert"
                        className="mb-5 px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 flex flex-wrap items-center justify-between gap-3 text-sm"
                    >
                        <div className="flex items-center gap-2">
                            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
                            <span>{cloudLoadError}</span>
                        </div>
                        {activeGroupId && (
                            <button
                                type="button"
                                onClick={() => refreshFromCloud(activeGroupId)}
                                className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-amber-900 text-white text-xs font-semibold hover:bg-amber-800 cursor-pointer shrink-0"
                            >
                                Retry
                            </button>
                        )}
                    </div>
                )}

                {!isInitialCloudLoading && !cloudLoadError && !isParticipantMode && cloudStatus === 'error' && (
                    <div
                        role="alert"
                        className="mb-5 px-4 py-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 flex flex-wrap items-center justify-between gap-3 text-sm"
                    >
                        <div className="flex items-center gap-2">
                            <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" aria-hidden="true" />
                            <span>Changes are saved locally, but cloud sync failed.</span>
                        </div>
                        <button
                            type="button"
                            onClick={handleRetrySync}
                            className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-amber-900 text-white text-xs font-semibold hover:bg-amber-800 cursor-pointer shrink-0"
                        >
                            Retry Sync
                        </button>
                    </div>
                )}

                {/* ================= TAB 1: LIVE DRAW ROOM ================= */}
                {activeTab === 'live' && (
                    <div className="space-y-6">
                        {/* Top Presence & Role Bar */}
                        <div className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 shadow-sm flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                            <div className="flex flex-wrap items-center gap-3">
                                <span
                                    className={`inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${state.liveRoom.status === 'Live Now'
                                        ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                        : state.liveRoom.status === 'Draw Complete'
                                            ? 'bg-slate-900 text-white border-slate-900'
                                            : 'bg-amber-50 text-amber-800 border-amber-300'
                                        }`}
                                >
                                    {state.liveRoom.status === 'Live Now' && (
                                        <Radio className="w-3.5 h-3.5 text-emerald-600" aria-hidden="true" />
                                    )}
                                    {state.liveRoom.status}
                                </span>

                                <div className="flex items-center gap-2">
                                    <div className="flex -space-x-2">
                                        {state.members.slice(0, 6).map((m, idx) => {
                                            const watching = state.liveRoom.viewerIds.includes(m.id);
                                            return (
                                                <div
                                                    key={m.id}
                                                    title={`${m.name} (${watching ? 'Watching' : 'Offline'})`}
                                                    className={`w-7 h-7 rounded-full flex items-center justify-center text-[10px] font-bold border-2 border-white ${watching ? 'text-white' : 'bg-slate-200 text-slate-500 opacity-60'
                                                        }`}
                                                    style={watching ? { backgroundColor: LANE_COLORS[idx % LANE_COLORS.length] } : undefined}
                                                >
                                                    {getInitials(m.name)}
                                                </div>
                                            );
                                        })}
                                    </div>
                                    <span className="text-xs font-semibold text-slate-700 tabular-nums">
                                        {state.liveRoom.viewerIds.length} / {state.members.length} watching
                                    </span>
                                </div>
                            </div>

                            {!isParticipantMode && (
                                <div className="inline-flex w-full sm:w-auto p-1 bg-slate-100 rounded-xl border border-slate-200 self-start lg:self-auto">
                                    {[
                                        { id: 'host', label: 'Host Controls' },
                                        { id: 'viewer', label: 'Member Viewer' },
                                    ].map((r) => (
                                        <button
                                            key={r.id}
                                            type="button"
                                            aria-pressed={roomRole === r.id}
                                            onClick={() => setRoomRole(r.id)}
                                            className={`flex-1 sm:flex-initial min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${roomRole === r.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                                                }`}
                                        >
                                            {r.label}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                            {/* Main Stage */}
                            <div className="lg:col-span-8 space-y-5">
                                {/* Countdown & Host Launch Banner */}
                                <div className="bg-slate-900 text-white rounded-2xl p-5 sm:p-6 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                                    <div>
                                        <div className="text-xs text-slate-300 font-medium">
                                            {roomRole === 'viewer' && state.liveRoom.status === 'Scheduled'
                                                ? 'Waiting for host to start the draw...'
                                                : 'Scheduled Draw Countdown'}
                                        </div>
                                        <div className="font-mono text-3xl sm:text-4xl font-bold tracking-tight text-emerald-400 tabular-nums mt-1">
                                            {state.liveRoom.status === 'Live Now'
                                                ? 'LIVE NOW'
                                                : state.liveRoom.status === 'Draw Complete'
                                                    ? '00:00:00'
                                                    : formatCountdownHMS(countdownMs)}
                                        </div>
                                        <div className="text-xs text-slate-400 mt-1.5 font-mono">
                                            {state.draw.seed ? (
                                                <>Seed: <span className="text-slate-200">{state.draw.seed}</span> • Hash #{getShortHash(state.draw.seed)}</>
                                            ) : (
                                                'No draw seed yet — start a live draw to generate one'
                                            )}
                                        </div>
                                    </div>

                                    {roomRole === 'host' && (
                                        <div className="flex flex-col gap-2">
                                            <button
                                                type="button"
                                                onClick={() => executeDraw(generateSeedCode(), drawMode, false)}
                                                disabled={isAnimating || isDrawLocked}
                                                className="inline-flex items-center justify-center gap-2 px-5 py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-500 text-slate-950 text-sm font-bold hover:bg-emerald-400 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                            >
                                                {isDrawLocked ? <Lock className="w-4 h-4" /> : <Radio className="w-4 h-4" />}
                                                {isDrawLocked ? 'Order Locked' : isAnimating ? 'Drawing...' : 'Start Live Draw'}
                                            </button>
                                            {!isDrawLocked && (
                                                <div className="grid grid-cols-3 sm:flex sm:items-center gap-2 sm:gap-1.5 sm:justify-end">
                                                    {[
                                                        { label: '10s', sec: 10 },
                                                        { label: '30s', sec: 30 },
                                                        { label: 'Start Now', sec: 0 },
                                                    ].map((p) => (
                                                        <button
                                                            key={p.label}
                                                            type="button"
                                                            disabled={isAnimating}
                                                            onClick={() =>
                                                                p.sec === 0
                                                                    ? executeDraw(generateSeedCode(), drawMode, false)
                                                                    : handleCountdownPreset(p.sec)
                                                            }
                                                            className="px-2.5 py-1.5 sm:py-1 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800 text-slate-300 text-xs sm:text-[11px] font-medium hover:bg-slate-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                                        >
                                                            {p.label}
                                                        </button>
                                                    ))}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>

                                {/* Synced Animation Stage */}
                                <div className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-6 shadow-sm space-y-5">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div>
                                            <h2 className="text-base font-bold text-slate-900">
                                                {drawMode === 'wheel' ? 'Spinning Wheel' : 'Duck Race'} Stage
                                            </h2>
                                            <p className="text-xs text-slate-500">
                                                Deterministic Mulberry32 seed guarantees identical order on every device.
                                            </p>
                                        </div>
                                        {roomRole === 'host' && (
                                            <div className="inline-flex w-full sm:w-auto p-1 bg-slate-100 rounded-xl border border-slate-200">
                                                {[
                                                    { id: 'wheel', label: 'Spinning Wheel' },
                                                    { id: 'duck', label: 'Duck Race' },
                                                ].map((m) => (
                                                    <button
                                                        key={m.id}
                                                        type="button"
                                                        aria-pressed={drawMode === m.id}
                                                        onClick={() => setDrawMode(m.id)}
                                                        className={`flex-1 sm:flex-initial min-h-[44px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${drawMode === m.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                                                            }`}
                                                    >
                                                        {m.label}
                                                    </button>
                                                ))}
                                            </div>
                                        )}
                                    </div>

                                    <div className="bg-slate-50 rounded-2xl border border-slate-100 p-3 sm:p-6">
                                        {drawMode === 'wheel' ? (
                                            <SpinningWheel
                                                pool={activeWheelPool}
                                                totalMembers={state.members.length}
                                                memberColorMap={memberColorMap}
                                                rotation={wheelRotation}
                                                spinDurationMs={wheelSpinDurationMs}
                                                spinStatus={spinStatus}
                                                hasDrawn={Boolean(state.draw.seed)}
                                                isAnimating={isAnimating}
                                            />
                                        ) : (
                                            <DuckRaceTrack
                                                members={state.members}
                                                memberColorMap={memberColorMap}
                                                duckProgress={duckProgress}
                                                duckBob={duckBob}
                                                finishedRanks={finishedRanks}
                                                revealedOrder={revealedOrder}
                                                isAnimating={isAnimating}
                                                hasDrawn={Boolean(state.draw.seed)}
                                            />
                                        )}
                                    </div>

                                    {/* Live Reaction Bar */}
                                    <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-100">
                                        <div className="flex flex-wrap items-center gap-2">
                                            {['🔥', '👏', '🍀', '😂'].map((emoji) => (
                                                <button
                                                    key={emoji}
                                                    type="button"
                                                    aria-label={`React with ${emoji}`}
                                                    onClick={() => handleReaction(emoji)}
                                                    className="inline-flex items-center gap-1.5 px-3 py-1.5 min-h-[44px] sm:min-h-0 rounded-full bg-slate-50 border border-slate-200 hover:bg-slate-100 text-xs font-semibold transition-transform active:scale-95 cursor-pointer"
                                                >
                                                    <span>{emoji}</span>
                                                    <span className="tabular-nums text-slate-700">
                                                        {state.liveRoom.reactions[emoji] || 0}
                                                    </span>
                                                </button>
                                            ))}
                                        </div>
                                        {roomRole === 'host' && state.draw.status !== 'Locked' && (
                                            confirmLockOrder ? (
                                                <div className="flex flex-wrap items-center gap-1.5 w-full sm:w-auto">
                                                    <button
                                                        type="button"
                                                        onClick={handleLockOrder}
                                                        className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                                                    >
                                                        <Lock className="w-3.5 h-3.5" />
                                                        Confirm Lock ({confirmedCount}/{orderedMembers.length})
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => setConfirmLockOrder(false)}
                                                        className="px-3 py-2 min-h-[44px] sm:min-h-0 rounded-xl border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                                                    >
                                                        Cancel
                                                    </button>
                                                </div>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={() => setConfirmLockOrder(true)}
                                                    className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
                                                >
                                                    <Lock className="w-3.5 h-3.5" />
                                                    Lock & Publish Order
                                                </button>
                                            )
                                        )}
                                    </div>
                                </div>

                                {/* Post-Draw Confirmation Progress & Replay Bar */}
                                <div className="bg-white rounded-2xl border border-slate-200 p-4 sm:p-5 shadow-sm space-y-3">
                                    <div className="flex flex-wrap items-center justify-between gap-3">
                                        <div className="flex items-center gap-2.5">
                                            <span className="text-xs font-bold text-emerald-700 tabular-nums">
                                                {confirmedCount} / {orderedMembers.length} confirmed
                                            </span>
                                            <span className="text-xs text-slate-500">
                                                ({state.draw.status})
                                            </span>
                                        </div>
                                        <div className="flex flex-wrap items-center gap-2 min-w-0 w-full sm:w-auto">
                                            <button
                                                type="button"
                                                onClick={() => executeDraw(state.draw.seed, drawMode, true)}
                                                disabled={isAnimating || !state.draw.seed}
                                                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-100 text-slate-800 text-xs font-semibold hover:bg-slate-200 disabled:opacity-60 disabled:cursor-not-allowed cursor-pointer"
                                            >
                                                <Play className="w-3.5 h-3.5 text-emerald-600" />
                                                Replay Draw
                                            </button>
                                            {roomRole === 'viewer' && previewMember && (
                                                <>
                                                    <select
                                                        aria-label="Viewing as member"
                                                        value={previewMember.id}
                                                        onChange={(e) => setPreviewMemberId(e.target.value)}
                                                        className="w-full sm:w-auto max-w-full min-w-0 min-h-[44px] sm:min-h-0 px-2.5 py-2 rounded-xl border border-slate-300 bg-slate-50 text-base sm:text-xs font-medium text-slate-800 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                                    >
                                                        {(state.draw.seed && !isAnimating ? orderedMembers : state.members).map((m) => (
                                                            <option key={m.id} value={m.id}>
                                                                {state.draw.seed && !isAnimating
                                                                    ? `As: ${m.name} (#${m.slot})`
                                                                    : `As: ${m.name}`}
                                                            </option>
                                                        ))}
                                                    </select>
                                                    {previewMember.confirmed ? (
                                                        <span className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold">
                                                            <CheckCircle2 className="w-3.5 h-3.5" />
                                                            Confirmed
                                                        </span>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => handleConfirmMember(previewMember.id)}
                                                            disabled={isConfirmingSlot}
                                                            className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                                        >
                                                            <CheckCircle2 className="w-3.5 h-3.5" />
                                                            I Confirm My Slot & Rules
                                                        </button>
                                                    )}
                                                </>
                                            )}
                                        </div>
                                    </div>
                                    <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                                        <div
                                            className="h-full w-full bg-emerald-500 origin-left transition-transform duration-300"
                                            style={{
                                                transform: `scaleX(${orderedMembers.length ? confirmedCount / orderedMembers.length : 0})`,
                                            }}
                                        />
                                    </div>
                                </div>
                            </div>

                            {/* Right Column: Shareable Join Link & Result Order */}
                            <div className="lg:col-span-4 min-w-0 space-y-5">
                                <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-3">
                                    <h3 className="text-sm font-bold text-slate-900">Shareable Join Link</h3>
                                    <div className="rounded-xl border border-slate-200 overflow-hidden bg-slate-50">
                                        <div className="bg-emerald-600 text-white px-4 py-3">
                                            <div className="text-xs text-emerald-100 font-medium">
                                                Paluwagan • Live Room
                                            </div>
                                            <div className="text-sm font-bold mt-0.5 truncate">{displayGroupName}</div>
                                        </div>
                                        <div className="p-3 text-xs space-y-1.5">
                                            <div className="flex justify-between text-slate-600">
                                                <span>Pot Size</span>
                                                <span className="font-semibold text-slate-900 tabular-nums">{formatPHP(poolPerRound)}</span>
                                            </div>
                                            <div className="flex justify-between text-slate-600">
                                                <span>Schedule</span>
                                                <span className="font-semibold text-slate-900">{state.schedule}</span>
                                            </div>
                                            <div className="text-[11px] font-mono text-emerald-700 truncate pt-1.5 border-t border-slate-200">
                                                {joinLink}
                                            </div>
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => copyText(buildInviteText(), 'invite')}
                                        className="w-full inline-flex items-center justify-center gap-1.5 px-3.5 py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                                    >
                                        {copiedKey === 'invite' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                                        {copiedKey === 'invite' ? 'Invite Copied!' : 'Copy Invite for Messenger'}
                                    </button>
                                </div>

                                <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-3">
                                    <h3 className="text-sm font-bold text-slate-900">Payout Order</h3>
                                    {state.members.length === 0 ? (
                                        <div className="py-4 text-center space-y-2">
                                            <p className="text-xs text-slate-500">No members added yet.</p>
                                            <button
                                                type="button"
                                                onClick={() => setActiveTab('draw')}
                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
                                            >
                                                Go to Draw &amp; Setup
                                            </button>
                                        </div>
                                    ) : !state.draw.seed && !isAnimating ? (
                                        <div className="space-y-2">
                                            {state.members.map((m, idx) => (
                                                <div
                                                    key={`pending-${m.id}`}
                                                    className="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 border border-slate-100 text-xs"
                                                >
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <span className="w-5 h-5 rounded-full bg-slate-200 text-slate-600 font-bold flex items-center justify-center tabular-nums shrink-0">
                                                            {idx + 1}
                                                        </span>
                                                        <span className="text-slate-500 italic truncate">Pending draw</span>
                                                    </div>
                                                    <span className="text-slate-500 tabular-nums shrink-0">
                                                        {getRoundDate(state.startDate, state.schedule, idx)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    ) : isAnimating ? (
                                        <div className="space-y-2">
                                            {state.members.map((m, idx) => {
                                                const revealedId = revealedOrder[idx];
                                                const revealedMember = revealedId
                                                    ? state.members.find((item) => item.id === revealedId)
                                                    : null;
                                                return (
                                                    <div
                                                        key={`slot-${idx + 1}-${revealedId || 'hidden'}`}
                                                        className={`flex items-center justify-between px-3 py-2 rounded-xl border text-xs ${
                                                            revealedMember
                                                                ? 'bg-emerald-50/70 border-emerald-200'
                                                                : 'bg-slate-50 border-slate-100'
                                                        }`}
                                                    >
                                                        <div className="flex items-center gap-2 min-w-0">
                                                            <span
                                                                className={`w-5 h-5 rounded-full font-bold flex items-center justify-center tabular-nums shrink-0 ${
                                                                    revealedMember
                                                                        ? 'bg-emerald-600 text-white'
                                                                        : 'bg-slate-200 text-slate-600'
                                                                }`}
                                                            >
                                                                {idx + 1}
                                                            </span>
                                                            {revealedMember ? (
                                                                <span className="font-semibold text-slate-900 truncate">
                                                                    {revealedMember.name}
                                                                </span>
                                                            ) : (
                                                                <span className="text-slate-500 italic truncate">
                                                                    Hidden until drawn
                                                                </span>
                                                            )}
                                                        </div>
                                                        <span className="text-slate-500 tabular-nums shrink-0">
                                                            {getRoundDate(state.startDate, state.schedule, idx)}
                                                        </span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    ) : (
                                        <div className="space-y-2">
                                            {orderedMembers.map((m, idx) => (
                                                <div
                                                    key={m.id}
                                                    className="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 border border-slate-100 text-xs"
                                                >
                                                    <div className="flex items-center gap-2 min-w-0">
                                                        <span className="w-5 h-5 rounded-full bg-emerald-100 text-emerald-800 font-bold flex items-center justify-center tabular-nums shrink-0">
                                                            {m.slot}
                                                        </span>
                                                        <span className="font-semibold text-slate-900 truncate">{m.name}</span>
                                                    </div>
                                                    <span className="text-slate-500 tabular-nums shrink-0">
                                                        {getRoundDate(state.startDate, state.schedule, idx)}
                                                    </span>
                                                </div>
                                            ))}
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* ================= TAB 2: DRAW & SETUP (BUNUTAN) ================= */}
                {activeTab === 'draw' && (
                    <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                        {/* Left: Group Config & Late-Fee Rules */}
                        <div className="lg:col-span-5 space-y-5">
                            <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
                                <div className="flex items-center justify-between">
                                    <h2 className="text-base font-bold text-slate-900">Group Setup</h2>
                                    <span className="text-xs font-semibold text-emerald-700 bg-emerald-50 px-2.5 py-0.5 rounded-full border border-emerald-200 tabular-nums">
                                        Pot: {formatPHP(poolPerRound)}
                                    </span>
                                </div>

                                <label className="block">
                                    <span className="text-xs font-medium text-slate-600">Group Name</span>
                                    <input
                                        type="text"
                                        placeholder="e.g., Family / Barkada Cycle #1"
                                        value={state.groupName}
                                        onChange={(e) => setState({ ...state, groupName: e.target.value })}
                                        className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                    />
                                </label>

                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                    <label className="block min-w-0">
                                        <span className="text-xs font-medium text-slate-600">Contribution (₱)</span>
                                        <input
                                            type="number"
                                            min="0"
                                            placeholder="1000"
                                            value={state.contribution || ''}
                                            onChange={(e) => setState({ ...state, contribution: Number(e.target.value) || 0 })}
                                            className="mt-1 w-full min-w-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                        />
                                    </label>
                                    <label className="block min-w-0">
                                        <span className="text-xs font-medium text-slate-600">Start Date</span>
                                        <input
                                            type="date"
                                            value={state.startDate}
                                            onChange={(e) => setState({ ...state, startDate: e.target.value })}
                                            className="mt-1 w-full min-w-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                        />
                                    </label>
                                    <label className="block sm:col-span-2 min-w-0">
                                        <span className="text-xs font-medium text-slate-600">Schedule</span>
                                        <select
                                            value={state.schedule}
                                            onChange={(e) => setState({ ...state, schedule: e.target.value })}
                                            className="mt-1 w-full min-w-0 min-h-[44px] sm:min-h-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                        >
                                            <option value="Daily">Daily</option>
                                            <option value="Weekly">Weekly</option>
                                            <option value="15th/30th Semi-Monthly">15th/30th Semi-Monthly</option>
                                            <option value="Monthly">Monthly</option>
                                        </select>
                                    </label>
                                </div>

                                {/* Members */}
                                <div className="pt-3 border-t border-slate-100 space-y-2.5">
                                    <div className="flex items-center justify-between">
                                        <span className="text-xs font-semibold text-slate-700">Members ({state.members.length})</span>
                                        {state.draw.status === 'Locked' && (
                                            <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700">
                                                <Lock className="w-3 h-3" /> Locked
                                            </span>
                                        )}
                                    </div>
                                    {state.draw.status !== 'Locked' && (
                                        <div className="flex gap-2">
                                            <input
                                                type="text"
                                                aria-label="Member name"
                                                placeholder="Add member name..."
                                                value={newMemberName}
                                                onChange={(e) => setNewMemberName(e.target.value)}
                                                onKeyDown={(e) => e.key === 'Enter' && handleAddMember()}
                                                className="flex-1 min-w-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            />
                                            <button
                                                type="button"
                                                onClick={handleAddMember}
                                                disabled={!newMemberName.trim()}
                                                className="shrink-0 inline-flex items-center justify-center gap-1 px-3.5 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                            >
                                                <Plus className="w-4 h-4" /> Add
                                            </button>
                                        </div>
                                    )}
                                    <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                                        {state.members.length === 0 ? (
                                            <div className="px-3 py-4 rounded-xl bg-slate-50 border border-dashed border-slate-200 text-center text-xs text-slate-500">
                                                No members yet. Add at least 2 members to start a draw.
                                            </div>
                                        ) : (
                                            state.members.map((m) => (
                                                <div
                                                    key={m.id}
                                                    className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-100 text-sm"
                                                >
                                                    <span className="font-medium text-slate-800">{m.name}</span>
                                                    {state.draw.status !== 'Locked' && (
                                                        <button
                                                            type="button"
                                                            onClick={() => handleRemoveMember(m.id)}
                                                            aria-label={`Remove ${m.name}`}
                                                            className="p-2.5 sm:p-1.5 min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 inline-flex items-center justify-center rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                                                        >
                                                            <Trash2 className="w-4 h-4 sm:w-3.5 sm:h-3.5" />
                                                        </button>
                                                    )}
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>
                            </div>

                            {/* Optional Capped Late-Fee Rules */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
                                <div className="flex items-center justify-between">
                                    <div>
                                        <h2 className="text-sm font-bold text-slate-900">Optional Capped Late-Fee Rules</h2>
                                        <p className="text-xs text-slate-500">Goes to group buffer or delayed recipient — never the app.</p>
                                    </div>
                                    <button
                                        type="button"
                                        aria-pressed={state.rules.lateFeeEnabled}
                                        onClick={() =>
                                            setState({
                                                ...state,
                                                rules: { ...state.rules, lateFeeEnabled: !state.rules.lateFeeEnabled },
                                            })
                                        }
                                        className={`shrink-0 px-3.5 py-1.5 sm:py-1 min-h-[44px] sm:min-h-0 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${state.rules.lateFeeEnabled
                                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                            : 'bg-slate-100 text-slate-600 border-slate-200 hover:bg-slate-200'
                                            }`}
                                    >
                                        {state.rules.lateFeeEnabled ? 'Enabled' : 'Disabled'}
                                    </button>
                                </div>

                                {state.rules.lateFeeEnabled && (
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                                        <label className="block min-w-0">
                                            <span className="font-medium text-slate-600">Fee Type</span>
                                            <select
                                                value={state.rules.feeType}
                                                onChange={(e) => setState({ ...state, rules: { ...state.rules, feeType: e.target.value } })}
                                                className="mt-1 w-full min-w-0 min-h-[44px] sm:min-h-0 px-2.5 py-2 rounded-lg border border-slate-300 bg-white text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            >
                                                <option value="fixed">Fixed ₱</option>
                                                <option value="percent">Percent (%)</option>
                                            </select>
                                        </label>
                                        <label className="block">
                                            <span className="font-medium text-slate-600">Amount</span>
                                            <input
                                                type="number"
                                                min="0"
                                                placeholder={state.rules.feeType === 'percent' ? 'e.g., 5' : 'e.g., 50'}
                                                value={state.rules.feeAmount === 0 ? '' : state.rules.feeAmount}
                                                onChange={(e) =>
                                                    setState({
                                                        ...state,
                                                        rules: { ...state.rules, feeAmount: e.target.value === '' ? '' : Number(e.target.value) },
                                                    })
                                                }
                                                className="mt-1 w-full px-2.5 py-2 rounded-lg border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="font-medium text-slate-600">Grace Period (Days)</span>
                                            <input
                                                type="number"
                                                min="0"
                                                max="14"
                                                placeholder="e.g., 3"
                                                value={state.rules.graceDays}
                                                onChange={(e) =>
                                                    setState({
                                                        ...state,
                                                        rules: { ...state.rules, graceDays: e.target.value === '' ? '' : Number(e.target.value) },
                                                    })
                                                }
                                                className="mt-1 w-full px-2.5 py-2 rounded-lg border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            />
                                        </label>
                                        <label className="block">
                                            <span className="font-medium text-slate-600">Max Cap (%)</span>
                                            <input
                                                type="number"
                                                min="5"
                                                max="25"
                                                placeholder="e.g., 15"
                                                value={state.rules.capPercent}
                                                onChange={(e) =>
                                                    setState({
                                                        ...state,
                                                        rules: { ...state.rules, capPercent: e.target.value === '' ? '' : Number(e.target.value) },
                                                    })
                                                }
                                                className="mt-1 w-full px-2.5 py-2 rounded-lg border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            />
                                        </label>
                                        <label className="block sm:col-span-2 min-w-0">
                                            <span className="font-medium text-slate-600">Destination</span>
                                            <select
                                                value={state.rules.destination}
                                                onChange={(e) => setState({ ...state, rules: { ...state.rules, destination: e.target.value } })}
                                                className="mt-1 w-full min-w-0 min-h-[44px] sm:min-h-0 px-2.5 py-2 rounded-lg border border-slate-300 bg-white text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            >
                                                <option value="Group Buffer Fund">Group Buffer Fund</option>
                                                <option value="Delayed Payout Recipient">Delayed Payout Recipient</option>
                                            </select>
                                            <span className="mt-1 block text-[11px] text-slate-500">
                                                Capped at <strong className="tabular-nums">{formatPHP(maxFeeCap)}</strong> per missed round.
                                            </span>
                                        </label>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Right: Confirmation Checklist & Audit Log */}
                        <div className="lg:col-span-7 space-y-5">
                            <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-4">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <h2 className="text-base font-bold text-slate-900">Unanimous Member Confirmation</h2>
                                        <p className="text-xs text-slate-500">
                                            Seed: <span className="font-mono font-semibold text-slate-700">{state.draw.seed || 'Not drawn yet'}</span>
                                        </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setActiveTab('live')}
                                            className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer whitespace-nowrap"
                                        >
                                            <Radio className="w-3.5 h-3.5" />
                                            Open Live Draw Room
                                        </button>
                                        {state.draw.seed && (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setActiveTab('live');
                                                    executeDraw(state.draw.seed, drawMode, true);
                                                }}
                                                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-100 text-slate-800 text-xs font-semibold hover:bg-slate-200 cursor-pointer whitespace-nowrap"
                                            >
                                                <Play className="w-3.5 h-3.5 text-emerald-600" />
                                                Replay
                                            </button>
                                        )}
                                    </div>
                                </div>

                                <div className="divide-y divide-slate-100 border border-slate-100 rounded-xl overflow-hidden">
                                    {orderedMembers.length === 0 ? (
                                        <div className="px-4 py-6 text-center text-xs text-slate-500 bg-slate-50/50">
                                            Add members on the left to track slot confirmations.
                                        </div>
                                    ) : (
                                        orderedMembers.map((m) => (
                                            <div key={m.id} className="flex flex-wrap items-center justify-between gap-2 px-3 sm:px-4 py-3 bg-white text-sm">
                                                <div className="min-w-0">
                                                    <span className="font-bold text-emerald-700 mr-2 tabular-nums">#{m.slot}</span>
                                                    <span className="font-semibold text-slate-900 break-words">{m.name}</span>
                                                    {m.confirmedAt && (
                                                        <div className="text-[11px] text-slate-500 tabular-nums">Confirmed {m.confirmedAt}</div>
                                                    )}
                                                </div>
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => handleCopyMemberInvite(m)}
                                                        className="inline-flex items-center justify-center gap-1 px-2.5 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 cursor-pointer whitespace-nowrap"
                                                    >
                                                        {copiedKey === `member-link-${m.id}` ? (
                                                            <Check className="w-3.5 h-3.5 text-emerald-600" />
                                                        ) : (
                                                            <Copy className="w-3.5 h-3.5" />
                                                        )}
                                                        {copiedKey === `member-link-${m.id}` ? 'Link Copied' : 'Copy Invite Link'}
                                                    </button>
                                                    {m.confirmed ? (
                                                        <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                                                            <CheckCircle2 className="w-4 h-4" /> Confirmed
                                                        </span>
                                                    ) : (
                                                        <button
                                                            type="button"
                                                            onClick={() => handleConfirmMember(m.id)}
                                                            className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-amber-50 text-amber-800 border border-amber-200 text-xs font-semibold hover:bg-amber-100 cursor-pointer whitespace-nowrap"
                                                        >
                                                            Mark Confirmed
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>

                            {/* Immutable Audit Log */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm space-y-3">
                                <h2 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
                                    <ShieldCheck className="w-4 h-4 text-emerald-600" />
                                    Immutable Audit Log
                                </h2>
                                <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
                                    {state.auditLog.length === 0 ? (
                                        <div className="px-3.5 py-4 rounded-xl bg-slate-50 border border-slate-100 text-xs text-slate-500 text-center">
                                            No activity logged yet.
                                        </div>
                                    ) : (
                                        state.auditLog.map((entry) => (
                                            <div
                                                key={entry.id}
                                                className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-1 sm:gap-3 px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-100 text-xs"
                                            >
                                                <span className="text-slate-700 min-w-0 break-words">{entry.text}</span>
                                                <span className="text-[11px] text-slate-500 tabular-nums shrink-0">{entry.time}</span>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {/* ================= TAB 3: ORGANIZER LEDGER ================= */}
                {activeTab === 'ledger' && (
                    <div className="space-y-6">
                        {/* 4 KPI Cards */}
                        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
                            <div className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-5 min-w-0 shadow-sm">
                                <div className="text-xs font-medium text-slate-500">Total Pot</div>
                                <div className="mt-1.5 text-lg sm:text-2xl font-bold text-slate-900 tabular-nums break-words">{formatPHP(poolPerRound)}</div>
                                <div className="mt-1 text-xs text-slate-500">Round {selectedRound} target</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-5 min-w-0 shadow-sm">
                                <div className="text-xs font-medium text-emerald-700">Collected</div>
                                <div className="mt-1.5 text-lg sm:text-2xl font-bold text-emerald-700 tabular-nums break-words">
                                    {formatPHP(roundKpis.collected)}
                                </div>
                                <div className="mt-1 text-xs text-slate-500">Verified payments</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-5 min-w-0 shadow-sm">
                                <div className="text-xs font-medium text-amber-700">Pending Verification</div>
                                <div className="mt-1.5 text-lg sm:text-2xl font-bold text-amber-700 tabular-nums break-words">{roundKpis.pendingCount}</div>
                                <div className="mt-1 text-xs text-slate-500">Awaiting review</div>
                            </div>
                            <div className="bg-white rounded-2xl border border-slate-200 p-3.5 sm:p-5 min-w-0 shadow-sm">
                                <div className="text-xs font-medium text-rose-700">Overdue / Late</div>
                                <div className="mt-1.5 text-lg sm:text-2xl font-bold text-rose-700 tabular-nums break-words">
                                    {formatPHP(roundKpis.overdueAmount)}
                                </div>
                                <div className="mt-1 text-xs text-slate-500">{roundKpis.overdueCount} member(s)</div>
                            </div>
                        </div>

                        {/* Round Switcher & Table */}
                        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
                            <div className="p-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                                <div className="flex flex-nowrap sm:flex-wrap overflow-x-auto max-w-full gap-1 p-1 bg-slate-100 rounded-xl border border-slate-200">
                                    {rounds.map((r) => (
                                        <button
                                            key={r}
                                            type="button"
                                            aria-pressed={selectedRound === r}
                                            onClick={() => setSelectedRound(r)}
                                            className={`whitespace-nowrap shrink-0 px-3.5 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${selectedRound === r ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
                                                }`}
                                        >
                                            Round {r}
                                        </button>
                                    ))}
                                </div>
                                <div className="text-xs text-slate-500">
                                    Due: <span className="font-semibold text-slate-800">{getRoundDate(state.startDate, state.schedule, selectedRound - 1)}</span>
                                </div>
                            </div>

                            <div className="overflow-x-auto">
                                <table className="w-full text-left border-collapse">
                                    <thead>
                                        <tr className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                                            <th className="py-3 px-4 sticky left-0 z-10 bg-slate-50 shadow-[1px_0_0_0_#e2e8f0]">Slot & Member</th>
                                            <th className="py-3 px-4">Payout Status</th>
                                            <th className="py-3 px-4 text-right">Due + Fee</th>
                                            <th className="py-3 px-4">Payment Status</th>
                                            <th className="py-3 px-4 text-right">Actions</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-slate-100 text-sm">
                                        {orderedMembers.length === 0 && (
                                            <tr>
                                                <td colSpan={5} className="py-10 px-4 text-center text-sm text-slate-500">
                                                    No members yet. Add members in{' '}
                                                    <button
                                                        type="button"
                                                        onClick={() => setActiveTab('draw')}
                                                        className="font-semibold text-emerald-700 hover:underline cursor-pointer"
                                                    >
                                                        Draw &amp; Setup
                                                    </button>{' '}
                                                    to start tracking rounds.
                                                </td>
                                            </tr>
                                        )}
                                        {orderedMembers.map((m) => {
                                            const p = getPayment(selectedRound, m.id);
                                            const fee = computeLateFee(p, state.contribution, state.rules, maxFeeCap);
                                            const totalDue = Number(state.contribution) + fee;
                                            const isRoundRecipient = m.slot === selectedRound;

                                            return (
                                                <tr key={m.id} className="group hover:bg-slate-50/70 transition-colors">
                                                    <td className="py-3.5 px-4 whitespace-nowrap sticky left-0 z-10 bg-white group-hover:bg-slate-50 max-w-[165px] sm:max-w-none shadow-[1px_0_0_0_#e2e8f0]">
                                                        <div className="font-semibold text-slate-900 truncate">
                                                            <span className="text-emerald-700 mr-1.5 tabular-nums">#{m.slot}</span>
                                                            {m.name}
                                                            {isRoundRecipient && (
                                                                <span className="ml-2 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10px] font-bold">
                                                                    Round {selectedRound} Recipient
                                                                </span>
                                                            )}
                                                        </div>
                                                        {p.refNumber && (
                                                            <div className="text-[11px] font-mono text-slate-500 truncate">Ref: {p.refNumber}</div>
                                                        )}
                                                    </td>
                                                    <td className="py-3.5 px-4 whitespace-nowrap text-xs">
                                                        {m.payoutReceived ? (
                                                            <span className="text-emerald-700 font-semibold">Received ({m.payoutDate})</span>
                                                        ) : m.payoutHeld ? (
                                                            <span className="text-rose-700 font-semibold">Payout Held</span>
                                                        ) : isRoundRecipient ? (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleReleasePayout(m, selectedRound)}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1 min-h-[44px] sm:min-h-0 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                                                            >
                                                                Release Payout
                                                            </button>
                                                        ) : (
                                                            <span className="text-slate-500">Upcoming</span>
                                                        )}
                                                    </td>
                                                    <td className="py-3.5 px-4 text-right whitespace-nowrap tabular-nums">
                                                        <div className="font-semibold text-slate-900">{formatPHP(totalDue)}</div>
                                                        {fee > 0 && <div className="text-[11px] text-amber-700">+ {formatPHP(fee)} fee</div>}
                                                        {p.waived && <div className="text-[11px] text-emerald-700">Fee waived</div>}
                                                    </td>
                                                    <td className="py-3.5 px-4 whitespace-nowrap">
                                                        <StatusBadge status={p.status} />
                                                    </td>
                                                    <td className="py-3.5 px-4 text-right whitespace-nowrap space-x-2 sm:space-x-1.5">
                                                        {p.status === 'For Verification' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setReviewTarget({ round: selectedRound, member: m })}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-amber-600 text-white text-xs font-semibold hover:bg-amber-700 cursor-pointer"
                                                            >
                                                                Review Proof
                                                            </button>
                                                        )}
                                                        {(p.status === 'Unpaid' || p.status === 'Late' || p.status === 'Delinquent') && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleSetPaymentStatus(selectedRound, m, 'Paid')}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                                                            >
                                                                Mark Paid
                                                            </button>
                                                        )}
                                                        {p.status === 'Unpaid' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleSetPaymentStatus(selectedRound, m, 'Late')}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-amber-50 text-amber-800 border border-amber-200 text-xs font-semibold hover:bg-amber-100 cursor-pointer"
                                                            >
                                                                Mark Late
                                                            </button>
                                                        )}
                                                        {p.status === 'Late' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => handleSetPaymentStatus(selectedRound, m, 'Delinquent')}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-semibold hover:bg-rose-100 cursor-pointer"
                                                            >
                                                                Mark Delinquent
                                                            </button>
                                                        )}
                                                        {(p.status === 'Late' || p.status === 'Delinquent') && fee > 0 && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setWaiveTarget({ round: selectedRound, member: m })}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold hover:bg-emerald-100 cursor-pointer"
                                                            >
                                                                Waive Fee
                                                            </button>
                                                        )}
                                                        {p.status !== 'Paid' && p.status !== 'For Verification' && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setReminderTarget({ round: selectedRound, member: m })}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-white text-slate-700 border border-slate-200 text-xs font-semibold hover:bg-slate-100 cursor-pointer"
                                                            >
                                                                Taglish Reminder
                                                            </button>
                                                        )}
                                                        {p.status === 'Delinquent' && !m.payoutReceived && (
                                                            <>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleToggleHoldPayout(m)}
                                                                    className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-semibold hover:bg-rose-100 cursor-pointer"
                                                                >
                                                                    {m.payoutHeld ? 'Lift Hold' : 'Hold Payout'}
                                                                </button>
                                                                {confirmSwapMemberId === m.id ? (
                                                                    <span className="inline-flex items-center gap-1.5">
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => handleSwapToLast(m)}
                                                                            className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-700 cursor-pointer"
                                                                        >
                                                                            Confirm Swap
                                                                        </button>
                                                                        <button
                                                                            type="button"
                                                                            onClick={() => setConfirmSwapMemberId(null)}
                                                                            className="px-3 py-2 sm:px-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                                                                        >
                                                                            Cancel
                                                                        </button>
                                                                    </span>
                                                                ) : (
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => setConfirmSwapMemberId(m.id)}
                                                                        className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 cursor-pointer"
                                                                    >
                                                                        Swap to Last
                                                                    </button>
                                                                )}
                                                            </>
                                                        )}
                                                        {p.status === 'Delinquent' && m.payoutReceived && (
                                                            <button
                                                                type="button"
                                                                onClick={() => setStatementMember(m)}
                                                                className="inline-flex items-center justify-center gap-1 px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
                                                            >
                                                                Export Statement (PDF)
                                                            </button>
                                                        )}
                                                    </td>
                                                </tr>
                                            );
                                        })}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </div>
                )}

                {/* ================= TAB 4: MEMBER LINK (ZERO-DOWNLOAD PORTAL) ================= */}
                {activeTab === 'member' && (
                    <div className="max-w-2xl mx-auto space-y-5">
                        {!previewMember ? (
                            <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center shadow-sm space-y-3">
                                <p className="text-sm text-slate-600">Add members first to preview the Member Link portal.</p>
                                <button
                                    type="button"
                                    onClick={() => setActiveTab('draw')}
                                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                                >
                                    Go to Draw &amp; Setup
                                </button>
                            </div>
                        ) : (<>
                            {/* Participant Welcome Banner */}
                            {isParticipantMode && (
                                <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                                    <div>
                                        <div className="text-xs font-semibold text-emerald-700">
                                            Verified Paluwagan Participant
                                        </div>
                                        <div className="text-sm font-semibold text-slate-900 mt-0.5">
                                            Hi {previewMember.name.split(' ')[0]}! You&apos;re Slot #{previewMember.slot} in {displayGroupName}
                                            {state.organizerName ? ` • Organized by ${state.organizerName}` : ''}.
                                        </div>
                                    </div>
                                    <span
                                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold self-start sm:self-center shrink-0 ${previewMember.confirmed
                                            ? 'bg-emerald-100 text-emerald-800'
                                            : 'bg-amber-100 text-amber-900'
                                            }`}
                                    >
                                        {previewMember.confirmed ? 'Slot Confirmed' : 'Action Needed: Confirm Slot'}
                                    </span>
                                </div>
                            )}

                            {/* Member Selector (locked when opened via personal ?m= link) & Mask Names */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-sm">
                                <div className="flex items-center gap-2 min-w-0 w-full sm:w-auto sm:flex-1">
                                    {isParticipantMode && urlMemberId ? (
                                        <span className="text-sm font-semibold text-slate-800 break-words">
                                            Viewing as <span className="text-emerald-700">{previewMember.name}</span> (Slot #{previewMember.slot})
                                        </span>
                                    ) : (
                                        <select
                                            aria-label="Preview member portal"
                                            value={previewMember.id}
                                            onChange={(e) => {
                                                setPreviewMemberId(e.target.value);
                                                setConfirmChecked(false);
                                            }}
                                            className="w-full sm:w-auto max-w-full min-w-0 min-h-[44px] sm:min-h-0 px-3 py-2 rounded-xl border border-slate-300 bg-slate-50 text-base sm:text-sm font-medium text-slate-900 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                        >
                                            {orderedMembers.map((m) => (
                                                <option key={m.id} value={m.id}>
                                                    Slot #{m.slot} — {m.name}
                                                </option>
                                            ))}
                                        </select>
                                    )}
                                </div>
                                <button
                                    type="button"
                                    aria-pressed={maskNames}
                                    onClick={() => setMaskNames((v) => !v)}
                                    className="shrink-0 inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-100 text-slate-700 text-xs font-semibold hover:bg-slate-200 cursor-pointer"
                                >
                                    {maskNames ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
                                    {maskNames ? 'Show Full Names' : 'Mask Names'}
                                </button>
                            </div>

                            {/* Personal Payout Card */}
                            <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
                                <div className="bg-slate-900 text-white p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                                    <div>
                                        <div className="text-xs text-slate-400">{displayGroupName}</div>
                                        <h2 className="text-xl font-bold mt-0.5">
                                            Slot #{previewMember.slot} — {previewMember.name}
                                        </h2>
                                        <div className="text-xs text-emerald-400 mt-1 tabular-nums">
                                            Target Pot: {formatPHP(poolPerRound)} • Payout Date:{' '}
                                            {getRoundDate(state.startDate, state.schedule, previewMember.slot - 1)}
                                        </div>
                                    </div>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setRoomRole('viewer');
                                            setActiveTab('live');
                                        }}
                                        className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-500 cursor-pointer shrink-0"
                                    >
                                        <Play className="w-3.5 h-3.5" />
                                        Watch / Replay Draw
                                    </button>
                                </div>

                                {/* Confirmation Gate */}
                                {!previewMember.confirmed && (
                                    <div className="p-5 bg-amber-50 border-b border-amber-200 space-y-3">
                                        <label className="flex items-start gap-2.5 text-xs text-amber-950 cursor-pointer">
                                            <input
                                                type="checkbox"
                                                checked={confirmChecked}
                                                onChange={(e) => setConfirmChecked(e.target.checked)}
                                                className="mt-0.5 w-4 h-4 shrink-0 rounded border-amber-400 text-emerald-600 focus-visible:ring-2 focus-visible:ring-emerald-500"
                                            />
                                            <span>
                                                I confirm my assigned payout slot (#{previewMember.slot}) and agree to the group rules (including optional capped late fee up to {state.rules.capPercent || 15}% going to {state.rules.destination}).
                                            </span>
                                        </label>
                                        <button
                                            type="button"
                                            disabled={!confirmChecked || isConfirmingSlot}
                                            onClick={() => handleConfirmMember(previewMember.id)}
                                            className="w-full py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                                        >
                                            I Confirm My Slot & Rules
                                        </button>
                                    </div>
                                )}

                                {/* Live Rotation Calendar */}
                                <div className="p-5 space-y-3">
                                    <h3 className="text-xs font-semibold text-slate-600 flex items-center gap-1.5">
                                        <Calendar className="w-3.5 h-3.5" />
                                        Live Rotation Calendar
                                    </h3>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                                        {orderedMembers.map((m) => {
                                            const myRoundPayment = getPayment(m.slot, previewMember.id);
                                            return (
                                                <div key={m.id} className="p-3 rounded-xl bg-slate-50 border border-slate-100 text-xs min-w-0">
                                                    <div className="flex flex-wrap items-center justify-between gap-1">
                                                        <span className="font-bold text-slate-900">Round {m.slot}</span>
                                                        <StatusBadge status={myRoundPayment.status} />
                                                    </div>
                                                    <div className="font-medium text-slate-700 truncate mt-1.5">
                                                        Pot: {maskNames ? maskName(m.name, m.slot) : m.name}
                                                    </div>
                                                    <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-500 mt-0.5">
                                                        <span>{getRoundDate(state.startDate, state.schedule, m.slot - 1)}</span>
                                                        <span className={m.payoutReceived ? 'text-emerald-600 font-semibold' : m.payoutHeld ? 'text-rose-600 font-semibold' : ''}>
                                                            {m.payoutReceived ? 'Released' : m.payoutHeld ? 'Held' : ''}
                                                        </span>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>
                            </div>

                            {/* Organizer QR & Submit Reference */}
                            <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 shadow-sm space-y-5">
                                <div className="flex flex-col sm:flex-row items-center gap-6">
                                    <PaymentQR qrUrl={state.rules.paymentQrUrl} label="Scan with GCash or Maya" />
                                    <div className="flex-1 w-full space-y-3 text-sm">
                                        <div className="p-3 rounded-xl bg-slate-50 border border-slate-100">
                                            <div className="text-xs text-slate-500">Organizer</div>
                                            <div className="font-semibold text-slate-900">{state.organizerName || 'Not set (configure in Settings)'}</div>
                                        </div>
                                        <div className="p-3 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-between gap-2">
                                            <div className="min-w-0">
                                                <div className="text-xs text-slate-500">GCash Number</div>
                                                <div className="font-semibold text-slate-900 tabular-nums break-all">{state.gcashNumber || 'Not set'}</div>
                                            </div>
                                            {state.gcashNumber && (
                                                <button
                                                    type="button"
                                                    onClick={() => copyText(state.gcashNumber.replace(/\s+/g, ''), 'gcash')}
                                                    className="shrink-0 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 rounded-lg bg-white border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                                                >
                                                    {copiedKey === 'gcash' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                                                    {copiedKey === 'gcash' ? 'Copied' : 'Copy'}
                                                </button>
                                            )}
                                        </div>
                                        {state.mayaNumber && (
                                            <div className="p-3 rounded-xl bg-slate-50 border border-slate-100 flex items-center justify-between gap-2">
                                                <div className="min-w-0">
                                                    <div className="text-xs text-slate-500">Maya Number</div>
                                                    <div className="font-semibold text-slate-900 tabular-nums break-all">{state.mayaNumber}</div>
                                                </div>
                                                <button
                                                    type="button"
                                                    onClick={() => copyText(state.mayaNumber.replace(/\s+/g, ''), 'maya')}
                                                    className="shrink-0 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 rounded-lg bg-white border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                                                >
                                                    {copiedKey === 'maya' ? <Check className="w-3.5 h-3.5 text-emerald-600" /> : <Copy className="w-3.5 h-3.5" />}
                                                    {copiedKey === 'maya' ? 'Copied' : 'Copy'}
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>

                                <form onSubmit={handleMemberSubmitProof} className="pt-4 border-t border-slate-100 space-y-3">
                                    <h3 className="text-sm font-bold text-slate-900">Submit Payment Reference</h3>
                                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                                        <label className="block min-w-0">
                                            <span className="text-xs font-medium text-slate-600">Select Round</span>
                                            <select
                                                value={payRound}
                                                onChange={(e) => setPayRound(Number(e.target.value))}
                                                className="mt-1 w-full min-w-0 min-h-[44px] sm:min-h-0 px-3 py-2 rounded-xl border border-slate-300 bg-white text-base sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            >
                                                {rounds.map((r) => (
                                                    <option key={r} value={r}>
                                                        Round {r} — {formatPHP(state.contribution)}
                                                    </option>
                                                ))}
                                            </select>
                                        </label>
                                        <label className="block">
                                            <span className="text-xs font-medium text-slate-600">GCash / Maya Ref No. *</span>
                                            <input
                                                type="text"
                                                required
                                                placeholder="e.g., 9012 4481 3392"
                                                value={payRef}
                                                onChange={(e) => setPayRef(e.target.value)}
                                                className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                            />
                                        </label>
                                    </div>

                                    <label className="block">
                                        <span className="text-xs font-medium text-slate-600 block mb-1">Receipt Screenshot (Optional)</span>
                                        <input
                                            ref={receiptInputRef}
                                            type="file"
                                            accept="image/png,image/jpeg,image/webp"
                                            onChange={(e) => handleFilePreview(e.target.files?.[0])}
                                            className="block w-full text-xs text-slate-500 file:mr-3 file:py-2 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-slate-100 file:text-slate-700 hover:file:bg-slate-200 cursor-pointer"
                                        />
                                        {payProofPreview && (
                                            <img
                                                src={payProofPreview}
                                                alt="Uploaded payment receipt preview"
                                                className="mt-2 max-h-32 rounded-xl border border-slate-200 object-contain"
                                            />
                                        )}
                                    </label>

                                    <button
                                        type="submit"
                                        disabled={isSubmittingProof}
                                        className="w-full inline-flex items-center justify-center gap-2 py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                    >
                                        <Send className="w-4 h-4 shrink-0" />
                                        {isSubmittingProof ? 'Submitting...' : 'Submit Payment Reference'}
                                    </button>
                                </form>
                            </div>
                        </>)}
                    </div>
                )}
            </main>

            {/* Footer Disclaimer */}
            <footer className="max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 text-center text-xs text-slate-500 border-t border-slate-200/70 no-print">
                Record-keeping &amp; coordination tool only — no funds are held or processed by this app.
            </footer>

            {/* ================= MODALS ================= */}

            {/* Review Proof Modal */}
            <Modal
                open={!!reviewTarget}
                onClose={() => setReviewTarget(null)}
                title={reviewTarget ? `Review Proof — ${reviewTarget.member.name}` : 'Review Proof'}
            >
                {reviewTarget && (() => {
                    const p = getPayment(reviewTarget.round, reviewTarget.member.id);
                    return (
                        <div className="space-y-4">
                            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm space-y-2">
                                <div className="flex justify-between gap-3">
                                    <span className="text-slate-500 shrink-0">Round</span>
                                    <span className="font-semibold">Round {reviewTarget.round}</span>
                                </div>
                                <div className="flex justify-between gap-3">
                                    <span className="text-slate-500 shrink-0">Reference No.</span>
                                    <span className="font-mono font-semibold text-emerald-700 break-all text-right">{p.refNumber}</span>
                                </div>
                                <div className="flex justify-between gap-3">
                                    <span className="text-slate-500 shrink-0">Amount</span>
                                    <span className="font-bold tabular-nums">{formatPHP(p.amount)}</span>
                                </div>
                            </div>
                            {p.proofPreview && (
                                <img
                                    src={p.proofPreview}
                                    alt="Member uploaded receipt"
                                    className="w-full max-h-56 object-contain rounded-xl border border-slate-200"
                                />
                            )}
                            <div className="flex flex-col-reverse sm:grid sm:grid-cols-2 gap-2.5 sm:gap-3">
                                <button
                                    type="button"
                                    onClick={() => handleReviewDecision(false)}
                                    className="px-4 py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-rose-50 text-rose-700 border border-rose-200 text-sm font-semibold hover:bg-rose-100 cursor-pointer"
                                >
                                    Reject
                                </button>
                                <button
                                    type="button"
                                    onClick={() => handleReviewDecision(true)}
                                    className="px-4 py-2.5 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 cursor-pointer"
                                >
                                    Approve & Mark Paid
                                </button>
                            </div>
                        </div>
                    );
                })()}
            </Modal>

            {/* Waive Fee Modal */}
            <Modal
                open={!!waiveTarget}
                onClose={() => setWaiveTarget(null)}
                title={waiveTarget ? `Waive Late Fee — ${waiveTarget.member.name}` : 'Waive Fee'}
            >
                <form onSubmit={handleWaiveSubmit} className="space-y-4">
                    <p className="text-xs text-slate-600">
                        Removes the capped late fee for Round {waiveTarget?.round} and logs the reason in the audit log.
                    </p>
                    <input
                        type="text"
                        required
                        aria-label="Reason for waiving late fee"
                        placeholder="Reason (e.g., Medical emergency, payroll delay)"
                        value={waiveReason}
                        onChange={(e) => setWaiveReason(e.target.value)}
                        className="w-full px-3 py-2.5 rounded-xl border border-slate-300 text-base sm:text-sm placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                    />
                    <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                        <button
                            type="button"
                            onClick={() => setWaiveTarget(null)}
                            className="px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                        >
                            Cancel
                        </button>
                        <button
                            type="submit"
                            className="px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 cursor-pointer"
                        >
                            Confirm Waiver
                        </button>
                    </div>
                </form>
            </Modal>

            {/* Taglish Reminder Modal */}
            <Modal
                open={!!reminderTarget}
                onClose={() => setReminderTarget(null)}
                title={reminderTarget ? `Taglish Reminder — ${reminderTarget.member.name}` : 'Reminder'}
            >
                {reminderTarget && (
                    <div className="space-y-4">
                        <pre className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-w-full overflow-x-auto font-sans text-sm leading-relaxed text-slate-800 bg-slate-50 border border-slate-200 rounded-xl p-3.5 sm:p-4">
                            {buildTaglishReminder(reminderTarget.round, reminderTarget.member)}
                        </pre>
                        <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                            <button
                                type="button"
                                onClick={() => setReminderTarget(null)}
                                className="px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                            >
                                Close
                            </button>
                            <button
                                type="button"
                                onClick={() => copyText(buildTaglishReminder(reminderTarget.round, reminderTarget.member), 'rem')}
                                className="inline-flex items-center justify-center gap-2 px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-sm font-semibold hover:bg-emerald-700 cursor-pointer"
                            >
                                {copiedKey === 'rem' ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                                {copiedKey === 'rem' ? 'Copied!' : 'Copy Message'}
                            </button>
                        </div>
                    </div>
                )}
            </Modal>

            {/* Printable Statement of Account (PDF) Modal */}
            <Modal
                open={!!statementMember}
                onClose={() => setStatementMember(null)}
                title="Statement of Account (Printable PDF)"
                maxWidth="max-w-xl"
            >
                {statementMember && (() => {
                    const overdueItems = rounds
                        .map((r) => {
                            const p = getPayment(r, statementMember.id);
                            if (p.status !== 'Late' && p.status !== 'Delinquent') return null;
                            const fee = computeLateFee(p, state.contribution, state.rules, maxFeeCap);
                            return { round: r, payment: p, principal: Number(state.contribution), fee };
                        })
                        .filter(Boolean);
                    const totalPrincipal = overdueItems.reduce((sum, item) => sum + item.principal, 0);
                    const totalFees = overdueItems.reduce((sum, item) => sum + item.fee, 0);
                    const grandTotal = totalPrincipal + totalFees;

                    return (
                        <div className="space-y-4 text-sm">
                            <div className="p-3.5 sm:p-5 rounded-xl border border-slate-200 bg-white space-y-4">
                                <div className="border-b border-dashed border-slate-300 pb-3 flex flex-col sm:flex-row justify-between items-start gap-2 sm:gap-4">
                                    <div className="min-w-0">
                                        <div className="text-xs font-semibold text-emerald-700">STATEMENT OF ACCOUNT</div>
                                        <h4 className="text-lg font-bold text-slate-900 break-words">{displayGroupName}</h4>
                                        <div className="text-xs text-slate-500">Seed: {state.draw.seed || '—'}</div>
                                    </div>
                                    <div className="sm:text-right text-xs text-slate-500">
                                        <div>
                                            Member: <span className="font-semibold text-slate-900">{statementMember.name}</span>
                                        </div>
                                        <div>Payout Received: {statementMember.payoutDate || '—'}</div>
                                    </div>
                                </div>
                                <div className="space-y-2">
                                    {overdueItems.length === 0 ? (
                                        <div className="text-xs text-slate-500">No overdue rounds currently recorded.</div>
                                    ) : (
                                        overdueItems.map((item) => (
                                            <div key={item.round} className="space-y-1 pb-2 border-b border-slate-100 last:border-b-0">
                                                <div className="flex justify-between gap-3">
                                                    <span className="text-slate-600 min-w-0">
                                                        Missed Contribution (Round {item.round} — {getRoundDate(state.startDate, state.schedule, item.round - 1)})
                                                    </span>
                                                    <span className="font-semibold tabular-nums shrink-0">{formatPHP(item.principal)}</span>
                                                </div>
                                                {item.fee > 0 ? (
                                                    <div className="flex justify-between gap-3 text-xs">
                                                        <span className="text-slate-500 min-w-0">
                                                            Capped Late Fee (Max {state.rules.capPercent || 15}% → {state.rules.destination})
                                                        </span>
                                                        <span className="font-semibold tabular-nums text-amber-700 shrink-0">{formatPHP(item.fee)}</span>
                                                    </div>
                                                ) : item.payment.waived ? (
                                                    <div className="text-xs text-emerald-700">Late fee waived ({item.payment.waiveReason || 'Approved'})</div>
                                                ) : null}
                                            </div>
                                        ))
                                    )}
                                    <div className="pt-3 border-t border-slate-200 flex justify-between items-center">
                                        <span className="font-bold text-slate-900">Total Balance Owed</span>
                                        <span className="text-xl font-bold text-rose-700 tabular-nums">
                                            {formatPHP(grandTotal)}
                                        </span>
                                    </div>
                                </div>
                            </div>
                            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2 no-print">
                                <button
                                    type="button"
                                    onClick={() => setStatementMember(null)}
                                    className="px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
                                >
                                    Close
                                </button>
                                <button
                                    type="button"
                                    onClick={() => window.print()}
                                    className="inline-flex items-center justify-center gap-2 px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 cursor-pointer"
                                >
                                    <FileText className="w-4 h-4" />
                                    Print / Save PDF
                                </button>
                            </div>
                        </div>
                    );
                })()}
            </Modal>

            {/* Group Settings Modal */}
            <Modal
                open={showSettingsModal}
                onClose={() => {
                    setShowSettingsModal(false);
                    setConfirmReset(false);
                }}
                title="Group Settings"
            >
                <div className="space-y-4 text-sm">
                    <label className="block">
                        <span className="text-xs font-medium text-slate-600">Organizer Name</span>
                        <input
                            type="text"
                            placeholder="Enter organizer name"
                            value={state.organizerName}
                            onChange={(e) => setState({ ...state, organizerName: e.target.value })}
                            className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                        />
                    </label>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="block min-w-0">
                            <span className="text-xs font-medium text-slate-600">GCash Number</span>
                            <input
                                type="text"
                                placeholder="09XX XXX XXXX"
                                value={state.gcashNumber}
                                onChange={(e) => setState({ ...state, gcashNumber: e.target.value })}
                                className="mt-1 w-full min-w-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                            />
                        </label>
                        <label className="block min-w-0">
                            <span className="text-xs font-medium text-slate-600">Maya Number</span>
                            <input
                                type="text"
                                placeholder="09XX XXX XXXX"
                                value={state.mayaNumber}
                                onChange={(e) => setState({ ...state, mayaNumber: e.target.value })}
                                className="mt-1 w-full min-w-0 px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm tabular-nums placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                            />
                        </label>
                    </div>
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                        <div className="flex items-center justify-between gap-2">
                            <div>
                                <div className="text-xs font-semibold text-slate-900">GCash / Maya QR Code (Optional)</div>
                                <div className="text-[11px] text-slate-500">
                                    Shown in Member Link only after you upload your real QR image.
                                </div>
                            </div>
                            {state.rules.paymentQrUrl && (
                                <button
                                    type="button"
                                    onClick={() =>
                                        setState((prev) => {
                                            const nextRules = { ...prev.rules };
                                            delete nextRules.paymentQrUrl;
                                            return { ...prev, rules: nextRules };
                                        })
                                    }
                                    className="inline-flex items-center px-2 py-2 sm:py-0 min-h-[44px] sm:min-h-0 text-[11px] font-semibold text-rose-600 hover:underline cursor-pointer shrink-0"
                                >
                                    Remove
                                </button>
                            )}
                        </div>
                        <div className="flex items-center gap-3">
                            {state.rules.paymentQrUrl && (
                                <img
                                    src={state.rules.paymentQrUrl}
                                    alt="Uploaded organizer payment QR"
                                    className="w-16 h-16 shrink-0 object-contain rounded-lg border border-slate-200 bg-white p-1"
                                />
                            )}
                            <input
                                type="file"
                                aria-label="Upload GCash or Maya QR code image"
                                accept="image/png,image/jpeg,image/webp"
                                onChange={(e) => handlePaymentQrUpload(e.target.files?.[0])}
                                className="block w-full min-w-0 text-xs text-slate-500 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-semibold file:bg-white file:border file:border-slate-200 file:text-slate-700 hover:file:bg-slate-100 cursor-pointer"
                            />
                        </div>
                    </div>
                    <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                                <div className="text-xs font-semibold text-slate-900">Cloud Sync</div>
                                <div className="text-[11px] text-slate-500 break-words">
                                    {cloudMeta?.groupId
                                        ? `Group ID: ${cloudMeta.groupId} (${cloudStatus})`
                                        : 'Saved locally until uploaded (auto-uploads once you add a group name & 2+ members).'}
                                </div>
                            </div>
                            {!cloudMeta?.groupId && (
                                <button
                                    type="button"
                                    onClick={() => handleUploadToCloud({ silent: false })}
                                    disabled={cloudStatus === 'syncing'}
                                    className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shrink-0"
                                >
                                    {cloudStatus === 'syncing' ? 'Uploading...' : 'Upload to Cloud'}
                                </button>
                            )}
                        </div>

                        {cloudMeta?.groupId ? (
                            <div className="pt-2.5 border-t border-slate-200 space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                    <span className="text-xs font-semibold text-slate-800">Organizer Recovery PIN / Passphrase</span>
                                    <span
                                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${hasRecoveryPin
                                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                                            : 'bg-amber-50 text-amber-800 border-amber-200'
                                            }`}
                                    >
                                        {hasRecoveryPin ? 'PIN Protected' : 'Not Set'}
                                    </span>
                                </div>
                                <p className="text-[11px] text-slate-500">
                                    Set a PIN or passphrase to unlock Organizer controls for this group on your phone or another browser.
                                </p>
                                <form onSubmit={handleSaveRecoveryPin} className="flex flex-col sm:flex-row gap-2">
                                    <input
                                        type="password"
                                        aria-label="Organizer recovery PIN or passphrase"
                                        minLength={6}
                                        maxLength={64}
                                        placeholder="6+ char PIN or passphrase"
                                        value={recoveryPinInput}
                                        onChange={(e) => setRecoveryPinInput(e.target.value)}
                                        className="flex-1 min-w-0 px-2.5 py-2 sm:py-1.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                    />
                                    <button
                                        type="submit"
                                        disabled={savingRecoveryPin || recoveryPinInput.trim().length < 6}
                                        className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer shrink-0"
                                    >
                                        {savingRecoveryPin ? 'Saving...' : hasRecoveryPin ? 'Update PIN' : 'Save PIN'}
                                    </button>
                                </form>
                                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={() => copyText(joinLink, 'host-link')}
                                        className="inline-flex items-center gap-1 py-2 sm:py-0 min-h-[44px] sm:min-h-0 text-[11px] font-semibold text-emerald-700 hover:underline cursor-pointer"
                                    >
                                        {copiedKey === 'host-link' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                                        {copiedKey === 'host-link' ? 'Group link copied!' : 'Copy group link for another device'}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={rotatingSession}
                                        onClick={handleRotateOrganizerSession}
                                        className="inline-flex items-center py-2 sm:py-0 min-h-[44px] sm:min-h-0 text-[11px] font-semibold text-slate-600 hover:text-rose-600 hover:underline disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                    >
                                        {rotatingSession ? 'Signing out...' : 'Sign out other devices'}
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <form onSubmit={(e) => handleUnlockOrganizer(e, unlockGroupIdInput)} className="pt-2.5 border-t border-slate-200 space-y-2">
                                <div className="text-xs font-semibold text-slate-800">Recover Existing Group on This Device</div>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                    <input
                                        type="text"
                                        aria-label="Group ID"
                                        placeholder="Group ID"
                                        value={unlockGroupIdInput}
                                        onChange={(e) => setUnlockGroupIdInput(e.target.value)}
                                        className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                    />
                                    <input
                                        type="password"
                                        aria-label="Recovery PIN"
                                        placeholder="Recovery PIN"
                                        value={unlockPinInput}
                                        onChange={(e) => setUnlockPinInput(e.target.value)}
                                        className="w-full min-w-0 px-2.5 py-2 sm:py-1.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                    />
                                </div>
                                {unlockError && <p className="text-[11px] text-rose-600 font-medium">{unlockError}</p>}
                                <button
                                    type="submit"
                                    disabled={unlocking || !unlockGroupIdInput.trim() || unlockPinInput.trim().length < 6}
                                    className="w-full py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-slate-800 text-white text-xs font-semibold hover:bg-slate-900 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    {unlocking ? 'Unlocking...' : 'Unlock Organizer Controls'}
                                </button>
                            </form>
                        )}
                    </div>
                    <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                        {confirmReset ? (
                            <div className="flex flex-wrap items-center gap-2">
                                <button
                                    type="button"
                                    onClick={handleResetData}
                                    className="px-3 py-2 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg bg-rose-600 text-white text-xs font-semibold hover:bg-rose-700 cursor-pointer"
                                >
                                    Confirm Clear All
                                </button>
                                <button
                                    type="button"
                                    onClick={() => setConfirmReset(false)}
                                    className="px-3 py-2 sm:px-2.5 sm:py-1.5 min-h-[44px] sm:min-h-0 rounded-lg border border-slate-200 text-xs font-medium text-slate-600 hover:bg-slate-50 cursor-pointer"
                                >
                                    Cancel
                                </button>
                            </div>
                        ) : (
                            <button
                                type="button"
                                onClick={() => setConfirmReset(true)}
                                className="inline-flex items-center gap-1.5 py-2 sm:py-0 min-h-[44px] sm:min-h-0 text-xs font-semibold text-rose-600 hover:underline cursor-pointer"
                            >
                                <RotateCcw className="w-3.5 h-3.5" />
                                Clear All Data
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={() => {
                                setShowSettingsModal(false);
                                setConfirmReset(false);
                            }}
                            className="inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 cursor-pointer"
                        >
                            <Check className="w-3.5 h-3.5" />
                            Done
                        </button>
                    </div>
                </div>
            </Modal>

            {/* Organizer Unlock Modal (for recovering host access on phone / another browser) */}
            <Modal
                open={showUnlockModal}
                onClose={() => {
                    setShowUnlockModal(false);
                    setUnlockError('');
                    setUnlockPinInput('');
                }}
                title="Organizer Unlock"
            >
                <form onSubmit={(e) => handleUnlockOrganizer(e, activeGroupId || '')} className="space-y-4 text-sm">
                    <p className="text-xs text-slate-600">
                        {hasRecoveryPin
                            ? `Enter the Recovery PIN or passphrase for ${displayGroupName} to manage this group from this device.`
                            : 'No Recovery PIN has been set for this group yet. Open Settings on your original Organizer browser to set one first.'}
                    </p>
                    {hasRecoveryPin && (
                        <>
                            <label className="block">
                                <span className="text-xs font-medium text-slate-600">Recovery PIN / Passphrase</span>
                                <input
                                    type="password"
                                    required
                                    placeholder="Enter recovery PIN or passphrase"
                                    value={unlockPinInput}
                                    onChange={(e) => {
                                        setUnlockPinInput(e.target.value);
                                        setUnlockError('');
                                    }}
                                    className="mt-1 w-full px-3 py-2 rounded-xl border border-slate-300 text-base sm:text-sm placeholder:text-slate-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                                />
                            </label>
                            {unlockError && <p className="text-xs font-medium text-rose-600">{unlockError}</p>}
                            <div className="flex flex-col-reverse sm:flex-row sm:justify-end gap-2">
                                <button
                                    type="button"
                                    onClick={() => {
                                        setShowUnlockModal(false);
                                        setUnlockError('');
                                        setUnlockPinInput('');
                                    }}
                                    className="w-full sm:w-auto px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl border border-slate-200 text-sm font-medium text-slate-700 hover:bg-slate-50 transition-colors cursor-pointer"
                                >
                                    Cancel
                                </button>
                                <button
                                    type="submit"
                                    disabled={unlocking || unlockPinInput.trim().length < 6}
                                    className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[44px] sm:min-h-0 rounded-xl bg-slate-900 text-white text-sm font-semibold hover:bg-slate-800 disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                                >
                                    <Lock className="w-4 h-4" />
                                    {unlocking ? 'Unlocking...' : 'Unlock Organizer Controls'}
                                </button>
                            </div>
                        </>
                    )}
                </form>
            </Modal>

            {/* Toast */}
            {toast && (
                <div
                    role="status"
                    aria-live="polite"
                    className={`fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-4 right-4 sm:left-auto sm:right-5 sm:max-w-sm z-50 px-4 py-3 rounded-xl shadow-lg text-sm font-medium flex items-center gap-2 border no-print ${toast.tone === 'warn'
                        ? 'bg-amber-50 text-amber-900 border-amber-200'
                        : 'bg-slate-900 text-white border-slate-800'
                        }`}
                >
                    {toast.tone === 'warn' ? (
                        <AlertTriangle className="w-4 h-4 text-amber-600" />
                    ) : (
                        <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                    )}
                    {toast.message}
                </div>
            )}
        </div>
    );
}