// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Shared constants for the extension

export const WINDOW_SPACING = 8;

// Limit on unique drag candidates retained after de-duplication, keeping the live nearest search
// cheap. A safeguard retaining the current layout, so no reachable one is lost.
export const MAX_DRAG_LAYOUTS = 48;
// Wall-clock limit for composition generation on drag start; a final guard against pathological
// window counts.
export const DRAG_LAYOUT_TIME_BUDGET_MS = 8;
// Counted, not timed: a clock limit can land the same windows in different layouts according to
// shell load. Sized so four windows always scan fully, both orientations included (24 orders x 6
// shapes).
export const LAYOUT_SEARCH_CANDIDATE_BUDGET = 192;
// A mirrored layout replaces the search's pick when it keeps windows at least this much closer
// on average; an exact tie leaves that pick alone.
export const LAYOUT_REFLECTION_MIN_GAIN_PX = 1;
// A Super+Arrow qualifies as an action only when it moves the focused window's center at least this
// far in the pressed direction; below it the key is a no-op.
export const KEYBOARD_RECOMPOSE_MIN_DISPLACEMENT_PX = 20;

export const WINDOW_VALIDITY_CHECK_INTERVAL_MS = 10;

export const TileZone = Object.freeze({
    NONE: 0,
    LEFT_FULL: 1,
    RIGHT_FULL: 2,
    TOP_LEFT: 3,
    TOP_RIGHT: 4,
    BOTTOM_LEFT: 5,
    BOTTOM_RIGHT: 6,
    FULLSCREEN: 7
});

// Zones lacking a side or half (NONE, FULLSCREEN) are omitted deliberately; a lookup miss yields
// undefined and never matches a real side.
export const ZONE_SIDE = Object.freeze({
    [TileZone.LEFT_FULL]: 'left',
    [TileZone.TOP_LEFT]: 'left',
    [TileZone.BOTTOM_LEFT]: 'left',
    [TileZone.RIGHT_FULL]: 'right',
    [TileZone.TOP_RIGHT]: 'right',
    [TileZone.BOTTOM_RIGHT]: 'right'
});

export const ZONE_HALF = Object.freeze({
    [TileZone.TOP_LEFT]: 'top',
    [TileZone.TOP_RIGHT]: 'top',
    [TileZone.BOTTOM_LEFT]: 'bottom',
    [TileZone.BOTTOM_RIGHT]: 'bottom'
});

// Reverse of ZONE_SIDE/ZONE_HALF: what each side can provide.
export const SIDE_ZONES = Object.freeze({
    left: { full: TileZone.LEFT_FULL, top: TileZone.TOP_LEFT, bottom: TileZone.BOTTOM_LEFT },
    right: { full: TileZone.RIGHT_FULL, top: TileZone.TOP_RIGHT, bottom: TileZone.BOTTOM_RIGHT }
});

// The quarter sharing a side with this one, i.e. the one adjoining it.
export const ZONE_VERTICAL_PAIR = Object.freeze({
    [TileZone.TOP_LEFT]: TileZone.BOTTOM_LEFT,
    [TileZone.BOTTOM_LEFT]: TileZone.TOP_LEFT,
    [TileZone.TOP_RIGHT]: TileZone.BOTTOM_RIGHT,
    [TileZone.BOTTOM_RIGHT]: TileZone.TOP_RIGHT
});

export const STARTUP_TILE_DELAY_MS = 300;

// Fallback size estimate for a born-maximized arrival with no recorded size.
export const BORN_SACRED_SIZE_RATIO = 0.8;

export const ANIMATION_DURATION_MS = 250;

// 'house' drives translation with HOUSE_CURVE on a Clutter.Timeline; 'clutter' keeps the
// built-in modes.
export const ANIMATION_EASING = 'house';
// House entrance curve (decel preset): fast start, no overshoot, quick settle.
export const HOUSE_CURVE = Object.freeze({ x1: 0.16, y1: 1, x2: 0.3, y2: 1 });
// A window already on screen must visibly travel from its old slot to the new one;
// the house curve fronts almost the whole move into the first frames and reads as a jump.
export const REFLOW_CURVE = Object.freeze({ x1: 0.25, y1: 0.1, x2: 0.25, y2: 1 });

export const MIN_WINDOW_WIDTH = 400;
export const MIN_WINDOW_HEIGHT = 100;
export const ABSOLUTE_MIN_HEIGHT = 100;

export const EDGE_TILING_THRESHOLD = 10;

export const REFUSAL_SHAKE_MS = 300;

export const POLL_INTERVAL_MS = 50;
export const DEBOUNCE_DELAY_MS = 500;
export const RETILE_DELAY_MS = 100;
export const GEOMETRY_CHECK_DELAY_MS = 10;
export const SAFETY_TIMEOUT_BUFFER_MS = 100;
// A move mark only has to outlive the window-added emission; capping it keeps a
// stale mark from reclassifying a later user drop.
export const WORKSPACE_MOVE_MARK_TTL_MS = 1000;
export const EDGE_TILE_RESTORE_DELAY_MS = 300;  // Delay to prevent false overflow during edge tile restoration
export const GEOMETRY_WAIT_MAX_ATTEMPTS = 100;   // Max attempts to wait for window geometry (100 * 10ms = 1s)
export const REVERSE_RESIZE_PROTECTION_MS = 1000; // Protection window after a resize, unmaximize or overflow settles
export const RESIZE_SETTLE_DELAY_MS = 150;       // Delay to let Mutter apply resize before retiling
export const RESIZE_SETTLE_MAX_ATTEMPTS = 4;     // Settle checks before the restored-size bridge is dropped anyway
export const RESIZE_SETTLE_TILE_THROTTLE_MS = 30; // Spacing between settle-path retiles; the settle path fires per ack
export const EDGE_TILE_EXIT_SUPPRESSION_MS = RETILE_DELAY_MS + RESIZE_SETTLE_DELAY_MS; // Matches removeTile's targetRestoredSize bridge
export const RESIZE_CLAMP_SETTLE_WINDOW_MS = 1500; // Window age below which a clamp is treated as the client still settling
export const RESIZE_CLAMP_VERIFY_DELAY_MS = 400; // Quiet time after a deferred clamp before the frame is committed as real
export const CONSTRAINT_REBALANCE_BURST_GAP_MS = 5000; // Longer than a clamp takes to be committed, so a loop still counts as one burst
export const RESIZE_CLAMP_MAX_WAIT_MS = 3000; // A frame that hasn't moved at all by now is a client ignoring the resize, not a slow one
export const RESIZE_CLAMP_SILENT_MAX_MS = 10000; // A client that hasn't drawn once in this long is hung, not slow
export const PIN_OVERFLOW_GRACE_MS = 300; // Overflow must survive this long before a pinned shape is dropped for good
export const ISRESIZING_FLAG_RESET_MS = 2;
// New windows emit both window-created and window-added, otherwise evaluating them twice. Skip a
// re-enqueue if this window was just evaluated.
export const DUPLICATE_EVALUATION_WINDOW_MS = 300;
export const FOCUS_VERDICT_MAX_WAIT_MS = 400;
// A maximize isolates on its size-changed; this is only for one whose confirmation never comes
// (unchanged size, or the notify::fullscreen backup arriving after the resize already landed).
export const SACRED_ENTER_CONFIRM_MAX_MS = 300;
// A sacred return tiles on the unmaximize's size-changed; a client this slow to ack gets tiled anyway.
export const SACRED_RETURN_CONFIRM_MAX_MS = 1500;

export const ANIMATION_DIFF_THRESHOLD = 10;

// Leeway for seeing a committed size as the ease's own echo; past it, the client picked the size
// itself.
export const EASE_TARGET_TOLERANCE_PX = 2;
// A sibling gets one commit per tick during a manual resize, so the landing ack can trail by a few.
export const REQUESTED_SIZE_HISTORY = 4;

// Fallback for when get_min_size() has no hint
export const SMART_RESIZE_MIN_WINDOW_WIDTH = 100;
export const SMART_RESIZE_MIN_WINDOW_HEIGHT = 100;
// The focused window can take this share of each other window's size (per side) to get closer to
// its preferred.
export const ALLOCATOR_FOCUS_STEAL_FRACTION = 0.15;

export const SLIDE_IN_OFFSET_PX = 100;
// An unmapped entrant holds the reflow so its slide and the push it causes start together.
export const ENTRANT_HOLD_MS = 250;
export const SLIDE_IN_FAILSAFE_MS = 1000;     // Re-check interval if a window's entrance never gets claimed
export const QUEUE_PROCESS_DELAY_MS = 100;   // Delay between processing window opening queue items (Mutter settling)

export const MINIATURE_TARGET_SIZE_PX = 512;  // Longest side of a miniaturized window
export const MINIATURE_MAX_SCALE = 0.9;  // Scale above which a thumbnail is barely smaller than its window
// With 2 the least recent window moves three times as fast along its axis as the most recent,
// so it's the first to cross into a thumbnail.
export const ALLOCATOR_MRU_RATE_SLOPE = 2;
// Buffer zone between becoming a thumbnail and returning; without it a window parked at the
// threshold toggles every few px of rounding.
export const MINIATURE_RESTORE_HYSTERESIS_PX = 24;
export const ALLOCATOR_RESIZE_THROTTLE_MS = 100;  // A live resize keeps the last allocation this long while it still fits
// The size allocator bisects its scale; a few px of slack left on the table is imperceptible,
// so this trades exact-pixel convergence for fewer _tile() probes.
export const FIT_SCALE_SEARCH_TOLERANCE_PX = 8;
// A restore at fitting-edge sizes leaves one or two arrangements, rarely the one that keeps
// windows where they were; this much off every thumbnail opens enough of them up.
export const RESTORE_THUMBNAIL_SHRINK_CAP_PX = 16;
export const RESTORE_THUMBNAIL_SHRINK_STEP_PX = 4;
// Below this much less movement, a shrink costs more than it buys: the thumbnails visibly lose
// size for a layout that looks the same.
export const RESTORE_SHRINK_MIN_GAIN_PX = 50;
export const MINIATURE_ICON_SIZE_PX = 64;     // Same size the Overview uses, so the icon can hand off without resizing
export const MINIATURE_ICON_FADE_START = 0.5;  // Point in the icon's flight where it starts fading in; a fraction since an interrupted restore shortens the flight
export const MINIATURE_ICON_FADE_OUT_MS = 90;  // Window is growing back underneath, so the icon has to clear out fast
export const MINIATURE_ANIM_MS = 250;
export const MINIATURE_FOCUS_GUARD_MS = 500;  // Block hover restore right after miniaturizing, since the pointer is still resting there
export const MINIATURE_HOVER_REST_MS = 300;  // How long the pointer must rest on a miniature before focus-follows-mouse restores it
export const DND_MINIATURE_RESTORE_DELAY_MS = 400;  // Dwell time over a miniature before a DnD hover triggers restore

// Compact the per-workspace swap history into a single canonical order op
// once it grows past this many entries (keeps replay cost bounded)
export const SWAP_OPS_COMPACT_THRESHOLD = 8;

// Transient stash at the bottom screen edge
export const STASH_VISIBLE_PX = 56;  // How much of a stashed window peeks above the edge
export const STASH_SCALE = 0.45;
export const STASH_TILT_DEG = -2;
export const STASH_SHARPEN = 0.8;  // Contrast given back to a stashed window's downscaled text; 0 is none
export const STASH_OVERLAP_PX = 24;  // Neighbours in the stash overlap by this much
export const STASH_SIDE_MARGIN_PX = 24;
// Experimental: minimizing a mosaic window parks it in the strip instead of hiding it.
export const MINIMIZE_TO_STASH = true;
export const STASH_ANIM_MS = 250;
export const STASH_DRAG_THRESHOLD_PX = 8;  // Pointer travel before a press on the stash becomes a drag
export const TRANSIENT_SWAP_DWELL_MS = 400;  // Hold over a member before a dragged transient offers to swap with it
export const TRANSIENT_SWAP_STILL_PX = 8;  // Pointer travel that restarts the swap dwell
export const TRANSIENT_COVER_HINT_DELAY_MS = 350;  // After the shell's open effect, before the cover hint starts
export const TRANSIENT_COVER_HINT_STEP_MS = 200;  // Cover hint fade in; its fade out takes twice this
export const TRANSIENT_COVER_HINT_HOLD_MS = 600;  // How long the cover hint stays at full strength
export const TRANSIENT_COVER_FADE_OPACITY = 128;  // Lowest opacity of the fade hint
export const TRANSIENT_COVER_FROST_OPACITY = 200;  // Lowest opacity of the frost hint; the blur does the rest
export const TRANSIENT_COVER_FROST_RADIUS = 12;  // Peak blur radius of the frost hint
export const RESIZE_EVICTION_DIM_BRIGHTNESS = -0.4;  // Darkening of the windows a resize release will send out
