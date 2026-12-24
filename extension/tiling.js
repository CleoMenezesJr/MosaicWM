// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Core mosaic tiling algorithm and layout management

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';

import * as Logger from './logger.js';
import * as constants from './constants.js';
import { ZONE_SIDE } from './constants.js';
import * as sizeAllocator from './sizeAllocator.js';
import * as WindowState from './windowState.js';
import { ComputedLayouts, MosaicModel } from './mosaicModel.js';
import { MosaicConstraints } from './mosaicConstraint.js';
import { rectOf } from './mosaicTileGroup.js';
import {
    IS_MINIATURE,
    MINIATURE_ANIM_KIND,
    MINIATURE_SCALE,
    MINIATURE_TARGET_POS,
    ANIMATING_MINIATURE,
    PENDING_MINIATURE,
    PRE_MINIATURE_SIZE,
} from './windowState.js';
import { getMiniatureSize, applyMiniatureActorState, animateMiniatureToTarget } from './miniature.js';
import { isWindowAlive, isWorkspaceAlive } from './liveness.js';
import { pickEvictee, pickLeastRecent, pickOppositeTile, areaShrank } from './transientPolicy.js';
import { frameMinSize, frameMaxSize } from './sizeHints.js';
import { windowSizeBounds } from './sizeBounds.js';
import { hasReliableSize, isFixedParticipant, isCappedParticipant, sizeAtLongestSide } from './sizeIntent.js';
import { getSlowDownFactor, monotonicNow } from './timing.js';
import { REFLOW_EASE } from './easing.js';

const POSITION_STABILITY_WEIGHT = 40;
// Tuning these two changes nothing on its own since they rank in tiers, never in one sum.
const GROUP_STABILITY_WEIGHT = 150;
// How much a hole in the middle counts against a layout whose window centers are close. The
// measured miniature-between-two-columns scene flips at 0.25, so this keeps a margin over it.
const HOLLOW_CENTER_WEIGHT = 0.3;

function rectCenter(r) {
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

// Two windows block each other when they overlap across the axis of travel.
function sharesLane(a, b, axis) {
    const cross = axis === 'x' ? 'y' : 'x';
    const span = axis === 'x' ? 'height' : 'width';
    return Math.abs(rectCenter(a)[cross] - rectCenter(b)[cross]) < (a[span] + b[span]) / 2;
}

function mirrorAxis(on, start, extent) {
    return on ? (pos, size) => 2 * start + extent - pos - size : pos => pos;
}

// Every ordered composition of n into 1..n groups (n=3 gives [3],[2,1],[1,2],[1,1,1]).
// A lazy generator on purpose: the count is 2^(n-1), so callers iterate under a time
// budget and stop early instead of materializing all of it for a huge window count.
export function* generateRowCompositions(n) {
    if (n <= 0) return;
    if (n === 1) { yield [1]; return; }

    function* build(remaining, groupsLeft, acc) {
        if (remaining === 0) {
            yield acc.slice();
            return;
        }
        if (groupsLeft === 0) return;
        // Reserve at least one window per remaining group so we never overshoot.
        const maxFirst = groupsLeft === 1 ? remaining : remaining - (groupsLeft - 1);
        for (let first = 1; first <= maxFirst; first++) {
            acc.push(first);
            yield* build(remaining - first, groupsLeft - 1, acc);
            acc.pop();
        }
    }
    for (let groups = 1; groups <= n; groups++)
        yield* build(n, groups, []);
}

// Mutter will not place a window outside the work area; it silently clamps. Land on the same
// spot it would, or the layout believes the window is somewhere it never was.
function clampToWorkArea(x, y, width, height, bounds) {
    if (!bounds) return { x, y };
    return {
        x: Math.max(bounds.x, Math.min(x, bounds.x + bounds.width - width)),
        y: Math.max(bounds.y, Math.min(y, bounds.y + bounds.height - height)),
    };
}

// Only _tile, computeDragLayouts and _mosaicWindowsAndArea apply this, so hand them the raw area
// or the wall gap doubles.
function packingArea(area) {
    const gap = constants.WINDOW_SPACING;
    return { x: area.x + gap, y: area.y + gap, width: area.width - 2 * gap, height: area.height - 2 * gap };
}

// Only what the allocation reads and the apply never writes back: frames and targets move as the
// apply settles, and MRU moves on focus alone, so neither may force a fresh search. A thumbnail's
// frame is the exception, since it never moves unless a late resize lands.
function allocationKey(participants, area) {
    const parts = participants.map(p => [
        p.id, p.mode, p.fixed ? 1 : 0,
        p.preferred.width, p.preferred.height, p.min.width, p.min.height, p.threshold.width, p.threshold.height,
        p.fixed ? `${p.current.width}x${p.current.height}` : '',
        p.mode === 'thumbnail' ? `${p.aspectRef.width}x${p.aspectRef.height}` : '',
    ].join(','));
    // Windows come in focus order, and focus alone must not cost the mosaic its answer.
    return `${area.x},${area.y},${area.width},${area.height}|${parts.sort().join(';')}`;
}

const cappedIds = participants => participants.filter(p => p.capAtThreshold).map(p => p.id).join();

const NO_ALLOCATION_OPTS = Object.freeze({ overrideSize: null, favorFocused: false, holdSize: null, without: null });

export const TilingManager = GObject.registerClass({
    GTypeName: 'MosaicTilingManager',
    Signals: {
        'mosaic-changed': { param_types: [GObject.TYPE_OBJECT] }, // Emitted when layout changes (param: workspace)
    },
}, class TilingManager extends GObject.Object {
    _init(_extension) {
        super._init();
        this.masks = new Set();
        this.tmp_swap = [];
        this.isDragging = false;
        // Live for the whole grab, unlike isDragging/masks, which only exist once startDrag runs. The
        // edge tile exit tiles before that point, and the layout can't move what the cursor is holding.
        this._grabbedWindowId = null;
        // Mirrors isDragging for a live manual resize; resizeHandler owns the toggle.
        this.isResizing = false;
        this.dragRemainingSpace = null;
        this._dragAllocationAllowed = true;
        // During a drag the drag layouts are the single source of truth for geometry: the cursor
        // picks one and the drop pins it, so a tile that places windows on its own fights them.
        this._dragLayoutHint = null;

        this._edgeTilingManager = null;
        this._drawingManager = null;
        this._animationsManager = null;
        this._windowingManager = null;
        this._extension = null;

        this._isSmartResizingBlocked = false;

        // Composition (windows-per-row shape) a deliberate drag/keyboard action pinned
        // per workspace, so a non-default layout survives the next re-tile. WeakMap since
        // it is keyed by workspace GObjects that come and go (like _workspaceSwaps).
        this._pinnedComposition = new WeakMap();
        this._activePinnedShape = null;
        this._activePinnedVertical = null;
        this._activePinnedWorkspace = null;

        // Per workspace:monitor, the last settled tile area and, while a shrink of it is still being
        // absorbed, the windows that shrink sent out.
        this._tileAreas = new Map();
        this._squeezes = new Map();

        // Layout cache to avoid redundant O(n!) permutation calculations
        this._lastLayoutHash = null;
        this._cachedTileResult = null;
        this._lastTiledOrder = null;
        // windowId -> levelIndex from the last committed tile pass
        this._lastGroupAssignment = null;
        this._lastTiledVertical = null;
        // The column packing that produced the last layout, as windows per row per column
        this._lastTiledShape = null;
        // The row packing that produced the last horizontal layout, as windows per row
        this._lastTiledRowCounts = null;
        // Shape and order above follow the placers' build order; this is the mirror over that
        // build, so replaying both reproduces what is on screen.
        this._lastTiledMirror = null;
        this._lastScreenOrder = null;
        // Whether the last committed pass ranked its order; an unranked one (fit check, drag)
        // is whatever arrival order happened to pack, not a settled state worth trusting.
        this._lastTileRanked = false;
        this._pinnedRolesUnchanged = false;
        this._skipStabilityForNextTile = false;

        // Swap/reorder operations live per workspace, keyed by Meta.Workspace via WeakMap
        // to avoid monkey-patching native GObjects (same reason windowState.js exists).
        this._workspaceSwaps = new WeakMap();

        this._tileCallCount = 0;
        this._perfDepth = 0;

        this._allocationOpts = NO_ALLOCATION_OPTS;
        // One slot per workspace and monitor area; a single shared slot gets evicted by every other
        // monitor's pass and the next one re-searches with whatever MRU focus left behind.
        this._allocationMemos = new WeakMap();
        this.isApplyingAllocation = false;
    }

    setEdgeTilingManager(manager) {
        this._edgeTilingManager = manager;
    }

    setExtension(extension) {
        this._extension = extension;
    }

    setDrawingManager(manager) {
        this._drawingManager = manager;
    }

    setAnimationsManager(manager) {
        this._animationsManager = manager;
    }

    // Only the outermost scope logs, so the passes an event triggers roll up into that event
    // instead of printing once per nested retile.
    measureEvent(label, fn) {
        const outer = this._perfDepth++ === 0;
        const calls = this._tileCallCount;
        const start = monotonicNow();
        try {
            return fn();
        } finally {
            this._perfDepth--;
            if (outer)
                Logger.log(`[PERF] ${label}: ${this._tileCallCount - calls} _tile calls, ${Math.round(monotonicNow() - start)}ms`);
        }
    }

    // Smart Resize sites only ever change width/height at the window's current
    // position, so x/y always come from the frame already read at the call site.
    // A first placement window doesn't have a real position yet, only wherever
    // Mutter happened to spawn it, so applying that here would move_resize_frame
    // it to that meaningless spot.
    //
    // deferToRetile: the allocation's apply calls this and the same tile pass then positions
    // the window right after with its own move_resize_frame combining the same size with the
    // window's real tiled position. Animating here too means two separate Wayland geometry requests
    // for the same window back to back: the first commit shows the resize at the
    // old spot, the second shows the push, reading as two sequential animations
    // instead of one. Skip the actual move+ease here and let that next pass be
    // the only one that touches the frame, since it already has the right size
    // (read from targetSmartResizeSize, set independently of this call).
    _animateResize(window, frame, width, height, deferToRetile = false) {
        if (deferToRetile || WindowState.get(window, 'pendingFirstPlacement')) return;
        this._animationsManager?.animateWindow(window, { x: frame.x, y: frame.y, width, height });
    }

    // The arriving window isn't always a pass's reference, so the shield lives on the window and
    // drops once its arrival resolves.
    _isArrivalPending(window) {
        return WindowState.get(window, 'arrivalPending') === true;
    }

    setWindowingManager(manager) {
        this._windowingManager = manager;
    }

    // Effective size: pending async sizes → model region → frame rect → saved sizes → fallback
    getEffectiveWindowSize(window) {
        const miniSize = getMiniatureSize(window);
        if (miniSize) return miniSize;

        const smartSize = WindowState.get(window, 'targetSmartResizeSize');
        if (smartSize) {
            return { width: smartSize.width, height: smartSize.height };
        }

        const restoredSize = WindowState.get(window, 'targetRestoredSize');
        if (restoredSize) {
            return { width: restoredSize.width, height: restoredSize.height };
        }

        const modelOrFrameSize = this._getSizeFromModelOrFrame(window);
        if (modelOrFrameSize) {
            return modelOrFrameSize;
        }

        const preferred = WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize');
        if (preferred) {
            return { width: preferred.width, height: preferred.height };
        }

        return {
            width: constants.SMART_RESIZE_MIN_WINDOW_WIDTH,
            height: constants.SMART_RESIZE_MIN_WINDOW_HEIGHT,
        };
    }

    // With the overview open Mutter drops our moves, so the frame is stale by
    // construction; the last computed region is what the layout actually decided.
    _getSizeFromModelOrFrame(window) {
        const region = MosaicModel.regionFor(window);
        if (region && region.width > 0 && region.height > 0) {
            return { width: region.width, height: region.height };
        }

        const frame = window.get_frame_rect();
        if (frame.width > 0 && frame.height > 0) {
            return { width: frame.width, height: frame.height };
        }

        return null;
    }

    // Libadwaita apps report 100px via get_min_size but enforce 360px.
    getWindowMinimumSize(window) {
        let baseW = constants.SMART_RESIZE_MIN_WINDOW_WIDTH;
        let baseH = constants.SMART_RESIZE_MIN_WINDOW_HEIGHT;

        const hint = frameMinSize(window);
        if (hint) {
            baseW = Math.max(hint.width, baseW);
            baseH = Math.max(hint.height, baseH);
        }

        const actualMinW = WindowState.get(window, 'actualMinWidth');
        const actualMinH = WindowState.get(window, 'actualMinHeight');
        if (actualMinW) baseW = Math.max(actualMinW, baseW);
        if (actualMinH) baseH = Math.max(actualMinH, baseH);

        return { width: baseW, height: baseH };
    }

    // Stamp when a shrink target is applied so the clamp detector can tell "hasn't shrunk yet"
    // (transient) from "won't shrink" (a real minimum), keyed off the target, not the window's age.
    _setSmartResizeTarget(window, size) {
        const frame = window.get_frame_rect();
        WindowState.set(window, 'targetSmartResizeSize', { width: size.width, height: size.height });
        WindowState.set(window, 'targetSmartResizeFrom', { width: frame.width, height: frame.height });
        WindowState.set(window, 'targetSmartResizeSetAt', monotonicNow());
    }

    getWindowMaximumSize(window) {
        return frameMaxSize(window);
    }

    createMask(window) {
        const id = window.id !== undefined ? window.id : (window.get_id ? window.get_id() : null);
        if (id !== null) {
            this.masks.add(id);
        }
    }

    destroyMasks() {
        if (this._drawingManager) {
            this._drawingManager.removeBoxes();
        }
        if (!this.isDragging) {
            this.masks.clear();
        }
    }

    getMask(window) {
        const id = window.id !== undefined ? window.id : (window.get_id ? window.get_id() : null);
        if(id !== null && this.masks.has(id))
            return new Mask(window);
        return window;
    }

    enableDragMode(remainingSpace = null) {
        this.isDragging = true;
        this.dragRemainingSpace = remainingSpace;
        this._dragAllocationAllowed = true;
    }

    setDragAllocationAllowed(allowed) {
        this._dragAllocationAllowed = allowed;
    }

    setGrabbedWindow(window) {
        this._grabbedWindowId = window ? window.get_id() : null;
    }

    get grabbedWindowId() {
        return this._grabbedWindowId;
    }

    disableDragMode() {
        this.isDragging = false;
        this.dragRemainingSpace = null;
        this._dragAllocationAllowed = true;
        this._dragLayoutHint = null;
        this.invalidateLayoutCache();
    }

    setDragLayoutHint(layout) {
        this._dragLayoutHint = layout?.permOrder?.length
            ? { order: layout.permOrder, shape: layout.shape }
            : null;
    }

    setDragRemainingSpace(space) {
        this._lastEdgePreview = null;
        this.dragRemainingSpace = space;
    }

    clearDragRemainingSpace() {
        this.dragRemainingSpace = null;
    }

    // What an edge preview drew is what the drop has to keep; the resting pass that follows would
    // otherwise rank a different order for the same windows and move everything the user just saw.
    _rememberEdgePreview(workspace, tile_info) {
        if (!this.isDragging || !this.dragRemainingSpace || !(tile_info?.levels?.length > 0)) return;
        this._lastEdgePreview = {
            workspace,
            shape: tile_info.levels.map(lv => lv.windows.length),
            order: tile_info.levels.flatMap(lv => lv.windows.map(w => w.id)),
            vertical: !!tile_info.vertical,
        };
    }

    pinEdgePreview(workspace) {
        const preview = this._lastEdgePreview;
        this._lastEdgePreview = null;
        if (preview?.workspace === workspace)
            this.pinComposition(workspace, preview.shape, preview.order, preview.vertical);
    }

    invalidateLayoutCache() {
        this._lastLayoutHash = null;
        this._cachedTileResult = null;
    }

    _extractLayoutPositions(tile_info) {
        const positions = [];

        if (!tile_info.vertical) {
            let y = tile_info.y;
            for (const level of tile_info.levels) {
                let x = level.x;
                for (const win of level.windows) {
                    const drawX = win.targetX !== undefined ? win.targetX : x;
                    const drawY = win.targetY !== undefined ? win.targetY : y;

                    positions.push({ id: win.id, x: drawX, y: drawY, width: win.width, height: win.height });
                    x += win.width + constants.WINDOW_SPACING;
                }
                y += level.height + constants.WINDOW_SPACING;
            }
        } else {
            let x = tile_info.x;
            for (const level of tile_info.levels) {
                let y = level.y;
                for (const win of level.windows) {
                    const drawX = win.targetX !== undefined ? win.targetX : x;
                    const drawY = win.targetY !== undefined ? win.targetY : y;

                    positions.push({ id: win.id, x: drawX, y: drawY, width: win.width, height: win.height });
                    y += win.height + constants.WINDOW_SPACING;
                }
                x += level.width + constants.WINDOW_SPACING;
            }
        }

        return positions;
    }

    // Stack the drag layout vertically once a window is too tall/wide to sit in a row, or on
    // a portrait work area where columns fit better than rows.
    _useVerticalForDrag(windowDescriptors, workArea) {
        let maxHeight = 0, maxWidth = 0;
        for (const w of windowDescriptors) {
            maxHeight = Math.max(maxHeight, w.height);
            maxWidth = Math.max(maxWidth, w.width);
        }
        const isNarrow = workArea.width < workArea.height;
        const tooWide = maxWidth > workArea.width * 0.9;
        const tooTall = maxHeight > workArea.height * 0.65;
        return tooTall || isNarrow || tooWide;
    }

    // The windows that stay put have to hold the order they are on screen, not the stacking
    // order the caller hands over: on a tight layout that one is the composition that does not fit.
    _inTiledOrder(windows) {
        const order = this._lastScreenOrder ?? this._lastTiledOrder;
        if (!order) return windows;
        const rank = new Map(order.map((id, i) => [id, i]));
        return [...windows].sort((a, b) =>
            (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity));
    }

    computeDragLayouts(windowDescriptors, rawArea, draggedId) {
        const workArea = packingArea(rawArea);
        const spacing = constants.WINDOW_SPACING;
        const startTime = GLib.get_monotonic_time();

        // Whatever orientation _tile will settle on: built the other way round every shape
        // overflows and the drag ends up with an empty list, so nothing ever previews.
        const useVertical = this._orientationFor(windowDescriptors, workArea);

        const n = windowDescriptors.length;
        const dragged = windowDescriptors.find(w => w.id === draggedId);
        if (!dragged) return [];
        const others = this._inTiledOrder(windowDescriptors.filter(w => w.id !== draggedId));

        const layouts = [];
        const seenPositions = new Set();
        let shapeCount = 0;

        outer:
        for (const shape of generateRowCompositions(n)) {
            // Budget check per shape too, since the generator is lazy and stopping here
            // caps generation (2^(n-1)) not just the inner loop.
            if ((GLib.get_monotonic_time() - startTime) / 1000 > constants.DRAG_LAYOUT_TIME_BUDGET_MS)
                break;
            shapeCount++;
            // Put the dragged window at each position; keep the others in their stable order.
            for (let pos = 0; pos < n; pos++) {
                const ordered = [...others];
                ordered.splice(pos, 0, dragged);

                const result = this._placeByShape(ordered, workArea, spacing, shape, useVertical);
                if (result.overflow) continue;

                const positions = this._extractLayoutPositions(result);
                const draggedPos = positions.find(p => p.id === draggedId);
                if (!draggedPos) continue;

                const snapKey = `${Math.round(draggedPos.x / 50)},${Math.round(draggedPos.y / 50)}`;
                if (seenPositions.has(snapKey)) continue;
                seenPositions.add(snapKey);

                layouts.push({
                    draggedRect: draggedPos,
                    positions,
                    permOrder: ordered.map(w => w.id),
                    shape,
                    vertical: useVertical,
                });

                if (layouts.length >= constants.MAX_DRAG_LAYOUTS) break outer;
            }
        }

        Logger.log(`computeDragLayouts: ${shapeCount} shapes, ${layouts.length} unique positions for window ${draggedId} in ${((GLib.get_monotonic_time() - startTime) / 1000).toFixed(1)}ms`);
        return layouts;
    }

    applyDragLayout(positions, workspace, monitor) {
        const meta_windows = this._windowingManager.getMonitorWorkspaceWindows(workspace, monitor);

        if (this._drawingManager) {
            this._drawingManager.removeBoxes();
        }

        for (const pos of positions) {
            if (this.masks.has(pos.id)) {
                if (this._drawingManager) {
                    this._drawingManager.rect(pos.x, pos.y, pos.width, pos.height);
                }
                continue;
            }

            const window = meta_windows.find(w => w.get_id() === pos.id);
            if (!window) continue;

            if (WindowState.get(window, IS_MINIATURE)) {
                this._applyDragLayoutMiniature(window, pos);
            } else {
                this._applyDragLayoutWindow(window, pos);
            }
        }
    }

    _applyDragLayoutMiniature(window, pos) {
        const actor = window.get_compositor_private();
        if (actor && !actor.is_destroyed()) {
            const sc = WindowState.get(window, MINIATURE_SCALE) ?? 1;
            animateMiniatureToTarget(actor, window, sc, pos.x, pos.y,
                constants.ANIMATION_DURATION_MS, this._animationsManager);
        }
        // MosaicLayoutStrategy reads ComputedLayouts for the overview region, so keep it in sync.
        ComputedLayouts.set(window, { x: pos.x, y: pos.y, width: pos.width, height: pos.height });
    }

    _applyDragLayoutWindow(window, pos) {
        const currentRect = window.get_frame_rect();
        const posChanged = Math.abs(currentRect.x - pos.x) > 5 || Math.abs(currentRect.y - pos.y) > 5;
        const sizeChanged = Math.abs(currentRect.width - pos.width) > 5 || Math.abs(currentRect.height - pos.height) > 5;
        if (!posChanged && !sizeChanged) return;

        WindowState.set(window, 'isConstrainedByMosaic', true);
        // Same actor-measured continuity as WindowDescriptor.draw: start the ease from
        // where the window really is, and end it where mutter really put it.
        const actor = window.get_compositor_private();
        const alive = actor && !actor.is_destroyed();
        const visualX = alive ? actor.x + actor.translation_x : 0;
        const visualY = alive ? actor.y + actor.translation_y : 0;
        Logger.log(`applyDragLayout: id=${pos.id}, target=(${pos.x},${pos.y}), current=(${currentRect.x},${currentRect.y})`);
        MosaicConstraints.moveThenCommit(window, { x: pos.x, y: pos.y, width: pos.width, height: pos.height });
        if (actor && !actor.is_destroyed()) {
            actor.set_translation(visualX - actor.x, visualY - actor.y, 0);
            actor.ease({
                translation_x: 0,
                translation_y: 0,
                opacity: 255,
                duration: Math.ceil(constants.ANIMATION_DURATION_MS * getSlowDownFactor()),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        }
    }

    // Stage a pairwise swap to be applied on the next workspace tile.
    // No-op if the same pair was just staged in reverse order (toggle protection).
    setTmpSwap(id1, id2) {
        if (id1 === id2 || (this.tmp_swap[0] === id2 && this.tmp_swap[1] === id1))
            return;
        this.tmp_swap = [id1, id2];
    }

    clearTmpSwap() {
        this.tmp_swap = [];
    }

    applyTmpSwap(workspace) {
        if (!this._workspaceSwaps.has(workspace))
            this._workspaceSwaps.set(workspace, []);

        if (this.tmp_swap.length !== 0)
            this._workspaceSwaps.get(workspace).push(this.tmp_swap);
    }

    applySwaps(workspace, array) {
        const swaps = this._workspaceSwaps.get(workspace);
        if (!swaps || swaps.length === 0) return;

        const getId = w => w.id !== undefined ? w.id : w.get_id();
        for (const op of swaps) {
            if (Array.isArray(op) && op[0] === 'order') {
                const order = op[1];
                array.sort((a, b) => {
                    const idxA = order.indexOf(getId(a));
                    const idxB = order.indexOf(getId(b));
                    return (idxA === -1 ? Infinity : idxA) - (idxB === -1 ? Infinity : idxB);
                });
            } else {
                this._swapElements(array, op[0], op[1]);
            }
        }

        // Compact to a single order op, since replaying all swaps per tile grows unbounded over a session.
        if (swaps.length > constants.SWAP_OPS_COMPACT_THRESHOLD) {
            this._workspaceSwaps.set(workspace, [['order', array.map(getId)]]);
        }
    }

    applyTmp(array) {
        if(this.tmp_swap.length !== 0) {
            this._swapElements(array, this.tmp_swap[0], this.tmp_swap[1]);
        }
    }

    applyOrderOp(workspace, permOrder) {
        if (!this._workspaceSwaps.has(workspace))
            this._workspaceSwaps.set(workspace, []);
        const swaps = this._workspaceSwaps.get(workspace);
        const filtered = swaps.filter(op => !(Array.isArray(op) && op[0] === 'order'));
        filtered.push(['order', permOrder]);
        this._workspaceSwaps.set(workspace, filtered);
        // Pre-drag positions still in snapshot next call; stability heuristic would revert this order.
        this._skipStabilityForNextTile = true;
    }

    // Persist a chosen composition for the workspace. Ordering rides the existing order-op
    // path; only the shape is new. Honored by _tile until the window count changes or the
    // shape stops fitting. vertical is the axis the shape was verified against (see
    // _orientationFor for why that can't just be re-derived on the next pass).
    pinComposition(workspace, shape, order, vertical) {
        this._pinnedComposition.set(workspace, { count: order.length, shape, vertical });
        Logger.log(`pinComposition: pinned shape [${shape.join(',')}] for ${order.length} windows`);
        this.applyOrderOp(workspace, order);
    }

    // Pick the composition that moves the focused window's center farthest in `direction`.
    // Returns { shape, order, displacement } or null if nothing beats the min threshold.
    // Only mosaic windows take part; edge-tiled ones keep their fixed regions and would
    // otherwise inflate n and make the real tile's window count mismatch the pin. The mosaic
    // lives in the space the edge tiles leave over, so measure against that.
    _mosaicWindowsAndArea(workspace, monitor) {
        let meta_windows = this._windowingManager.getMonitorWorkspaceWindows(workspace, monitor);
        let workArea = workspace.get_work_area_for_monitor(monitor);
        if (this._edgeTilingManager) {
            const edgeTiled = this._edgeTilingManager.getEdgeTiledWindows(workspace, monitor);
            if (edgeTiled.length > 0) {
                const edgeIds = edgeTiled.map(s => s.window.get_id());
                meta_windows = meta_windows.filter(w => !edgeIds.includes(w.get_id()));
                workArea = this._edgeTilingManager.calculateRemainingSpace(workspace, monitor);
            }
        }
        return { meta_windows, workArea: packingArea(workArea) };
    }

    bestRecomposition(workspace, monitor, focusedWindow, direction) {
        const startTime = GLib.get_monotonic_time();
        const { meta_windows, workArea } = this._mosaicWindowsAndArea(workspace, monitor);

        const descriptors = this.windowsToDescriptors(meta_windows, monitor, focusedWindow);
        const n = descriptors.length;
        if (n < 2) return null;

        // Same reason as the drag path: off the orientation _tile picks every shape overflows
        // and the search returns null without a word.
        const useVertical = this._orientationFor(descriptors, workArea);

        const focused = descriptors.find(w => w.id === focusedWindow.get_id());
        if (!focused) return null;
        const others = this._inTiledOrder(descriptors.filter(w => w.id !== focusedWindow.get_id()));
        const sign = direction === 'right' || direction === 'down' ? 1 : -1;
        const axis = direction === 'left' || direction === 'right' ? 'x' : 'y';

        const current = new Map(meta_windows.map(mw => [mw.get_id(), rectCenter(MosaicModel.geometryOf(mw))]));
        if (!current.has(focused.id)) return null;

        return this._searchRecomposition({
            focusedId: focusedWindow.get_id(), focused, others, workArea, useVertical,
            n, sign, axis, current, startTime,
        });
    }

    // One press is one step: the candidate passing the fewest neighbors wins, so you can
    // reach a middle slot.
    _searchRecomposition({ focusedId, focused, others, workArea, useVertical, n, sign, axis, current, startTime }) {
        const spacing = constants.WINDOW_SPACING;
        let best = null;

        for (const shape of generateRowCompositions(n)) {
            // Same budget as the drag path, since the generator is lazy and n can be large.
            if ((GLib.get_monotonic_time() - startTime) / 1000 > constants.DRAG_LAYOUT_TIME_BUDGET_MS)
                break;
            for (let pos = 0; pos < n; pos++) {
                const ordered = [...others];
                ordered.splice(pos, 0, focused);
                const result = this._placeByShape(ordered, workArea, spacing, shape, useVertical);
                if (result.overflow) continue;
                const step = this._recompositionStep(this._extractLayoutPositions(result), focusedId, sign, axis, current);
                if (step && (!best || this._smallerStep(step, best)))
                    best = { ...step, shape, order: ordered.map(w => w.id), vertical: useVertical };
            }
        }
        return best;
    }

    _recompositionStep(positions, focusedId, sign, axis, current) {
        const fp = positions.find(p => p.id === focusedId);
        if (!fp) return null;
        const from = current.get(focusedId);
        const to = rectCenter(fp);
        const displacement = sign * (to[axis] - from[axis]);
        if (displacement < constants.KEYBOARD_RECOMPOSE_MIN_DISPLACEMENT_PX) return null;

        // A neighbor is passed when it starts ahead by a margin and ends behind by that margin,
        // so joining its column or a recentering shift isn't a step past it. Without the lane
        // check, a window in the next column counts on an up/down press.
        const margin = constants.KEYBOARD_RECOMPOSE_MIN_DISPLACEMENT_PX;
        let passed = 0, othersMoved = 0;
        for (const p of positions) {
            const was = current.get(p.id);
            if (p.id === focusedId || !was) continue;
            const now = rectCenter(p);
            if (sharesLane(p, fp, axis) && sign * (was[axis] - from[axis]) > margin && sign * (now[axis] - to[axis]) < -margin) passed++;
            othersMoved += Math.hypot(now.x - was.x, now.y - was.y);
        }
        return { passed, othersMoved, displacement };
    }

    // A candidate that overtakes nobody ranks last, even when it moved that way.
    _smallerStep(a, b) {
        const rank = s => (s.passed === 0 ? Infinity : s.passed);
        if (rank(a) !== rank(b)) return rank(a) < rank(b);
        if (a.othersMoved !== b.othersMoved) return a.othersMoved < b.othersMoved;
        return a.displacement < b.displacement;
    }

    _swapElements(array, id1, id2) {
        const index1 = array.findIndex(w => w.id === id1);
        const index2 = array.findIndex(w => w.id === id2);

        if (index1 === -1 || index2 === -1)
            return;

        const tmp = array[index1];
        array[index1] = array[index2];
        array[index2] = tmp;
    }

    checkValidity(monitor, workspace, window, strict) {
        if (monitor !== null &&
            window.wm_class !== null &&
            isWindowAlive(window) &&
            workspace.list_windows().length !== 0 &&
            (strict ? !window.is_hidden() : !window.minimized)
        ) {
            return true;
        } else {
            return false;
        }
    }

    _createDescriptor(meta_window, monitor, index, reference_window) {
        if(reference_window)
            if(meta_window.get_id() === reference_window.get_id())
                return new WindowDescriptor(meta_window, index, this._animationsManager);

        if( this._windowingManager.isExcluded(meta_window) ||
            meta_window.get_monitor() !== monitor ||
            this._windowingManager.isMaximizedOrFullscreen(meta_window))
            return false;
        return new WindowDescriptor(meta_window, index, this._animationsManager);
    }

    windowsToDescriptors(meta_windows, monitor, reference_window) {
        const descriptors = [];
        for(let i = 0; i < meta_windows.length; i++) {
            const descriptor = this._createDescriptor(meta_windows[i], monitor, i, reference_window);
            if(descriptor)
                descriptors.push(descriptor);
        }
        return descriptors;
    }

    _snapshotPermutation(a) {
        return [...a];
    }

    _heuristicOrderings(arr) {
        const byAreaDesc = [...arr].sort((a, b) => (b.width * b.height) - (a.width * a.height));
        const byAreaAsc = [...arr].sort((a, b) => (a.width * a.height) - (b.width * b.height));
        const byWidthDesc = [...arr].sort((a, b) => b.width - a.width);
        const byHeightDesc = [...arr].sort((a, b) => b.height - a.height);
        const candidates = [arr, byAreaDesc, byAreaAsc, byWidthDesc, byHeightDesc];
        if (this._positionSnapshot) {
            const byPosX = [...arr].sort((a, b) => {
                const sa = this._positionSnapshot.get(a.id);
                const sb = this._positionSnapshot.get(b.id);
                return (sa?.cx ?? 0) - (sb?.cx ?? 0);
            });
            candidates.push(byPosX);
        }
        return candidates;
    }

    *_generatePermutations(arr, maxPermutations = 120) {
        if (arr.length <= 1) {
            yield arr;
            return;
        }
        if (arr.length === 2) {
            yield arr;
            yield [arr[1], arr[0]];
            return;
        }

        // Use heuristic orderings for 6+ windows
        if (arr.length >= 6) {
            yield* this._heuristicOrderings(arr);
            return;
        }

        let count = 0;
        const self = this;
        function* heap(n, a) {
            if (count >= maxPermutations) return;
            if (n === 1) {
                count++;
                yield self._snapshotPermutation(a);
                return;
            }
            for (let i = 0; i < n; i++) {
                yield* heap(n - 1, a);
                if (count >= maxPermutations) return;
                if (n % 2 === 0) {
                    [a[i], a[n - 1]] = [a[n - 1], a[i]];
                } else {
                    [a[0], a[n - 1]] = [a[n - 1], a[0]];
                }
            }
        }
        yield* heap(arr.length, [...arr]);
    }

    *_candidateOrders(windows) {
        yield* this._preservingCandidates(windows);
        yield* this._generatePermutations(windows);
    }

    // Stacking two windows would beat side by side on a 16:9 if both axes shared one scale,
    // the opposite of what a wide screen asks for.
    _pairwiseDensity(centers, workArea) {
        let maxPair = 0, sum = 0, pairs = 0;
        for (let i = 0; i < centers.length; i++) {
            for (let j = i + 1; j < centers.length; j++) {
                const d = Math.hypot(
                    (centers[i].x - centers[j].x) / workArea.width,
                    (centers[i].y - centers[j].y) / workArea.height);
                maxPair = Math.max(maxPair, d);
                sum += d;
                pairs++;
            }
        }
        return { maxPair, meanPair: pairs ? sum / pairs : 0 };
    }

    // A pool holding anything that fits drops the overflowing ones first, so these only ever
    // compete against each other; unscored, that comparison is a coin flip.
    _scoreLayout(tileResult, workArea) {
        if (!tileResult) return null;

        const centers = [];
        for (const level of tileResult.levels) {
            for (const w of level.windows) {
                centers.push({
                    x: (w.targetX ?? level.x) + w.width / 2,
                    y: (w.targetY ?? level.y) + w.height / 2,
                });
            }
        }
        if (centers.length === 0) return null;

        const { maxPair, meanPair } = this._pairwiseDensity(centers, workArea);

        let minX = Infinity, minY = Infinity, maxX = 0, maxY = 0;
        for (const c of centers) {
            minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x);
            minY = Math.min(minY, c.y); maxY = Math.max(maxY, c.y);
        }
        const centerDist = Math.hypot(
            (minX + maxX) / 2 - (workArea.x + workArea.width / 2),
            (minY + maxY) / 2 - (workArea.y + workArea.height / 2));
        const maxDist = Math.hypot(workArea.width, workArea.height) / 2;

        // Bounding box area is gone on purpose: a long thin strip has less area than a square
        // block, so it rewarded exactly the most spread out arrangement.
        const hollow = this._hollowCenter(tileResult, workArea);
        return {
            maxPair, meanPair, hollow,
            density: maxPair + HOLLOW_CENTER_WEIGHT * hollow,
            centralization: 1 - centerDist / maxDist,
        };
    }

    // A shallow level leaves bare screen beside it, which is a lone miniature parked between two
    // full columns. Pairwise distance can't see it: the miniature sitting there keeps centers close.
    _hollowCenter(tileResult, workArea) {
        const levels = tileResult.levels;
        if (levels.length < 3) return 0;

        const vertical = !!tileResult.vertical;
        const axis = vertical ? workArea.width : workArea.height;
        const origin = (vertical ? workArea.x : workArea.y) + axis / 2;
        const boxes = levels.map(lv => this._levelBox(lv));
        const depth = b => (vertical ? b.y1 - b.y0 : b.x1 - b.x0);
        const along = b => (vertical ? (b.x0 + b.x1) / 2 : (b.y0 + b.y1) / 2);
        const deepest = Math.max(...boxes.map(depth));

        let hollow = 0;
        for (const b of boxes) {
            // An overflowing level sits past the edge, where the raw weight goes negative and
            // would pay a layout for shoving its shallowest level off screen.
            const centered = Math.max(0, 1 - Math.abs(along(b) - origin) / (axis / 2));
            hollow += (deepest - depth(b)) * centered;
        }

        return hollow / (vertical ? workArea.height : workArea.width);
    }

    _levelBox(level) {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const w of level.windows) {
            const x = w.targetX ?? level.x;
            const y = w.targetY ?? level.y;
            x0 = Math.min(x0, x); y0 = Math.min(y0, y);
            x1 = Math.max(x1, x + w.width); y1 = Math.max(y1, y + w.height);
        }
        return { x0, y0, x1, y1 };
    }

    // Reward a layout that leaves windows near where they already sat, so a retile doesn't
    // shuffle everything for a marginal geometric gain.
    _positionStabilityBonus(tileResult, workArea) {
        const mean = this._meanDisplacement(tileResult);
        if (mean === null) return 0;

        const maxDiag = Math.hypot(workArea.width, workArea.height);
        return (1 - Math.min(1, mean / maxDiag)) * POSITION_STABILITY_WEIGHT;
    }

    _meanDisplacement(tileResult, mirror = null) {
        if (!this._positionSnapshot) return null;

        let totalDisp = 0;
        let count = 0;
        for (const level of tileResult.levels) {
            for (const w of level.windows) {
                // A window mid-restore is already scaling back up, so its frame no longer reports
                // the slot the user last saw it in; the anchor does.
                const snap = this._restoreAnchor?.id === w.id
                    ? this._restoreAnchor : this._positionSnapshot.get(w.id);
                if (!snap) continue;
                const c = this._windowCenter(w, level, mirror);
                totalDisp += Math.hypot(c.x - snap.cx, c.y - snap.cy);
                count++;
            }
        }
        return count === 0 ? null : totalDisp / count;
    }

    _windowCenter(w, level, mirror) {
        const x = (w.targetX ?? level.x) + w.width / 2;
        const y = (w.targetY ?? level.y) + w.height / 2;
        if (!mirror) return { x, y };
        return { x: mirror.x ? mirror.cx - x : x, y: mirror.y ? mirror.cy - y : y };
    }

    // Pairs, not level indices: a column inserted at the front renumbers everyone and fakes a regroup.
    _coMembershipPairs(levels, allowed = null) {
        const pairs = new Set();
        for (const level of levels) {
            const ids = level.windows.map(w => w.id)
                .filter(id => !allowed || allowed.has(id))
                .sort((a, b) => a - b);
            for (let i = 0; i < ids.length; i++) {
                for (let j = i + 1; j < ids.length; j++)
                    pairs.add(`${ids[i]}:${ids[j]}`);
            }
        }
        return pairs;
    }

    _survivingPairs(pairs, alive) {
        const kept = new Set();
        for (const p of pairs) {
            const [a, b] = p.split(':');
            if (alive.has(Number(a)) && alive.has(Number(b))) kept.add(p);
        }
        return kept;
    }

    // Prefer permutations where windows stay in the same column/shelf as last time.
    _groupStabilityBonus(tileResult) {
        if (!this._lastGroupAssignment) return 0;

        // Only windows on both sides can regroup; charging a newcomer's pairs makes the sparsest join cheapest.
        const tracked = this._lastGroupAssignment.ids;
        const alive = new Set(tileResult.levels
            .flatMap(l => l.windows.map(w => w.id))
            .filter(id => tracked.has(id)));
        if (alive.size < 2) return 0;

        const now = this._coMembershipPairs(tileResult.levels, alive);
        // Nothing closed, so every recorded pair still has both ends and needs no filtering.
        const prev = alive.size === tracked.size
            ? this._lastGroupAssignment.pairs
            : this._survivingPairs(this._lastGroupAssignment.pairs, alive);

        let changed = 0;
        for (const p of prev) if (!now.has(p)) changed++;
        for (const p of now) if (!prev.has(p)) changed++;

        // Both sets are subsets of the pairs over alive, so the clamp is just belt and braces.
        const totalPairs = (alive.size * (alive.size - 1)) / 2;
        return (1 - Math.min(1, changed / totalPairs)) * GROUP_STABILITY_WEIGHT;
    }

    _scoreOrder(perm, workArea, place, currentIds) {
        const result = place.call(this, perm, workArea, constants.WINDOW_SPACING);
        const score = this._scoreLayout(result, workArea);
        const fits = !result.overflow;

        // Displacement is well defined whether or not the layout fits. Gate this on fits and an
        // all-overflowing pool ties at zero, handing the pick to whatever the scan reaches first.
        const position = this._positionStabilityBonus(result, workArea);
        const group = this._groupStabilityBonus(result);
        const sameOrder = perm.length === currentIds.length &&
            perm.every((w, i) => w.id === currentIds[i]);

        return { score, position, group, sameOrder, fits };
    }

    // The band hangs off the tightest layout on offer, not off a running best: chained in-band
    // hops walk the pick downhill and make it depend on the scan order. A settling pass skips
    // the filter outright: two orders inside the same shape can differ by far more than any
    // band worth keeping, and _beatsCandidate already carries density as its last tiebreak.
    _bandFinalists(pool, settling) {
        const scored = pool.filter(s => s.score);
        if (settling) return scored.length ? scored : pool;

        const tightest = scored.length
            ? Math.min(...scored.map(s => s.score.density)) : Infinity;
        const band = scored.filter(s => s.score.density <= tightest);
        // Nothing scored because nothing fit, so stability decides on its own like before.
        return band.length ? band : pool;
    }

    // Stability ranks in tiers, never as one sum: co-membership jumps in steps of a third of its
    // weight while displacement spans a few points, so summed it always dictated the layout.
    // meanPair and centralization only exist because a maximum ties easily, and without a
    // tiebreak the pick would depend on the scan order again.
    _beatsCandidate(candidate, best) {
        if (candidate.position !== best.position) return candidate.position > best.position;
        if (candidate.group !== best.group) return candidate.group > best.group;
        if (candidate.sameOrder !== best.sameOrder) return candidate.sameOrder;
        if (!candidate.score || !best.score) return false;
        if (candidate.score.meanPair !== best.score.meanPair)
            return candidate.score.meanPair < best.score.meanPair;
        return candidate.score.centralization > best.score.centralization;
    }

    // Whole orders only, and the same cut on every run: an order scored on some of its shapes
    // competes on a subset nobody chose, and a wall-clock cut lands somewhere different each
    // time the shell is busy. Preserving orders come first, so a cut keeps them.
    _scoreCandidates(orders, placers, workArea, currentIds) {
        const scored = [];
        for (const perm of orders) {
            if (scored.length > 0 &&
                scored.length + placers.length > constants.LAYOUT_SEARCH_CANDIDATE_BUDGET) break;
            for (const place of placers)
                scored.push({ perm, place, ...this._scoreOrder(perm, workArea, place, currentIds) });
        }
        return scored;
    }

    // From six windows up the pool is nothing but global re-sorts, which reshuffle by
    // construction, so the stability terms score with nothing to preserve.
    _preservingCandidates(windows) {
        if (!this._lastTiledOrder) return [];

        // Tile the restored window like a newcomer: keep every other window's order and try it at
        // each index, since from six windows up that's the only way to keep everyone near their slot.
        const moving = this._restoreAnchor?.id;
        const byId = new Map(windows.map(w => [w.id, w]));
        const kept = this._lastTiledOrder.filter(id => byId.has(id) && id !== moving).map(id => byId.get(id));
        const known = new Set(this._lastTiledOrder.filter(id => id !== moving));
        const newcomers = windows.filter(w => !known.has(w.id));

        if (newcomers.length === 0) return [kept];

        const out = [];
        for (let i = 0; i <= kept.length; i++) {
            const order = [...kept];
            order.splice(i, 0, ...newcomers);
            out.push(order);
        }
        return out;
    }

    // A simulation reads back nothing but whether the set fits, and the smart-resize loop runs one
    // per shrink step. Same scan and budget as the ranked search, or the two disagree on what fits.
    _findFittingLayout(windows, workArea, placers) {
        const orders = this._candidateOrders(windows);
        let fallback = null;
        let scanned = 0;

        for (const perm of orders) {
            if (scanned > 0 &&
                scanned + placers.length > constants.LAYOUT_SEARCH_CANDIDATE_BUDGET) break;
            for (const place of placers) {
                scanned++;
                if (!place.call(this, perm, workArea, constants.WINDOW_SPACING).overflow)
                    return { order: perm, place };
                fallback ??= { order: perm, place };
            }
        }

        return fallback ?? { order: windows, place: placers[0] };
    }

    _findOptimalLayout(windows, workArea, placers, reflect = true) {
        if (windows.length <= 1) return { order: windows, place: placers[0] };

        const startTime = monotonicNow();
        // Preservers go first so a budget cut falls back to the previous order instead of
        // wherever the scan happened to stop.
        const orders = this._candidateOrders(windows);
        const currentIds = this._lastTiledOrder ?? windows.map(w => w.id);
        const scored = this._scoreCandidates(orders, placers, workArea, currentIds);

        // An overflowing pick lands out of bounds and Mutter clamps it onto its neighbor, so
        // anything that fits outranks everything else.
        const fitting = scored.filter(s => s.fits);
        const pool = fitting.length > 0 ? fitting : scored;

        const settling = this._sameWindowSetAsLastPass(windows);
        const finalists = this._bandFinalists(pool, settling);

        let best = null;
        for (const s of finalists) {
            if (!best || this._beatsCandidate(s, best)) best = s;
        }

        this._logSearch(windows, scored, placers, settling, startTime);

        const winner = best ? { order: best.perm, place: best.place } : { order: windows, place: placers[0] };
        return reflect ? this._closestReflection(winner, workArea) : winner;
    }

    _logSearch(windows, scored, placers, settling, startTime) {
        const elapsed = Math.round(monotonicNow() - startTime);
        Logger.log(`_findOptimalLayout: ${windows.length} windows, ${scored.length / placers.length} orders x ${placers.length} placers, ${scored.length} scored, ${settling ? 'settling' : 'packing'}, ${elapsed}ms${this._restoreAnchor ? ` (restore anchor ${this._restoreAnchor.id})` : ''}`);
    }

    // Each placer builds one handedness of a shape, and the score cannot tell a layout from its
    // mirror, so the scan's first hit decided which side the mosaic grew toward.
    _closestReflection(winner, workArea) {
        const placed = winner.place.call(this, winner.order, workArea, constants.WINDOW_SPACING);
        // An overflowing layout hugs one edge, and Mutter clamps it onto its neighbors, so its
        // positions are ones no window reaches; a mirror based on them is a guess.
        if (placed.overflow) return winner;
        const base = this._meanDisplacement(placed);
        if (base === null) return winner;

        const cx = 2 * workArea.x + workArea.width;
        const cy = 2 * workArea.y + workArea.height;
        let pick = null;
        let bestDisp = base - constants.LAYOUT_REFLECTION_MIN_GAIN_PX;
        for (const [x, y] of [[true, false], [false, true], [true, true]]) {
            const disp = this._meanDisplacement(placed, { x, y, cx, cy });
            if (disp < bestDisp) {
                bestDisp = disp;
                pick = { x, y };
            }
        }
        if (!pick) return winner;

        Logger.log(`_findOptimalLayout: reflected${pick.x ? ' x' : ''}${pick.y ? ' y' : ''}, mean move ${Math.round(base)}px -> ${Math.round(bestDisp)}px`);
        const { place } = winner;
        return {
            order: winner.order,
            place: (order, area, sp) => this._reflectLayout(place.call(this, order, area, sp), area, pick),
        };
    }

    // Geometry only: levels keep the build order replay feeds back into a placer; the flips go on
    // the result so replay can lay the same mirror over that build.
    _reflectLayout(result, area, flip) {
        const mx = mirrorAxis(flip.x, area.x, area.width);
        const my = mirrorAxis(flip.y, area.y, area.height);

        for (const level of result.levels) {
            for (const w of level.windows) {
                w.targetX = mx(w.targetX ?? level.x, w.width);
                w.targetY = my(w.targetY ?? level.y, w.height);
            }
            level.x = mx(level.x, level.width);
            level.y = my(level.y, level.height);
        }

        const x = flip.x !== !!result.mirror?.x;
        const y = flip.y !== !!result.mirror?.y;
        result.mirror = x || y ? { x, y } : null;
        return result;
    }

    // Order-sensitive hash: different input orders must never share a cache entry.
    _getLayoutHash(windows, work_area) {
        // Snap to 8px grid to reduce cache invalidation during resize
        const snap = v => Math.round(v / 8) * 8;
        const parts = windows.map(w => `${w.id}:${snap(w.width)}x${snap(w.height)}`);
        return `${snap(work_area.width)}x${snap(work_area.height)}|${parts.join(',')}`;
    }

    _simulationProbeKey(isSimulation, windows, work_area) {
        if (!isSimulation) return null;
        return `${work_area.width}x${work_area.height}|${windows.map(w => `${w.id}:${w.width}x${w.height}`).join(',')}`;
    }

    _tile(windows, work_area, isSimulation = false, forcedOrientation = null) {
        this._tileCallCount++;
        work_area = packingArea(work_area);
        const hash = this._getLayoutHash(windows, work_area);
        const early = this._resolveTileFastPath(windows, hash, isSimulation);
        if (early) return early;

        // Exact sizes, not the snapped hash: a search walks probes a few px apart right at the
        // edge of fitting, and a snapped key hands the next probe the previous one's answer.
        const probeKey = this._simulationProbeKey(isSimulation, windows, work_area);
        const simulationHit = this._simulationProbeHit(isSimulation, probeKey, forcedOrientation);
        if (simulationHit) return simulationHit;

        const spacing = constants.WINDOW_SPACING;
        const useVerticalShelves = this._resolveOrientation(forcedOrientation, windows, work_area);
        const tilingFn = useVerticalShelves ? this._verticalShelves : this._horizontalShelves;

        const forced = this._tryForcedShape(windows, work_area, spacing, useVerticalShelves, isSimulation, hash);
        if (forced) return forced;

        let result = this._chooseTileResult(windows, work_area, spacing, tilingFn, useVerticalShelves, isSimulation);
        if (this._wantsOrientationRetry(result, forcedOrientation))
            result = this._tryOppositeOrientation(windows, work_area, spacing, tilingFn, useVerticalShelves, isSimulation, result);

        if (!isSimulation && !this.isDragging) {
            this._lastLayoutHash = hash;
            this._cachedTileResult = result;
        }

        this._rememberSimulationProbe(isSimulation, probeKey, forcedOrientation, result);
        return result;
    }

    // Empty input and the real-layout cache are both fast paths that bypass everything else; folded
    // into one helper so _tile() spends only one branch on "is there already an answer" either way.
    _resolveTileFastPath(windows, hash, isSimulation) {
        if (this._isEmptyTileRequest(windows)) return { levels: [], vertical: false, overflow: false };
        if (this._isTileCacheHit(hash, isSimulation)) {
            Logger.log('_tile: Cache hit, reusing layout');
            return this._cachedTileResult;
        }
        return null;
    }

    _isEmptyTileRequest(windows) {
        return !windows || windows.length === 0;
    }

    // The one-slot memo: holds only the most recent simulation probe, keyed on hash and
    // forcedOrientation. _rememberSimulationProbe clears it on any real pass, so a hit here is never stale.
    _simulationProbeHit(isSimulation, hash, forcedOrientation) {
        if (!isSimulation || !this._lastSimulationProbe) return null;
        const p = this._lastSimulationProbe;
        if (p.hash !== hash || p.forcedOrientation !== forcedOrientation) return null;
        return { overflow: p.overflow, vertical: p.vertical };
    }

    // A real (non-simulation) pass can change state the search path reads (_lastTiledOrder,
    // _positionSnapshot) without going through this memo, so any real call evicts the slot
    // outright rather than risk serving a hit computed under stale search state.
    _rememberSimulationProbe(isSimulation, hash, forcedOrientation, result) {
        if (!isSimulation) {
            this._lastSimulationProbe = null;
            return;
        }
        this._lastSimulationProbe = { hash, forcedOrientation, overflow: result.overflow, vertical: result.vertical };
    }

    // A caller passing forcedOrientation has already proven, with the full unlocked retry,
    // which orientation wins across its whole search range, so there's nothing left to guess.
    _resolveOrientation(forcedOrientation, windows, work_area) {
        return forcedOrientation ?? this._orientationFor(windows, work_area);
    }

    // The retry exists to discover an orientation; a caller that forced one already did that
    // discovery itself, so there's nothing left for the retry to find.
    _wantsOrientationRetry(result, forcedOrientation) {
        return result.overflow && forcedOrientation === null;
    }

    // A window as wide as the work area leaves no room for a second column, yet the same set fits
    // as rows. Overflow costs a miniaturization or a window leaving the mosaic, so it's worth a
    // second pass in the other orientation before paying that.
    _tryOppositeOrientation(windows, work_area, spacing, tilingFn, useVerticalShelves, isSimulation, primary) {
        // A drag keeps its orientation; a probe that flips it reports a fit the drag never draws.
        if (this.isDragging) return primary;
        // A packing search competes both orientations in one pass, so there is no other side to
        // try and rerunning it here just pays for the same candidates twice.
        if (primary.orderOptimized && windows.length > 2 && !this._sameWindowSetAsLastPass(windows))
            return primary;

        const altVertical = !useVerticalShelves;
        const altFn = altVertical ? this._verticalShelves : this._horizontalShelves;
        const alt = this._chooseTileResult(windows, work_area, spacing, altFn, altVertical, isSimulation);
        if (!alt.overflow) {
            Logger.log(`_tile: overflow on vertical=${useVerticalShelves}, switched to vertical=${altVertical}`);
            return alt;
        }

        // The alt pass wrote its own targets onto the descriptors, and the preferred result's
        // levels point at those same objects, so replay it before handing it back.
        const replay = primary.recipe
            ? primary.recipe.place.call(this, primary.recipe.order, work_area, spacing)
            : tilingFn.call(this, primary.windows, work_area, spacing);
        replay.orderOptimized = primary.orderOptimized;
        replay.recipe = primary.recipe;
        return replay;
    }

    // Skip cache during drag (order changes but hash doesn't) and while a pin is active, since
    // the hash ignores shape so a new pin would hit a stale cached layout and revert.
    _isTileCacheHit(hash, isSimulation) {
        if (!this._cachedTileResult || this._lastLayoutHash !== hash) return false;
        if (isSimulation || this.isDragging || this._activePinnedShape) return false;

        // The hash covers ids and sizes, not how hard we looked for an order. Without this the
        // fit check, which runs first and can't rank, gets to decide the layout for good.
        return this._cachedTileResult.orderOptimized === true ||
            !this._ranksOrders(this._cachedTileResult.overflow, isSimulation);
    }

    // The pin fixes the composition, not who sits in which cell. Taking the descriptor list as
    // the order lets a window swap sides with its neighbor the moment it miniaturizes. Placed on
    // the stored axis, not useVerticalShelves: see _orientationFor for why the fresh value can't
    // be trusted right after a pin's own "stable order" placement.
    _placePinnedShape(windows, work_area, spacing, useVerticalShelves, isSimulation) {
        const shape = this._activePinnedShape;
        const vertical = this._activePinnedVertical ?? useVerticalShelves;
        const place = (order, area, sp) => this._placeByShape(order, area, sp, shape, vertical);
        const literal = place(windows, work_area, spacing);
        if (literal.overflow) return literal;

        // Reranking cells right after a drop moves the window the drag just placed, so the order
        // only opens up once a window miniaturizes or restores, which is what the ranking is there for.
        if (this._pinnedRolesUnchanged || !this._ranksOrders(false, isSimulation)) {
            Logger.log(`_tile: ${windows.length} windows honoring pinned shape [${shape.join(',')}] (stable order)`);
            return literal;
        }

        // A mirror would flip the pinned composition on screen, defeating the pin.
        const winner = this._findOptimalLayout(windows, work_area, [place], false);
        const ranked = winner.place(winner.order, work_area, spacing);
        ranked.recipe = winner;
        ranked.orderOptimized = true;
        Logger.log(`_tile: ${windows.length} windows honoring pinned shape [${shape.join(',')}] (ranked order)`);
        return ranked;
    }

    // A pinned composition or an in-flight drag hint wins over the auto-chosen grid, but only
    // for the real apply (not simulations) and only while it fits; an overflow falls through so
    // overflow -> miniaturization still runs. Returns the forced layout, or null to continue.
    _tryForcedShape(windows, work_area, spacing, useVerticalShelves, isSimulation, hash) {
        if (this._activePinnedShape && !isSimulation && !this.isDragging) {
            const pinned = this._tryPin(windows, work_area, spacing, useVerticalShelves, isSimulation, hash);
            if (pinned) return pinned;
        }

        if (this._dragLayoutHint?.shape && this.isDragging) {
            const hinted = this._placeByShape(windows, work_area, spacing, this._dragLayoutHint.shape, useVerticalShelves);
            if (!hinted.overflow) {
                Logger.log(`_tile: ${windows.length} windows honoring drag layout [${this._dragLayoutHint.shape.join(',')}]`);
                return hinted;
            }
            Logger.log('_tile: drag layout overflows, dropping to auto-layout');
        }

        return null;
    }

    // Applies the active pin, clearing its overflow grace timer on success or handing it to
    // _dropPinAfterGrace on failure. Returns the placed layout, or null to fall through.
    _tryPin(windows, work_area, spacing, useVerticalShelves, isSimulation, hash) {
        const pinned = this._placePinnedShape(windows, work_area, spacing, useVerticalShelves, isSimulation);
        const pin = this._pinnedComposition.get(this._activePinnedWorkspace);
        if (!pinned.overflow) {
            if (pin) pin.overflowSince = null;
            this._lastLayoutHash = hash;
            this._cachedTileResult = pinned;
            Logger.log(`_tile: ${windows.length} windows honoring pinned shape [${this._activePinnedShape.join(',')}]`);
            return pinned;
        }
        this._dropPinAfterGrace(pin);
        this._activePinnedShape = null;
        return null;
    }

    // A frame mid-Wayland-negotiation can overflow for a moment without the shape being truly
    // dead, so give it PIN_OVERFLOW_GRACE_MS before dropping it for good.
    _dropPinAfterGrace(pin) {
        if (!pin) return;
        pin.overflowSince ??= monotonicNow();
        if (monotonicNow() - pin.overflowSince < constants.PIN_OVERFLOW_GRACE_MS) {
            Logger.log('_tile: pinned shape overflows, holding grace period');
            return;
        }
        this._pinnedComposition.delete(this._activePinnedWorkspace);
        Logger.log('_tile: pinned shape overflows, dropping it');
    }

    // Whether `windows` is the exact set the last real pass tiled. Removing a window from the
    // mosaic (close, minimize, or edge-tiling it out) leaves a proper subset that should pick
    // its own orientation and packing fresh rather than inheriting the larger mosaic's axis
    // (e.g. 3->2 staying stacked in a single column).
    _matchesLastWindowSet(windows) {
        const tiled = this._lastGroupAssignment?.ids;
        return !!tiled && windows.length === tiled.size && windows.every(w => tiled.has(w.id));
    }

    // Written on every real pass; an unranked last pass (fit check, drag) never earns settling,
    // or its leftover order gets trusted.
    _sameWindowSetAsLastPass(windows) {
        return this._lastTileRanked && this._matchesLastWindowSet(windows);
    }

    // Miniaturizing shrinks the tallest window, which is exactly what the heuristic reads, so
    // letting it speak on every pass flips rows into columns and back mid-cycle. Trusts the last
    // real orientation whenever the window set matches exactly, not gated on ranking like
    // _sameWindowSetAsLastPass: a pin's "stable order" placement never ranks by design, so that
    // gate would starve every caller here of an orientation just verified to fit, not only the
    // pin's own.
    _orientationFor(windows, workArea) {
        if (this._lastTiledVertical !== null && this._matchesLastWindowSet(windows))
            return this._lastTiledVertical;
        return this._useVerticalForDrag(windows, workArea);
    }

    // Simulations (allocation probes) skip stability scoring for performance.
    // canFitWindow runs before _prepareTilePass takes the snapshot, so it ranks nothing either.
    _ranksOrders(overflow, isSimulation) {
        return overflow || (!!this._positionSnapshot && !isSimulation);
    }

    _chooseTileResult(windows, work_area, spacing, tilingFn, useVerticalShelves, isSimulation) {
        const currentResult = tilingFn.call(this, windows, work_area, spacing);
        const wantOptimal = this._ranksOrders(currentResult.overflow, isSimulation);

        // A drag draws the order it has, so a probe during one has to judge that same order; a
        // probe that reorders reports a fit the drawn pass never gets.
        if (!wantOptimal || this.isDragging) {
            const reason = wantOptimal ? 'overflow (drag, no permute)' : 'stable order';
            Logger.log(`_tile: ${windows.length} windows, vertical=${useVerticalShelves}, ${reason}`);
            currentResult.orderOptimized = false;
            return currentResult;
        }

        const settling = this._sameWindowSetAsLastPass(windows);
        const held = this._tryFrozenShape(windows, work_area, spacing, useVerticalShelves, settling, isSimulation);
        if (held) return held;

        const placers = this._placersFor(tilingFn, useVerticalShelves, windows.length, settling);
        const winner = isSimulation && windows.length > 1
            ? this._findFittingLayout(windows, work_area, placers)
            : this._findOptimalLayout(windows, work_area, placers);
        // Scoring a candidate writes targetX/targetY onto the shared descriptors, so the
        // winner has to be the last one placed.
        const result = winner.place.call(this, winner.order, work_area, spacing);
        Logger.log(`_tile: ${windows.length} windows, vertical=${useVerticalShelves}, ${currentResult.overflow ? 'reordered (overflow fallback)' : 'stability-checked'}`);
        result.recipe = winner;
        result.orderOptimized = true;
        return result;
    }

    // A settling pass almost always keeps its shape, so trying it alone first skips scoring the
    // whole shelf-placer pool for nothing. Returning null just means the caller's full pool runs
    // next, so a shape that stopped fitting still repacks.
    _tryFrozenShape(windows, work_area, spacing, useVerticalShelves, settling, isSimulation) {
        // _placersFor never searches below 3 windows, so there is no shape to freeze; a
        // simulation only cares whether something fits, not which order produced it.
        // A restore needs the other shapes too: the one that keeps the window near its slot is
        // often the mirror of the one on screen.
        if (!settling || isSimulation || windows.length <= 2 || this._restoreAnchor) return null;

        const placers = this._shapePreservingPlacers(useVerticalShelves, windows.length);
        if (!placers.length) return null;

        const winner = this._findOptimalLayout(windows, work_area, placers);
        const result = winner.place.call(this, winner.order, work_area, spacing);
        if (result.overflow) return null;

        Logger.log(`_tile: ${windows.length} windows, vertical=${useVerticalShelves}, shape held`);
        result.recipe = winner;
        result.orderOptimized = true;
        return result;
    }

    _shelfPlacers(useVerticalShelves, windowCount) {
        if (useVerticalShelves) {
            return [
                (order, area, sp) => this._verticalShelvesWith(order, area, sp, false),
                (order, area, sp) => this._verticalShelvesWith(order, area, sp, true),
            ];
        }

        const placers = [];
        for (let rows = 1; rows <= windowCount; rows++) {
            for (const perRow of this._rowSplitVariants(this._distributeWindowsPerRow(windowCount, rows)))
                placers.push((order, area, sp) => this._horizontalShelvesWith(order, area, sp, perRow));
        }
        return placers;
    }

    // Both orientations hand back their exact split from the last pass, so _chooseTileResult can
    // try it alone before opening the density fight. A close leaves a shape that no longer
    // matches the set, hence the slot count check.
    _shapePreservingPlacers(useVerticalShelves, windowCount) {
        const placer = this._shapePreservingBuild(useVerticalShelves, windowCount);
        if (!placer) return [];
        const mirror = this._lastTiledMirror;
        if (!mirror) return [placer];
        return [(order, area, sp) => this._reflectLayout(placer.call(this, order, area, sp), area, mirror)];
    }

    _shapePreservingBuild(useVerticalShelves, windowCount) {
        if (useVerticalShelves) {
            const shape = this._lastTiledShape;
            if (!shape) return null;
            const slots = shape.reduce((s, col) => s + col.reduce((t, n) => t + n, 0), 0);
            if (slots !== windowCount) return null;
            return (order, area, sp) => this._verticalShelvesFixed(order, area, sp, shape);
        }

        const rowCounts = this._lastTiledRowCounts;
        if (!rowCounts) return null;
        if (rowCounts.reduce((a, b) => a + b, 0) !== windowCount) return null;
        return (order, area, sp) => this._horizontalShelvesWith(order, area, sp, rowCounts);
    }

    // A settling set competes only inside the shapes of the orientation it already has; a
    // newcomer gets both, since that is the one pass that picks the arrangement from scratch.
    _placersFor(tilingFn, useVerticalShelves, windowCount, settling) {
        // One or two windows have a fixed arrangement, so there is no row count to choose.
        if (windowCount <= 2) return [tilingFn];
        // A restore picks the arrangement like an arrival does: the layout that keeps everyone
        // closest is often in the other orientation.
        if (settling && !this._restoreAnchor) {
            return [...this._shapePreservingPlacers(useVerticalShelves, windowCount),
                ...this._shelfPlacers(useVerticalShelves, windowCount)];
        }
        return [...this._shelfPlacers(false, windowCount), ...this._shelfPlacers(true, windowCount)];
    }

    _finishColumnLayout({ levels, totalWidth, overflow }, windows, work_area, spacing) {
        const startX = Math.max(work_area.x, (work_area.width - totalWidth) / 2 + work_area.x);
        this._positionColumnWindows(levels, work_area, spacing, startX);
        return { x: startX, y: work_area.y, overflow, vertical: true, levels, windows };
    }

    _verticalShelvesWith(windows, work_area, spacing, allowRows) {
        if (windows.length <= 2) return this._simpleCenteredColumn(windows, work_area, spacing);
        const columns = this._binPackColumns(windows, work_area, spacing, allowRows);
        return this._finishColumnLayout(this._buildColumnLevels(columns, work_area, spacing),
            windows, work_area, spacing);
    }

    // The greedy packer re-decides every column as soon as a window changes size, so replaying the
    // previous order gives back a different arrangement, and the layout on screen never gets
    // offered back to the search. Hence a recorded shape to fill instead of one to pack into.
    _verticalShelvesFixed(windows, work_area, spacing, shape) {
        const columns = [];
        let next = 0;

        for (const rowSizes of shape) {
            const col = { rows: [], height: 0, width: 0 };
            for (const size of rowSizes) {
                const row = { windows: [], used: 0, height: 0 };
                for (let k = 0; k < size; k++) {
                    const w = windows[next++];
                    row.windows.push(w);
                    row.used += (row.windows.length > 1 ? spacing : 0) + w.width;
                    row.height = Math.max(row.height, w.height);
                }
                col.height += (col.rows.length > 0 ? spacing : 0) + row.height;
                col.width = Math.max(col.width, row.used);
                col.rows.push(row);
            }
            columns.push(col);
        }

        return this._finishColumnLayout(this._buildColumnLevels(columns, work_area, spacing),
            windows, work_area, spacing);
    }

    _verticalShelves(windows, work_area, spacing) {
        if (windows.length <= 2) {
            return this._simpleCenteredColumn(windows, work_area, spacing);
        }

        // First-fit is greedy, so a free row join can starve a later window of the column it
        // needed. Packing both ways and keeping the tighter box means rows only ever win.
        const packings = [false, true].map(allowRows => {
            const columns = this._binPackColumns(windows, work_area, spacing, allowRows);
            return this._buildColumnLevels(columns, work_area, spacing);
        });

        return this._finishColumnLayout(this._tighterPacking(packings), windows, work_area, spacing);
    }

    // Bin packing without height sorting to preserve swap order. A window that fits no column
    // opens a new one, or (when there's no width left) is forced into the shortest column.
    _binPackColumns(windows, work_area, spacing, allowRows) {
        const columns = [];

        for (const w of windows) {
            if (this._placeInExistingColumn(columns, w, work_area, spacing, allowRows)) continue;

            const totalWidth = columns.reduce((s, c) => s + c.width, 0) +
                               (columns.length > 0 ? columns.length * spacing : 0) + w.width;

            if (totalWidth <= work_area.width || columns.length === 0) {
                const col = { rows: [], height: 0, width: 0 };
                this._openRow(col, w, spacing);
                columns.push(col);
            } else {
                this._forceIntoShortestColumn(columns, w, spacing, allowRows);
            }
        }

        return columns;
    }

    _placeInExistingColumn(columns, w, work_area, spacing, allowRows) {
        // A join is free while some other column is already taller, but once it makes this one
        // the tallest, the box grows more in height than a new column would cost in width.
        const tallest = columns.reduce((h, c) => Math.max(h, c.height), 0);

        for (const col of columns) {
            if (allowRows && this._joinRow(col, w, spacing, tallest)) return true;

            if (col.height + spacing + w.height <= work_area.height) {
                this._openRow(col, w, spacing);
                return true;
            }
        }
        return false;
    }

    // Never widening the column is the whole difference between this and a free 2D packer: the
    // layout stays a shelf model while two miniatures share the vertical space one normal
    // window would have taken alone.
    _joinRow(col, w, spacing, maxHeight) {
        for (const row of col.rows) {
            if (row.used + spacing + w.width > col.width) continue;

            const grown = Math.max(row.height, w.height);
            if (col.height - row.height + grown > maxHeight) continue;

            col.height += grown - row.height;
            row.height = grown;
            row.used += spacing + w.width;
            row.windows.push(w);
            return true;
        }
        return false;
    }

    _openRow(col, w, spacing) {
        col.height += (col.rows.length > 0 ? spacing : 0) + w.height;
        col.width = Math.max(col.width, w.width);
        col.rows.push({ windows: [w], used: w.width, height: w.height });
    }

    _forceIntoShortestColumn(columns, w, spacing, allowRows) {
        let bestCol = columns[0];
        let minHeight = columns[0].height;
        for (const col of columns) {
            if (col.height < minHeight) {
                minHeight = col.height;
                bestCol = col;
            }
        }
        // The height budget is already blown, so only the never-widen rule still has a say.
        if (!allowRows || !this._joinRow(bestCol, w, spacing, Infinity))
            this._openRow(bestCol, w, spacing);
    }

    // Ties keep the row-free packing, so a layout only ever changes when rows genuinely shrink it.
    _tighterPacking([plain, rows]) {
        if (plain.overflow !== rows.overflow)
            return plain.overflow ? rows : plain;

        return this._packingArea(rows) < this._packingArea(plain) ? rows : plain;
    }

    _packingArea({ levels, totalWidth }) {
        return totalWidth * levels.reduce((h, lv) => Math.max(h, lv.height), 0);
    }

    _buildColumnLevels(columns, work_area, spacing) {
        const levels = [];
        let totalWidth = 0;
        let overflow = false;

        for (let c = 0; c < columns.length; c++) {
            const col = columns[c];
            const level = new Level(work_area);

            let colHeight = 0;
            for (const row of col.rows) {
                if (colHeight > 0) colHeight += spacing;
                colHeight += row.height;
                level.width = Math.max(level.width, row.used);
                for (const w of row.windows)
                    level.windows.push(w);
            }
            level.height = colHeight;
            level.rows = col.rows;

            if (level.height > work_area.height) {
                overflow = true;
            }

            level.y = (work_area.height - level.height) / 2 + work_area.y;

            // The first column adds no leading gap, but it still has to fit on its own.
            if (level.width + (c > 0 ? totalWidth + spacing : 0) > work_area.width) {
                overflow = true;
            }

            if (c > 0) totalWidth += spacing;
            totalWidth += level.width;

            levels.push(level);
        }

        return { levels, totalWidth, overflow };
    }

    // Columns fan in toward each other: the first pulls right, the last pulls left, so the gap
    // always falls on the outer edges rather than between neighbors. A row leans the same way
    // inside its column, and a short window inside its row.
    _positionColumnWindows(levels, work_area, spacing, startX) {
        const originX = work_area.x + work_area.width / 2;
        const originY = work_area.y + work_area.height / 2;

        let xPos = startX;
        for (const [c, level] of levels.entries()) {
            level.x = xPos;
            const leanX = neighborOrigin(xPos, level.width, c, levels.length, originX);

            let yPos = Math.max(work_area.y, (work_area.height - level.height) / 2 + work_area.y);

            for (const [r, row] of level.rows.entries()) {
                let rowX = xPos + outwardOffset(xPos, level.width, row.used, leanX);
                const leanY = neighborOrigin(yPos, row.height, r, level.rows.length, originY);

                for (const win of row.windows) {
                    win.targetX = rowX;
                    win.targetY = yPos + outwardOffset(yPos, row.height, win.height, leanY);
                    rowX += win.width + spacing;
                }

                yPos += row.height + spacing;
            }

            xPos += level.width + spacing;
        }

        this._slideTowardNeighbors(levels.map(lv => lv.rows.map(r => r.windows)),
            true, work_area, spacing);
    }

    // A level is as wide as its widest row, so a narrower row leaves a notch the next level never
    // uses. Units that don't face each other across the axis can't collide, so each slides in whole
    // (a row moves as one); the level ahead is the floor, since past it the mosaic collapses.
    _slideTowardNeighbors(levelUnits, vertical, work_area, spacing) {
        const boxes = levelUnits.map(units => units.map(u => this._unitBox(u, vertical)));
        // Skip a single-unit level, or its own lead would floor itself and cancel every slide.
        // For a multi-row level, this stops a row that shares no perpendicular overlap from
        // sliding clean through into the neighbor level's slot and splitting its own column.
        const levelFloors = boxes.map(units => units.length > 1
            ? Math.min(...units.map(b => b.lead)) : -Infinity);
        const placed = [];
        let prevLead = null;
        let recovered = 0;

        for (const [l, units] of boxes.entries()) {
            let levelLead = Infinity;
            for (const [u, box] of units.entries()) {
                const floor = Math.max(prevLead ?? box.lead, levelFloors[l]);
                const slack = box.lead - this._slideFloor(box, placed, spacing, floor);
                if (slack > 0) {
                    recovered += slack;
                    box.lead -= slack;
                    box.end -= slack;
                    for (const w of levelUnits[l][u]) {
                        if (vertical) w.targetX -= slack;
                        else w.targetY -= slack;
                    }
                }
                levelLead = Math.min(levelLead, box.lead);
            }
            placed.push(...units);
            prevLead = levelLead;
        }

        // Layouts that gained nothing have to come out byte identical, or every retile pays for
        // a recentering it didn't need.
        if (recovered > 0) this._recenterAlongAxis(levelUnits.flat(2), vertical, work_area);
    }

    _slideFloor(box, placed, spacing, floor) {
        for (const p of placed) {
            const apart = box.perpLo >= p.perpHi + spacing || p.perpLo >= box.perpHi + spacing;
            if (!apart) floor = Math.max(floor, p.end + spacing);
        }
        return floor;
    }

    _unitBox(unit, vertical) {
        const lead = w => (vertical ? w.targetX : w.targetY);
        const perpLo = w => (vertical ? w.targetY : w.targetX);
        return {
            lead: Math.min(...unit.map(lead)),
            end: Math.max(...unit.map(w => lead(w) + (vertical ? w.width : w.height))),
            perpLo: Math.min(...unit.map(perpLo)),
            perpHi: Math.max(...unit.map(w => perpLo(w) + (vertical ? w.height : w.width))),
        };
    }

    // The mosaic has always been centered on the space it uses, and the slide above shrinks that.
    _recenterAlongAxis(windows, vertical, work_area) {
        const lead = w => (vertical ? w.targetX : w.targetY);
        const size = w => (vertical ? w.width : w.height);
        const start = vertical ? work_area.x : work_area.y;
        const extent = vertical ? work_area.width : work_area.height;

        const lo = Math.min(...windows.map(lead));
        const hi = Math.max(...windows.map(w => lead(w) + size(w)));
        if (hi - lo > extent) return;

        const shift = start + (extent - (hi - lo)) / 2 - lo;
        for (const w of windows) {
            if (vertical) w.targetX += shift;
            else w.targetY += shift;
        }
    }

    _simpleCenteredColumn(windows, work_area, spacing) {
        let totalHeight = 0;
        let maxWidth = 0;
        for (const w of windows) {
            if (totalHeight > 0) totalHeight += spacing;
            totalHeight += w.height;
            maxWidth = Math.max(maxWidth, w.width);
        }

        if (totalHeight > work_area.height && windows.length === 2) {
            const totalWidth = windows[0].width + spacing + windows[1].width;
            const startX = Math.max(work_area.x, (work_area.width - totalWidth) / 2 + work_area.x);

            const levels = [];
            let xPos = startX;

            for (const w of windows) {
                const level = new Level(work_area);
                level.windows.push(w);
                level.width = w.width;
                level.height = w.height;
                level.x = xPos;
                level.y = Math.max(work_area.y, (work_area.height - w.height) / 2 + work_area.y);

                w.targetX = level.x;
                w.targetY = level.y;

                levels.push(level);
                xPos += w.width + spacing;
            }

            const overflow = totalWidth > work_area.width;

            return {
                x: startX,
                y: work_area.y,
                overflow: overflow,
                vertical: true,
                levels: levels,
                windows: windows
            };
        }

        const level = new Level(work_area);
        for (const w of windows) {
            level.windows.push(w);
        }

        level.width = maxWidth;
        level.height = totalHeight;
        level.x = Math.max(work_area.x, (work_area.width - maxWidth) / 2 + work_area.x);
        level.y = Math.max(work_area.y, (work_area.height - totalHeight) / 2 + work_area.y);

        const origin = work_area.x + work_area.width / 2;
        let yPos = level.y;
        for (const w of level.windows) {
            w.targetX = level.x + outwardOffset(level.x, maxWidth, w.width, origin);
            w.targetY = yPos;
            yPos += w.height + spacing;
        }

        const overflow = totalHeight > work_area.height || maxWidth > work_area.width;

        return {
            x: level.x,
            y: level.y,
            overflow: overflow,
            vertical: true,
            levels: [level],
            windows: windows
        };
    }

    // Non-search callers (drag, simulation, overflow fallback) never see the row-count search,
    // so they still need one grid picked up front instead of a list of candidates.
    _horizontalShelves(windows, work_area, spacing) {
        if (windows.length <= 2) {
            return this._simpleCenteredRow(windows, work_area, spacing);
        }
        const { windowsPerRow } = this._calculateOptimalGrid(windows, work_area);
        return this._horizontalShelvesWith(windows, work_area, spacing, windowsPerRow);
    }

    _horizontalShelvesWith(windows, work_area, spacing, windowsPerRow) {
        const { levels, totalHeight, overflow } =
            this._buildShelfRows(windows, work_area, spacing, windowsPerRow.length, windowsPerRow);

        const y = Math.max(work_area.y, (work_area.height - totalHeight) / 2 + work_area.y);
        this._positionShelfWindows(levels, y, spacing, work_area);

        return {
            x: work_area.x,
            y: y,
            overflow: overflow,
            vertical: false,
            levels: levels,
            windows: windows
        };
    }

    // Fill each row up to its window count, centering it horizontally; overflow flags either a
    // row too wide for the work area or the stack of rows growing past its height.
    _buildShelfRows(windows, work_area, spacing, numRows, windowsPerRow) {
        const levels = [];
        let windowIndex = 0;
        let totalHeight = 0;
        let overflow = false;

        for (let r = 0; r < numRows; r++) {
            const level = new Level(work_area);
            const windowsInThisRow = windowsPerRow[r];

            for (let i = 0; i < windowsInThisRow && windowIndex < windows.length; i++) {
                const w = windows[windowIndex++];
                if (level.width + w.width + (level.width > 0 ? spacing : 0) > work_area.width) {
                    overflow = true;
                }

                level.windows.push(w);
                if (level.width > 0) level.width += spacing;
                level.width += w.width;
                level.height = Math.max(level.height, w.height);
            }

            level.x = Math.max(work_area.x, (work_area.width - level.width) / 2 + work_area.x);
            if (level.height + (r > 0 ? totalHeight + spacing : 0) > work_area.height) {
                overflow = true;
            }

            if (r > 0) totalHeight += spacing;
            totalHeight += level.height;

            levels.push(level);
        }

        return { levels, totalHeight, overflow };
    }

    _positionShelfWindows(levels, y, spacing, work_area) {
        const origin = work_area.y + work_area.height / 2;
        let levelY = y;
        for (const [r, level] of levels.entries()) {
            level.y = levelY;
            const lean = neighborOrigin(levelY, level.height, r, levels.length, origin);
            let xPos = level.x;
            for (const w of level.windows) {
                w.targetX = xPos;
                w.targetY = levelY + outwardOffset(levelY, level.height, w.height, lean);
                xPos += w.width + spacing;
            }
            levelY += level.height + spacing;
        }

        // One unit per shelf, not per window: sliding each window separately let a narrow one
        // drift off its own shelf toward a neighbor while its shelf-mate stayed put, fragmenting
        // the group without shrinking it (the shelf's footprint still follows its widest member).
        this._slideTowardNeighbors(levels.map(lv => [lv.windows]),
            false, work_area, spacing);
    }

    // Force windows into an explicit shape instead of the auto-chosen grid (drag/keyboard/pin).
    _placeByShape(windows, work_area, spacing, shape, vertical) {
        const groups = this._groupByShape(windows, shape);
        return vertical
            ? this._placeVerticalGroups(groups, work_area, spacing, windows)
            : this._placeHorizontalGroups(groups, work_area, spacing, windows);
    }

    _groupByShape(windows, shape) {
        const groups = [];
        let idx = 0;
        for (const count of shape) {
            const g = [];
            for (let i = 0; i < count && idx < windows.length; i++) g.push(windows[idx++]);
            groups.push(g);
        }
        return groups;
    }

    _placeHorizontalGroups(groups, work_area, spacing, windows) {
        const levels = [];
        let overflow = false;
        let totalHeight = 0;

        for (let r = 0; r < groups.length; r++) {
            const level = new Level(work_area);
            for (const w of groups[r]) {
                level.windows.push(w);
                if (level.width > 0) level.width += spacing;
                level.width += w.width;
                level.height = Math.max(level.height, w.height);
            }
            if (level.width > work_area.width) overflow = true;
            level.x = Math.max(work_area.x, (work_area.width - level.width) / 2 + work_area.x);
            if (r > 0) totalHeight += spacing;
            totalHeight += level.height;
            levels.push(level);
        }
        if (totalHeight > work_area.height) overflow = true;

        const y = Math.max(work_area.y, (work_area.height - totalHeight) / 2 + work_area.y);
        this._positionShelfWindows(levels, y, spacing, work_area);
        return { x: work_area.x, y, overflow, vertical: false, levels, windows };
    }

    _placeVerticalGroups(groups, work_area, spacing, windows) {
        const levels = [];
        let overflow = false;
        let totalWidth = 0;

        for (let c = 0; c < groups.length; c++) {
            const level = new Level(work_area);
            for (const w of groups[c]) {
                level.windows.push(w);
                if (level.height > 0) level.height += spacing;
                level.height += w.height;
                level.width = Math.max(level.width, w.width);
            }
            if (level.height > work_area.height) overflow = true;
            if (c > 0) totalWidth += spacing;
            totalWidth += level.width;
            levels.push(level);
        }
        if (totalWidth > work_area.width) overflow = true;

        const x = Math.max(work_area.x, (work_area.width - totalWidth) / 2 + work_area.x);
        const origin = work_area.x + work_area.width / 2;
        let levelX = x;
        for (const [c, level] of levels.entries()) {
            level.x = levelX;
            const lean = neighborOrigin(levelX, level.width, c, levels.length, origin);
            const colHeight = level.windows.reduce((s, w, i) => s + w.height + (i > 0 ? spacing : 0), 0);
            let yPos = Math.max(work_area.y, (work_area.height - colHeight) / 2 + work_area.y);
            for (const w of level.windows) {
                w.targetX = levelX + outwardOffset(levelX, level.width, w.width, lean);
                w.targetY = yPos;
                yPos += w.height + spacing;
            }
            levelX += level.width + spacing;
        }
        // One unit per column, not per window: sliding each window separately let a narrow one
        // drift off its own column toward a neighbor while its column-mate stayed put, fragmenting
        // the group without shrinking it (the column's footprint still follows its widest member).
        this._slideTowardNeighbors(levels.map(lv => [lv.windows]),
            true, work_area, spacing);
        return { x, y: work_area.y, overflow, vertical: true, levels, windows };
    }

    _simpleCenteredRow(windows, work_area, spacing) {
        const level = new Level(work_area);
        let totalWidth = 0;
        let maxHeight = 0;

        for (const w of windows) {
            if (totalWidth > 0) totalWidth += spacing;
            totalWidth += w.width;
            maxHeight = Math.max(maxHeight, w.height);
            level.windows.push(w);
        }

        level.width = totalWidth;
        level.height = maxHeight;
        level.x = Math.max(work_area.x, (work_area.width - totalWidth) / 2 + work_area.x);

        const y = Math.max(work_area.y, (work_area.height - maxHeight) / 2 + work_area.y);
        level.y = y;

        const origin = work_area.y + work_area.height / 2;
        let xPos = level.x;
        for (const w of level.windows) {
            w.targetX = xPos;
            w.targetY = y + outwardOffset(y, maxHeight, w.height, origin);
            xPos += w.width + spacing;
        }

        return {
            x: work_area.x,
            y: y,
            overflow: totalWidth > work_area.width || maxHeight > work_area.height,
            vertical: false,
            levels: [level],
            windows: windows
        };
    }

    _calculateOptimalGrid(windows, work_area) {
        const windowCount = windows.length;
        if (windowCount <= 0) return { rows: 0, windowsPerRow: [] };
        if (windowCount === 1) return { rows: 1, windowsPerRow: [1] };
        if (windowCount === 2) return { rows: 1, windowsPerRow: [2] };

        const spacing = constants.WINDOW_SPACING;
        const workspaceAspect = work_area.width / work_area.height;

        let bestRows = 1;
        let bestScore = Infinity;
        let bestOverflow = true;

        for (let rows = 1; rows <= windowCount; rows++) {
            const cols = Math.ceil(windowCount / rows);
            const windowsPerRow = this._distributeWindowsPerRow(windowCount, rows);
            const { overflow, layoutWidth, layoutHeight } = this._measureGrid(windows, windowsPerRow, work_area, spacing);

            const aspectDiff = Math.abs(layoutWidth / layoutHeight - workspaceAspect);
            const emptySpaces = rows * cols - windowCount;
            const score = aspectDiff + emptySpaces * 0.3 + (overflow ? 1000 : 0);

            if (!overflow && bestOverflow) {
                bestScore = score;
                bestRows = rows;
                bestOverflow = false;
            } else if (overflow === bestOverflow && score < bestScore) {
                bestScore = score;
                bestRows = rows;
            }
        }

        return { rows: bestRows, windowsPerRow: this._distributeWindowsPerRow(windowCount, bestRows) };
    }

    // The remainder always sinks to the lower rows, so three windows in two rows can only be
    // 1 over 2. Mirroring puts the fuller row on top, next to a shrinking window's neighbors.
    _rowSplitVariants(windowsPerRow) {
        const mirrored = [...windowsPerRow].reverse();
        if (mirrored.every((n, i) => n === windowsPerRow[i])) return [windowsPerRow];
        return [windowsPerRow, mirrored];
    }

    // Spread the leftover windows outward from the center row, so an uneven grid stays
    // visually balanced instead of piling the extras onto the first rows.
    _distributeWindowsPerRow(windowCount, rows) {
        const windowsPerRow = new Array(rows).fill(Math.floor(windowCount / rows));
        let remainder = windowCount % rows;
        if (remainder === 0) return windowsPerRow;

        const centerIndex = Math.floor(rows / 2);
        let left = centerIndex;
        let right = centerIndex;
        while (remainder > 0) {
            if (left >= 0 && left < rows) { windowsPerRow[left]++; remainder--; }
            if (remainder > 0 && right !== left && right >= 0 && right < rows) { windowsPerRow[right]++; remainder--; }
            left--;
            right++;
        }
        return windowsPerRow;
    }

    _measureGrid(windows, windowsPerRow, work_area, spacing) {
        let totalHeight = 0;
        let maxRowWidth = 0;
        let windowIndex = 0;
        let overflow = false;

        for (let r = 0; r < windowsPerRow.length; r++) {
            let currentRowHeight = 0;
            let currentRowWidth = 0;
            const count = windowsPerRow[r];

            for (let i = 0; i < count; i++) {
                if (windowIndex < windows.length) {
                    const w = windows[windowIndex++];
                    currentRowWidth += w.width + (currentRowWidth > 0 ? spacing : 0);
                    currentRowHeight = Math.max(currentRowHeight, w.height);
                }
            }

            if (currentRowWidth > work_area.width + 5) overflow = true;
            maxRowWidth = Math.max(maxRowWidth, currentRowWidth);
            totalHeight += currentRowHeight + (r > 0 ? spacing : 0);
        }

        if (totalHeight > work_area.height + 5) overflow = true;

        return { overflow, layoutWidth: maxRowWidth, layoutHeight: totalHeight };
    }

    _eligibleTileWindows(workspace, monitor, window, excludeFromTiling) {
        let meta_windows = this._windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this._windowingManager.isExcluded(w))
            .filter(w => !WindowState.get(w, 'pendingInQueue') && !WindowState.get(w, 'awaitingRestoredSize'));
        const without = this._allocationOpts.without;
        if (without) meta_windows = meta_windows.filter(w => !without.has(w));

        if (window && excludeFromTiling) {
            const windowId = window.get_id();
            meta_windows = meta_windows.filter(w => w.get_id() !== windowId);
        }

        // Keyed on the mask, not the reference: a queued evaluation can tile mid-drag for another window.
        if (this.isDragging && this.dragRemainingSpace)
            meta_windows = meta_windows.filter(w => !this.masks.has(w.get_id()));

        return meta_windows;
    }

    // Not persisted into the swaps: an aborted drag must not leave a reorder behind.
    _applyDragLayoutHintOrder(_windows) {
        if (!this._dragLayoutHint) return;

        const order = this._dragLayoutHint.order;
        _windows.sort((a, b) => {
            const ia = order.indexOf(a.id);
            const ib = order.indexOf(b.id);
            return (ia === -1 ? Infinity : ia) - (ib === -1 ? Infinity : ib);
        });
    }

    _getWorkingInfo(workspace, window, _monitor, excludeFromTiling = false) {
        let current_monitor = _monitor;
        if(current_monitor === undefined)
            current_monitor = window.get_monitor();

        const meta_windows = this._eligibleTileWindows(workspace, current_monitor, window, excludeFromTiling);

        let edgeTiledWindows = [];
        if (this._edgeTilingManager) {
            edgeTiledWindows = this._edgeTilingManager.getEdgeTiledWindows(workspace, current_monitor);
        }

        const edgeTiledIds = edgeTiledWindows.map(s => s.window.get_id());
        const nonEdgeTiledMetaWindows = meta_windows.filter(w => !edgeTiledIds.includes(w.get_id()));

        const windowsForSwaps = edgeTiledWindows.length > 0 ? nonEdgeTiledMetaWindows : meta_windows;

        if (this._holdsSacredWindow(meta_windows, window))
            return false;

        const _windows = this.windowsToDescriptors(windowsForSwaps, current_monitor, window);

        this.applySwaps(workspace, _windows);
        this.applyTmp(_windows);

        this._applyDragLayoutHintOrder(_windows);

        const windows = [];
        for(const w of _windows)
            windows.push(this.getMask(w));

        const work_area = this._clampedWorkArea(workspace, current_monitor);
        if(!work_area) return false;

        return {
            monitor: current_monitor,
            meta_windows: meta_windows,
            windows: windows,
            work_area: work_area
        };
    }

    _drawTile(workspace, monitor, tile_info, meta_windows, dryRun = false, regionsOut = null, bounds = null) {
        const levels = tile_info.levels;
        const _x = tile_info.x;
        const _y = tile_info.y;
        if(!tile_info.vertical) {
            let y = _y;
            for(const level of levels) {
                Logger.log(`Drawing horizontal level at y=${y}, width=${level.width}, height=${level.height}`);
                level.draw_horizontal(workspace, monitor, meta_windows, y, this.masks, this.isDragging, this._drawingManager, dryRun, regionsOut, bounds);
                y += level.height + constants.WINDOW_SPACING;
            }
        } else {
            let x = _x;
            for(const level of levels) {
                Logger.log(`Drawing vertical level at x=${x}, width=${level.width}, height=${level.height}`);
                level.draw_vertical(workspace, monitor, meta_windows, x, this.masks, this.isDragging, this._drawingManager, dryRun, regionsOut, bounds);
                x += level.width + constants.WINDOW_SPACING;
            }
        }
    }

    _animateTileLayout(workspace, monitor, tile_info, work_area, meta_windows, draggedWindow = null, regionsOut = null, bounds = null) {
        // Nothing below can place a window without the manager, so let _drawTile do it.
        if (!this._animationsManager) return false;

        // Windows this pass places but must not touch: pending miniatures (createMiniature owns
        // their visual animation) and whatever is under the grab (the cursor owns its position).
        // A first placement sibling still needs to know they're there to compute a slide-in
        // direction against, so animateReTiling sees them without animating them.
        const ctx = {
            resizingWindowId: this._animationsManager.getResizingWindowId(),
            pendingMiniIds: new Set((this._pendingMiniatureWindows ?? []).map(p => p.window.get_id())),
            reshrinkMiniIds: new Set((this._pendingReshrinks ?? []).map(r => r.window.get_id())),
            regionsOut,
            bounds,
            windowLayouts: [],
            heldLayouts: [],
            workspace,
            monitor,
        };

        if (!tile_info.vertical) {
            this._placeHorizontalAnimated(tile_info, meta_windows, ctx);
        } else {
            this._placeVerticalAnimated(tile_info, meta_windows, ctx);
        }

        this._syncGroupBounds(workspace, monitor, work_area);

        this._animationsManager.animateReTiling(ctx.windowLayouts, draggedWindow, ctx.heldLayouts);
        this._scheduleWorkspaceUnlock(workspace);

        return true;
    }

    // work_area is only the mosaic's leftover once edge tiles claimed their side, but the
    // group holds those tiles too, so bounding it by the leftover flags every one of them.
    _syncGroupBounds(workspace, monitor, work_area) {
        const bounds = this._clampedWorkArea(workspace, monitor) ?? work_area;
        const group = MosaicModel.store.groupFor(workspace.index(), monitor);
        if (group) group.workArea = rectOf(bounds);

        // The clamp upstream should make this unreachable; logging it is how we find out it
        // did not, instead of discovering it as a window half off the screen.
        for (const violation of group?.partitionViolations(w => WindowState.get(w, IS_MINIATURE)) ?? []) {
            const r = violation.region;
            Logger.error(`[GROUP] Window ${violation.windowId} escapes the work area: region=(${r.x},${r.y} ${r.width}x${r.height}) workArea=(${bounds.x},${bounds.y} ${bounds.width}x${bounds.height})`);
        }
    }

    _placeHorizontalAnimated(tile_info, meta_windows, ctx) {
        let y = tile_info.y;
        for (const level of tile_info.levels) {
            let x = level.x;
            for (const windowDesc of level.windows) {
                const targetX = windowDesc.targetX !== undefined ? windowDesc.targetX : x;
                const targetY = windowDesc.targetY !== undefined ? windowDesc.targetY : y;

                const window = meta_windows.find(w => w.get_id() === windowDesc.id);
                if (window) this._placeAnimatedWindow(window, windowDesc, targetX, targetY, 'H', ctx);
                x += windowDesc.width + constants.WINDOW_SPACING;
            }
            y += level.height + constants.WINDOW_SPACING;
        }
    }

    _placeVerticalAnimated(tile_info, meta_windows, ctx) {
        let x = tile_info.x;
        for (const level of tile_info.levels) {
            let y = level.y;
            for (const windowDesc of level.windows) {
                const targetX = windowDesc.targetX !== undefined ? windowDesc.targetX : x;
                const targetY = windowDesc.targetY !== undefined ? windowDesc.targetY : y;

                const window = meta_windows.find(w => w.get_id() === windowDesc.id);
                if (window) this._placeAnimatedWindow(window, windowDesc, targetX, targetY, 'V', ctx);
                y += windowDesc.height + constants.WINDOW_SPACING;
            }
            x += level.width + constants.WINDOW_SPACING;
        }
    }

    // Sort one window into how this pass treats it: reshrink-pending/miniature (actor transform),
    // grabbed/resizing (leave it to the cursor), pending-mini/grabbed (claim region, don't
    // animate), or normal (animate).
    _placeAnimatedWindow(window, windowDesc, tx, ty, orient, ctx) {
        // The sibling path gets this clamp from Mutter itself, which never honours an out-of-area
        // move_resize_frame. Miniatures ride on an actor transform, which Mutter does not police,
        // so a packed column taller than the work area walks them off the bottom edge.
        ({ x: tx, y: ty } = clampToWorkArea(tx, ty, windowDesc.width, windowDesc.height, ctx.bounds));

        const region = { x: tx, y: ty, width: windowDesc.width, height: windowDesc.height };

        if (ctx.reshrinkMiniIds.has(window.get_id())) {
            // reshrinkMiniature owns scale and position here; easing at the stale scale would
            // cover the neighbour for the whole ease.
            this._recordRegion(window, region, ctx);
            ctx.heldLayouts.push({ window, rect: region });
            Logger.log(`[MINIATURE] reshrink-pending ${window.get_id()}: region=(${region.x},${region.y}) size=${region.width}x${region.height}`);
            return;
        }

        if (WindowState.get(window, IS_MINIATURE)) {
            this._animateMiniatureRegion(window, tx, ty, region, orient, ctx);
            return;
        }

        if (windowDesc.id === ctx.resizingWindowId) {
            // The user's own resize owns the size; only the position follows the layout.
            this._recordRegion(window, region, ctx);
            window.move_frame(false, tx, ty);
            return;
        }

        if (ctx.pendingMiniIds.has(window.get_id())) {
            // Pending miniature: capture the region, but skip animateReTiling. createMiniature handles
            // all visual animation; a concurrent move_resize_frame would shift the actor mid-animation.
            this._recordRegion(window, region, ctx);
            ctx.heldLayouts.push({ window, rect: region });
            Logger.log(`[LAYOUT] ${orient} pending-mini ${window.get_id()}: region=(${region.x},${region.y}) size=${region.width}x${region.height}`);
        } else if (window.get_id() === this._grabbedWindowId) {
            // Mutter's grab wins every frame, so a move_resize_frame here just yanks the window off
            // the cursor and snaps back. Claim the region; the drop lands in it.
            this._recordRegion(window, region, ctx);
            ctx.heldLayouts.push({ window, rect: region });
            Logger.log(`[LAYOUT] ${orient} grabbed ${window.get_id()}: region=(${region.x},${region.y}) size=${region.width}x${region.height}`);
        } else {
            this._recordRegion(window, region, ctx);
            Logger.log(`[LAYOUT] ${orient} window ${window.get_id()}: target=(${tx},${ty}) size=${windowDesc.width}x${windowDesc.height}`);
            ctx.windowLayouts.push({ window, rect: region });
        }
    }

    // Do NOT move_frame for miniatures (Mutter may reject); drive by actor transform and keep
    // MosaicModel in sync, since MosaicLayoutStrategy reads it for the overview region.
    _animateMiniatureRegion(window, tx, ty, region, orient, ctx) {
        const actor = window.get_compositor_private();
        const sc = WindowState.get(window, MINIATURE_SCALE) ?? 1;
        if (actor && !actor.is_destroyed()) {
            // Siblings in this pass go through shouldAnimateWindow; the miniature follows the same
            // gate, or it animates while the windows stand still. A create or restore in flight keeps
            // its own ease, which resumes toward the stashed target.
            const animKind = WindowState.get(window, MINIATURE_ANIM_KIND);
            if (animKind === 'create' || animKind === 'restore' ||
                this._animationsManager?.shouldAnimateWindow(window)) {
                animateMiniatureToTarget(actor, window, sc, tx, ty, constants.ANIMATION_DURATION_MS,
                    this._animationsManager, REFLOW_EASE);
            } else {
                this._animationsManager?.stopTranslationEase(window.get_id());
                WindowState.remove(window, ANIMATING_MINIATURE);
                WindowState.remove(window, MINIATURE_ANIM_KIND);
                applyMiniatureActorState(actor, sc, tx, ty);
                WindowState.set(window, MINIATURE_TARGET_POS, { x: tx, y: ty });
            }
        }
        this._recordRegion(window, region, ctx);
        Logger.log(`[MINIATURE] animateTile ${orient} ${window.get_id()}: target=(${tx},${ty}) scale=${sc.toFixed(4)} region=${region.width}x${region.height}`);
    }

    // ctx carries the workspace/monitor this tile pass is running for, so the model can be
    // flushed later without guessing which workspace a deferred window belongs to.
    _recordRegion(window, region, ctx) {
        MosaicModel.setRegion(window, region, ctx.workspace, ctx.monitor);
        if (ctx.regionsOut) ctx.regionsOut.set(window.get_id(), region);
    }

    // Release the workspace lock after move_resize's signals have likely fired (delay matches
    // the animation). No registry means the extension is disabling, so unlock immediately.
    _scheduleWorkspaceUnlock(workspace) {
        if (!(this._extension && this._extension.windowHandler)) return;

        if (this._extension._timeoutRegistry) {
            this._extension._timeoutRegistry.add(constants.ANIMATION_DURATION_MS + 100, () => {
                this._extension.windowHandler.unlockWorkspace(workspace);
            }, 'unlockWorkspace');
        } else {
            this._extension.windowHandler.unlockWorkspace(workspace);
        }
    }

    cascadeWorkspaceWindows(workspace) {
        if (!isWorkspaceAlive(workspace)) return;

        const nMonitors = global.display.get_n_monitors();
        for (let monitor = 0; monitor < nMonitors; monitor++) {
            this._cascadeMonitorWindows(workspace, monitor);
        }
    }

    _cascadeMonitorWindows(workspace, monitor) {
        const workArea = this._clampedWorkArea(workspace, monitor);
        if (!workArea || workArea.width <= 0) return;

        const windows = this._windowingManager
            ?.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !this._windowingManager.isMaximizedOrFullscreen(w)) ?? [];

        if (windows.length === 0) return;

        windows.sort((a, b) => {
            const fa = a.get_frame_rect(), fb = b.get_frame_rect();
            return (fb.width * fb.height) - (fa.width * fa.height);
        });

        const OFFSET = 56;

        const frames = windows.map(w => w.get_frame_rect());
        const relPositions = frames.map((f, i) => ({ x: i * OFFSET, y: i * OFFSET, w: f.width, h: f.height }));

        const groupW = Math.max(...relPositions.map(p => p.x + p.w));
        const groupH = Math.max(...relPositions.map(p => p.y + p.h));

        const originX = workArea.x + Math.max(0, Math.round((workArea.width  - groupW) / 2));
        const originY = workArea.y + Math.max(0, Math.round((workArea.height - groupH) / 2));

        Logger.log(`[CASCADE] workArea=(${workArea.x},${workArea.y} ${workArea.width}x${workArea.height}) group=(${groupW}x${groupH}) origin=(${originX},${originY}) windows=${windows.length}`);

        const layouts = windows.map((w, i) => {
            const p = relPositions[i];
            const x = Math.min(originX + p.x, workArea.x + workArea.width  - p.w);
            const y = Math.min(originY + p.y, workArea.y + workArea.height - p.h);
            Logger.log(`[CASCADE] w=${w.get_id()} frame=(${frames[i].x},${frames[i].y} ${p.w}x${p.h}) -> (${x},${y})`);
            return { window: w, rect: { x, y, width: p.w, height: p.h } };
        });

        // Raise from largest (back) to smallest (front) to establish visual stacking order.
        for (const w of windows) {
            w.raise();
        }
        // Focus the smallest window so it appears on top and is ready to interact with.
        // Only on the active workspace, since activate() on a background one drags the shell over to it.
        if (workspace === global.workspace_manager.get_active_workspace())
            windows[windows.length - 1].activate(global.get_current_time());

        this._animationsManager?.animateReTiling(layouts);
    }

    // Enable and the Quick Settings toggle squeeze what's there; ejecting on re-enable would scatter
    // the user's windows.
    enforceWorkspaceFit(workspace, monitor) {
        this.retileWithAllocation(workspace, monitor, null, { keepOversized: true });
    }

    // Releases a lock acquired by tileWorkspaceWindows for paths that bail out
    // before reaching _animateTileLayout (which normally owns the deferred unlock).
    _unlockWorkspaceEarlyReturn(workspace) {
        if (this._extension && this._extension.windowHandler) {
            this._extension.windowHandler.unlockWorkspace(workspace);
        }
    }

    // Decide what to do with an overflowing reference window. Returns { tile_info,
    // referenceOverflowSkipped }, or { stop: true } when a returning sacred window can't be fit.
    _handleReferenceOverflow(reference_meta_window, windows, tileArea, workspace, tile_info) {
        // Only overflow a window whose arrival is still being placed; this prevents expelling
        // existing windows during resize retiling.
        const isNewlyAdded = this._isArrivalPending(reference_meta_window);
        if (!isNewlyAdded && !WindowState.get(reference_meta_window, 'sacredRestore')) {
            Logger.log(`Skipping overflow for ${reference_meta_window.get_id()} - not a new window`);
            return { tile_info, referenceOverflowSkipped: true };
        }

        if (WindowState.get(reference_meta_window, 'sacredRestore')) {
            Logger.log(`Skipping overflow for ${reference_meta_window.get_id()}: sacred restore in progress`);
            // The allocation already gave way for a returning sacred window; still overflowing
            // means it can't fit at all.
            return this._abortSacredFit(workspace);
        }

        this._expelReferenceWindow(reference_meta_window, windows);
        return { tile_info: this._tile(windows, tileArea), referenceOverflowSkipped: false };
    }

    _abortSacredFit(workspace) {
        this._positionSnapshot = null;
        this._restoreAnchor = null;
        this._unlockWorkspaceEarlyReturn(workspace);
        return { stop: true };
    }

    // The latest arrival leaves, one per pass; leaving retiles, so the next pass takes the next
    // one if it still doesn't fit. The reference of a keep-oversized pass is the window just
    // resized, which is never the one to go. A drag or live resize waits for its release.
    // A shrink of the mosaic's own area (an edge tile taking a side) opens a squeeze that lasts until
    // a pass fits again. Drag and resize passes run on provisional areas, so they don't count.
    _noteTileArea(workspace, monitor, tileArea, overflow, reference) {
        if (this.isDragging || this.isResizing) return false;
        const key = `${workspace.index()}:${monitor}`;
        const shrank = areaShrank(this._tileAreas.get(key), tileArea);
        this._tileAreas.set(key, { width: tileArea.width, height: tileArea.height });
        if (!overflow) {
            this._squeezes.delete(key);
            return false;
        }
        if (shrank && !this._squeezes.has(key)) this._squeezes.set(key, new Set());
        // A window opening into a full mosaic still goes by arrival order.
        if (reference && this._isArrivalPending(reference)) return false;
        return this._squeezes.has(key);
    }

    _ejectForSurvivingOverflow(overflow, meta_windows, workspace, monitor, referenceProtected, reference, squeezed) {
        if (!overflow || this.isDragging || this.isResizing) return false;

        const members = meta_windows.filter(w => isWindowAlive(w) && !this._windowingManager.isExcluded(w));
        const protectedWindow = referenceProtected ? reference : null;
        if (squeezed) return this._ejectForSqueeze(members, workspace, monitor, protectedWindow);
        if (members.length <= 1) return false;
        const victim = this._latestArrival(members, protectedWindow);
        if (!victim) return false;

        Logger.log(`[TRANSIENT] overflow: latest arrival ${victim.get_id()} leaves the mosaic`);
        this._extension.transientManager.add(victim, { foreground: victim.has_focus(), heldBy: this._resizedBy(protectedWindow) });
        return true;
    }

    predictResizeEvictions(window, workspace, monitor) {
        const out = new Set();
        const edgeTiled = new Set((this._edgeTilingManager?.getEdgeTiledWindows(workspace, monitor) ?? []).map(t => t.window));
        for (;;) {
            const members = this._eligibleTileWindows(workspace, monitor, null, false)
                .filter(w => !out.has(w) && !edgeTiled.has(w) && isWindowAlive(w));
            // No eviction makes room beside a maximized window, so the loop would empty the workspace.
            if (members.length <= 1 || this._hasMaximizedWindow(members)) break;
            const without = out.size > 0 ? out : null;
            if (!this.retileWithAllocation(workspace, monitor, window, { dryRun: true, keepOversized: true, without }).overflow) break;
            const victim = this._latestArrival(members, window);
            if (!victim) break;
            out.add(victim);
        }
        return [...out];
    }

    // All at once: a pass after the first leaves would have no resize to hold, so it would shrink
    // the resized window instead of sending the next one out.
    evictForResize(window, workspace, monitor) {
        const transients = this._extension.transientManager;
        for (const victim of this.predictResizeEvictions(window, workspace, monitor)) {
            Logger.log(`[TRANSIENT] resize release: ${victim.get_id()} leaves the mosaic`);
            transients.add(victim, { foreground: victim.has_focus(), heldBy: window });
        }
    }

    // Shrinking the resized window to let the victim back in would undo the resize.
    _resizedBy(protectedWindow) {
        if (!protectedWindow) return null;
        return protectedWindow.get_id() === this._animationsManager?.getResizingWindowId() ? protectedWindow : null;
    }

    // A window mid-restore is the user's explicit pick; sending it out undoes the restore they
    // just asked for.
    _latestArrival(members, protectedWindow) {
        const victimId = pickEvictee(members.map(w => ({
            id: w.get_id(),
            addedTime: WindowState.get(w, 'addedTime') || 0,
            protected: w === protectedWindow || !!WindowState.get(w, 'restoringFromMiniature'),
        })));
        return members.find(w => w.get_id() === victimId) ?? null;
    }

    // The squeezed mosaic keeps its most recently used windows. Once it's down to one window or none,
    // the most recent window able to fill the opposite half takes it instead, and the rest go out.
    _ejectForSqueeze(members, workspace, monitor, protectedWindow) {
        const key = `${workspace.index()}:${monitor}`;
        const sentOut = this._squeezes.get(key);
        const mru = this._windowingManager.getMRUOrder(workspace);
        const transients = this._extension.transientManager;

        if (members.length <= 2) {
            if (this._handOppositeHalf(members, sentOut, workspace, monitor, mru)) return true;
            // Nobody can take the other half, so a mosaic of one isn't kept either.
            Logger.log('[TRANSIENT] mosaic squeezed to one window or none, none can fill a half: all leave');
            for (const w of members) transients.add(w, { foreground: w.has_focus() });
            this._squeezes.delete(key);
            return true;
        }

        const victimId = pickLeastRecent(members.map(w => ({
            id: w.get_id(), mruRank: mru.get(w.get_id()),
            protected: w === protectedWindow || !!WindowState.get(w, 'restoringFromMiniature'),
        })));
        const victim = members.find(w => w.get_id() === victimId);
        if (!victim) return false;

        Logger.log(`[TRANSIENT] mosaic area shrank: least recent ${victim.get_id()} leaves the mosaic`);
        sentOut.add(victim);
        transients.add(victim, { foreground: victim.has_focus() });
        return true;
    }

    _handOppositeHalf(members, sentOut, workspace, monitor, mru) {
        const edge = this._edgeTilingManager;
        const tiles = edge?.getEdgeTiledWindows(workspace, monitor) ?? [];
        const sides = new Set(tiles.map(t => ZONE_SIDE[t.zone]));
        if (sides.size !== 1) return false;
        const [side] = sides;
        const workArea = workspace.get_work_area_for_monitor(monitor);
        const transients = this._extension.transientManager;

        const here = new Set(transients.transientsOf(workspace, monitor));
        const candidates = [...members, ...[...sentOut].filter(w => here.has(w))];
        const chosenId = pickOppositeTile(candidates.map(w => ({
            id: w.get_id(), mruRank: mru.get(w.get_id()),
            tileable: !this._windowingManager.isMaximizedOrFullscreen(w) && edge.canTileOppositeHalf(w, side, workArea),
        })));
        const chosen = candidates.find(w => w.get_id() === chosenId);
        if (!chosen) return false;

        Logger.log(`[TRANSIENT] mosaic squeezed to one window or none: ${chosen.get_id()} takes the opposite half`);
        if (transients.isTransient(chosen)) transients.remove(chosen, { reason: 'edge' });
        for (const w of members)
            if (w !== chosen) transients.add(w, { foreground: false });
        this._squeezes.delete(`${workspace.index()}:${monitor}`);
        return edge.tileOppositeHalf(chosen, side, workArea, tiles.find(t => ZONE_SIDE[t.zone] === side).window);
    }

    _expelReferenceWindow(reference_meta_window, windows) {
        // Match by descriptor id, since descriptor.index drifts after edge-tiled/sacred windows filtered.
        const id = reference_meta_window.get_id();
        for (let i = 0; i < windows.length; i++) {
            if (windows[i].id === id) {
                windows.splice(i, 1);
                break;
            }
        }
        this._extension.transientManager.add(reference_meta_window, { foreground: true });
    }

    // A miniature never moves its frame; it's drawn scaled at its target, and that's where the
    // user sees it.
    _visibleCenter(w) {
        const tgt = WindowState.get(w, IS_MINIATURE) && WindowState.get(w, MINIATURE_TARGET_POS);
        const pre = tgt && WindowState.get(w, PRE_MINIATURE_SIZE);
        const sc = WindowState.get(w, MINIATURE_SCALE);
        if (pre && sc)
            return { cx: tgt.x + (pre.width * sc) / 2, cy: tgt.y + (pre.height * sc) / 2 };
        // Not the frame: with the overview open Mutter drops our moves, so each window reports
        // where it sat before the overview opened, and a new one reports where it appeared.
        const r = MosaicModel.geometryOf(w);
        return { cx: r.x + r.width / 2, cy: r.y + r.height / 2 };
    }

    _snapshotPositions(meta_windows) {
        this._positionSnapshot = new Map();
        for (const w of meta_windows)
            this._positionSnapshot.set(w.get_id(), this._visibleCenter(w));
    }

    // The restore path tiles with a null reference, so search these for the flagged window and
    // pull it toward its old miniature region.
    _resolveRestoreAnchor(meta_windows) {
        this._restoreAnchor = null;
        for (const w of meta_windows) {
            const rc = WindowState.get(w, 'restoreAnchorCenter');
            if (rc) {
                this._restoreAnchor = { id: w.get_id(), cx: rc.cx, cy: rc.cy };
                return;
            }
        }
    }

    // Only a restore or a rejoin reads these during allocation (_shrinkForRestore); every other pass keeps
    // allocating without a snapshot, as the fit probes of 6+ windows would scan another order.
    _prepareRestoreAllocation(meta_windows) {
        this._resolveRestoreAnchor(meta_windows);
        if (this._restoreAnchor) this._snapshotPositions(meta_windows);
    }

    // Snapshot positions (for stability scoring), find any restore anchor, and resolve the
    // pinned composition, all read by the _tile call that follows.
    _prepareTilePass(meta_windows, windows, workspace) {
        this._snapshotPositions(meta_windows);
        this._resolveRestoreAnchor(meta_windows);

        // Zero-displacement bias makes stability scoring revert explicit drag order; suppress once.
        if (this._skipStabilityForNextTile) {
            this._skipStabilityForNextTile = false;
            this._positionSnapshot = null;
            this._restoreAnchor = null;
        }

        // Honor a pinned composition only while it still matches the current window count; a
        // count change (window opened/closed) invalidates it, handing control to the auto-layout.
        this._activePinnedShape = null;
        this._activePinnedVertical = null;
        this._activePinnedWorkspace = workspace;
        this._pinnedRolesUnchanged = false;
        const pin = this._pinnedComposition.get(workspace);
        if (!pin) return;
        if (pin.count !== windows.length) {
            this._pinnedComposition.delete(workspace);
            return;
        }

        this._activePinnedShape = pin.shape;
        this._activePinnedVertical = pin.vertical;
        // A drop retiles three times and the suppression above only covers the first, so who was a
        // thumbnail at pin time says how long the dropped order still stands. Not pixel sizes, since
        // the allocator nudges those by a few px between passes.
        const roles = windows.map(w => {
            const thumb = WindowState.get(w.metaWindow, IS_MINIATURE) || WindowState.get(w.metaWindow, PENDING_MINIATURE);
            return `${w.id}:${thumb ? 't' : 'w'}`;
        }).sort().join();
        pin.roles ??= roles;
        this._pinnedRolesUnchanged = pin.roles === roles;
    }

    // A single window never overflows; a maximized/fullscreen sibling always forces it.
    _determineOverflow(tile_info, workspace_windows, reference, allocation) {
        if (workspace_windows.length <= 1) return false;
        if (this._holdsSacredWindow(workspace_windows, reference)) return true;
        return tile_info.overflow || allocation?.trapsMember === true;
    }

    // Fold existing edge tiles into the pass. Returns { stop: true } when the caller must bail
    // (both sides walled off, or nothing left to tile), else the updated { work_area, meta_windows }.
    _applyEdgeTiledConstraints(edgeTiledWindows, workspace, monitor, reference_meta_window, meta_windows, workspace_windows) {
        Logger.log(`Found ${edgeTiledWindows.length} edge-tiled window(s)`);
        const sides = new Set(edgeTiledWindows.map(w => ZONE_SIDE[w.zone]));

        if (sides.has('left') && sides.has('right')) {
            return this._handleBothSidesEdgeTiled(edgeTiledWindows, workspace, monitor, reference_meta_window);
        }

        const remainingSpace = this._edgeTilingManager.calculateRemainingSpace(workspace, monitor);
        if (this.dragRemainingSpace) {
            Logger.log(`Reusing drag remaining space: x=${this.dragRemainingSpace.x}, w=${this.dragRemainingSpace.width}`);
            return { work_area: this.dragRemainingSpace, meta_windows };
        }

        const edgeTiledIds = edgeTiledWindows.map(s => s.window.get_id());
        const nonEdgeTiledCount = workspace_windows.filter(w => !edgeTiledIds.includes(w.get_id())).length;
        Logger.log(`Remaining space: x=${remainingSpace.x}, y=${remainingSpace.y}, w=${remainingSpace.width}, h=${remainingSpace.height}`);
        Logger.log(`Total workspace windows: ${workspace_windows.length}, Non-edge-tiled: ${nonEdgeTiledCount}`);

        let filtered = meta_windows.filter(w => !edgeTiledIds.includes(w.get_id()));
        Logger.log(`After filtering edge-tiled: ${filtered.length} windows to tile`);

        // Sacred windows (maximized/fullscreen) never get touched by the mosaic.
        const beforeMaxFilter = filtered.length;
        filtered = filtered.filter(w => !this._windowingManager.isMaximizedOrFullscreen(w));
        if (filtered.length < beforeMaxFilter) {
            Logger.log(`Filtered ${beforeMaxFilter - filtered.length} maximized/fullscreen (sacred) windows`);
        }

        if (filtered.length === 0) {
            Logger.log('No non-edge-tiled windows to tile');
            this._unlockWorkspaceEarlyReturn(workspace);
            return { stop: true };
        }

        return { work_area: remainingSpace, meta_windows: filtered };
    }

    // Both sides walled off, so the mosaic has no room. Expel the mosaic windows only when an
    // edge tile just completed the wall (or the newcomer is one of them); otherwise leave them.
    _handleBothSidesEdgeTiled(edgeTiledWindows, workspace, monitor, reference_meta_window) {
        // During a drag only the preview may move; touching frames would fight the grab.
        if (this.isDragging) {
            Logger.log('Both sides edge-tiled - deferring overflow until drag ends');
            this._unlockWorkspaceEarlyReturn(workspace);
            return { stop: true };
        }

        Logger.log('Both sides edge-tiled - workspace fully occupied');

        const edgeTiledIds = edgeTiledWindows.map(w => w.window.get_id());
        const isReferenceEdgeTiled = reference_meta_window && edgeTiledIds.includes(reference_meta_window.get_id());

        for (const window of this._edgeTilingManager.getNonEdgeTiledWindows(workspace, monitor)) {
            const isRef = reference_meta_window && window.get_id() === reference_meta_window.get_id();
            if ((isRef || isReferenceEdgeTiled) &&
                !this._windowingManager.isExcluded(window) &&
                !this._windowingManager.isMaximizedOrFullscreen(window)) {
                Logger.log(`Expelling non-edge-tiled window ${window.get_id()} (RefEdgeTiled=${isReferenceEdgeTiled}, IsRef=${isRef})`);
                this._extension.transientManager.add(window, { foreground: false });
            }
        }

        this._unlockWorkspaceEarlyReturn(workspace);
        return { stop: true };
    }

    // No monitor and no reference means "tile the whole workspace": recurse once per monitor,
    // each handling its own lock, then release this workspace's lock after they settle.
    _tileEachMonitor(workspace, keep_oversized_windows, excludeFromTiling, dryRun) {
        const nMonitors = global.display.get_n_monitors();
        if (nMonitors > 1) {
            Logger.log(`Auto-tiling workspace ${workspace.index()} across ${nMonitors} monitors`);
        }
        for (let m = 0; m < nMonitors; m++) {
            this.tileWorkspaceWindows(workspace, null, m, keep_oversized_windows, excludeFromTiling, dryRun, true);
        }

        if (!(this._extension && this._extension.windowHandler)) return;
        if (this._extension._timeoutRegistry) {
            this._extension._timeoutRegistry.add(constants.ANIMATION_DURATION_MS + 50, () => {
                this._extension.windowHandler.unlockWorkspace(workspace);
            }, 'unlockWorkspaceRecursive');
        } else {
            // No registry, so unlock immediately (extension is likely disabling)
            this._extension.windowHandler.unlockWorkspace(workspace);
        }
    }

    tileWorkspaceWindows(workspace, reference_meta_window, _monitor, keep_oversized_windows, excludeFromTiling = false, dryRun = false, isRecursive = false) {
        if (this._tileRequestBlocked(workspace, _monitor)) {
            return { overflow: false, layout: null };
        }

        Logger.log(`tileWorkspaceWindows: Starting for workspace ${workspace.index()} (isRecursive=${isRecursive})`);

        const opened = this._openTilePass(workspace, reference_meta_window, _monitor, keep_oversized_windows, excludeFromTiling, dryRun, isRecursive);
        if (opened.done) return opened.result;
        _monitor = opened.monitor;

        const ctx = this._buildTileContext(workspace, reference_meta_window, _monitor, excludeFromTiling, dryRun);
        if (ctx.done) return ctx.result;
        const { meta_windows, windows, work_area, monitor, workspace_windows, edgeTiledWindows } = ctx;

        const tileArea = this._effectiveTileArea(work_area);
        this._prepareRestoreAllocation(meta_windows);
        const allocation = this._runAllocation(meta_windows, windows, tileArea, workspace, reference_meta_window, !dryRun);

        this._preapplyPendingMiniSizes(windows);

        // Computed regions from this pass, returned to the caller so it can find
        // miniature positions without depending on the ComputedLayouts side-channel.
        const computedRegions = new Map();

        this._prepareTilePass(meta_windows, windows, workspace);

        let tile_info = this._tile(windows, tileArea, dryRun);
        this._activePinnedShape = null;
        this._activePinnedVertical = null;
        const overflow = this._determineOverflow(tile_info, workspace_windows, reference_meta_window, allocation);

        if (dryRun) return this._dryRunResult(overflow, workspace);

        const refPhase = this._maybeEjectReference(
            overflow, keep_oversized_windows, reference_meta_window, edgeTiledWindows, windows, tileArea, workspace, tile_info);
        if (refPhase.stop) return { overflow: true, layout: null };
        tile_info = refPhase.tile_info;

        this._positionSnapshot = null;
        this._restoreAnchor = null;
        this._recordGroupStability(tile_info);
        this._rememberEdgePreview(workspace, tile_info);
        Logger.log(`Drawing tiles - isDragging: ${this.isDragging}, using tileArea: x=${tileArea.x}, y=${tileArea.y}`);

        // Ejecting and miniaturizing above can both come back still overflowing, and the packer
        // force-stacks into the work area rather than refusing, so drawing it piles windows up;
        // the eviction retiles once the window has left.
        const squeezed = this._noteTileArea(workspace, monitor, tileArea, overflow, reference_meta_window);
        if (this._ejectForSurvivingOverflow(overflow, meta_windows, workspace, monitor, keep_oversized_windows, reference_meta_window, squeezed)) {
            // The miniaturization above still stands; finalize it here too, or the flagged
            // window never gets its miniature and stays frozen out of every later pass.
            this._finalizeTilePass(overflow, meta_windows, computedRegions, tileArea, workspace, isRecursive);
            return { overflow: true, layout: null };
        }

        this._positionTiledWindows(workspace, monitor, tile_info, tileArea, meta_windows, reference_meta_window, computedRegions, work_area);

        this._publishToOverviewIfAvailable(workspace, monitor);

        this._offerRejoin(workspace, monitor, overflow);

        return this._finalizeTilePass(overflow, meta_windows, computedRegions, tileArea, workspace, isRecursive);
    }

    // destroyMasks + lock, then resolve the target monitor (dispatching per-monitor when none given).
    // Returns {done, result} to short-circuit, else {done:false, monitor}.
    _openTilePass(workspace, reference_meta_window, _monitor, keep_oversized_windows, excludeFromTiling, dryRun, isRecursive) {
        if (!isRecursive && !dryRun) {
            this.destroyMasks();
        }

        // LOCK: Prevent spurious overflow detection during tiling shifts
        if (this._extension && this._extension.windowHandler) {
            this._extension.windowHandler.lockWorkspace(workspace);
        }

        if (_monitor === null || _monitor === undefined) {
            if (!reference_meta_window) {
                this._tileEachMonitor(workspace, keep_oversized_windows, excludeFromTiling, dryRun);
                return { done: true, result: { overflow: false, layout: null } };
            }
            _monitor = reference_meta_window.get_monitor();
        }

        return { done: false, monitor: _monitor };
    }

    // Working geometry for the pass: descriptors, work area, resolved monitor, edge-tiled regions.
    // Returns {done, result} to short-circuit, else the context locals.
    _buildTileContext(workspace, reference_meta_window, _monitor, excludeFromTiling, dryRun = false) {
        if (this._windowingManager) {
            this._windowingManager.invalidateWindowsCache();
        }

        const working_info = this._getWorkingInfo(workspace, reference_meta_window, _monitor, excludeFromTiling);
        if (!working_info) {
            this._unlockWorkspaceEarlyReturn(workspace);
            const overflow = dryRun && this._blockedBySacred(workspace, _monitor, reference_meta_window);
            return { done: true, result: { overflow, layout: null } };
        }
        let meta_windows = working_info.meta_windows;
        const windows = working_info.windows;
        let work_area = working_info.work_area;
        const monitor = working_info.monitor;

        const workspace_windows = this._windowingManager.getMonitorWorkspaceWindows(workspace, monitor);

        let edgeTiledWindows = [];
        if (this._edgeTilingManager) {
            edgeTiledWindows = this._edgeTilingManager.getEdgeTiledWindows(workspace, monitor);
            Logger.log(`tileWorkspaceWindows: Found ${edgeTiledWindows.length} edge-tiled windows`);
        }

        if (edgeTiledWindows.length > 0) {
            const edgeResult = this._applyEdgeTiledConstraints(
                edgeTiledWindows, workspace, monitor, reference_meta_window, meta_windows, workspace_windows);
            if (edgeResult.stop) return { done: true, result: { overflow: false, layout: null } };
            meta_windows = edgeResult.meta_windows;
            work_area = edgeResult.work_area;
        }

        const rejoined = this._rejoinInstead(workspace, monitor, reference_meta_window, dryRun);
        if (rejoined) {
            this._unlockWorkspaceEarlyReturn(workspace);
            return { done: true, result: rejoined };
        }
        return { done: false, meta_windows, windows, work_area, monitor, workspace_windows, edgeTiledWindows };
    }

    // Only a pass that settled with room to spare can have opened space; an overflowing one is
    // about to evict, and taking a window back in then is the ping-pong.
    // An arrival's own pass places it first; a transient that fits too comes in on the next one.
    _rejoinInstead(workspace, monitor, reference, dryRun) {
        if (dryRun || this.isDragging || this.isResizing) return null;
        if (reference && WindowState.get(reference, 'pendingFirstPlacement')) return null;
        return this._extension?.transientManager?.rejoinNow(workspace, monitor) ?? null;
    }

    _offerRejoin(workspace, monitor, overflow) {
        if (overflow || this.isDragging || this.isResizing) return;
        this._extension?.transientManager?.scheduleRejoin(workspace, monitor);
    }

    _finalizeTilePass(overflow, meta_windows, computedRegions, tileArea, workspace, isRecursive) {
        if (!isRecursive) {
            this._createPendingMiniatures(meta_windows, computedRegions, tileArea);
            this._applyPendingReshrinks(computedRegions, tileArea);
        }

        const result = { overflow, layout: this._cachedTileResult?.windows || null, computedRegions };
        this.emit('mosaic-changed', workspace);

        if (!isRecursive)
            this._pendingMiniatureWindows = [];

        return result;
    }

    _publishToOverviewIfAvailable(workspace, monitor) {
        this._extension?.mosaicRenderer?.publishToOverview(workspace, monitor);
    }

    // Eject the reference window when it caused the overflow, unless edge-tiling or a drag
    // owns its placement. Returns {stop} to abort, else the possibly-updated tile_info.
    _maybeEjectReference(overflow, keep_oversized_windows, reference_meta_window, edgeTiledWindows, windows, tileArea, workspace, tile_info) {
        const canOverflow = this._canExpelReference(reference_meta_window, edgeTiledWindows);

        if (!(overflow && !keep_oversized_windows && reference_meta_window && canOverflow && !this.isDragging))
            return { stop: false, tile_info, referenceOverflowSkipped: false };

        const refResult = this._handleReferenceOverflow(reference_meta_window, windows, tileArea, workspace, tile_info);
        if (refResult.stop) return { stop: true };
        return { stop: false, tile_info: refResult.tile_info, referenceOverflowSkipped: refResult.referenceOverflowSkipped };
    }

    // Block expulsion if edge-tiled (except a non-edge reference); the edge region owns its geometry.
    _canExpelReference(reference_meta_window, edgeTiledWindows) {
        const hasEdgeTiledWindows = edgeTiledWindows && edgeTiledWindows.length > 0;
        const referenceIsEdgeTiled = reference_meta_window &&
            edgeTiledWindows?.some(s => s.window.get_id() === reference_meta_window.get_id());
        return !hasEdgeTiledWindows || !referenceIsEdgeTiled;
    }

    _effectiveTileArea(work_area) {
        return this.isDragging && this.dragRemainingSpace ? this.dragRemainingSpace : work_area;
    }

    _dryRunResult(overflow, workspace) {
        this._positionSnapshot = null;
        this._restoreAnchor = null;
        this._unlockWorkspaceEarlyReturn(workspace);
        return { overflow, layout: this._cachedTileResult?.windows || null };
    }

    // Pre-apply mini sizes so the initial _tile sees the correct footprint.
    _preapplyPendingMiniSizes(windows) {
        if (!this._pendingMiniatureWindows) {
            this._pendingMiniatureWindows = [];
        }
        for (const pm of this._pendingMiniatureWindows) {
            this._preapplyPendingMiniSize(windows, pm.window, pm.miniSize);
        }
        // A queued reshrink repaints at whatever region this pass records, so pack the size it's
        // heading to, not the one it still has.
        if (this._pendingReshrinks?.length > 0) {
            // A restore can consume the mini the plan was for; sizing a real window's descriptor
            // from that dead plan would pack a full frame into a miniature slot.
            this._pendingReshrinks = this._pendingReshrinks.filter(rs => WindowState.get(rs.window, IS_MINIATURE));
            for (const rs of this._pendingReshrinks) {
                this._preapplyPendingMiniSize(windows, rs.window, rs.miniSize);
            }
        }
    }

    _preapplyPendingMiniSize(windows, window, miniSize) {
        if (!miniSize) return;
        const desc = windows.find(d => d.id === window.get_id());
        if (desc) {
            desc.width = miniSize.width;
            desc.height = miniSize.height;
        }
    }

    _recordGroupStability(tile_info) {
        if (!(tile_info?.levels?.length > 0)) return;
        this._lastTiledOrder = tile_info.levels.flatMap(l => l.windows).map(w => w.id);
        const newGroupAssignment = {
            pairs: this._coMembershipPairs(tile_info.levels),
            ids: new Set(tile_info.levels.flatMap(l => l.windows.map(w => w.id))),
        };
        this._lastGroupAssignment = newGroupAssignment;
        this._lastTiledVertical = !!tile_info.vertical;
        this._lastTiledShape = tile_info.vertical && tile_info.levels.every(lv => lv.rows)
            ? tile_info.levels.map(lv => lv.rows.map(r => r.windows.length)) : null;
        this._lastTiledRowCounts = !tile_info.vertical
            ? tile_info.levels.map(lv => lv.windows.length) : null;
        this._lastTiledMirror = tile_info.mirror ?? null;
        this._lastScreenOrder = this._screenOrder(tile_info);
        this._lastTileRanked = !!tile_info.orderOptimized;
        // Partition rather than the pair set, which is quadratic and fires on every drag retile.
        const partition = tile_info.levels.map(l => `[${l.windows.map(w => w.id).join(',')}]`).join('');
        Logger.log(`[GROUP STABILITY] Recorded ${newGroupAssignment.pairs.size} pairs over ${partition}`);
    }

    // Placers lay out left to right and top to bottom, so a mirrored pass reads back in reverse
    // of the build order, along the axes the mirror flipped.
    _screenOrder({ levels, vertical, mirror }) {
        if (!mirror) return null;
        const flip = (list, axis) => (axis ? [...list].reverse() : list);
        return flip(levels, vertical ? mirror.x : mirror.y).flatMap(level => {
            if (!vertical) return flip(level.windows, mirror.x);
            if (!level.rows) return flip(level.windows, mirror.y);
            return flip(level.rows, mirror.y).flatMap(row => flip(row.windows, mirror.x));
        }).map(w => w.id);
    }

    _positionTiledWindows(workspace, monitor, tile_info, tileArea, meta_windows, reference_meta_window, computedRegions, work_area) {
        let animationsHandledPositioning = false;
        if (!this.isDragging && tile_info && tile_info.levels && tile_info.levels.length > 0) {
            // The reference is left alone because a grab may own it; a window coming back into the
            // mosaic has no grab, and has to be seen travelling to its slot.
            let heldWindow = reference_meta_window;
            if (reference_meta_window && WindowState.get(reference_meta_window, 'justReturnedFromExclusion')) {
                Logger.log(`Allowing animation for returning excluded window ${reference_meta_window.get_id()}`);
                WindowState.remove(reference_meta_window, 'justReturnedFromExclusion');
                heldWindow = null;
            }

            animationsHandledPositioning = this._animateTileLayout(workspace, monitor, tile_info, tileArea, meta_windows, heldWindow, computedRegions, work_area);
        }

        if (!animationsHandledPositioning) {
            Logger.log('Animations did not handle positioning, calling drawTile');
            this._drawTile(workspace, monitor, tile_info, meta_windows, false, computedRegions, work_area);
            // _animateTileLayout owns the deferred unlock; since it didn't run,
            // release the lock now that positioning is done synchronously.
            this._unlockWorkspaceEarlyReturn(workspace);
        } else {
            Logger.log('Animations handled positioning, skipping drawTile');
        }
    }

    _createPendingMiniatures(meta_windows, computedRegions, tileArea) {
        // Consume any restore anchor so it can't bleed into a later retile.
        for (const w of meta_windows) {
            if (WindowState.get(w, 'restoreAnchorCenter'))
                WindowState.remove(w, 'restoreAnchorCenter');
        }

        if (!(this._pendingMiniatureWindows?.length > 0) || !this._extension?.miniatureManager) return;
        for (const { window: win, preSize, miniSize } of this._pendingMiniatureWindows) {
            // Consumed either way; a flag left behind makes draw() skip the window for good and
            // the allocator read it as a thumbnail after it's been restored.
            WindowState.remove(win, PENDING_MINIATURE);
            // Skip if already miniaturized, since an earlier tile call may have created it first.
            if (WindowState.get(win, IS_MINIATURE)) continue;
            this._createOnePendingMiniature(win, preSize, miniSize, computedRegions, tileArea);
        }
        // Every entry here is now either applied or superseded; nothing stays pending, or a
        // later, independent pass that appends onto this
        // same array would find a stale entry here and apply it ahead of its own fresh one.
        this._pendingMiniatureWindows = [];
    }

    // Miniature scale is fitted to the region, so falling back to the whole work area would
    // mini at full size.
    _fallbackMiniRegion(win, miniSize, tileArea) {
        const size = miniSize ?? sizeAtLongestSide(win.get_frame_rect(), constants.MINIATURE_TARGET_SIZE_PX);
        return { x: tileArea.x, y: tileArea.y, width: size.width, height: size.height };
    }

    _createOnePendingMiniature(win, preSize, miniSize, computedRegions, tileArea) {
        const region = computedRegions.get(win.get_id()) ?? this._fallbackMiniRegion(win, miniSize, tileArea);
        Logger.log(`[MINIATURE] Creating ${win.get_id()} with stored preSize=${preSize?.width}x${preSize?.height}`);
        if (computedRegions.get(win.get_id())) {
            Logger.log(`[MINIATURE] Creating miniature for window ${win.get_id()} at region (${region.x},${region.y}) size (${region.width}x${region.height})`);
        } else {
            Logger.warn(`[MINIATURE] No computed region for window ${win.get_id()}, using a floor-size slot at the work area origin`);
        }
        this._extension.miniatureManager.createMiniature(win, region, preSize);
        // MosaicLayoutStrategy reads ComputedLayouts for the overview region; the drag-reorder
        // path already keeps this in sync (_applyDragLayoutMiniature), but a miniature born here,
        // outside of a drag, needs the same so the overview doesn't fall back to the window's
        // real (unshrunk) frame rect.
        ComputedLayouts.set(win, region);
    }

    _applyPendingReshrinks(computedRegions, tileArea) {
        if (!(this._pendingReshrinks?.length > 0) || !this._extension?.miniatureManager) return;
        for (const { window: win, miniSize } of this._pendingReshrinks) {
            const region = computedRegions.get(win.get_id()) ?? this._fallbackMiniRegion(win, miniSize, tileArea);
            this._extension.miniatureManager.reshrinkMiniature(win, region);
        }
        this._pendingReshrinks = [];
    }

    // Guards that make a tile pass a no-op before any lock or work is taken.
    _tileRequestBlocked(workspace, _monitor) {
        if (!isWorkspaceAlive(workspace)) {
            Logger.log(`tileWorkspaceWindows: workspace ${workspace ? 'removed' : 'null'}; skipping`);
            return true;
        }

        if (this._extension && !this._extension.isMosaicEnabledForWorkspace(workspace)) {
            Logger.log(`Mosaic disabled for workspace ${workspace.index()} - skipping tiling`);
            return true;
        }

        if (this._monitorGone(_monitor)) {
            Logger.log(`tileWorkspaceWindows: Monitor ${_monitor} no longer exists; skipping tiling`);
            return true;
        }

        return false;
    }

    // Callers that remember a monitor to retile later can land here after it was
    // unplugged, and mutter asserts on a stale index instead of answering empty.
    _monitorGone(_monitor) {
        return _monitor !== null && _monitor !== undefined &&
            (_monitor < 0 || _monitor >= global.display.get_n_monitors());
    }

    canFitWindow(window, workspace, monitor, relaxed = false, overrideSize = null) {
        if (this._extension && !this._extension.isMosaicEnabledForWorkspace(workspace)) {
            Logger.log('canFitWindow: Workspace has mosaic disabled - always fits');
            return true;
        }

        Logger.log(`canFitWindow: Checking if window can fit in workspace ${workspace.index()} (relaxed=${relaxed})`);

        // Excluded windows (Always on Top, Sticky) coexist with sacred windows and don't participating in tiling.
        if (this._windowingManager.isExcluded(window)) {
            Logger.log('canFitWindow: Window is excluded - always fits (not tiled)');
            return true;
        }

        const verdict = this._sacredIsolationVerdict(window, workspace, monitor);
        if (verdict !== 'continue') return verdict === 'fits';

        const working_info = this._getWorkingInfo(workspace, window, monitor);
        if (!working_info) {
            Logger.log('canFitWindow: No working info - cannot fit');
            return false;
        }
        if (this._hasMaximizedWindow(working_info.meta_windows)) {
            Logger.log('canFitWindow: Workspace has maximized window - cannot fit');
            return false;
        }

        const fit = this._availableFitSpace(window, workspace, monitor, working_info.work_area);
        if (!fit) return false;

        const windows = working_info.windows.filter(w => !fit.edgeTiledIds.includes(w.id));
        // targetSmartResizeSize takes priority: preferredSize holds the pre-resize original, which would falsely report overflow.
        this._resolveExistingDescriptorSizes(windows, workspace.list_windows());

        this._placeCandidateDescriptor(window, windows, overrideSize);

        return !this._tile(windows, fit.space, relaxed).overflow;
    }

    _placeCandidateDescriptor(window, windows, overrideSize) {
        const newWindowId = window.get_id();
        if (windows.some(w => w.id === newWindowId)) {
            this._updateExistingWindowDescriptor(window, windows, overrideSize, newWindowId);
        } else {
            this._appendNewWindowDescriptor(window, windows, overrideSize);
        }
    }

    // Symmetric isolation: a sacred (maximized/fullscreen) incoming window only fits an empty
    // workspace; a normal one only fits a workspace with no sacred window. 'continue' otherwise.
    _sacredIsolationVerdict(window, workspace, monitor) {
        const otherWindows = this._windowingManager.getMonitorWorkspaceWindows(workspace, monitor)
            .filter(w => !WindowState.get(w, 'pendingInQueue') && w.get_id() !== window.get_id());

        if (this._windowingManager.isMaximizedOrFullscreen(window)) {
            if (otherWindows.length > 0) {
                Logger.log(`canFitWindow: Incoming window is sacred but workspace ${workspace.index()} is occupied - blocked`);
                return 'blocked';
            }
            Logger.log('canFitWindow: Window is sacred and workspace is empty - fits');
            return 'fits';
        }

        if (otherWindows.some(w => this._windowingManager.isMaximizedOrFullscreen(w))) {
            Logger.log(`canFitWindow: Incoming normal window blocked - workspace ${workspace.index()} has a sacred window`);
            return 'blocked';
        }
        return 'continue';
    }

    _hasMaximizedWindow(metaWindows) {
        return metaWindows.some(w => this._windowingManager.isMaximizedOrFullscreen(w));
    }

    // Space left for the incoming window after existing edge tiles, plus the ids to exclude
    // from the layout. Returns null when both sides are snapped (nothing fits).
    _availableFitSpace(window, workspace, monitor, workArea) {
        const edgeTiledWindows = this._edgeTilingManager
            ? this._edgeTilingManager.getEdgeTiledWindows(workspace, monitor) : [];
        const edgeTiledIds = edgeTiledWindows.map(s => s.window.get_id());

        if (edgeTiledWindows.length === 0) return { space: workArea, edgeTiledIds };

        const sides = new Set(
            edgeTiledWindows
                .filter(w => w.window.get_id() !== window.get_id())
                .map(w => ZONE_SIDE[w.zone])
        );
        if (sides.has('left') && sides.has('right')) {
            Logger.log('canFitWindow: Workspace fully occupied by edge tiles - cannot fit');
            return null;
        }

        const space = this._edgeTilingManager.calculateRemainingSpace(workspace, monitor);
        Logger.log(`canFitWindow: Using remaining space after snap: ${space.width}x${space.height}`);
        return { space, edgeTiledIds };
    }

    // Descriptors carry the pre-tiling size; correct them to what each window will actually
    // occupy (pending restore/smart-resize target, live frame when constrained, else preferred).
    _resolveExistingDescriptorSizes(windows, workspaceWindows) {
        for (const w of windows) {
            const realWindow = workspaceWindows.find(win => win.get_id() === w.id);
            if (!realWindow || WindowState.get(realWindow, IS_MINIATURE)) continue;
            const size = this._descriptorSizeForExisting(realWindow);
            w.width = size.width;
            w.height = size.height;
        }
    }

    _descriptorSizeForExisting(realWindow) {
        const restoredSize = WindowState.get(realWindow, 'targetRestoredSize');
        if (restoredSize) return restoredSize;

        // Resize still pending, target not reached yet.
        const smartResizeSize = WindowState.get(realWindow, 'targetSmartResizeSize');
        if (smartResizeSize) return smartResizeSize;

        // targetSmartResizeSize gets cleared once the frame settles, so use the actual frame
        // here instead of preferredSize.
        if (WindowState.get(realWindow, 'isConstrainedByMosaic')) return realWindow.get_frame_rect();

        return WindowState.get(realWindow, 'preferredSize')
            || WindowState.get(realWindow, 'openingSize')
            || realWindow.get_frame_rect();
    }

    _appendNewWindowDescriptor(window, windows, overrideSize) {
        const { width, height } = this._sizeForNewWindow(window, overrideSize);
        Logger.log(`canFitWindow: Window not in workspace - adding with size ${width}x${height} (preferred=${!!overrideSize || !!WindowState.get(window, 'preferredSize')})`);

        const descriptor = new WindowDescriptor(window, windows.length, this._animationsManager);
        descriptor.width = width;
        descriptor.height = height;
        windows.push(descriptor);
    }

    _sizeForNewWindow(window, overrideSize) {
        if (overrideSize) {
            Logger.log(`canFitWindow: Using overrideSize ${overrideSize.width}x${overrideSize.height}`);
            return { width: overrideSize.width, height: overrideSize.height };
        }

        return this._descriptorSizeForExisting(window);
    }

    _updateExistingWindowDescriptor(window, windows, overrideSize, newWindowId) {
        Logger.log('canFitWindow: Window already in workspace - checking current layout');
        const existingDescriptor = windows.find(w => w.id === newWindowId);
        if (!existingDescriptor) return;

        if (overrideSize) {
            existingDescriptor.width = overrideSize.width;
            existingDescriptor.height = overrideSize.height;
            return;
        }

        // Skip constrained windows since their frame was already set above; preferredSize is
        // pre-constraint and would wrongly report overflow.
        const preferred = WindowState.get(window, 'preferredSize');
        const isConstrained = WindowState.get(window, 'isConstrainedByMosaic');
        if (preferred && !window.is_fullscreen() && !window.is_maximized() && !isConstrained) {
            existingDescriptor.width = preferred.width;
            existingDescriptor.height = preferred.height;
        }
    }

    restorePreferredSize(window) {
        if (!window) return;

        const preferredSize = WindowState.get(window, 'preferredSize') ||
                              WindowState.get(window, 'openingSize');

        if (preferredSize) {
            Logger.log(`restorePreferredSize: Restoring window ${window.get_id()} to ${preferredSize.width}x${preferredSize.height}`);
            const frame = window.get_frame_rect();
            MosaicConstraints.commitRegion(window, { x: frame.x, y: frame.y, width: preferredSize.width, height: preferredSize.height });

            WindowState.set(window, 'targetSmartResizeSize', null);
        } else {
            Logger.log(`restorePreferredSize: No preferred size found for ${window.get_id()}`);
        }
    }

    saveOriginalSize(window) {
        if (!WindowState.has(window, 'originalSize')) {
            const frame = window.get_frame_rect();
            WindowState.set(window, 'originalSize', { width: frame.width, height: frame.height });
            Logger.log(`saveOriginalSize: Saved ${window.get_id()} as ${frame.width}x${frame.height}`);
        }
    }

    savePreferredSize(window) {
        if (this._preferredSaveBlocked(window)) return;

        const frame = window.get_frame_rect();
        const size = { width: frame.width, height: frame.height };
        if (this._isMonitorSizedSave(window, size)) return;

        if (!(size.width > 10 && size.height > 10)) {
            Logger.log(`savePreferredSize: Could not determine valid preferred size for ${window.get_id()}`);
            return;
        }

        if (WindowState.get(window, 'isEnteringSacred')) {
            Logger.log(`savePreferredSize: Save blocked by sacred transition flag for ${window.get_id()}`);
            return;
        }

        this._commitPreferredSize(window, size);
    }

    // States that own preferredSize themselves (smart resize, mosaic constraint) or shouldn't
    // record a transient frame (sacred/born-maximized) block the save.
    _preferredSaveBlocked(window) {
        if (WindowState.get(window, 'isConstrainedByMosaic')) {
            Logger.log(`savePreferredSize: Skipping for ${window.get_id()} - already constrained by smart resize`);
            return true;
        }
        if (this._windowingManager.isMaximizedOrFullscreen(window)) {
            Logger.log(`savePreferredSize: Skipping for ${window.get_id()} - sacred window (managed by maximizedUndoInfo)`);
            return true;
        }
        if (WindowState.get(window, 'openedMaximized')) {
            Logger.log(`savePreferredSize: Skipping for ${window.get_id()} - opened maximized, not yet settled`);
            return true;
        }
        return false;
    }

    // Defense-in-depth: reject monitor-sized dimensions during transitions.
    _isMonitorSizedSave(window, size) {
        const workspace = window.get_workspace();
        const monitor = window.get_monitor();
        if (!(workspace && monitor !== null && monitor !== undefined)) return false;

        const workArea = this._clampedWorkArea(workspace, monitor);
        if (workArea && size.width >= workArea.width && size.height >= workArea.height) {
            Logger.log(`savePreferredSize: Rejected monitor-sized dimensions ${size.width}x${size.height} for ${window.get_id()}`);
            return true;
        }
        return false;
    }

    _commitPreferredSize(window, size) {
        const current = WindowState.get(window, 'preferredSize');
        if (!current) {
            WindowState.set(window, 'preferredSize', size);
            Logger.log(`savePreferredSize: [INITIAL] Window ${window.get_id()} set to ${size.width}x${size.height}`);
            return;
        }

        // A sacred return lands in its slot unconstrained, and the overview drops a grow-back's
        // resize, so the frame can still be our own shrink. Learning it leaves nothing to grow back to.
        if (MosaicConstraints.isOwnRequest(window, size)) {
            Logger.log(`savePreferredSize: [SKIP] Window ${window.get_id()} at ${size.width}x${size.height}, a size the mosaic requested`);
            return;
        }

        const isExpansion = (size.width > current.width + 5) || (size.height > current.height + 5);
        const isContraction = (size.width < current.width - 5) || (size.height < current.height - 5);
        const isSmallChange = Math.abs(size.width - current.width) <= 2 && Math.abs(size.height - current.height) <= 2;

        if (isExpansion || isContraction) {
            WindowState.set(window, 'preferredSize', size);
            const label = isExpansion ? 'EXPANSION' : 'CONTRACTION';
            Logger.log(`savePreferredSize: [${label}] Window ${window.get_id()} updated ${current.width}x${current.height} -> ${size.width}x${size.height}`);
        } else if (!isSmallChange) {
            Logger.log(`savePreferredSize: [SKIP] Window ${window.get_id()} size ${size.width}x${size.height} within threshold of ${current.width}x${current.height}`);
        }
    }

    // A newly-discovered real minimum can exceed a preferredSize recorded before this window
    // was ever asked to shrink, leaving it permanently smaller than its own floor everywhere
    // that compares the two. Bumping it here, right where the floor becomes known, is the
    // narrowest point that invariant can be restored.
    raisePreferredSizeToMinimum(window) {
        const preferred = WindowState.get(window, 'preferredSize');
        if (!preferred) return;
        const minW = WindowState.get(window, 'actualMinWidth') ?? preferred.width;
        const minH = WindowState.get(window, 'actualMinHeight') ?? preferred.height;
        if (preferred.width >= minW && preferred.height >= minH) return;
        const raised = { width: Math.max(preferred.width, minW), height: Math.max(preferred.height, minH) };
        WindowState.set(window, 'preferredSize', raised);
        Logger.log(`[SMART RESIZE] Window ${window.get_id()} preferredSize raised to its own minimum: ${raised.width}x${raised.height}`);
    }

    clearPreferredSize(window) {
        if (WindowState.has(window, 'preferredSize')) {
            WindowState.remove(window, 'preferredSize');
            Logger.log(`clearPreferredSize: Removed ${window.get_id()}`);
        }
    }

    getPreferredSize(window) {
        return WindowState.get(window, 'preferredSize') || null;
    }

    // get_work_area_for_monitor can overshoot physical bounds in some display setups.
    _clampedWorkArea(workspace, monitor) {
        const area = workspace.get_work_area_for_monitor(monitor);
        if (!area) return null;
        const geom = global.display.get_monitor_geometry(monitor);
        const maxW = geom.x + geom.width - area.x;
        const maxH = geom.y + geom.height - area.y;
        if (area.width <= maxW && area.height <= maxH) return area;
        return { x: area.x, y: area.y, width: Math.min(area.width, maxW), height: Math.min(area.height, maxH) };
    }

    _allocationParticipants(metaWindows, descriptors, tileArea, workspace, reference, resizingWindowId) {
        const mru = this._windowingManager.getMRUOrder(workspace);
        const focusId = this._focusOwnerId(metaWindows);
        const byId = new Map(descriptors.map(d => [d.id, d]));
        const out = [];
        for (const w of metaWindows) {
            // get_frame_rect on a disposed MetaWindow segfaults libmutter.
            if (!isWindowAlive(w)) continue;
            const d = byId.get(w.get_id());
            if (d) out.push(this._allocationParticipant(w, d, tileArea, reference, resizingWindowId, mru, focusId));
        }
        return out;
    }

    // A thumbnail scales off the frame it had when it left the tiling; a window about to become
    // one scales off the frame it has now, same reference createMiniature fits the region with.
    _isRestoringInFlight(w) {
        return WindowState.get(w, MINIATURE_ANIM_KIND) === 'restore' &&
            !WindowState.get(w, 'restoringFromMiniature') && !WindowState.get(w, 'restoreRefused');
    }

    _allocationParticipant(w, d, tileArea, reference, resizingWindowId, mru, focusId) {
        const id = w.get_id();
        const isThumb = !!(WindowState.get(w, IS_MINIATURE) || WindowState.get(w, PENDING_MINIATURE));
        const ref = (isThumb && WindowState.get(w, PRE_MINIATURE_SIZE)) || w.get_frame_rect();
        const { natural, preferred, min, threshold } = this._windowSizeBounds(w, tileArea);
        // A restore in flight keeps the size its restore pass chose. A later pass (a sibling
        // closing) handing it another one rebases the actor mid-scale-up, which reads as a jump.
        // The restore pass itself (restoringFromMiniature) is the one allowed to pick that size.
        const restoring = this._isRestoringInFlight(w);
        return {
            id,
            mode: isThumb ? 'thumbnail' : 'window',
            fixed: restoring || (!isThumb && this._isHeldParticipant(w, reference, resizingWindowId)),
            immovable: this._isImmovable(w, isThumb),
            capAtThreshold: !isThumb && this._isCappedParticipant(w, reference, focusId),
            mruRank: mru.get(id) ?? Number.MAX_SAFE_INTEGER,
            current: restoring ? this.getEffectiveWindowSize(w) : { width: d.width, height: d.height },
            natural,
            preferred,
            min,
            threshold,
            aspectRef: { width: ref.width, height: ref.height },
            floor: sizeAtLongestSide(ref, constants.MINIATURE_TARGET_SIZE_PX),
        };
    }

    _isImmovable(w, isThumb) {
        return !isThumb && !w.allows_resize?.() && !this._isSizePinned(w);
    }

    _isHeldParticipant(w, reference, resizingWindowId) {
        return w === this._allocationOpts.holdSize || this._isFixedParticipant(w, reference, resizingWindowId);
    }

    _windowSizeBounds(w, tileArea) {
        const saved = WindowState.get(w, 'preferredSize') || WindowState.get(w, 'openingSize') || this.getEffectiveWindowSize(w);
        return windowSizeBounds({
            min: this.getWindowMinimumSize(w),
            max: this.getWindowMaximumSize(w),
            saved,
            workArea: tileArea,
            area: packingArea(tileArea),
        });
    }

    _isFixedParticipant(w, reference, resizingWindowId) {
        const id = w.get_id();
        return isFixedParticipant({
            id,
            resizingWindowId,
            allowsResize: !!w.allows_resize?.(),
            pinned: this._isSizePinned(w),
            reliable: hasReliableSize({
                isReference: id === reference?.get_id(),
                preferred: !!WindowState.get(w, 'preferredSize'),
                opening: !!WindowState.get(w, 'openingSize'),
                constrained: !!WindowState.get(w, 'isConstrainedByMosaic'),
            }),
        });
    }

    // A pinned window can't shrink but can still become a thumbnail; its min already equals its
    // preferred, so the allocator never asks it to shrink as a window.
    _isSizePinned(w) {
        const min = frameMinSize(w);
        const max = frameMaxSize(w);
        return !!min && !!max && min.width >= max.width && min.height >= max.height;
    }

    // The pass's own subject (arrival, re-include, sacred return, restore) and the focused window
    // stay windows; the user just asked for one of them.
    // A stage grab makes Mutter queue a newcomer's focus until the grab ends, so until then
    // the window it will land on is the owner, for every pass and not just the arrival's.
    _focusOwnerId(pool) {
        const queued = pool.find(w => this._isArrivalPending(w) &&
            WindowState.get(w, 'focusVerdict') === 'queued' && !w.has_focus());
        return queued?.get_id() ?? global.display.get_focus_window()?.get_id() ?? null;
    }

    _isCappedParticipant(w, reference, focusId) {
        // Mutter refused this newcomer focus, so the user didn't ask for it; not even as the
        // pass's own subject does it get to push the window they are working in aside.
        if (this._isArrivalPending(w) && WindowState.get(w, 'focusVerdict') === 'denied')
            return false;
        // Focused, but its restore didn't fit; it has to be free to go back to being a thumbnail.
        if (WindowState.get(w, 'restoreRefused'))
            return false;
        return isCappedParticipant({
            id: w.get_id(),
            referenceId: reference?.get_id() ?? null,
            arrivalPending: this._isArrivalPending(w),
            restoringFromMiniature: WindowState.get(w, 'restoringFromMiniature') === true,
            focusedId: focusId,
        });
    }

    // A reference probed at a candidate size is placed at that size, so its own maximized
    // frame must not decide the probe.
    _holdsSacredWindow(metaWindows, reference) {
        return metaWindows.some(w =>
            !(w === reference && this._allocationOpts.overrideSize) &&
            this._windowingManager.isMaximizedOrFullscreen(w));
    }

    // Whether a normal window is being probed against another one that is maximized. A sacred
    // reference is left out: it gets isolated, not turned into a transient.
    _blockedBySacred(workspace, monitor, reference) {
        if (!reference) return false;
        const isSacred = w => this._windowingManager.isMaximizedOrFullscreen(w);
        if (isSacred(reference) && !this._allocationOpts.overrideSize) return false;
        return this._eligibleTileWindows(workspace, monitor, null, false).some(w => w !== reference && isSacred(w));
    }

    // postKey is the key the next pass will build once this result is applied (modes flipped),
    // so the settle retile that follows every apply costs nothing. A dry run keeps its own slot: when
    // an arrival doesn't get in, the layout on screen is still the one to come back to.
    _memoizedAllocation(participants, tileArea, workspace = null, remember = true, holdArrangement = false, dryRun = false) {
        const key = allocationKey(participants, tileArea);
        const slots = this._allocationSlots(workspace);
        const slot = `${tileArea.x},${tileArea.y}`;
        const memo = slots.get(slot);
        // Restoring under a resize grab re-miniaturizes a tick later, so restores wait for release; an
        // edge preview must show restores the drop keeps. The release pass carries resizingWindowId to hold
        // animations off, so we check isResizing for the grab.
        const live = this.isResizing;
        const anyFits = sizes => !this._tile(sizes, tileArea, true).overflow;
        const heldFits = holdArrangement ? this._heldArrangementFits(participants, tileArea) : null;
        const known = this._knownAllocation(slots, slot, remember && !dryRun, m =>
            this._canReuseAllocation(m, key, live, participants, heldFits ?? anyFits));
        if (known) return known.result;

        const allocate = fits => sizeAllocator.allocate({
            participants,
            fits,
            previousS: memo?.result.fits ? memo.result.s : null,
            allowRestore: !live,
            steal: this._allocationOpts.favorFocused ? constants.ALLOCATOR_FOCUS_STEAL_FRACTION : 0,
        });
        const result = this._shrinkForRestore(this._chooseAllocation(allocate, anyFits, heldFits, participants),
            tileArea, workspace, remember);
        const flipped = participants.map(p => ({ ...p, mode: result.entries.get(p.id)?.mode ?? p.mode }));
        if (remember)
            slots.set(dryRun ? `dry:${slot}` : slot, { key, postKey: allocationKey(flipped, tileArea), result, live, caps: cappedIds(participants), at: monotonicNow() });
        return result;
    }

    _knownAllocation(slots, slot, keep, reusable) {
        if (this._allocationOpts.favorFocused) return null;
        const known = [slots.get(slot), slots.get(`dry:${slot}`)].find(reusable) ?? null;
        if (known && keep) slots.set(slot, known);
        return known;
    }

    // A settling pass lays out the arrangement on screen first, so sizes that only fit some other
    // one turn a 1px overshoot into every window trading places mid-resize.
    _heldArrangementFits(participants, tileArea) {
        const order = this._lastTiledOrder;
        const tiled = new Set(order);
        if (order?.length !== participants.length || !participants.every(p => tiled.has(p.id)) ||
            !this._sameWindowSetAsLastPass(participants))
            return null;
        const place = this._shapePreservingPlacers(this._lastTiledVertical, participants.length)[0];
        if (!place) return null;

        const area = packingArea(tileArea);
        return sizes => {
            const byId = new Map(sizes.map(sz => [sz.id, sz]));
            return !place.call(this, order.map(id => ({ ...byId.get(id) })), area, constants.WINDOW_SPACING).overflow;
        };
    }

    // Each step runs the same search the pass will, so the layout picked here is the one drawn.
    _shrinkForRestore(free, tileArea, workspace, remember) {
        if (!remember || !this._shrinksForRestore(free, workspace)) return free;

        const steps = this._shrinkSteps(free, packingArea(tileArea));
        if (steps.length === 0) return free;

        const least = Math.min(...steps.map(st => st.moved));
        const unshrunk = steps[0].px === 0 ? steps[0] : null;
        const pick = unshrunk && unshrunk.moved - least <= constants.RESTORE_SHRINK_MIN_GAIN_PX
            ? unshrunk : steps.find(st => st.moved <= least + constants.FIT_SCALE_SEARCH_TOLERANCE_PX);
        Logger.log(`[RESTORE SHRINK] ${this._restoreAnchor.id}: ${steps.map(st => `${st.px}px=${Math.round(st.moved)}`).join(' ')} -> ${pick.px}px`);
        return pick.px === 0 ? free : { ...free, entries: pick.entries };
    }

    // A pin or a drag already decides the arrangement, and a refused restore has nothing to place.
    // The pass right after a drop ranks without stability, so it wouldn't draw what this picked.
    _shrinksForRestore(free, workspace) {
        const anchorId = this._restoreAnchor?.id;
        return anchorId !== undefined && free.fits && free.entries.size > 2 &&
            free.entries.get(anchorId)?.mode === 'window' && !this.isDragging &&
            !this._skipStabilityForNextTile && !this._pinnedComposition.has(workspace);
    }

    _shrinkSteps(free, area) {
        const steps = [];
        for (let px = 0; px <= constants.RESTORE_THUMBNAIL_SHRINK_CAP_PX; px += constants.RESTORE_THUMBNAIL_SHRINK_STEP_PX) {
            const entries = this._shrunkThumbnails(free.entries, px);
            const placed = this._rankedPlacement([...entries.values()]
                .map(e => ({ id: e.id, width: e.size.width, height: e.size.height })), area);
            const moved = placed.overflow ? null : this._meanDisplacement(placed);
            if (moved !== null) steps.push({ px, entries, moved });
        }
        return steps;
    }

    _shrunkThumbnails(entries, px) {
        const out = new Map();
        for (const [id, e] of entries) {
            if (px === 0 || e.mode !== 'thumbnail') {
                out.set(id, e);
                continue;
            }
            const long = Math.max(e.size.width, e.size.height);
            const k = Math.max(Math.min(long, constants.MINIATURE_TARGET_SIZE_PX), long - px) / long;
            out.set(id, { ...e, size: { width: Math.round(e.size.width * k), height: Math.round(e.size.height * k) } });
        }
        return out;
    }

    // What _tile would place for these sizes, minus the caches it writes.
    _rankedPlacement(sizes, area) {
        const vertical = this._orientationFor(sizes, area);
        const fn = vertical ? this._verticalShelves : this._horizontalShelves;
        const spacing = constants.WINDOW_SPACING;
        const placed = this._chooseTileResult(sizes, area, spacing, fn, vertical, false);
        return placed.overflow
            ? this._tryOppositeOrientation(sizes, area, spacing, fn, vertical, false, placed)
            : placed;
    }

    _chooseAllocation(allocate, anyFits, heldFits, participants) {
        const result = this._pickAllocation(allocate, anyFits, heldFits, participants);
        if (result.grown) {
            const { id, from, to } = result.grown;
            Logger.log(`[ALLOCATOR] focused ${id} grows ${from.width}x${from.height} -> ${to.width}x${to.height} from the others`);
        }
        return result;
    }

    // Holding the arrangement is worth a thumbnail shrinking instead of a reorder, never a window
    // turning into one, and never space freed up going unused.
    _pickAllocation(allocate, anyFits, heldFits, participants) {
        const free = allocate(anyFits);
        if (!heldFits) return free;
        const held = allocate(heldFits);
        const tolerance = constants.FIT_SCALE_SEARCH_TOLERANCE_PX;
        const beatsHeld = participants.some(p => {
            const f = free.entries.get(p.id);
            const h = held.entries.get(p.id);
            if (!f || !h) return false;
            if (f.mode === 'window' && h.mode === 'thumbnail') return true;
            return f.mode === p.mode &&
                Math.max(f.size.width - p.current.width, f.size.height - p.current.height) > tolerance;
        });
        const winner = held.fits && !beatsHeld ? 'held' : 'free';
        Logger.log(`[ALLOC-PICK] winner=${winner} held.fits=${held.fits} beatsHeld=${beatsHeld} freeS=${free.s.toFixed(4)} heldS=${held.s.toFixed(4)} ${participants.map(p => {
            const f = free.entries.get(p.id);
            const h = held.entries.get(p.id);
            const fmt = e => e ? `${e.mode[0]}${e.size.width}x${e.size.height}` : '-';
            return `${p.id}:cur=${p.current.width}x${p.current.height} free=${fmt(f)} held=${fmt(h)}`;
        }).join(' ')}`);
        return winner === 'held' ? held : free;
    }

    _allocationSlots(workspace) {
        const owner = workspace ?? this;
        let slots = this._allocationMemos.get(owner);
        if (!slots) {
            slots = new Map();
            this._allocationMemos.set(owner, slots);
        }
        return slots;
    }

    _canReuseAllocation(memo, key, live, participants, fits) {
        // A grab's answer never restores, and the release pass often has the same key.
        if (!memo || (memo.live && !live)) return false;
        if (memo.key === key || memo.postKey === key) return this._answersCaps(memo, participants);
        return live && memo.result.fits &&
            monotonicNow() - memo.at < constants.ALLOCATOR_RESIZE_THROTTLE_MS &&
            this._allocationStillFits(memo.result, participants, fits);
    }

    // Nobody is capped once focus leaves for a transient or a dialog, but the mosaic itself didn't
    // change, so the last answer stands; a new one would reshuffle it.
    _answersCaps(memo, participants) {
        const caps = cappedIds(participants);
        return memo.caps === caps || (caps === '' && memo.result.fits);
    }

    // A tick inside the throttle only reuses the old answer while it still packs with the grabbed
    // window at its new size; the moment it doesn't, the tick pays for a real search.
    _allocationStillFits(result, participants, fits) {
        const sizes = [];
        for (const p of participants) {
            const size = p.fixed ? p.current : result.entries.get(p.id)?.size;
            if (!size) return false;
            sizes.push({ id: p.id, width: size.width, height: size.height });
        }
        return fits(sizes);
    }

    _applyAllocation(result, participants, metaWindows) {
        const byId = new Map(metaWindows.map(w => [w.get_id(), w]));
        const grown = [];
        // A thumbnail this pass brings back fires miniature-restored synchronously; that handler
        // must not start a second pass on top of this one.
        this.isApplyingAllocation = true;
        try {
            for (const p of participants) {
                const e = result.entries.get(p.id);
                const w = byId.get(p.id);
                if (p.fixed || !e || !w) continue;

                if (p.mode === 'window' && e.mode === 'window') {
                    if (this._applyAllocatedWindowSize(w, p, e.size)) grown.push(w);
                } else if (p.mode === 'window') {
                    this._applyAllocatedThumbnail(w, p, e.size);
                } else if (e.mode === 'thumbnail') {
                    this._applyAllocatedThumbnailSize(w, e.size);
                } else {
                    this._applyAllocatedRestore(w, p, e.size);
                    grown.push(w);
                }
            }
        } finally {
            this.isApplyingAllocation = false;
        }
        this._scheduleGrowSettle(grown);
    }

    // Memo hits re-run the apply, so a window already at (or already headed to) its size is left
    // alone; re-arming clamp verification every pass would read a settling frame as a clamp.
    _applyAllocatedWindowSize(w, p, size) {
        const near = (a, b) => a && Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
        const d = { window: w, current: p.preferred };
        if (this._applyGrowBack(w, d, size)) return true;
        // Against natural, since a preferred clamped to the area still leaves the frame past it.
        if (size.width >= p.natural.width - 2 && size.height >= p.natural.height - 2) return false;
        if (near(WindowState.get(w, 'targetSmartResizeSize'), size) || near(w.get_frame_rect(), size)) return false;
        this._applyPlainShrink(w, d, size);
        return false;
    }

    _applyAllocatedThumbnail(w, p, size) {
        const frame = w.get_frame_rect();
        const d = {
            window: w,
            naturalSize: p.preferred,
            pendingPreSize: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
            current: size,
        };
        WindowState.remove(w, 'targetRestoredSize');
        (this._pendingMiniatureWindows ??= []).push(this._applyPendingMiniature(w, d, size));
    }

    // Scale goes to WindowState now, since a pass before the queued ease must pack the new size,
    // not the live one.
    _applyAllocatedThumbnailSize(w, size) {
        const committed = getMiniatureSize(w);
        if (!committed || (Math.abs(size.width - committed.width) <= 2 && Math.abs(size.height - committed.height) <= 2)) return;
        const preSize = WindowState.get(w, PRE_MINIATURE_SIZE);
        WindowState.set(w, MINIATURE_SCALE, Math.max(size.width, size.height) / Math.max(preSize.width, preSize.height));
        this._pendingReshrinks = (this._pendingReshrinks ?? []).filter(r => r.window !== w);
        this._pendingReshrinks.push({ window: w, miniSize: size });
    }

    _applyAllocatedRestore(w, p, size) {
        if (WindowState.get(w, IS_MINIATURE)) {
            this._extension?.miniatureManager?.restoreMiniature(w, null, { activate: false });
        } else {
            WindowState.remove(w, PENDING_MINIATURE);
            this._pendingMiniatureWindows = (this._pendingMiniatureWindows ?? []).filter(pm => pm.window !== w);
        }
        WindowState.set(w, 'targetRestoredSize', { width: size.width, height: size.height });
        const shrunk = size.width < p.natural.width - 2 || size.height < p.natural.height - 2;
        WindowState.set(w, 'isConstrainedByMosaic', shrunk);
        if (!shrunk) {
            WindowState.set(w, 'targetSmartResizeSize', null);
            return;
        }
        this._setSmartResizeTarget(w, size);
        // The frame is still the size it had as a thumbnail, so a client that won't go this small
        // never fires size-changed; only the verification catches it.
        this._extension?.resizeHandler?.armClampVerification(w, { width: size.width, height: size.height });
    }

    // Same signals that make the layout itself drop the held shape: a restore gets to pick another,
    // and a pin or a drag already decides the arrangement on its own.
    _holdsArrangement(pool, workspace) {
        return !this.isDragging && !this._pinnedComposition.has(workspace) &&
            !pool.some(w => WindowState.get(w, 'restoreAnchorCenter'));
    }

    // A dry run that adds a candidate or leaves windows out asks about a mosaic that doesn't
    // exist yet; remembering it would evict the answer for the one that does.
    _isHypotheticalPool(pool, metaWindows) {
        return pool !== metaWindows || !!this._allocationOpts.without;
    }

    // A dry run's reference may not be on this workspace yet (sacred return), so it's placed like
    // canFitWindow does. An edge preview knows where the dragged window lands, so the rest can give
    // way now; any other drag leaves sizes alone until the drop.
    _runAllocation(metaWindows, descriptors, tileArea, workspace, reference, apply) {
        if (this.isDragging && !(this.dragRemainingSpace && this._dragAllocationAllowed)) return null;
        const pool = this._allocationPool(metaWindows, descriptors, reference, apply);
        const hasCandidate = this._isHypotheticalPool(pool, metaWindows);

        const resizingWindowId = this._animationsManager?.getResizingWindowId() ?? null;
        const participants = this._allocationParticipants(pool, descriptors, tileArea, workspace, reference, resizingWindowId);
        if (participants.length === 0) return null;

        const result = this._memoizedAllocation(participants, tileArea, workspace, !hasCandidate,
            !hasCandidate && this._holdsArrangement(pool, workspace), !apply);
        const byId = new Map(participants.map(p => [p.id, p]));
        Logger.log(`[ALLOCATOR] s=${result.s.toFixed(4)} fits=${result.fits} ${[...result.entries.values()]
            .map(e => {
                const p = byId.get(e.id);
                return `${e.id}:${e.mode[0]}${e.size.width}x${e.size.height}${p.fixed ? '(fixed)' : ''}` +
                    `[min=${p.min.width}x${p.min.height} thr=${p.threshold.width}x${p.threshold.height}]`;
            }).join(' ')}`);
        if (!result.fits) return result;

        this._borrowAllocatedSizes(result, participants, descriptors);
        const trapsMember = this._trapsMember(result, participants, tileArea, workspace, reference, apply);
        if (apply) this._applyAllocation(result, participants, pool);
        return { ...result, trapsMember };
    }

    // A dry run without a reference asks about the windows already here (a restore, a live resize),
    // not about letting one in.
    _trapsMember(result, participants, tileArea, workspace, reference, apply) {
        if (this.isDragging || this.isResizing || (!apply && !reference)) return false;
        if (![...result.entries.values()].some(e => e.mode === 'thumbnail')) return false;

        const slots = this._allocationSlots(workspace);
        const slot = `return:${tileArea.x},${tileArea.y}`;
        const key = JSON.stringify([tileArea.width, tileArea.height, participants.map(p =>
            [p.id, p.mode, p.immovable && p.current, p.preferred, p.min, p.threshold, p.aspectRef])]);
        const memo = slots.get(slot);
        if (memo?.key === key) return memo.traps;

        const traps = !sizeAllocator.everyoneCanReturn(participants, sizes => !this._tile(sizes, tileArea, true).overflow);
        if (traps) Logger.log('[ALLOCATOR] a thumbnail here could not come back as a window; counts as overflow');
        slots.set(slot, { key, traps });
        return traps;
    }

    _allocationPool(metaWindows, descriptors, reference, apply) {
        if (apply || !reference) return metaWindows;
        // A reference already here probed at a candidate size is a mosaic that doesn't exist
        // either; the fresh array keeps it out of the memo like an added candidate.
        if (metaWindows.some(w => w.get_id() === reference.get_id())) {
            if (!this._allocationOpts.overrideSize) return metaWindows;
            this._placeCandidateDescriptor(reference, descriptors, this._allocationOpts.overrideSize);
            return [...metaWindows];
        }
        this._placeCandidateDescriptor(reference, descriptors, this._allocationOpts.overrideSize);
        return [...metaWindows, reference];
    }

    // _tile packs exactly what the allocator called a fit. A fixed participant keeps its own size,
    // which for a restore in flight is its last region, not the frame the descriptor read.
    _borrowAllocatedSizes(result, participants, descriptors) {
        const byId = new Map(participants.map(p => [p.id, p]));
        for (const d of descriptors) {
            const p = byId.get(d.id);
            const size = p?.fixed ? p.current : result.entries.get(d.id)?.size;
            if (size) {
                d.width = size.width;
                d.height = size.height;
            }
        }
    }

    // overrideSize only matters to a dry run that places the reference as a candidate.
    // favorFocused: the focused window takes from the others first. The memo ignores MRU, so later
    // passes on the same set keep that answer.
    retileWithAllocation(workspace, monitor, reference = null, { dryRun = false, keepOversized = false, overrideSize = null, favorFocused = false, holdSize = null, without = null } = {}) {
        // A pass can run fit probes of its own before it allocates; those must hand the outer
        // pass its settings back, not clear them.
        const outer = this._allocationOpts;
        this._allocationOpts = { overrideSize, favorFocused, holdSize, without };
        try {
            return this.tileWorkspaceWindows(workspace, reference, monitor, keepOversized, false, dryRun);
        } finally {
            this._allocationOpts = outer;
        }
    }

    _applyPendingMiniature(w, d, sim) {
        if (!WindowState.has(w, 'preferredSize'))
            WindowState.set(w, 'preferredSize', { width: d.naturalSize.width, height: d.naturalSize.height });
        WindowState.set(w, 'originalSize', { width: d.naturalSize.width, height: d.naturalSize.height });
        WindowState.set(w, 'isConstrainedByMosaic', true);
        // The frame never goes to the thumbnail size, so a leftover target or armed verification reads
        // as a refusal and pins a fake minimum.
        WindowState.set(w, 'targetSmartResizeSize', null);
        this._extension?.resizeHandler?.disarmClampVerification(w);

        const storedPreSize = d.pendingPreSize || d.current;
        // Stamped only once the apply commits, since a flag left behind makes draw() skip the window forever.
        WindowState.set(w, PENDING_MINIATURE, true);
        Logger.log(`[MINIATURE] ${w.get_id()} stored in pendingWindows: preSize=${storedPreSize.width}x${storedPreSize.height}, SKIPPING move_resize_frame (will be miniaturized)`);
        return { window: w, miniSize: { width: sim.width, height: sim.height }, preSize: storedPreSize };
    }

    // sim >= current means this window can sit at (or above) its preferred size. If the actual
    // frame is smaller (left over from an earlier smart-resize we can now undo), grow it back so
    // siblings reclaim the freed space. Returns whether it actually grew.
    _applyGrowBack(w, d, sim) {
        if (sim.width < d.current.width || sim.height < d.current.height) return false;
        const frame = w.get_frame_rect();
        if (frame.width >= d.current.width - 2 && frame.height >= d.current.height - 2) return false;

        WindowState.set(w, 'isConstrainedByMosaic', false);
        WindowState.set(w, 'targetSmartResizeSize', null);
        WindowState.set(w, 'targetRestoredSize', { width: d.current.width, height: d.current.height });
        this._animateResize(w, frame, d.current.width, d.current.height, true);
        Logger.log(`[SMART RESIZE] ${w.get_id()}: grow back ${frame.width}×${frame.height} → ${d.current.width}×${d.current.height}`);
        return true;
    }

    _applyPlainShrink(w, d, sim) {
        const frame = w.get_frame_rect();
        if (!WindowState.has(w, 'preferredSize'))
            WindowState.set(w, 'preferredSize', { width: d.current.width, height: d.current.height });
        WindowState.set(w, 'originalSize', { width: d.current.width, height: d.current.height });
        WindowState.set(w, 'isConstrainedByMosaic', true);
        // Mirrors the grow-back branch clearing targetSmartResizeSize: a window can't be both
        // "constrained to sim" and "still growing toward an earlier restore target", and
        // WindowDescriptor prefers a leftover targetRestoredSize over the fresh one below.
        WindowState.remove(w, 'targetRestoredSize');
        this._setSmartResizeTarget(w, sim);
        this._animateResize(w, frame, sim.width, sim.height, true);
        // A window genuinely constrained (not becoming a miniature, whose real frame is never
        // meant to move) is the one case where the client might silently refuse the resize with
        // no onSizeChanged ever firing to catch it; verify it actually landed.
        this._extension?.resizeHandler?.armClampVerification(w, { width: sim.width, height: sim.height });
        Logger.log(`[SMART RESIZE] ${w.get_id()}: ${d.current.width}×${d.current.height} → ${sim.width}×${sim.height}`);
    }

    // WindowDescriptor reads targetRestoredSize instead of the stale frame, so dropping it before
    // the client acks the grow hands the next pass the old size. Slow acks run past several delays.
    _scheduleGrowSettle(grownWindows) {
        if (grownWindows.length === 0 || !this._extension?._timeoutRegistry) return;

        let attemptsLeft = constants.RESIZE_SETTLE_MAX_ATTEMPTS;
        let pending = grownWindows;

        this._extension._timeoutRegistry.add(constants.RESIZE_SETTLE_DELAY_MS, () => {
            const lastTry = --attemptsLeft <= 0;
            pending = pending.filter(gw => {
                // get_frame_rect on a disposed MetaWindow segfaults libmutter.
                if (!isWindowAlive(gw)) return false;
                if (!lastTry && !this._reachedRestoredSize(gw)) {
                    Logger.log(`[SMART RESIZE] ${gw.get_id()}: grow not acked yet, holding the restored size`);
                    return true;
                }
                WindowState.remove(gw, 'targetRestoredSize');
                return false;
            });
            return pending.length > 0 ? GLib.SOURCE_CONTINUE : GLib.SOURCE_REMOVE;
        }, 'allocation_growSettle');
    }

    // Same 2px slop the shrink check uses, since the grow target came from a rounded layout.
    _reachedRestoredSize(window) {
        const target = WindowState.get(window, 'targetRestoredSize');
        if (!target) return true;

        const frame = window.get_frame_rect();
        return frame.width >= target.width - 2 && frame.height >= target.height - 2;
    }

    destroy() {
        this.destroyMasks();
        ComputedLayouts.clear();
        this._isSmartResizingBlocked = false;
        this._lastTiledOrder = null;
        this._lastLayoutHash = null;
        this._cachedTileResult = null;
        this._pendingMiniatureWindows = null;
        this._workspaceSwaps = null;
        this._pinnedComposition = null;
        this._allocationMemos = null;
        this._lastEdgePreview = null;
        this._activePinnedShape = null;
        this._activePinnedVertical = null;
        this._edgeTilingManager = null;
        this._drawingManager = null;
        this._animationsManager = null;
        this._windowingManager = null;
        this._extension = null;
    }
});

class WindowDescriptor {
    constructor(meta_window, index, animationsManager = null) {
        const frame = meta_window.get_frame_rect();

        this.index = index;
        this.animationsManager = animationsManager;
        this.x = frame.x;
        this.y = frame.y;
        this.metaWindow = meta_window;

        const miniSize = getMiniatureSize(meta_window);
        this.isMiniature = !!miniSize;
        if (miniSize) {
            this.width  = miniSize.width;
            this.height = miniSize.height;
            Logger.log(`WindowDescriptor: Using miniatureSize ${this.width}x${this.height} for ${meta_window.get_id()}`);
        } else {
            // Use target dimensions if unmaximizing, as physical frame might still be maximized.
            const targetSize = WindowState.get(meta_window, 'targetRestoredSize');
            // Use smart resize target dims if move_resize_frame hasn't completed yet.
            const smartResizeSize = WindowState.get(meta_window, 'targetSmartResizeSize');

            if (targetSize) {
                this.width = targetSize.width;
                this.height = targetSize.height;
                Logger.log(`WindowDescriptor: Using targetRestoredSize ${this.width}x${this.height} for ${meta_window.get_id()}`);
            } else if (smartResizeSize) {
                this.width = smartResizeSize.width;
                this.height = smartResizeSize.height;
                Logger.log(`WindowDescriptor: Using targetSmartResizeSize ${this.width}x${this.height} for ${meta_window.get_id()}`);
            } else {
                this.width = frame.width > 0 ? frame.width : 1;
                this.height = frame.height > 0 ? frame.height : 1;
            }
        }

        this.id = meta_window.get_id();
    }

    draw(meta_windows, x, y, masks, isDragging, drawingManager, dryRun = false) {
        const window = meta_windows.find(w => w.get_id() === this.id);
        if (!window) {
            Logger.warn(`Could not find window with ID ${this.id} for drawing`);
            return;
        }

        // The layout cache was already updated in the caller.
        if (dryRun) return;

        // This descriptor already carries the mini's size, so moving the frame to it would
        // shrink the real window and createMiniature's scale would land on top of that.
        if (WindowState.get(window, PENDING_MINIATURE)) return;

        if (isDragging) {
            this._drawDragging(window, x, y, masks, drawingManager);
        } else {
            this._drawResting(window, x, y);
        }
    }

    _drawDragging(window, x, y, masks, drawingManager) {
        if (masks.has(this.id)) {
            if (drawingManager) drawingManager.rect(x, y, this.width, this.height);
            return;
        }
        // Miniatures use actor transforms, since move_resize_frame would shrink the frame and compound the scale.
        if (WindowState.get(window, IS_MINIATURE)) {
            this._animateMiniatureTo(window, x, y);
            return;
        }
        this._drawWindowDrag(window, x, y);
    }

    _animateMiniatureTo(window, x, y) {
        const windowActor = window.get_compositor_private();
        if (!windowActor || windowActor.is_destroyed()) return;

        const sc = WindowState.get(window, MINIATURE_SCALE) ?? 1;
        animateMiniatureToTarget(windowActor, window, sc, x, y, constants.ANIMATION_DURATION_MS, this.animationsManager);
    }

    _drawWindowDrag(window, x, y) {
        const currentRect = window.get_frame_rect();
        const windowActor = window.get_compositor_private();
        const currentScale = (windowActor && !windowActor.is_destroyed()) ? windowActor.scale_x : 1;
        const hasPreviewTransforms = Math.abs(currentScale - 1.0) > 0.01;

        Logger.log(`draw (drag): id=${this.id}, target=(${x},${y}), current=(${currentRect.x},${currentRect.y}), scale=${currentScale.toFixed(3)}`);

        if (hasPreviewTransforms && windowActor && !windowActor.is_destroyed()) {
            this._drawDragFromPreview(window, windowActor, currentRect, currentScale, x, y);
        } else {
            this._drawDragPlain(window, windowActor, currentRect, x, y);
        }
    }

    // Continue the drag preview's scale/translation into the settle ease, so a window still
    // shrunk from its preview eases smoothly to full size at the new region.
    _drawDragFromPreview(window, windowActor, currentRect, currentScale, x, y) {
        // actor.x changes after move_resize_frame; read all state first.
        const extLeft = currentRect.x - windowActor.x;
        const extTop = currentRect.y - windowActor.y;
        const [actorW, actorH] = windowActor.get_size();
        const [cpx, cpy] = windowActor.get_pivot_point();
        const visualX = windowActor.x + cpx * actorW * (1 - currentScale) + windowActor.translation_x + extLeft * currentScale;
        const visualY = windowActor.y + cpy * actorH * (1 - currentScale) + windowActor.translation_y + extTop * currentScale;
        WindowState.set(window, 'isConstrainedByMosaic', true);
        MosaicConstraints.commitRegion(window, { x, y, width: this.width, height: this.height });
        const actor_x_new = x - extLeft;
        const actor_y_new = y - extTop;
        const dw = actorW * (1 - currentScale);
        const dh = actorH * (1 - currentScale);
        const px = dw > 0 ? Math.max(0, Math.min(1, (visualX - actor_x_new - extLeft * currentScale) / dw)) : 0;
        const py = dh > 0 ? Math.max(0, Math.min(1, (visualY - actor_y_new - extTop * currentScale) / dh)) : 0;
        const startTx = visualX - actor_x_new - px * dw - extLeft * currentScale;
        const startTy = visualY - actor_y_new - py * dh - extTop * currentScale;
        windowActor.set_pivot_point(px, py);
        this.animationsManager?.stopTranslationEase(window.get_id());
        windowActor.remove_all_transitions();
        windowActor.set_scale(currentScale, currentScale);
        windowActor.set_translation(startTx, startTy, 0);
        windowActor.ease({
            scale_x: 1,
            scale_y: 1,
            translation_x: 0,
            translation_y: 0,
            opacity: 255,
            duration: Math.ceil(constants.ANIMATION_DURATION_MS * getSlowDownFactor()),
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _drawDragPlain(window, windowActor, currentRect, x, y) {
        const positionChanged = Math.abs(currentRect.x - x) > 5 || Math.abs(currentRect.y - y) > 5;
        const sizeChanged = Math.abs(currentRect.width - this.width) > 5 || Math.abs(currentRect.height - this.height) > 5;
        if (!positionChanged && !sizeChanged) return;

        WindowState.set(window, 'isConstrainedByMosaic', true);
        // Where the window really is, straight off the actor, since a half-finished ease
        // leaves the frame at the previous target.
        const alive = windowActor && !windowActor.is_destroyed();
        const visualX = alive ? windowActor.x + windowActor.translation_x : 0;
        const visualY = alive ? windowActor.y + windowActor.translation_y : 0;
        // A pure move lands on the actor synchronously (a resize doesn't), so after this the
        // actor carries the position the window really got.
        MosaicConstraints.moveThenCommit(window, { x, y, width: this.width, height: this.height });
        if (alive) {
            this.animationsManager?.stopTranslationEase(window.get_id());
            windowActor.set_translation(visualX - windowActor.x, visualY - windowActor.y, 0);
            windowActor.ease({
                translation_x: 0,
                translation_y: 0,
                opacity: 255,
                duration: Math.ceil(constants.ANIMATION_DURATION_MS * getSlowDownFactor()),
                mode: Clutter.AnimationMode.EASE_OUT_QUAD
            });
        }
    }

    _drawResting(window, x, y) {
        if (WindowState.get(window, IS_MINIATURE)) {
            this._applyMiniatureResting(window, x, y);
            return;
        }
        WindowState.set(window, 'isConstrainedByMosaic', true);
        MosaicConstraints.commitRegion(window, { x, y, width: this.width, height: this.height });
        Logger.log(`[LAYOUT] draw ${window.get_id()}: target=(${x},${y}) size=${this.width}x${this.height}`);
    }

    // Do NOT move_frame for miniatures (Mutter may reject); drive them by actor transform.
    _applyMiniatureResting(window, x, y) {
        const windowActor = window.get_compositor_private();
        if (!windowActor || windowActor.is_destroyed()) return;

        const sc = WindowState.get(window, MINIATURE_SCALE) ?? 1;
        // Mid-flight the running ease owns the actor, so only stash the new target; a settled
        // miniature gets the transform applied now.
        if (!WindowState.get(window, ANIMATING_MINIATURE)) {
            applyMiniatureActorState(windowActor, sc, x, y);
        }
        WindowState.set(window, MINIATURE_TARGET_POS, { x, y });
        Logger.log(`[MINIATURE] draw ${window.get_id()}: target=(${x},${y}) scale=${sc.toFixed(4)} size=${this.width}x${this.height}`);
    }
}

// Slack inside a level belongs on the outer side, never between two neighbors,
// so the mosaic densifies toward the middle. Clamping keeps a level that straddles
// the origin from pushing its window past its own edge.
function outwardOffset(levelStart, levelExtent, windowExtent, origin) {
    const slack = levelExtent - windowExtent;
    if (slack <= 0) return 0;
    return Math.min(Math.max(origin - windowExtent / 2 - levelStart, 0), slack);
}

// Which way a short window leans: toward the next level, not toward the screen's mid-line.
// Two windows sharing a level have to leave the same gap to the level beside them, and the
// mid-line lands short of that whenever a level straddles it. Alone, it's the only reference.
function neighborOrigin(levelStart, levelExtent, index, count, origin) {
    if (count < 2) return origin;
    if (index === 0) return levelStart + levelExtent;
    if (index === count - 1) return levelStart;
    return levelStart + levelExtent / 2;
}

class Level {
    constructor(work_area) {
        this.x = 0;
        this.y = 0;
        this.width = 0;
        this.height = 0;
        this.windows = [];
        this.work_area = work_area;
    }

    // Clamp to the work area, record the computed region, and hand off to the window's own draw.
    _placeWindow(workspace, monitor, window, meta_windows, rawX, rawY, masks, isDragging, drawingManager, dryRun, regionsOut, bounds) {
        const { x: drawX, y: drawY } = clampToWorkArea(rawX, rawY, window.width, window.height, bounds);

        if (!dryRun)
            Logger.log(`Window ${window.id} target: ${drawX},${drawY} (${window.width}x${window.height})`);

        if (window.metaWindow) {
            const region = { x: drawX, y: drawY, width: window.width, height: window.height };
            MosaicModel.setRegion(window.metaWindow, region, workspace, monitor);
            if (regionsOut) regionsOut.set(window.metaWindow.get_id(), region);
        }

        window.draw(meta_windows, drawX, drawY, masks, isDragging, drawingManager, dryRun);
    }

    draw_horizontal(workspace, monitor, meta_windows, y, masks, isDragging, drawingManager, dryRun = false, regionsOut = null, bounds = null) {
        let x = this.x;
        for(const window of this.windows) {
            const rawX = window.targetX !== undefined ? window.targetX : x;
            const rawY = window.targetY !== undefined ? window.targetY : y;
            this._placeWindow(workspace, monitor, window, meta_windows, rawX, rawY, masks, isDragging, drawingManager, dryRun, regionsOut, bounds);
            x += window.width + constants.WINDOW_SPACING;
        }
    }

    draw_vertical(workspace, monitor, meta_windows, x, masks, isDragging, drawingManager, dryRun = false, regionsOut = null, bounds = null) {
        let y = this.y;
        for(const window of this.windows) {
            const rawX = window.targetX !== undefined ? window.targetX : x;
            const rawY = window.targetY !== undefined ? window.targetY : y;
            this._placeWindow(workspace, monitor, window, meta_windows, rawX, rawY, masks, isDragging, drawingManager, dryRun, regionsOut, bounds);
            y += window.height + constants.WINDOW_SPACING;
        }
    }
}

class Mask {
    constructor(window) {
        // window can be a MetaWindow or a WindowDescriptor
        this.id = window.id !== undefined ? `mask_${window.id}` : `mask_${window.get_id()}`;
        this.x = window.x;
        this.y = window.y;
        this.width = window.width;
        this.height = window.height;
    }
    draw(_, x, y, _masks, _isDragging, drawingManager) {
        if (drawingManager) {
            // Don't clear boxes here; destroyMasks() already did it once at the start of tiling.
            drawingManager.rect(x, y, this.width, this.height);
        }
    }
}

