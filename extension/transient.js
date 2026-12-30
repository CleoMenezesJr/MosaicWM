// Copyright 2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later
// Windows that don't fit stay on their workspace outside the mosaic, floating in front or stashed

import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Clutter from 'gi://Clutter';
import Cogl from 'gi://Cogl';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import * as Logger from './logger.js';
import * as constants from './constants.js';
import * as WindowState from './windowState.js';
import { TRANSIENT, TRANSIENT_FLOAT_RECT } from './windowState.js';
import { isWindowAlive, isWorkspaceAlive } from './liveness.js';
import { isMoveGrabOp } from './grabOps.js';
import { nextForeground, rejoinOrder } from './transientPolicy.js';
import { getAnimationsEnabled } from './timing.js';
import { CoverHint } from './coverHint.js';

const FOREGROUND = 'foreground';
const STASHED = 'stashed';

// ease() applies the shell's slow-down itself; zero only marks the synchronous path.
const stashDuration = () => (getAnimationsEnabled() ? constants.STASH_ANIM_MS : 0);

// Mutter resets actor transforms (workspace switch, geometry sync) without a signal, so the stash
// transform is put back at paint time, same as the frame's live position decides it.
const StashEffect = GObject.registerClass({
    GTypeName: 'MosaicStashEffect',
}, class StashEffect extends Clutter.Effect {
    _init(item) {
        super._init();
        this._item = item;
    }

    vfunc_paint(...args) {
        const actor = this.get_actor();
        if (actor && this._item.slot && !this._item.animating)
            applyTransform(actor, this._item.window, this._item.slot);
        super.vfunc_paint(...args);
    }
});

// A tilted quad's edge isn't antialiased. A window with a shadow hides that behind its transparent
// margin; one without draws its own edge in steps. Fading the outer screen pixel stands in for the
// margin. At strip scale a screen pixel covers more than two texels, so one linear sample skips part
// of the text and mipmaps blur it: four samples cover the pixel, and the sharpening gives back the
// contrast that averaging takes. It stays off the border, where it would draw a bright line.
// The pixel size comes from the derivative since the overview paints this at another scale; the
// GLSL that GLES drivers get has no derivatives, so those keep the strip's size.
const EdgeSmoothEffect = GObject.registerClass({
    GTypeName: 'MosaicEdgeSmoothEffect',
}, class EdgeSmoothEffect extends Clutter.ShaderEffect {
    vfunc_get_static_snippet() {
        return Cogl.Snippet.new(Cogl.SnippetHook.FRAGMENT, `
            uniform vec2 edge_px;
            vec4 around(vec2 uv, vec2 a, vec2 b) {
                return 0.25 * (texture2D(cogl_sampler0, uv + a) + texture2D(cogl_sampler0, uv - a) +
                    texture2D(cogl_sampler0, uv + b) + texture2D(cogl_sampler0, uv - b));
            }
        `, `
            vec2 uv = cogl_tex_coord_in[0].xy;
            #ifdef GL_ES
            vec2 px = 1.0 / edge_px;
            #else
            vec2 px = fwidth(uv);
            #endif
            vec2 d = min(uv, 1.0 - uv) / px;
            float edge = min(d.x, d.y);
            vec4 c = around(uv, px * 0.25, px * vec2(0.25, -0.25));
            vec4 ring = around(uv, vec2(px.x, 0.0), vec2(0.0, px.y));
            c = clamp(c + ${constants.STASH_SHARPEN} * clamp(edge - 2.0, 0.0, 1.0) * (c - ring), 0.0, 1.0);
            c.rgb = min(c.rgb, c.aaa);
            cogl_color_out = cogl_color_in * c * clamp(edge, 0.0, 1.0);
        `);
    }

    vfunc_paint_target(...args) {
        const actor = this.get_actor();
        const w = actor ? actor.width * actor.scale_x : 0;
        const h = actor ? actor.height * actor.scale_y : 0;
        // Setting a uniform queues a repaint, so an unchanged size must not be set again.
        if (actor && (w !== this._w || h !== this._h)) {
            [this._w, this._h] = [w, h];
            this.set_uniform_float('edge_px', 2, [w, h]);
        }
        this.get_pipeline()?.set_layer_filters(0, Cogl.PipelineFilter.LINEAR, Cogl.PipelineFilter.LINEAR);
        super.vfunc_paint_target(...args);
    }
});

function stashTransform(actor, window, slot) {
    const s = constants.STASH_SCALE;
    const f = window.get_frame_rect();
    const [ax, ay] = actor.get_position();
    return {
        scale_x: s,
        scale_y: s,
        rotation_angle_z: constants.STASH_TILT_DEG,
        translation_x: Math.round(slot.x - ax - (f.x - ax) * s),
        translation_y: Math.round(slot.y - ay - (f.y - ay) * s),
    };
}

// The tile pass eases from whatever transform it finds, so an ease of ours still running would
// fight it. It carries the tilt off along with the move; the ease here only covers a hand-off
// that ends up placing nothing.
function freezeActor(actor) {
    if (!actor) return;
    actor.remove_all_transitions();
    if (actor.rotation_angle_z)
        actor.ease({ rotation_angle_z: 0, duration: stashDuration(), mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
}

function easeFrom(actor, fromX, fromY) {
    const [x, y] = actor.get_position();
    actor.remove_all_transitions();
    actor.set_pivot_point(0, 0);
    actor.set({ scale_x: 1, scale_y: 1, rotation_angle_z: 0, opacity: 255 });
    actor.set_translation(fromX - x, fromY - y, 0);
    const duration = stashDuration();
    if (duration === 0) {
        actor.set_translation(0, 0, 0);
        return;
    }
    actor.ease({ translation_x: 0, translation_y: 0, duration, mode: Clutter.AnimationMode.EASE_OUT_CUBIC });
}

// What a fit dry run reads from one window.
function fitPart(window, mru) {
    const f = window.get_frame_rect();
    const size = key => {
        const s = WindowState.get(window, key);
        return s ? `${s.width}x${s.height}` : '';
    };
    return [window.get_id(), mru.get(window.get_id()), f.x, f.y, f.width, f.height, size('preferredSize'),
        size('openingSize'), size('targetSmartResizeSize'), size('targetRestoredSize'),
        WindowState.get(window, 'actualMinWidth'), WindowState.get(window, 'actualMinHeight'),
        WindowState.get(window, 'edgeTilingState')?.zone,
        window.maximized_horizontally, window.maximized_vertically, window.is_fullscreen()].join(',');
}

function applyTransform(actor, window, slot) {
    const t = stashTransform(actor, window, slot);
    actor.set_pivot_point(0, 0);
    actor.set_scale(t.scale_x, t.scale_y);
    actor.rotation_angle_z = t.rotation_angle_z;
    actor.set_translation(t.translation_x, t.translation_y, 0);
}

// The stashed actor would hand a click straight to the client at a scaled point (a header button,
// say), so a plain reactive box over the strip takes the press instead.
const StashOverlay = GObject.registerClass({
    GTypeName: 'MosaicStashOverlay',
}, class StashOverlay extends Clutter.Actor {
    _init(window, presenter) {
        super._init({ reactive: true });
        this._window = window;
        this._presenter = presenter;
        this._press = null;
        this._grab = null;
        window.get_compositor_private()?.bind_property('visible', this, 'visible', GObject.BindingFlags.SYNC_CREATE);
        this.connect('button-press-event', (_a, event) => this._onPress(event));
        this.connect('motion-event', (_a, event) => this._onMotion(event));
        this.connect('button-release-event', () => this._onRelease());
        // Clutter doesn't turn touches into button events for an actor.
        this.connect('touch-event', (_a, event) => this._onTouch(event));
        this.connect('destroy', () => this._endPress());
    }

    _onPress(event) {
        if (event.get_button() !== Clutter.BUTTON_PRIMARY) return Clutter.EVENT_PROPAGATE;
        this._startPress(event);
        return Clutter.EVENT_STOP;
    }

    _startPress(event, slot = null) {
        if (this._press) return;
        const [x, y] = event.get_coords();
        this._press = { x, y, slot, dragging: false };
        this._grab = global.stage.grab(this);
    }

    _onTouch(event) {
        const type = event.type();
        const slot = event.get_event_sequence().get_slot();
        if (type === Clutter.EventType.TOUCH_BEGIN) this._startPress(event, slot);
        // The grab brings every other finger here too.
        else if (this._press?.slot !== slot) return Clutter.EVENT_STOP;
        else if (type === Clutter.EventType.TOUCH_UPDATE) this._onMotion(event);
        else if (type === Clutter.EventType.TOUCH_END) this._onRelease();
        else this._cancelPress();
        return Clutter.EVENT_STOP;
    }

    // Leaving every member first drops the swap a drag may already be offering.
    _cancelPress() {
        if (this._press.dragging) {
            this._presenter.hooks.dragMotion(this._window, null);
            this._presenter.hooks.dragEnd(this._window);
        }
        this._endPress();
    }

    _onMotion(event) {
        if (!this._press) return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        if (!this._press.dragging &&
            Math.hypot(x - this._press.x, y - this._press.y) < constants.STASH_DRAG_THRESHOLD_PX)
            return Clutter.EVENT_STOP;
        this._press.dragging = true;
        // The strip overlaps the bottom of the mosaic, so only a pointer above it is aiming at a member.
        const inStrip = y >= this.y;
        if (inStrip) this._presenter.dragTo(this._window, x);
        this._presenter.hooks.dragMotion(this._window, inStrip ? null : { x, y });
        return Clutter.EVENT_STOP;
    }

    _onRelease() {
        if (!this._press) return Clutter.EVENT_PROPAGATE;
        const dragged = this._press.dragging;
        this._endPress();
        if (dragged)
            this._presenter.hooks.dragEnd(this._window);
        else
            this._window.activate(global.get_current_time());
        return Clutter.EVENT_STOP;
    }

    _endPress() {
        this._press = null;
        this._grab?.dismiss();
        this._grab = null;
    }
});

// Holding the pointer still over one member outlines it as the swap target. Any travel past
// TRANSIENT_SWAP_STILL_PX starts the wait over and drops an outline already shown: a hand still
// adjusting the window over the mosaic hasn't picked a swap.
class SwapDwell {
    constructor(ext, window) {
        this._ext = ext;
        this._window = window;
        this._candidate = null;
        this._target = null;
        this._anchor = null;
        this._timerId = 0;
    }

    get target() {
        return this._target;
    }

    update(point) {
        const hit = point ? this._memberAt(point.x, point.y) : null;
        if (hit && hit === this._candidate && this._isStill(point)) return;
        this._clear();
        this._candidate = hit;
        this._anchor = point;
        if (!hit) return;
        this._timerId = this._ext._timeoutRegistry.add(constants.TRANSIENT_SWAP_DWELL_MS, () => {
            this._timerId = 0;
            if (!isWindowAlive(hit)) return GLib.SOURCE_REMOVE;
            this._target = hit;
            const f = hit.get_frame_rect();
            this._ext.drawingManager.rect(f.x, f.y, f.width, f.height);
            return GLib.SOURCE_REMOVE;
        }, 'transientSwapDwell');
    }

    _isStill(point) {
        return Math.hypot(point.x - this._anchor.x, point.y - this._anchor.y) <= constants.TRANSIENT_SWAP_STILL_PX;
    }

    _memberAt(x, y) {
        const workspace = this._window.get_workspace();
        if (!workspace) return null;
        const windowing = this._ext.windowingManager;
        const inside = r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height;
        return windowing.getMosaicOccupants(workspace, this._window.get_monitor()).find(w =>
            w !== this._window && !this._ext.edgeTilingManager.isEdgeTiled(w) && inside(w.get_frame_rect())) ?? null;
    }

    _clear() {
        if (this._timerId) this._ext._timeoutRegistry?.remove(this._timerId);
        this._timerId = 0;
        if (this._target) this._ext.drawingManager?.removeBoxes();
        this._target = null;
        this._candidate = null;
        this._anchor = null;
    }

    destroy() {
        this._clear();
    }
}

class StashPresenter {
    constructor(hooks) {
        this.hooks = hooks;
        this._order = [];
        this._items = new Map();
        this._restackedId = global.display.connect('restacked', () => {
            this._raiseStrip();
            this._syncOverlayStacking();
        });
    }

    stashOrder(workspace, monitor) {
        return this._order.filter(w => w.get_workspace() === workspace && w.get_monitor() === monitor);
    }

    place(window) {
        const actor = window.get_compositor_private();
        if (!actor || this._items.has(window)) return;
        // Where it was placed, since a closing window has already left its workspace when it's unplaced.
        const item = { window, slot: null, animating: false, effect: null, edges: null, overlay: null,
            workspace: window.get_workspace(), monitor: window.get_monitor() };
        item.effect = new StashEffect(item);
        actor.add_effect(item.effect);
        item.edges = new EdgeSmoothEffect();
        actor.add_effect(item.edges);
        item.overlay = new StashOverlay(window, this);
        global.window_group.insert_child_above(item.overlay, actor);
        this._items.set(window, item);
        this._order.push(window);
        window.raise();
        this._layout(window.get_workspace(), window.get_monitor());
    }

    // toRect is where the frame is about to go; the actor eases there from where the strip drew it.
    // handOff: the tile pass about to move the frame eases the actor out of the strip itself, from
    // the transform it finds. A second ease of ours would run relative to the old frame and jump.
    unplace(window, toRect = null, { handOff = false } = {}) {
        const item = this._items.get(window);
        if (!item) return;
        this._items.delete(window);
        this._order = this._order.filter(w => w !== window);
        const { workspace, monitor } = item;
        if (isWindowAlive(window)) {
            const actor = window.get_compositor_private();
            if (actor) this._releaseActor(item, actor, toRect, handOff);
        }
        item.overlay.destroy();
        this._layout(workspace, monitor);
    }

    _releaseActor(item, actor, toRect, handOff) {
        actor.remove_effect(item.effect);
        actor.remove_effect(item.edges);
        if (handOff) {
            freezeActor(actor);
            return;
        }
        if (toRect) {
            const f = item.window.get_frame_rect();
            actor.translation_x += f.x - toRect.x;
            actor.translation_y += f.y - toRect.y;
        }
        this._ease(item, actor, { scale_x: 1, scale_y: 1, rotation_angle_z: 0, translation_x: 0, translation_y: 0 });
    }

    dragTo(window, x) {
        const peers = this.stashOrder(window.get_workspace(), window.get_monitor());
        const slots = peers.map(w => this._items.get(w)?.slot).filter(Boolean);
        if (slots.length !== peers.length) return;
        const others = peers.filter(w => w !== window);
        let index = others.length;
        for (let i = 0; i < others.length; i++) {
            const slot = this._items.get(others[i]).slot;
            if (x < slot.x + slot.width / 2) {
                index = i;
                break;
            }
        }
        const reordered = [...others.slice(0, index), window, ...others.slice(index)];
        if (reordered.every((w, i) => w === peers[i])) return;
        const rest = this._order.filter(w => !peers.includes(w));
        this._order = [...rest, ...reordered];
        this._layout(window.get_workspace(), window.get_monitor());
    }

    _layout(workspace, monitor) {
        const windows = this.stashOrder(workspace, monitor);
        if (windows.length === 0 || monitor < 0) return;
        const mon = global.display.get_monitor_geometry(monitor);
        const s = constants.STASH_SCALE;
        const widths = windows.map(w => Math.round(w.get_frame_rect().width * s));
        const sum = widths.reduce((a, b) => a + b, 0);
        // Too many to sit side by side: they overlap more rather than run off the monitor.
        const room = mon.width - 2 * constants.STASH_SIDE_MARGIN_PX;
        const overlap = widths.length > 1
            ? Math.max(constants.STASH_OVERLAP_PX, Math.ceil((sum - room) / (widths.length - 1)))
            : 0;
        const total = sum - overlap * (widths.length - 1);
        let x = Math.round(mon.x + (mon.width - total) / 2);
        const y = mon.y + mon.height - constants.STASH_VISIBLE_PX;
        windows.forEach((w, i) => {
            const item = this._items.get(w);
            const actor = w.get_compositor_private();
            item.slot = { x, y, width: widths[i] };
            item.overlay.set_position(x, y);
            item.overlay.set_size(widths[i], constants.STASH_VISIBLE_PX);
            if (actor) this._ease(item, actor, stashTransform(actor, w, item.slot));
            x += widths[i] - overlap;
        });
        this._syncOverlayStacking();
    }

    _ease(item, actor, props) {
        const duration = stashDuration();
        actor.remove_all_transitions();
        actor.set_pivot_point(0, 0);
        if (duration === 0) {
            actor.set(props);
            return;
        }
        item.animating = true;
        actor.ease({
            ...props,
            duration,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
            onStopped: () => {
                item.animating = false;
            },
        });
    }

    // Keeps a member reaching the screen edge from burying the strip. make_above would too, but the
    // frame is still mid-screen, and Mutter denies focus to a new window that an above one covers.
    _raiseStrip() {
        for (const workspace of new Set([...this._items.keys()].map(w => w.get_workspace()))) {
            if (!isWorkspaceAlive(workspace)) continue;
            const stacked = global.display.sort_windows_by_stacking(workspace.list_windows());
            const strip = stacked.filter(w => this._items.has(w));
            if (strip.length === 0) continue;
            // A dialog always stacks over its parent, so raising for it would never settle.
            const covering = stacked.slice(stacked.indexOf(strip[0])).findLast(w =>
                !this._items.has(w) && w.get_layer() === strip[0].get_layer() &&
                !strip.some(s => s.is_ancestor_of_transient(w)));
            if (!covering) continue;
            // raise() only reaches the actors a frame later, so they move now or the strip blinks.
            let below = covering.get_compositor_private();
            for (const window of strip) {
                window.raise();
                const actor = window.get_compositor_private();
                const parent = actor?.get_parent();
                if (!parent || parent !== below?.get_parent()) continue;
                parent.set_child_above_sibling(actor, below);
                below = actor;
            }
        }
    }

    _syncOverlayStacking() {
        for (const item of this._items.values()) {
            const actor = item.window.get_compositor_private();
            const parent = actor?.get_parent();
            if (parent && item.overlay.get_parent() === parent && actor.get_next_sibling() !== item.overlay)
                parent.set_child_above_sibling(item.overlay, actor);
        }
    }

    destroy() {
        for (const window of [...this._items.keys()])
            this.unplace(window);
        global.display.disconnect(this._restackedId);
    }
}

export const TransientManager = GObject.registerClass({
    GTypeName: 'MosaicTransientManager',
}, class TransientManager extends GObject.Object {
    _init(ext) {
        super._init();
        this._ext = ext;
        this._records = new Map();
        this._coverHint = new CoverHint(ext);
        this._presenter = new StashPresenter({
            dragMotion: (window, point) => this._dwellOver(window, point),
            dragEnd: window => this._finishDwell(window),
        });
        this._dwell = null;
        this._focusUnderGrab = null;
        this._focusIdleId = 0;
        // An X11 client handing focus to a popup goes through no focus first, in the same dispatch;
        // read only where focus lands or that empty step stashes the window the popup belongs to.
        this._focusId = global.display.connect('notify::focus-window', () => {
            this._noteFocusUnderGrab();
            if (this._focusIdleId) return;
            this._focusIdleId = this._ext._timeoutRegistry.addIdle(() => {
                this._focusIdleId = 0;
                // Override-redirect popups (menus, tooltips) and clipboard helpers aren't windows anyone
                // switches to, and they carry no parent to tie them to the window that opened them.
                const focused = global.display.focus_window;
                if (!focused?.is_override_redirect() && !this._ext.windowingManager.isHelperSized(focused))
                    this._onFocusChanged();
                return GLib.SOURCE_REMOVE;
            }, 'transientFocus');
        });
        this._backgroundPressId = global.stage.connect('captured-event', (_s, event) => this._onBackgroundPress(event));
        this._rejoinQueued = new Map();
        this._noFit = new WeakMap();
        this._grabbed = null;
        this._grabMotionId = 0;
        this._displayIds = [
            global.display.connect('grab-op-begin', (_d, window, op) => this._onGrabBegin(window, op)),
            global.display.connect('grab-op-end', () => this._onGrabEnd()),
        ];
        // Not on 'hiding': the overview still counts as visible through its exit, and a rejoin tried
        // then only queues itself again.
        this._overviewHiddenId = Main.overview.connect('hidden', () => {
            this._flushRejoinQueue();
        });
        // Mutter delivers its queued focus from its own handler of this signal, which runs first.
        this._grabbedId = global.stage.connect('notify::is-grabbed', () => {
            if (global.stage.is_grabbed) return;
            this._undoStaleGrabFocus();
            this._focusUnderGrab = null;
        });
    }

    isTransient(window) {
        return this._records.has(window);
    }

    stateOf(window) {
        return this._records.get(window)?.state ?? null;
    }

    isStashed(window) {
        return this.stateOf(window) === STASHED;
    }

    isForeground(window) {
        return this.stateOf(window) === FOREGROUND;
    }

    transientsOf(workspace, monitor) {
        return [...this._records.keys()].filter(w =>
            w.get_workspace() === workspace && w.get_monitor() === monitor);
    }

    foregroundOf(workspace, monitor) {
        return this.transientsOf(workspace, monitor).find(w => this.stateOf(w) === FOREGROUND) ?? null;
    }

    add(window, { foreground, arriving = false, heldBy = null }) {
        if (this._records.has(window) || !isWindowAlive(window)) return;
        Logger.log(`[TRANSIENT] add ${window.get_id()} foreground=${foreground}` + (heldBy ? ` heldBy=${heldBy.get_id()}` : ''));
        const record = { state: null, heldBy, signalIds: this._connectWindow(window) };
        this._records.set(window, record);
        WindowState.set(window, TRANSIENT, true);
        // A thumbnail holds its transform at paint, and one still pending is created at the end of
        // this same pass; either would draw over the strip's transform.
        this._ext.tilingManager.cancelPendingMiniature(window);
        this._ext.miniatureManager.releaseMiniature(window);
        this._ext.windowHandler.handleExclusionStateChange(window);
        if (foreground)
            this.bringForward(window);
        else
            this.stash(window);
        // Only a window opening over the mosaic shows up there unasked; one brought forward from
        // the strip is where the user expects it.
        if (foreground && arriving) this._coverHint.schedule(window);
    }

    // A rejoin is retiled by its caller, which already knows the window fits; anything else leaves
    // the transient set the way an excluded window becomes included again.
    remove(window, { reason }) {
        const record = this._records.get(window);
        if (!record) return;
        Logger.log(`[TRANSIENT] remove ${window.get_id()} reason=${reason}`);
        // Rejoining and edge tiling place the window themselves. Only one that will ease it can take
        // its transform over; a snapped one leaves it parked wherever the strip had drawn it.
        const placedByCaller = reason === 'rejoin' || reason === 'edge';
        const handOff = placedByCaller && this._ext.animationsManager.shouldAnimateWindow(window);
        this._release(window, record, { handOff });
        if (reason === 'unmanaged') return;
        if (placedByCaller)
            WindowState.set(window, 'previousExclusionState', false);
        else
            this._ext.windowHandler.handleExclusionStateChange(window);
    }

    stash(window) {
        const record = this._records.get(window);
        if (!record || record.state === STASHED) return;
        if (record.state === FOREGROUND) {
            const f = window.get_frame_rect();
            WindowState.set(window, TRANSIENT_FLOAT_RECT, { x: f.x, y: f.y, width: f.width, height: f.height });
        }
        record.state = STASHED;
        this._presenter.place(window);
    }

    bringForward(window) {
        const record = this._records.get(window);
        if (!record || record.state === FOREGROUND) return;
        const wasParked = record.parked;
        record.parked = false;
        const others = this.foregroundOf(window.get_workspace(), window.get_monitor());
        if (others && others !== window) this.stash(others);
        this._moveToFloat(window, record);
        if (!window.has_focus())
            window.activate(global.get_current_time());
        if (wasParked) this.scheduleRejoin(window.get_workspace(), window.get_monitor());
    }

    _moveToFloat(window, record) {
        const rect = this._floatRect(window);
        const actor = window.get_compositor_private();
        const [fromX, fromY] = actor?.get_transformed_position() ?? [0, 0];
        const wasStashed = record.state === STASHED;
        if (wasStashed) this._presenter.unplace(window, rect);
        record.state = FOREGROUND;
        window.move_resize_frame(true, rect.x, rect.y, rect.width, rect.height);
        // A window the shell is still opening keeps the shell's effect.
        if (!wasStashed && actor && !Main.wm._mapping?.has(actor)) easeFrom(actor, fromX, fromY);
    }

    // Experimental (MINIMIZE_TO_STASH). Runs from notify::minimized, before mutter works out the
    // window's visibility, so undoing it there never hides the actor or starts the minimize effect.
    parkInsteadOfMinimize(window) {
        if (!constants.MINIMIZE_TO_STASH || !window.minimized) return false;
        const workspace = window.get_workspace();
        if (!workspace || !this._ext.isMosaicEnabledForWorkspace(workspace)) return false;
        const windowing = this._ext.windowingManager;
        if (!windowing.isRelated(window) || window.is_above() || windowing.isMaximizedOrFullscreen(window))
            return false;

        Logger.log(`[TRANSIENT] park ${window.get_id()} instead of minimizing`);
        // Shown again first, or the strip would place and ease it as a hidden window.
        window.unminimize();
        if (this._records.has(window))
            this.stash(window);
        else
            this.add(window, { foreground: false });
        this._records.get(window).parked = true;
        return true;
    }

    // Deferred to idle so the tile pass that freed the space finishes before the next one starts.
    scheduleRejoin(workspace, monitor) {
        if (this.transientsOf(workspace, monitor).length === 0) return;
        const key = `${workspace.index()}:${monitor}`;
        if (this._rejoinQueued.has(key)) return;
        this._rejoinQueued.set(key, { workspace, monitor, sourceId: 0 });
        if (Main.overview.visible) return;
        this._armRejoin(key);
    }

    // MRU first, one window per call; its own retile schedules the next attempt.
    tryRejoin(workspace, monitor) {
        if (Main.overview.visible && isWorkspaceAlive(workspace)) {
            this.scheduleRejoin(workspace, monitor);
            return false;
        }
        return this.rejoinNow(workspace, monitor) !== null;
    }

    // Takes the first transient that fits back in and returns that tile pass's result, or null.
    // A tile pass calls this before laying anyone out, so the windows move once, straight to where
    // they go with it back, instead of closing the gap first.
    rejoinNow(workspace, monitor) {
        const tiling = this._ext.tilingManager;
        if (!isWorkspaceAlive(workspace) || !this._ext.isMosaicEnabledForWorkspace(workspace)) return null;
        if (Main.overview.visible || tiling.isDragging || tiling.isResizing) return null;
        // A parked window waits in the strip until the user brings it forward.
        const candidates = this.transientsOf(workspace, monitor).filter(w => !this._records.get(w).parked);
        if (candidates.length === 0) return null;

        const mru = this._ext.windowingManager.getMRUOrder(workspace);
        const byId = new Map(candidates.map(w => [w.get_id(), w]));
        const order = rejoinOrder(candidates.map(w => ({ id: w.get_id(), mruRank: mru.get(w.get_id()) })));
        const scene = this._fitScene(workspace, monitor, mru);
        for (const id of order) {
            const window = byId.get(id);
            const holdSize = this._heldSize(window, workspace, monitor);
            if (!this._fitsAgain(workspace, monitor, window, scene + fitPart(window, mru), holdSize)) continue;
            // Pulling it in now yanks it off the cursor, and handing its slot to the next one would
            // break the MRU order; its grab-op-end retries.
            if (window === this._grabbed) return null;

            Logger.log(`[TRANSIENT] rejoin ${id}: fits again`);
            const f = window.get_frame_rect();
            WindowState.set(window, 'restoreAnchorCenter', { cx: f.x + f.width / 2, cy: f.y + f.height / 2 });
            this.remove(window, { reason: 'rejoin' });
            WindowState.set(window, 'justReturnedFromExclusion', true);
            return tiling.retileWithAllocation(workspace, monitor, window, { holdSize });
        }
        return null;
    }

    // A window sent out by a manual resize only comes back at the size the user picked.
    _heldSize(window, workspace, monitor) {
        const held = this._records.get(window)?.heldBy;
        if (!held || !isWindowAlive(held) || held.get_workspace() !== workspace || held.get_monitor() !== monitor)
            return null;
        return this._ext.windowingManager.getMosaicOccupants(workspace, monitor).includes(held) ? held : null;
    }

    // Every pass and the idle after it ask again; a dry run is a full layout search, so a "no" is
    // kept until anything it read changes.
    _fitsAgain(workspace, monitor, window, scene, holdSize) {
        const signature = holdSize ? `${scene}@${holdSize.get_id()}` : scene;
        if (this._noFit.get(window) === signature) return false;
        if (!this._ext.tilingManager.retileWithAllocation(workspace, monitor, window, { dryRun: true, holdSize }).overflow) {
            this._noFit.delete(window);
            return true;
        }
        this._noFit.set(window, signature);
        return false;
    }

    _fitScene(workspace, monitor, mru) {
        const a = workspace.get_work_area_for_monitor(monitor);
        const members = this._ext.windowingManager.getMosaicOccupants(workspace, monitor);
        return [a.x, a.y, a.width, a.height, ...members.map(w => fitPart(w, mru)).sort()].join('|') + '#';
    }

    releaseAll() {
        for (const [window, record] of [...this._records])
            this._release(window, record);
    }

    releaseWorkspace(workspace) {
        for (const [window, record] of [...this._records]) {
            if (window.get_workspace() === workspace)
                this._release(window, record);
        }
    }

    _floatRect(window) {
        const saved = WindowState.get(window, TRANSIENT_FLOAT_RECT);
        if (saved) return saved;
        const wa = window.get_work_area_current_monitor();
        const natural = WindowState.get(window, 'preferredSize') || WindowState.get(window, 'openingSize') ||
            window.get_frame_rect();
        const width = Math.min(natural.width, wa.width);
        const height = Math.min(natural.height, wa.height);
        return {
            x: Math.round(wa.x + (wa.width - width) / 2),
            y: Math.round(wa.y + (wa.height - height) / 2),
            width,
            height,
        };
    }

    _armRejoin(key) {
        const entry = this._rejoinQueued.get(key);
        if (!entry || entry.sourceId) return;
        entry.sourceId = this._ext._timeoutRegistry.addIdle(() => {
            this._rejoinQueued.delete(key);
            this.tryRejoin(entry.workspace, entry.monitor);
            return GLib.SOURCE_REMOVE;
        }, 'transientRejoin');
    }

    _flushRejoinQueue() {
        for (const key of [...this._rejoinQueued.keys()])
            this._armRejoin(key);
    }

    _onGrabBegin(window, op) {
        this._grabbed = this._records.has(window) ? window : null;
        if (!this._grabbed || !isMoveGrabOp(op)) return;
        this._grabMotionId = window.connect('position-changed', () => {
            const [x, y] = global.get_pointer();
            this._dwellOver(window, { x, y });
        });
    }

    _onGrabEnd() {
        const window = this._grabbed;
        this._grabbed = null;
        if (!window) return;
        if (this._grabMotionId) {
            if (isWindowAlive(window)) window.disconnect(this._grabMotionId);
            this._grabMotionId = 0;
        }
        if (this._finishDwell(window)) return;
        if (this._records.has(window))
            this.scheduleRejoin(window.get_workspace(), window.get_monitor());
    }

    _dwellOver(window, point) {
        if (this._ext.dragHandler?.inEdgeZone) {
            this._dwell?.dwell.destroy();
            this._dwell = null;
            return;
        }
        if (this._dwell?.window !== window) {
            this._dwell?.dwell.destroy();
            this._dwell = { window, dwell: new SwapDwell(this._ext, window) };
        }
        this._dwell.dwell.update(point);
    }

    // The swap waits for idle: the drag code's own grab-op-end still runs after this one and must
    // see the window as it was at release, a transient.
    _finishDwell(window) {
        const entry = this._dwell;
        this._dwell = null;
        if (!entry) return false;
        const target = entry.window === window ? entry.dwell.target : null;
        entry.dwell.destroy();
        if (!target) return false;
        this._ext._timeoutRegistry.addIdle(() => {
            this.swapWith(window, target);
            return GLib.SOURCE_REMOVE;
        }, 'transientSwap');
        return true;
    }

    // The entering window takes the member's arrival time, so the mosaic still holds the same
    // first arrivals, and its slot via the anchor. Protected as the reference, so a swap that
    // doesn't fit sends someone else out.
    swapWith(window, member) {
        if (!this._records.has(window) || this._records.has(member) || !isWindowAlive(member)) return;
        const workspace = member.get_workspace();
        if (!workspace || window.get_workspace() !== workspace) return;
        const monitor = member.get_monitor();
        Logger.log(`[TRANSIENT] swap ${window.get_id()} into the slot of ${member.get_id()}`);
        const f = member.get_frame_rect();
        WindowState.set(window, 'addedTime', WindowState.get(member, 'addedTime'));
        WindowState.set(window, 'restoreAnchorCenter', { cx: f.x + f.width / 2, cy: f.y + f.height / 2 });
        this.remove(window, { reason: 'rejoin' });
        this.add(member, { foreground: false });
        WindowState.set(window, 'justReturnedFromExclusion', true);
        this._ext.tilingManager.retileWithAllocation(workspace, monitor, window, { keepOversized: true });
    }

    _connectWindow(window) {
        const leave = reason => () => this.remove(window, { reason });
        return [
            // Mutter takes a closing window off its workspace before 'unmanaged'.
            window.connect('workspace-changed', () => this.remove(window, { reason: window.get_workspace() ? 'workspace' : 'unmanaged' })),
            window.connect('notify::maximized-horizontally', leave('maximized')),
            window.connect('notify::maximized-vertically', leave('maximized')),
            window.connect('notify::fullscreen', leave('fullscreen')),
            window.connect('unmanaged', leave('unmanaged')),
        ];
    }

    _release(window, record, { handOff = false } = {}) {
        this._records.delete(window);
        if (isWindowAlive(window))
            for (const id of record.signalIds) window.disconnect(id);
        if (record.state === STASHED) this._presenter.unplace(window, null, { handOff });
        else if (handOff) freezeActor(window.get_compositor_private());
        WindowState.remove(window, TRANSIENT);
        WindowState.remove(window, TRANSIENT_FLOAT_RECT);
    }

    _noteFocusUnderGrab() {
        const window = global.display.focus_window;
        if (!window || !global.stage.is_grabbed) return;
        const newest = Math.max(...global.display.list_all_windows().map(w => w.get_stable_sequence()));
        this._focusUnderGrab = { window, newest };
    }

    // Mutter queues the last window that mapped during a stage grab (the overview's) and focuses
    // it when the grab ends, even if another window took focus since. One that opened after that
    // focus is no leftover: it is what the user just launched.
    _undoStaleGrabFocus() {
        const focused = global.display.focus_window;
        const { window: chosen, newest } = this._focusUnderGrab ?? {};
        if (!chosen || !focused || focused === chosen || !isWindowAlive(chosen)) return;
        if (focused.get_stable_sequence() > newest) return;
        if (chosen.get_workspace() !== global.workspace_manager.get_active_workspace()) return;
        Logger.log(`[TRANSIENT] focus ${focused.get_id()} queued behind the grab is stale; back to ${chosen.get_id()}`);
        chosen.focus(global.get_current_time());
    }

    _onFocusChanged() {
        const focused = global.display.focus_window;
        const focusedId = focused?.get_id() ?? null;
        const byId = new Map([...this._records.keys()].map(w => [w.get_id(), w]));
        const ids = new Set(byId.keys());
        // Leaving a workspace takes focus off its windows without anyone picking another; stashing
        // there would bring the window back in the strip and jump it forward when focus returns.
        const active = global.workspace_manager.get_active_workspace();
        for (const window of [...this._records.keys()]) {
            if (this.stateOf(window) !== FOREGROUND || window.get_workspace() !== active) continue;
            const id = window.get_id();
            if (nextForeground(id, focusedId, ids, () => this._rootOf(focused)) !== id)
                this.stash(window);
        }
        if (focused && byId.has(focusedId))
            this.bringForward(focused);
    }

    // Clicking the desktop leaves focus where it was, so the focus path alone never stashes. Focus
    // goes to the mosaic instead: stashing in place would keep typing going to a window in the strip.
    _onBackgroundPress(event) {
        const pressed = event.type() === Clutter.EventType.TOUCH_BEGIN ||
            (event.type() === Clutter.EventType.BUTTON_PRESS && event.get_button() === Clutter.BUTTON_PRIMARY);
        if (!pressed) return Clutter.EVENT_PROPAGATE;
        if (Main.overview.visible || !(global.stage.get_event_actor(event) instanceof Meta.BackgroundActor))
            return Clutter.EVENT_PROPAGATE;
        const [x, y] = event.get_coords();
        const monitor = global.display.get_monitor_index_for_rect(
            new Mtk.Rectangle({ x: Math.floor(x), y: Math.floor(y), width: 1, height: 1 }));
        const workspace = global.workspace_manager.get_active_workspace();
        const front = this.foregroundOf(workspace, monitor);
        if (!front) return Clutter.EVENT_PROPAGATE;

        const mru = this._ext.windowingManager.getMRUOrder(workspace);
        const rank = w => mru.get(w.get_id()) ?? Infinity;
        const member = this._ext.windowingManager.getMosaicOccupants(workspace, monitor)
            .sort((a, b) => rank(a) - rank(b))[0];
        Logger.log(`[TRANSIENT] desktop click stashes ${front.get_id()}; focus to ${member?.get_id() ?? 'nobody'}`);
        if (member)
            member.activate(event.get_time());
        else
            this.stash(front);
        return Clutter.EVENT_PROPAGATE;
    }

    _rootOf(window) {
        const root = window?.find_root_ancestor();
        return root && root !== window ? root.get_id() : null;
    }

    _disconnectFocus() {
        if (this._focusId) global.display.disconnect(this._focusId);
        this._focusId = 0;
        if (this._focusIdleId) this._ext._timeoutRegistry?.remove(this._focusIdleId);
        this._focusIdleId = 0;
    }

    destroy() {
        this._coverHint.destroy();
        this._disconnectFocus();
        global.stage.disconnect(this._backgroundPressId);
        for (const id of this._displayIds) global.display.disconnect(id);
        this._displayIds = [];
        Main.overview.disconnect(this._overviewHiddenId);
        global.stage.disconnect(this._grabbedId);
        this._focusUnderGrab = null;
        for (const { sourceId } of this._rejoinQueued.values()) {
            if (sourceId) this._ext._timeoutRegistry?.remove(sourceId);
        }
        this._rejoinQueued.clear();
        if (this._grabMotionId && isWindowAlive(this._grabbed))
            this._grabbed.disconnect(this._grabMotionId);
        this._grabMotionId = 0;
        this._grabbed = null;
        this._dwell?.dwell.destroy();
        this._dwell = null;
        this.releaseAll();
        this._presenter.destroy();
        this._ext = null;
    }
});
