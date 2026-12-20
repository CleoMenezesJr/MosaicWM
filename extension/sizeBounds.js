// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
import * as constants from './constants.js';

// Bounds the allocator reads for one participant: what the client enforces, what the
// window wants, and the point where it leaves the mosaic.

// Neither preferred nor threshold may sit under what the client enforces, and a saved
// preferred can. Nor past the packing area, where an arrival held at it can't fit even alone.
export function windowSizeBounds({ min, saved, workArea, area }) {
    const natural = {
        width: Math.max(saved.width, min.width),
        height: Math.max(saved.height, min.height),
    };
    const preferred = {
        width: Math.max(Math.min(natural.width, area.width), min.width),
        height: Math.max(Math.min(natural.height, area.height), min.height),
    };

    // The floor comes from the screen, not from preferred, which is our own guess and drifts
    // between sessions. One scale on both axes keeps the shape the allocator walks along.
    const floorArea = constants.SMART_RESIZE_FLOOR_FRACTION * workArea.width * workArea.height;
    const k = Math.min(1, Math.sqrt(floorArea / (preferred.width * preferred.height)));
    const threshold = {
        width: Math.max(min.width, Math.round(preferred.width * k)),
        height: Math.max(min.height, Math.round(preferred.height * k)),
    };

    return { natural, preferred, min: { width: min.width, height: min.height }, threshold };
}
