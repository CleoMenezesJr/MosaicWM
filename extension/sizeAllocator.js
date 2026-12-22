// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// One MRU-weighted scale sizes every window and miniature in a mosaic

import * as constants from './constants.js';

const longest = s => Math.max(s.width, s.height);

function legsOf(p) {
    const legA = Math.max(p.preferred.width - p.min.width, p.preferred.height - p.min.height, 0);
    const legB = Math.max(0, longest(fitInto(p.aspectRef, p.min)) - longest(p.floor));
    return { legA, total: legA + legB };
}

function fitInto(ref, box) {
    const k = Math.min(1, box.width / ref.width, box.height / ref.height);
    return { width: Math.round(ref.width * k), height: Math.round(ref.height * k) };
}

const lerp = (a, b, t) => ({
    width: Math.round(a.width + (b.width - a.width) * t),
    height: Math.round(a.height + (b.height - a.height) * t),
});

// Whichever axis reaches its threshold first decides; a thumbnail can't be half a window.
export function axisOf(p) {
    const { legA, total } = legsOf(p);
    if (total === 0 || legA === 0) return { total, pLim: 0 };
    const crossAt = axis => {
        const span = p.preferred[axis] - p.min[axis];
        return span > 0 ? (p.preferred[axis] - p.threshold[axis]) / span : 1;
    };
    const t = Math.max(0, Math.min(1, crossAt('width'), crossAt('height')));
    return { total, pLim: Math.max(t, visibleShrinkAt(p)) * legA / total };
}

// A thumbnail close to its frame's size frees almost nothing and looks like the window itself.
// Taken off preferred, since the frame is what this cap shrinks; it'd ratchet down each pass.
function visibleShrinkAt(p) {
    const at = axis => {
        const span = p.preferred[axis] - p.min[axis];
        if (span <= 0) return Infinity;
        return (p.preferred[axis] - constants.MINIATURE_MAX_SCALE * p.preferred[axis]) / span;
    };
    const t = Math.min(at('width'), at('height'));
    return Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : 0;
}

// The mode never alters the size the walk requested; a thumbnail only needs its frame's
// proportions, since the actor scales uniformly.
export function sizeFor(p, mode, pos) {
    const { legA, total } = legsOf(p);
    const pA = total > 0 ? legA / total : 1;
    if (pos <= pA || pA >= 1) {
        const fit = lerp(p.preferred, p.min, pA > 0 ? Math.min(1, pos / pA) : 0);
        return mode === 'window' ? fit : visiblyShrunk(p, notBelowFloor(p, fitInto(p.aspectRef, fit)));
    }
    const start = longest(fitInto(p.aspectRef, p.min));
    const g = (pos - pA) / (1 - pA);
    const k = (start + (longest(p.floor) - start) * g) / longest(p.aspectRef);
    return visiblyShrunk(p, { width: Math.round(p.aspectRef.width * k), height: Math.round(p.aspectRef.height * k) });
}

// A window whose min sits under the floor would otherwise take its thumbnail down with it.
function notBelowFloor(p, size) {
    const k = longest(p.floor) / longest(size);
    return k <= 1 ? size : { width: Math.round(size.width * k), height: Math.round(size.height * k) };
}

// The crossing cap is based on preferred, so a frame already below it would cross at ~1.0 scale.
function visiblyShrunk(p, size) {
    return fitInto(size, {
        width: Math.floor(constants.MINIATURE_MAX_SCALE * p.aspectRef.width),
        height: Math.floor(constants.MINIATURE_MAX_SCALE * p.aspectRef.height),
    });
}

// A thumbnail returns only once it clears the threshold by the margin; returning right at it would
// let rounding flip the window each pass.
export function resolveMode(p, pos, { restoreMarginPx, allowRestore }) {
    if (p.capAtThreshold) return 'window';
    const { total, pLim } = axisOf(p);
    if (p.mode !== 'thumbnail') return pos > pLim ? 'thumbnail' : 'window';
    if (!allowRestore) return 'thumbnail';
    const restoreAt = Math.max(0, pLim - (total > 0 ? restoreMarginPx / total : 0));
    return pos <= restoreAt ? 'window' : 'thumbnail';
}

const byRecency = (a, b) => (a.mruRank - b.mruRank) || (a.id - b.id);

// Age is normalized across the eligible windows, so the slope keeps the same meaning no matter the
// window count.
export function ratesOf(participants, slope) {
    const eligible = participants.filter(p => !p.fixed).sort(byRecency);
    const rates = new Map(participants.map(p => [p.id, 0]));
    const n = eligible.length;
    eligible.forEach((p, i) => rates.set(p.id, 1 + slope * (n > 1 ? i / (n - 1) : 0)));
    // Age only has to choose which window crosses into a thumbnail first. Among thumbnails it
    // simply sent the oldest to the floor while the others kept their size.
    const thumbs = eligible.filter(p => p.mode === 'thumbnail' && !p.capAtThreshold);
    if (thumbs.length === 0) return rates;
    const shared = thumbs.reduce((sum, p) => sum + rates.get(p.id), 0) / thumbs.length;
    for (const p of thumbs) rates.set(p.id, shared);
    return rates;
}

function entriesAt(participants, rates, s, opts) {
    const entries = participants.map(p => {
        if (p.fixed) return { id: p.id, mode: p.mode, size: { ...p.current }, pos: null };
        let pos = Math.min(1, p.maxPos ?? 1, s * rates.get(p.id));
        if (p.capAtThreshold) pos = Math.min(pos, axisOf(p).pLim);
        const mode = resolveMode(p, pos, opts);
        return { id: p.id, mode, size: sizeFor(p, mode, pos), pos };
    });
    holdRestoresToRecency(participants, entries);
    return entries;
}

// Thumbnails share a single rate, so which clears its threshold first rests on geometry; the newest
// still must come back first. A thumbnail is never larger than the window at the same pos, so
// holding one back can't break the fit. One with no window range (pLim 0) never comes back while
// anything shrinks, so it would hold every older one back for good.
function holdRestoresToRecency(participants, entries) {
    const byId = new Map(entries.map(e => [e.id, e]));
    let blocked = false;
    for (const p of participants.filter(q => q.mode === 'thumbnail' && !q.fixed && !q.capAtThreshold).sort(byRecency)) {
        const e = byId.get(p.id);
        if (blocked && e.mode === 'window') {
            e.mode = 'thumbnail';
            e.size = sizeFor(p, 'thumbnail', e.pos);
        }
        if (e.mode === 'thumbnail' && axisOf(p).pLim > 0) blocked = true;
    }
}

// Assumes fit only gets easier as s grows. A prior s brackets the answer in two probes when little
// changed. Answers snap to a fixed grid of eps, or the warm start point would move the same mosaic
// a few px from pass to pass.
export function searchSmallestFit(probe, eps, previousS) {
    const top = Math.ceil(1 / eps);
    const at = k => Math.min(1, k * eps);
    const b = { lo: null, hi: null };
    const test = k => {
        if (probe(at(k))) b.hi = b.hi === null ? k : Math.min(b.hi, k);
        else b.lo = b.lo === null ? k : Math.max(b.lo, k);
    };

    warmStart(test, b, previousS, eps, top);
    if (b.lo === null) {
        test(0);
        if (b.hi === 0) return 0;
    }
    if (b.hi === null) {
        test(top);
        if (b.hi === null) return null;
    }
    while (b.hi - b.lo > 1) test(Math.floor((b.lo + b.hi) / 2));
    return at(b.hi);
}

// A live resize moves the answer a few grid steps per tick, so probe outward exponentially
// from the prior s instead of bisecting the whole range once its neighbors don't bracket it.
function warmStart(test, b, previousS, eps, top) {
    if (previousS === null || previousS <= 0 || previousS >= 1) return;
    const k = Math.max(1, Math.min(top - 1, Math.round(previousS / eps)));
    test(k);
    const dir = b.hi !== null ? -1 : 1;
    let step = 1;
    let probe = k + dir;
    while (probe > 0 && probe < top) {
        test(probe);
        if (dir < 0 ? b.lo !== null : b.hi !== null) return;
        step *= 2;
        probe = k + dir * step;
    }
}

export function allocate({
    participants,
    fits,
    previousS = null,
    allowRestore = true,
    restoreMarginPx = constants.MINIATURE_RESTORE_HYSTERESIS_PX,
    slope = constants.ALLOCATOR_MRU_RATE_SLOPE,
    tolerancePx = constants.FIT_SCALE_SEARCH_TOLERANCE_PX,
    steal = 0,
}) {
    // Each extra run (crossing settle, head hold, one-as-window) starts from the s the last one
    // found; they land within a step or two of each other, so the prior answer saves a full search.
    let warm = previousS;
    const once = pool => {
        const result = allocateOnce(pool, fits, warm, { restoreMarginPx, allowRestore }, slope, tolerancePx);
        if (result.fits) warm = result.s;
        return result;
    };
    const run = pool => settleCrossings(pool, once);
    const free = run(participants);
    if (!free.fits) return free;
    return holdHeadAtPreferred(participants, run, free) ??
        growHead(participants, free, run, steal, tolerancePx) ??
        holdOneAsWindow(participants, run, free);
}

// A window entering thumbnail territory still advanced at its window rate, so the following pass,
// seeing it that way, resized every thumbnail once more. Scaling it here as one is what that pass
// finds.
function settleCrossings(pool, once) {
    const first = once(pool);
    if (!first.fits) return first;
    const crossed = new Set(pool.filter(p => !p.fixed && p.mode === 'window' &&
        first.entries.get(p.id).mode === 'thumbnail').map(p => p.id));
    if (crossed.size === 0) return first;
    const second = once(pool.map(p => (crossed.has(p.id) ? { ...p, mode: 'thumbnail' } : p)));
    const settled = second.fits && [...crossed].every(id => second.entries.get(id).mode === 'thumbnail');
    return settled ? second : first;
}

// With a shared s the newest always yields a little, even when an older thumbnail remains far above
// its floor. It's held only when no window of the free fit must become a thumbnail for it.
function holdHeadAtPreferred(participants, run, free) {
    const head = [...participants].sort(byRecency)[0];
    if (!head || head.fixed || free.entries.get(head.id).mode !== 'window') return null;
    const r = run(participants.map(p => (p === head ? { ...p, mode: 'window', fixed: true, current: p.preferred } : p)));
    if (!r.fits) return null;
    const costsAWindow = participants.some(p =>
        free.entries.get(p.id).mode === 'window' && r.entries.get(p.id).mode === 'thumbnail');
    return costsAWindow ? null : r;
}

// Short of preferred, the newest still takes what the others can spare: each window gives at most
// `steal` of the size the shared s gave it and never crosses into a thumbnail; thumbnails give nothing.
function growHead(participants, free, run, steal, tolerancePx) {
    const head = [...participants].sort(byRecency)[0];
    const freeHead = free.entries.get(head?.id);
    if (steal <= 0 || !growsAsWindow(head, freeHead)) return null;

    const capped = participants.map(p => {
        if (p === head || p.fixed) return p;
        const e = free.entries.get(p.id);
        return { ...p, maxPos: p.mode === 'window' && e.mode === 'window' ? stealLimit(p, e.size, steal) : e.pos };
    });
    let best = null;
    const probe = t => {
        const size = sizeFor(head, 'window', t * freeHead.pos);
        const r = run(capped.map(p => (p === head ? { ...p, fixed: true, current: size } : p)));
        if (r.fits && (!best || t < best.t)) best = { t, r, size };
        return r.fits;
    };
    const t = searchSmallestFit(probe, tolerancePx / Math.max(1, freeHead.pos * axisOf(head).total), null);
    if (t === null || t >= 1 || !best) return null;
    best.r.entries.set(head.id, { id: head.id, mode: 'window', size: best.size, pos: best.t * freeHead.pos });
    best.r.grown = { id: head.id, from: freeHead.size, to: best.size };
    return best.r;
}

const growsAsWindow = (head, freeHead) => !!head && !head.fixed && !!freeHead?.pos && freeHead.mode === 'window';

// Farthest pos along the window leg that keeps each side at (1 - steal) of `size`.
function stealLimit(p, size, steal) {
    const { legA, total } = legsOf(p);
    const { pLim } = axisOf(p);
    if (legA === 0) return pLim;
    const pA = legA / total;
    let k = 1;
    for (const axis of ['width', 'height']) {
        const span = p.preferred[axis] - p.min[axis];
        if (span > 0) k = Math.min(k, (p.preferred[axis] - (1 - steal) * size[axis]) / span);
    }
    return Math.min(pLim, pA * Math.max(0, Math.min(1, k)));
}

// A mosaic containing only thumbnails has nothing to display. Newest first; one that cannot fit as
// a window even with everyone else at the floor passes the spot to the next, and when none can, the
// all-thumbnail fit still beats overflowing.
function holdOneAsWindow(participants, run, free) {
    if ([...free.entries.values()].some(e => e.mode === 'window')) return free;
    if (participants.some(p => p.capAtThreshold || (p.fixed && p.mode === 'window'))) return free;
    for (const held of participants.filter(p => !p.fixed).sort(byRecency)) {
        const r = run(participants.map(p => (p === held ? { ...p, capAtThreshold: true } : p)));
        if (r.fits) return r;
    }
    return free;
}

// The user can ask for any thumbnail back, so a mosaic only holds while each member still fits at its
// threshold with the others at the floor. Members held for just this pass count as free, or the
// answer would flip once the hold ends and the last window in would bounce.
export function everyoneCanReturn(participants, fits) {
    const pool = participants.map(p => ({ ...p, fixed: p.immovable, capAtThreshold: false }));
    const rates = ratesOf(pool, 0);
    const opts = { restoreMarginPx: 0, allowRestore: false };
    return pool.every(back => back.fixed || fits(
        entriesAt(pool.map(p => (p === back ? { ...p, capAtThreshold: true } : p)), rates, 1, opts)
            .map(e => ({ id: e.id, width: e.size.width, height: e.size.height }))));
}

function allocateOnce(pool, fits, previousS, opts, slope, tolerancePx) {
    const rates = ratesOf(pool, slope);
    const at = s => entriesAt(pool, rates, s, opts);
    const probe = s => fits(at(s).map(e => ({ id: e.id, width: e.size.width, height: e.size.height })));

    const span = Math.max(1, ...pool.filter(p => !p.fixed).map(p => rates.get(p.id) * axisOf(p).total));
    const s = searchSmallestFit(probe, tolerancePx / span, previousS);
    const entries = new Map(at(s ?? 1).map(e => [e.id, e]));
    return { fits: s !== null, s: s ?? 1, entries };
}
