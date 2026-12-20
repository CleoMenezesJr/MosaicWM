// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// One MRU-weighted scale sizes every window in a mosaic

import * as constants from './constants.js';

// A window shrinks by one scale on both axes, so it keeps its shape. The walk ends where the first
// axis reaches its min; going on would squash it.
const scaleAtMin = p => Math.min(1, Math.max(
    p.min.width / p.preferred.width, p.min.height / p.preferred.height));

// Travel in px of the longer side over the whole walk, so the search grid stays in px.
const legOf = p => Math.round((1 - scaleAtMin(p)) * Math.max(p.preferred.width, p.preferred.height));

const scaleAt = (p, pos) => 1 - (1 - scaleAtMin(p)) * Math.min(1, pos);

// Whichever axis reaches its threshold first stops the walk; past that the window leaves the mosaic
// instead of shrinking further.
export function limitOf(p) {
    if (legOf(p) === 0) return 0;
    const atThreshold = Math.max(p.threshold.width / p.preferred.width, p.threshold.height / p.preferred.height);
    return Math.max(0, Math.min(1, (1 - atThreshold) / (1 - scaleAtMin(p))));
}

export function sizeFor(p, pos) {
    if (legOf(p) === 0) return { ...p.preferred };
    const k = scaleAt(p, pos);
    return {
        width: Math.max(p.min.width, Math.round(p.preferred.width * k)),
        height: Math.max(p.min.height, Math.round(p.preferred.height * k)),
    };
}

const byRecency = (a, b) => (a.mruRank - b.mruRank) || (a.id - b.id);

// Age is normalized across the eligible windows, so the slope keeps the same meaning no matter the
// window count.
export function ratesOf(participants, slope) {
    const eligible = participants.filter(p => !p.fixed).sort(byRecency);
    const rates = new Map(participants.map(p => [p.id, 0]));
    const n = eligible.length;
    eligible.forEach((p, i) => rates.set(p.id, 1 + slope * (n > 1 ? i / (n - 1) : 0)));
    return rates;
}

function entriesAt(participants, rates, s) {
    return participants.map(p => {
        if (p.fixed) return { id: p.id, size: { ...p.current }, pos: null };
        const pos = Math.min(limitOf(p), p.maxPos ?? 1, s * rates.get(p.id));
        return { id: p.id, size: sizeFor(p, pos), pos };
    });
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
    slope = constants.ALLOCATOR_MRU_RATE_SLOPE,
    tolerancePx = constants.FIT_SCALE_SEARCH_TOLERANCE_PX,
    steal = 0,
}) {
    // The head-hold run starts from the s the free run found; they land within a step or two.
    let warm = previousS;
    const run = pool => {
        const result = allocateOnce(pool, fits, warm, slope, tolerancePx);
        if (result.fits) warm = result.s;
        return result;
    };
    const free = run(participants);
    if (!free.fits) return free;
    return holdHeadAtPreferred(participants, run) ?? growHead(participants, free, run, steal, tolerancePx) ?? free;
}

// With a shared s the newest always yields a little, even when the others could take all of it.
function holdHeadAtPreferred(participants, run) {
    const head = [...participants].sort(byRecency)[0];
    if (!head || head.fixed) return null;
    const r = run(participants.map(p => (p === head ? { ...p, fixed: true, current: p.preferred } : p)));
    return r.fits ? r : null;
}

// Short of preferred, the newest still takes what the others can spare: each gives at most `steal`
// of the size the shared s gave it, never past its threshold.
function growHead(participants, free, run, steal, tolerancePx) {
    const head = [...participants].sort(byRecency)[0];
    const freePos = free.entries.get(head?.id)?.pos;
    if (!head || head.fixed || steal <= 0 || !freePos) return null;

    const capped = participants.map(p => {
        if (p === head || p.fixed) return p;
        const k = scaleAt(p, free.entries.get(p.id).pos) * (1 - steal);
        return { ...p, maxPos: Math.max(0, (1 - k) / (1 - scaleAtMin(p))) };
    });
    let best = null;
    const probe = t => {
        const size = sizeFor(head, t * freePos);
        const r = run(capped.map(p => (p === head ? { ...p, fixed: true, current: size } : p)));
        if (r.fits && (!best || t < best.t)) best = { t, r, size };
        return r.fits;
    };
    const t = searchSmallestFit(probe, tolerancePx / Math.max(1, freePos * legOf(head)), null);
    if (t === null || t >= 1 || !best) return null;
    best.r.entries.set(head.id, { id: head.id, size: best.size, pos: best.t * freePos });
    best.r.grown = { id: head.id, from: free.entries.get(head.id).size, to: best.size };
    return best.r;
}

function allocateOnce(pool, fits, previousS, slope, tolerancePx) {
    const rates = ratesOf(pool, slope);
    const at = s => entriesAt(pool, rates, s);
    const probe = s => fits(at(s).map(e => ({ id: e.id, width: e.size.width, height: e.size.height })));

    const span = Math.max(1, ...pool.filter(p => !p.fixed).map(p => rates.get(p.id) * legOf(p)));
    const s = searchSmallestFit(probe, tolerancePx / span, previousS);
    const entries = new Map(at(s ?? 1).map(e => [e.id, e]));
    return { fits: s !== null, s: s ?? 1, entries };
}
