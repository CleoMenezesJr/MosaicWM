// Copyright 2025-2026 Cleo Menezes Jr.
// SPDX-License-Identifier: GPL-2.0-or-later

import * as Logger from './logger.js';
import { Extension, InjectionManager } from 'resource:///org/gnome/shell/extensions/extension.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Graphene from 'gi://Graphene';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { lerp } from 'resource:///org/gnome/shell/misc/util.js';
import * as WorkspaceAnimation from 'resource:///org/gnome/shell/ui/workspaceAnimation.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WindowPreviewModule from 'resource:///org/gnome/shell/ui/windowPreview.js';

import { WindowingManager } from './windowing.js';
import * as constants from './constants.js';

import { SettingsOverrider } from './settingsOverrider.js';

import { EdgeTilingManager } from './edgeTiling.js';
import { TilingManager } from './tiling.js';
import { isWindowAlive, isWorkspaceAlive } from './liveness.js';
import { ReorderingManager } from './reordering.js';
import { SwappingManager } from './swapping.js';
import { DrawingManager } from './drawing.js';
import { AnimationsManager } from './animations.js';
import { MosaicLayoutStrategy } from './overviewLayout.js';
import { MosaicRenderer } from './mosaicRenderer.js';
import { MosaicConstraints } from './mosaicConstraint.js';
import { TimeoutRegistry, afterAnimations } from './timing.js';
import { WindowHandler } from './windowHandler.js';
import { DragHandler } from './dragHandler.js';
import { ResizeHandler } from './resizeHandler.js';
import { TransientManager } from './transient.js';
import { followWindows } from './workspaceSwitch.js';
import * as WindowState from './windowState.js';
import { MosaicIndicator } from './quickSettings.js';

export default class WindowMosaicExtension extends Extension {
    constructor(metadata) {
        super(metadata);

        this._wmEventIds = [];
        this._displayEventIds = [];
        this._workspaceManEventIds = [];
        this._workspaceEventIds = [];

        this._tileTimeout = null;

        this._currentWorkspaceIndex = null;
        this._lastVisitedWorkspace = null;
        this._overflowInProgress = false;

        this._settingsOverrider = null;

        this.edgeTilingManager = null;
        this.tilingManager = null;
        this.reorderingManager = null;
        this.swappingManager = null;
        this.drawingManager = null;
        this.animationsManager = null;
        this.mosaicRenderer = null;
        this.windowingManager = null;

        this.windowHandler = null;
        this.dragHandler = null;
        this.resizeHandler = null;

        this._sessionModeUpdatedId = 0;

        this._injectionManager = null;

        this._timeoutRegistry = null;
        this._pendingOverviewHiddenCallbacks = [];

        this._disabledWorkspaceStates = new WeakMap();
        this._mosaicDisabledByDefault = false;
    }

    // Workspaces are instantiated lazily, therefore the central toggle cannot simply annotate
    // the entries that already exist when it flips: anything born afterward must adopt
    // the outcome. The map retains individual workspace exceptions above that baseline.
    // Lets modules that run in plain gjs tests ask without importing the shell.
    isOverviewVisible() {
        return Main.overview.visible;
    }

    isMosaicEnabledForWorkspace(workspace) {
        if (!workspace) return true;
        const exception = this._disabledWorkspaceStates.get(workspace);
        if (exception !== undefined) return !exception;
        return !this._mosaicDisabledByDefault;
    }

    isMosaicEnabledAnywhere() {
        const workspaceManager = global.workspace_manager;
        const nWorkspaces = workspaceManager.get_n_workspaces();

        for (let i = 0; i < nWorkspaces; i++) {
            const workspace = workspaceManager.get_workspace_by_index(i);
            if (workspace && this.isMosaicEnabledForWorkspace(workspace))
                return true;
        }

        return false;
    }

    disableWorkspaceMosaic(workspace) {
        if (!workspace) return;

        this.transientManager?.releaseWorkspace(workspace);

        if (this.drawingManager) {
            this.drawingManager.removeBoxes();
            this.drawingManager.hideTilePreview();
        }

        if (this.edgeTilingManager)
            this.edgeTilingManager.clearAllStates();

        // A window still mid-entrance was hidden expecting a tile pass that now
        // won't come, so hand it back its visibility here.
        if (this.windowHandler) {
            for (const window of workspace.list_windows())
                this.windowHandler.revealPendingEntrance(window);
        }

        // 300 ms margin lets the 250 ms stash release animations finish first.
        this._timeoutRegistry?.add(300, () => {
            if (!this.isMosaicEnabledForWorkspace(workspace))
                this.tilingManager?.cascadeWorkspaceWindows(workspace);
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeIndicator() {
        if (this._mosaicIndicator) {
            this._mosaicIndicator.destroy();
            this._mosaicIndicator = null;
        }
    }

    _syncIndicatorForSessionMode() {
        // Quick Settings UI does not belong on the lock screen.
        const inUserSession = Main.sessionMode.currentMode === 'user' ||
            Main.sessionMode.parentMode === 'user';
        if (!inUserSession) {
            this._removeIndicator();
            return;
        }

        if (!this._mosaicIndicator) {
            this._mosaicIndicator = new MosaicIndicator(this);
            Main.panel.statusArea.quickSettings.addExternalIndicator(this._mosaicIndicator);
        }
    }

    _onSessionModeChanged() {
        this._syncIndicatorForSessionMode();
    }

    _updateIndicatorIcon() {
        if (this._mosaicIndicator)
            this._mosaicIndicator._updateIcon();
    }

    _tileAllWorkspaces = () => {
        const nWorkspaces = this._workspaceManager.get_n_workspaces();

        for(let i = 0; i < nWorkspaces; i++) {
            const workspace = this._workspaceManager.get_workspace_by_index(i);
            const nMonitors = global.display.get_n_monitors();
            for(let j = 0; j < nMonitors; j++)
                this.tilingManager.enforceWorkspaceFit(workspace, j);
        }
    };

    // Flushes every workspace/monitor combo; flushToWindows no-ops on ones with no
    // recorded slots, so this is cheap even though most combos are empty.
    _flushMosaicToWindows() {
        const nWorkspaces = this._workspaceManager.get_n_workspaces();
        const nMonitors = global.display.get_n_monitors();
        for (let i = 0; i < nWorkspaces; i++) {
            const workspace = this._workspaceManager.get_workspace_by_index(i);
            for (let j = 0; j < nMonitors; j++)
                this.mosaicRenderer?.flushToWindows(workspace, j);
        }
    }

    _runPendingOverviewHiddenCallbacks() {
        const deferred = this._pendingOverviewHiddenCallbacks;
        this._pendingOverviewHiddenCallbacks = [];
        for (const cb of deferred) cb();
    }

    _workspaceSwitchedHandler = () => {
        const newWorkspace = this._workspaceManager.get_active_workspace();
        const newIndex = newWorkspace.index();

        if (this._currentWorkspaceIndex !== null && this._currentWorkspaceIndex !== newIndex) {
            this._lastVisitedWorkspace = this._currentWorkspaceIndex;
            Logger.log(`[WORKSPACE SWITCH] WS-${this._currentWorkspaceIndex} -> WS-${newIndex} (Stored ${this._currentWorkspaceIndex} as last visited)`);
        }

        this._currentWorkspaceIndex = newIndex;

        afterAnimations(this.animationsManager, () => {
            Logger.log(`Workspace animation complete - ready for operations on workspace ${newIndex}`);
        }, this._timeoutRegistry);
    };

    // Syncs _currentWorkspaceIndex after reorder_workspace (no active-workspace-changed fired).
    _workspacesReorderedHandler = () => {
        const activeWorkspace = this._workspaceManager.get_active_workspace();
        const newIndex = activeWorkspace.index();
        if (this._currentWorkspaceIndex !== newIndex) {
            Logger.log(`[WORKSPACE REORDER] Index updated: ${this._currentWorkspaceIndex} -> ${newIndex}`);
            this._currentWorkspaceIndex = newIndex;
        }
    };

    _workspaceAddSignal = (_, workspaceIdx) => {
        const workspace = this._workspaceManager.get_workspace_by_index(workspaceIdx);
        const eventIds = [];
        eventIds.push(workspace.connect('window-added', (ws, win) => this.windowHandler.onWindowAdded(ws, win)));
        eventIds.push(workspace.connect('window-removed', (ws, win) => this.windowHandler.onWindowRemoved(ws, win)));
        this._workspaceEventIds.push([workspace, eventIds]);
    };

    // Remove bookkeeping for erased workspaces, as their signals terminate along with the object,
    // and
    // disassociating them during disable() would target a dead GObject.
    _workspaceRemovedSignal = () => {
        this._workspaceEventIds = this._workspaceEventIds.filter(([workspace]) => isWorkspaceAlive(workspace, this._workspaceManager));
    };

    enable() {
        Logger.info('Starting Mosaic layout manager.');

        this._disabledWorkspaceStates = new WeakMap();
        this._mosaicDisabledByDefault = false;
        this._timeoutRegistry = new TimeoutRegistry();
        this._pendingOverviewHiddenCallbacks = [];
        this._workspaceManager = global.workspace_manager;

        // SettingsOverrider already handles a stale override from a previous
        // crash (it restores the schema default when the current value equals
        // the override). Forcing the value here would clobber a user who
        // legitimately disabled attach-modal-dialogs.
        this._mutterSettings = new Gio.Settings({ schema_id: 'org.gnome.mutter' });

        this.edgeTilingManager = new EdgeTilingManager();
        this.tilingManager = new TilingManager();
        this.tilingManager.setExtension(this);
        this.reorderingManager = new ReorderingManager();
        this.swappingManager = new SwappingManager();
        this.drawingManager = new DrawingManager();
        this.animationsManager = new AnimationsManager();
        this.mosaicRenderer = new MosaicRenderer(this.animationsManager);
        this.windowingManager = new WindowingManager();

        this.windowingManager.setEdgeTilingManager(this.edgeTilingManager);
        this.windowingManager.setAnimationsManager(this.animationsManager);
        this.windowingManager.setTilingManager(this.tilingManager);
        this.windowingManager.setTimeoutRegistry(this._timeoutRegistry);
        this.windowingManager.setOverflowCallbacks(
            () => { this._overflowInProgress = true; },
            () => { this._overflowInProgress = false; }
        );

        this.tilingManager.setEdgeTilingManager(this.edgeTilingManager);
        this.tilingManager.setDrawingManager(this.drawingManager);
        this.tilingManager.setAnimationsManager(this.animationsManager);
        this.tilingManager.setWindowingManager(this.windowingManager);

        this.reorderingManager.setTilingManager(this.tilingManager);
        this.reorderingManager.setEdgeTilingManager(this.edgeTilingManager);
        this.reorderingManager.setAnimationsManager(this.animationsManager);
        this.reorderingManager.setWindowingManager(this.windowingManager);

        this.swappingManager.setTilingManager(this.tilingManager);
        this.swappingManager.setEdgeTilingManager(this.edgeTilingManager);

        this.drawingManager.setEdgeTilingManager(this.edgeTilingManager);

        this.edgeTilingManager.setAnimationsManager(this.animationsManager);
        this.edgeTilingManager.setTimeoutRegistry(this._timeoutRegistry);
        this.edgeTilingManager.setTilingManager(this.tilingManager);
        this.edgeTilingManager.setWindowingManager(this.windowingManager);
        this.animationsManager.setTimeoutRegistry(this._timeoutRegistry);

        this.windowHandler = new WindowHandler(this);
        this.dragHandler = new DragHandler(this);
        this.resizeHandler = new ResizeHandler(this);

        this.transientManager = new TransientManager(this);

        this._sessionModeUpdatedId = Main.sessionMode.connect('updated',
            this._onSessionModeChanged.bind(this));
        this._syncIndicatorForSessionMode();

        this._settingsOverrider = new SettingsOverrider();

        this._settingsOverrider.add(
            new Gio.Settings({ schema_id: 'org.gnome.mutter' }),
            'edge-tiling',
            new GLib.Variant('b', false)
        );

        this._settingsOverrider.add(
            this._mutterSettings,
            'attach-modal-dialogs',
            new GLib.Variant('b', false)
        );

        this._overrideConflictingKeybindings();

        this._injectionManager = new InjectionManager();

        // The overview eases each preview from boundingBox (the frame) to its slot and back. A
        // stashed transient is drawn in the strip, far from its frame, so it would fly out of
        // and land on a spot where the user never saw it. The layout reads boundingBox for the
        // slot's size too, and there the frame stays, or the preview would be strip sized.
        // InjectionManager can't wrap a getter.
        //
        // TODO: upstream, Shell.WindowPreviewLayout could account for the source actor's
        // transform when computing the bounding box.
        const extension = this;
        const previewProto = WindowPreviewModule.WindowPreview.prototype;
        this._origBoundingBoxDesc = Object.getOwnPropertyDescriptor(previewProto, 'boundingBox');
        const origBoundingBox = this._origBoundingBoxDesc.get;
        Object.defineProperty(previewProto, 'boundingBox', {
            configurable: true,
            get() {
                const mw = this.metaWindow;
                if (!extension._sizingOverviewLayout && mw && extension.transientManager?.isStashed(mw)) {
                    const actor = mw.get_compositor_private();
                    // The frame as the strip draws it. The actor's extents would add the shadow and
                    // the tilt's slack, so the exit would land the preview bigger than the window
                    // that replaces it.
                    if (actor) {
                        const f = mw.get_frame_rect();
                        const corner = actor.apply_transform_to_point(new Graphene.Point3D({ x: f.x - actor.x, y: f.y - actor.y, z: 0 }));
                        return { x: corner.x, y: corner.y, width: f.width * actor.scale_x, height: f.height * actor.scale_y };
                    }
                }
                return origBoundingBox.call(this);
            },
        });

        const layoutProto = Workspace.WorkspaceLayout.prototype;
        this._sizingOverviewLayout = 0;
        const sizing = fn => function (...args) {
            extension._sizingOverviewLayout++;
            try {
                return fn.apply(this, args);
            } finally {
                extension._sizingOverviewLayout--;
            }
        };
        this._injectionManager.overrideMethod(layoutProto, '_getWindowSlots', originalMethod => {
            const getSlots = sizing(originalMethod);
            return function (...args) {
                return extension._shrinkStashedSlots(this, getSlots.apply(this, args));
            };
        });
        this._injectionManager.overrideMethod(WorkspaceAnimation.WorkspaceGroup.prototype, '_createWindows', originalMethod => {
            return function (...args) {
                originalMethod.apply(this, args);
                followWindows(this);
            };
        });
        this._injectionManager.overrideMethod(Main.wm, '_shouldAnimateActor', originalMethod => {
            return function (actor, types) {
                const claimed = this._skippedActors?.has(actor);
                // A client maximizing itself before its first map asks here for the size change. The
                // map may then play no effect at all (Mutter skips it during a workspace switch), so
                // neither the claim nor the skip can be spent on this call.
                const isSizeChange = !types.includes(Meta.WindowType.DIALOG);
                if (claimed && isSizeChange && !actor.mapped) return false;
                const yielded = claimed && !isSizeChange && extension.windowHandler.yieldEntranceIfTransient(actor.meta_window);
                if (yielded) this._skippedActors.delete(actor);
                const animates = originalMethod.call(this, actor, types);
                // The shell plays no open effect under the overview, and the mosaic already gave
                // up the entrance that would have faded the window in.
                if (yielded && !animates) actor.opacity = 255;
                return animates;
            };
        });
        this._injectionManager.overrideMethod(layoutProto, '_createBestLayout', originalMethod => {
            return sizing(function (...args) {
                // Screenshot UI's window picker reuses WorkspaceLayout too, but its
                // window objects don't have metaWindow/source.metaWindow, so the
                // workspace lookup below would just fail and we'd hand back nothing.
                if (!Main.overview.visible)
                    return originalMethod.apply(this, args);

                // Opened from inside the overview, the screenshot picker slips past the
                // check above, and its windows carry no metaWindow to locate a workspace
                // with. Without this the mosaic strategy hands back an empty slot list.
                const workspace = extension._firstOverviewWorkspace(this._sortedWindows);
                if (!workspace)
                    return originalMethod.apply(this, args);

                const isEnabled = extension.isMosaicEnabledForWorkspace(workspace);
                const useMosaic = isEnabled && !extension._hasFloatingOverviewWindow(this._sortedWindows);

                if (!useMosaic) {
                    if (isEnabled) {
                        Logger.log('Overview: Fallback to NATIVE (floating window detected)');
                    }
                    this._layoutStrategy = null;
                    return originalMethod.apply(this, args);
                }

                Logger.log(`Overview: Using MOSAIC Strategy for monitor ${this._monitorIndex}`);
                extension.mosaicRenderer?.registerOverviewLayout(workspace, this._monitorIndex, this);
                this._layoutStrategy = new MosaicLayoutStrategy({
                    monitor: Main.layoutManager.monitors[this._monitorIndex],
                });
                return this._layoutStrategy.computeLayout(this._sortedWindows, ...args);
            });
        });

        this._wmEventIds.push(global.window_manager.connect('size-change', (wm, win, mode) => this.resizeHandler.onSizeChange(wm, win, mode)));
        this._wmEventIds.push(global.window_manager.connect('size-changed', (wm, win) => this.resizeHandler.onSizeChanged(wm, win)));
        this._displayEventIds.push(global.display.connect('window-created', (_, window) => this.windowHandler.onWindowCreated(window)));
        this._wmEventIds.push(global.window_manager.connect('destroy', (_, win) => this.windowHandler.onWindowDestroyed(win.meta_window)));
        this._displayEventIds.push(global.display.connect('grab-op-begin', this.dragHandler._grabOpBeginHandler));
        this._displayEventIds.push(global.display.connect('grab-op-end', (display, window, grabpo) => this.dragHandler._grabOpEndHandler(display, window, grabpo)));
        this._displayEventIds.push(global.display.connect('window-left-monitor', (_, monitor, window) => this.windowHandler.onWindowLeftMonitor(monitor, window)));
        this._displayEventIds.push(global.display.connect('window-entered-monitor', (_, monitor, window) => this.windowHandler.onWindowEnteredMonitor(monitor, window)));
        this._onOverviewShowingId = Main.overview.connect('showing', () => {
            this.animationsManager.setOverviewActive(true);
        });
        // Mutter already accepts move_resize_frame here, so real windows are in place
        // before the closing animation finishes and nothing flashes untiled.
        this._onOverviewHidingId = Main.overview.connect('hiding', () => {
            // Before the flush, since a deferred pass's group regions aren't written until it runs.
            this._runPendingOverviewHiddenCallbacks();
            this.mosaicRenderer?.blendFrozenOverviewSlots();
            Logger.log('[FLUSH] triggered by hiding');
            this._flushMosaicToWindows();
        });
        this._onOverviewHiddenId = Main.overview.connect('hidden', () => {
            this.animationsManager.setOverviewActive(false);
            // Overview stays visible through the exit, so a pass that lands during it is still queued.
            this._runPendingOverviewHiddenCallbacks();
            // A slot can get recomputed between 'hiding' and 'hidden'; this catches that window's final value.
            Logger.log('[FLUSH] triggered by hidden');
            this._flushMosaicToWindows();
            this.mosaicRenderer?.clearOverviewLayouts();
        });

        this._workspaceManEventIds.push(global.workspace_manager.connect('active-workspace-changed', this._workspaceSwitchedHandler));
        this._workspaceManEventIds.push(global.workspace_manager.connect('workspaces-reordered', this._workspacesReorderedHandler));
        this._workspaceManEventIds.push(global.workspace_manager.connect('workspace-added', this._workspaceAddSignal));
        this._workspaceManEventIds.push(global.workspace_manager.connect('workspace-removed', this._workspaceRemovedSignal));

        const nWorkspaces = this._workspaceManager.get_n_workspaces();
        for(let i = 0; i < nWorkspaces; i++) {
            const workspace = this._workspaceManager.get_workspace_by_index(i);
            const eventIds = [];
            eventIds.push(workspace.connect('window-added', (ws, win) => this.windowHandler.onWindowAdded(ws, win)));
            eventIds.push(workspace.connect('window-removed', (ws, win) => this.windowHandler.onWindowRemoved(ws, win)));
            this._workspaceEventIds.push([workspace, eventIds]);
        }

        for(let i = 0; i < nWorkspaces; i++) {
            const workspace = this._workspaceManager.get_workspace_by_index(i);
            const windows = workspace.list_windows();
            for (const window of windows) {
                if (this.windowingManager.isRelated(window)) {
                    this.tilingManager.savePreferredSize(window);
                }

                // Exclusion can flip later (always-on-top toggled off, unstuck from all
                // workspaces), and unmanaged has to fire regardless for cleanup either way,
                // so an excluded window still needs to be wired up now.
                this.windowHandler.connectWindowSignals(window);
            }
        }

        this._setupKeybindings();

        this._tileTimeout = this._timeoutRegistry.add(constants.STARTUP_TILE_DELAY_MS, () => {
            this._tileAllWorkspaces();
            this._tileTimeout = null;
            return GLib.SOURCE_REMOVE;
        }, 'startupTile');
    }

    // Take only our combo off GNOME's list. Clearing the key would take its other bindings
    // with it, and unmaximize also carries Alt+F5.
    _releaseBinding(settings, key, combo) {
        const bindings = settings.get_strv(key);
        const remaining = bindings.filter(binding => binding !== combo);
        // Registered even when the combo is already gone, since that means a run took it and died
        // before disable(); bailing out here is what leaves the key without it for good.
        this._settingsOverrider.add(settings, key, new GLib.Variant('as', remaining));
    }

    // Clear the stock GNOME shortcuts that collide with ours, but only when they still hold
    // their default combo, so a user who rebound them keeps their choice.
    _overrideConflictingKeybindings() {
        const mutterKeybindings = new Gio.Settings({ schema_id: 'org.gnome.mutter.keybindings' });
        const emptyArray = new GLib.Variant('as', []);

        if (mutterKeybindings.get_strv('toggle-tiled-left').includes('<Super>Left')) {
            this._settingsOverrider.add(mutterKeybindings, 'toggle-tiled-left', emptyArray);
        }
        if (mutterKeybindings.get_strv('toggle-tiled-right').includes('<Super>Right')) {
            this._settingsOverrider.add(mutterKeybindings, 'toggle-tiled-right', emptyArray);
        }

        const shellKeybindings = new Gio.Settings({ schema_id: 'org.gnome.shell.keybindings' });
        // Super+Alt+Up/Down is our swap-up/down default but also GNOME's stock
        // shift-overview-up/down, so clear GNOME's to keep the combo for recomposition.
        if (shellKeybindings.get_strv('shift-overview-up').includes('<Super><Alt>Up')) {
            this._settingsOverrider.add(shellKeybindings, 'shift-overview-up', emptyArray);
        }
        if (shellKeybindings.get_strv('shift-overview-down').includes('<Super><Alt>Down')) {
            this._settingsOverrider.add(shellKeybindings, 'shift-overview-down', emptyArray);
        }

        const wmKeybindings = new Gio.Settings({ schema_id: 'org.gnome.desktop.wm.keybindings' });
        this._releaseBinding(wmKeybindings, 'maximize', '<Super>Up');
        this._releaseBinding(wmKeybindings, 'unmaximize', '<Super>Down');
    }

    // The screenshot picker reuses WorkspaceLayout with window objects that carry no
    // metaWindow, so a miss here (null) is the signal to leave the native layout alone.
    _firstOverviewWorkspace(sortedWindows) {
        for (const win of sortedWindows) {
            const mw = win.metaWindow || win.source?.metaWindow;
            const workspace = mw?.get_workspace();
            if (workspace) return workspace;
        }
        return null;
    }

    // While entering or leaving, the shell never lets a preview drop below its slot, so a stashed
    // window would pop from strip size to full slot size at the start of the trip (and back at
    // the end). Its slot runs from the strip size to the full one with the overview state instead.
    _shrinkStashedSlots(layout, slots) {
        const adjustment = layout._stateAdjustment;
        if (!adjustment) return slots;
        layout._mosaicStashedSlots = new Map();
        if (!layout._mosaicStashBlendConnected) {
            layout._mosaicStashBlendConnected = true;
            adjustment.connectObject('notify::value', () => {
                if (layout._windowSlots)
                    layout._windowSlots = this._blendStashedSlots(layout, layout._windowSlots);
            }, layout);
        }
        return this._blendStashedSlots(layout, slots);
    }

    // Picking a window can bring one out of the strip and send another in while the overview is
    // already leaving, with its slots frozen, so who is stashed is asked again on every step.
    _blendStashedSlots(layout, slots) {
        const full = layout._mosaicStashedSlots;
        const t = layout._stateAdjustment.value;
        // Slots are in the units of the box they were laid out in, which the exit keeps
        // frozen at overview size while the container grows back; the shell's floor is
        // then slot × box/slotsBox against bbox × box/workarea, so the box cancels out.
        const k = layout._windowSlotsBox ? layout._windowSlotsBox.get_width() / layout._workarea.width : 1;
        return slots.map(slot => {
            const child = slot[4];
            const stashed = !!child.metaWindow && !!this.transientManager?.isStashed(child.metaWindow);
            if (stashed) {
                if (!full.has(child)) full.set(child, [...slot]);
                child.set_pivot_point(0, 0);
            }
            // The preview is a clone, which draws without the window's tilt; the tilt is blended here
            // too or it snaps on when the real actor shows up at the end of the exit.
            child.rotation_angle_z = stashed ? lerp(constants.STASH_TILT_DEG, 0, t) : 0;
            if (!full.has(child)) return slot;
            const [x, y, w, h] = full.get(child);
            const { width: bw, height: bh } = child.boundingBox;
            const sw = lerp(bw * k, w, t), sh = lerp(bh * k, h, t);
            return [x + (w - sw) / 2, y + (h - sh) / 2, sw, sh, child];
        });
    }

    _hasFloatingOverviewWindow(sortedWindows) {
        return sortedWindows.some(win => {
            const mw = win.metaWindow || win.source?.metaWindow;
            return mw && this._isFloatingWindow(mw);
        });
    }

    // Non-mosaic windows the overview must lay out natively: anything raised out of the
    // tiling flow (Above, Sticky, Fullscreen, Modals, Transients, or Minimized). Ours too: a
    // TRANSIENT floats over the mosaic, so mosaic slots would stack its preview on a member's.
    _isFloatingWindow(mw) {
        return WindowState.get(mw, WindowState.TRANSIENT) || mw.minimized ||
            mw.is_above() || this.windowingManager.isTrulySticky(mw) ||
            mw.is_fullscreen() ||
            mw.get_window_type() === Meta.WindowType.MODAL_DIALOG ||
            mw.is_attached_dialog() ||
            mw.get_transient_for() !== null;
    }

    _setupKeybindings() {
        const settings = this.getSettings('org.gnome.shell.extensions.mosaic-wm');

        Main.wm.addKeybinding('tile-left', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._onArrowShortcut('left'));

        Main.wm.addKeybinding('tile-right', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._onArrowShortcut('right'));

        Main.wm.addKeybinding('maximize-window', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._onArrowShortcut('up'));

        Main.wm.addKeybinding('restore-window', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._onArrowShortcut('down'));

        Main.wm.addKeybinding('grow-window', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this.windowHandler.growFocused());

        Logger.log('Registering swap-left keybinding');
        Main.wm.addKeybinding('swap-left', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._swapActiveWindow('left'));

        Logger.log('Registering swap-right keybinding');
        Main.wm.addKeybinding('swap-right', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._swapActiveWindow('right'));

        Logger.log('Registering swap-up keybinding');
        Main.wm.addKeybinding('swap-up', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._swapActiveWindow('up'));

        Logger.log('Registering swap-down keybinding');
        Main.wm.addKeybinding('swap-down', settings, Meta.KeyBindingFlags.NONE, Shell.ActionMode.NORMAL,
            () => this._swapActiveWindow('down'));

        Logger.log('All swap keybindings registered successfully');
        Logger.log('Keyboard shortcuts registered');
    }

    // A transient can take a side: it leaves the strip and the tile places it. Only once there's a
    // tile to take, or it would leave the strip with nothing placing it.
    _tileTransient(window, workspace, direction) {
        if (!this.transientManager?.isTransient(window) || !workspace || !this.isMosaicEnabledForWorkspace(workspace))
            return false;
        const intent = this.edgeTilingManager.resolveArrowIntent(window, direction);
        if (intent.kind !== 'tile') return false;
        this.transientManager.remove(window, { reason: 'edge' });
        Logger.log(`Arrow ${direction} on transient ${window.get_id()}: tiles to zone ${intent.zone}`);
        this._applyArrowIntent(window, workspace, intent);
        return true;
    }

    _onArrowShortcut(direction) {
        const window = global.display.focus_window;
        if (!window) return;

        const workspace = window.get_workspace();
        if (this._tileTransient(window, workspace, direction)) return;

        // Super+Up/Down are GNOME's for every window we don't manage, so swallowing the key
        // here would strip maximize from dialogs and from mosaic-disabled workspaces.
        if (!workspace || this.windowingManager.isExcluded(window) ||
            !this.isMosaicEnabledForWorkspace(workspace)) {
            this._applyStockVertical(window, direction);
            return;
        }

        const intent = this.edgeTilingManager.resolveArrowIntent(window, direction);
        Logger.log(`Arrow ${direction} on window ${window.get_id()}: intent=${intent.kind}${intent.zone ? ` zone=${intent.zone}` : ''}`);
        this._applyArrowIntent(window, workspace, intent);
    }

    _applyArrowIntent(window, workspace, intent) {
        switch (intent.kind) {
            case 'tile': {
                const workArea = workspace.get_work_area_for_monitor(window.get_monitor());
                if (!this.edgeTilingManager.applyTile(window, intent.zone, workArea))
                    this._signalRefusal(window);
                break;
            }
            case 'restore':
                this._restoreWindow(window);
                break;
            case 'unmaximize':
                window.unmaximize();
                break;
            case 'swap':
                this.swappingManager.swapWindow(window, intent.direction);
                break;
            case 'maximize':
                if (window.can_maximize()) window.maximize();
                else this._signalRefusal(window);
                break;
        }
    }

    // A window that refuses the zone, or refuses to maximize, would otherwise eat the keystroke
    // in silence and read as a dead shortcut.
    _signalRefusal(window) {
        Logger.log(`Arrow refused by window ${window.get_id()}`);
        this.animationsManager?.shakeRefusal(window.get_compositor_private());
    }

    // Mirrors the stock handlers we replaced, which never force a window that says it can't.
    // The side arrows come through here too, so both branches have to name their direction.
    _applyStockVertical(window, direction) {
        if (direction === 'up' && window.can_maximize()) window.maximize();
        else if (direction === 'down' && window.is_maximized()) window.unmaximize();
    }

    _restoreWindow(window) {
        if (this.edgeTilingManager.isEdgeTiled(window)) {
            this.edgeTilingManager.removeTile(window, () => {
                if (!isWindowAlive(window)) return;
                this.tilingManager.tileWorkspaceWindows(
                    window.get_workspace(), null, window.get_monitor());
            });
        }
    }

    _swapActiveWindow(direction) {
        Logger.log(`*** SWAP SHORTCUT TRIGGERED *** Direction: ${direction}`);
        const focusedWindow = global.display.get_focus_window();

        if (!focusedWindow) {
            Logger.log('SWAP FAILED: No focused window');
            return;
        }

        if (this.windowingManager.isExcluded(focusedWindow)) {
            Logger.log(`SWAP FAILED: Window ${focusedWindow.get_id()} is excluded`);
            return;
        }

        Logger.log(`SWAP: Calling swapping.swapWindow for window ${focusedWindow.get_id()} direction: ${direction}`);
        this.swappingManager.swapWindow(focusedWindow, direction);
        Logger.log('SWAP: swapWindow call completed');
    }

    // Teardown order is load-bearing (transients are released before the handlers they call
    // into go away, handlers destroy before refs null).
    disable() {
        // unlock-dialog keeps the extension alive on the lock screen; this still runs on full disable.
        Logger.log('Disabling extension');

        if (this._timeoutRegistry) {
            this._timeoutRegistry.clearAll();
        }

        Logger.info('Disabling Mosaic layout manager.');

        this._teardownOverrides();
        this._removeKeybindings();
        this._teardownEarlyManagers();
        this.transientManager?.destroy();
        this.transientManager = null;
        this._disconnectSignals();
        this._destroyManagersAndClearRefs();
    }

    _teardownOverrides() {
        if (this._settingsOverrider) {
            this._settingsOverrider.destroy();
            this._settingsOverrider = null;
        }

        if (this._injectionManager) {
            this._injectionManager.clear();
            this._injectionManager = null;
        }

        if (this._origBoundingBoxDesc) {
            Object.defineProperty(WindowPreviewModule.WindowPreview.prototype, 'boundingBox',
                this._origBoundingBoxDesc);
            this._origBoundingBoxDesc = null;
        }
    }

    _removeKeybindings() {
        Main.wm.removeKeybinding('tile-left');
        Main.wm.removeKeybinding('tile-right');
        Main.wm.removeKeybinding('maximize-window');
        Main.wm.removeKeybinding('restore-window');
        Main.wm.removeKeybinding('grow-window');
        Main.wm.removeKeybinding('swap-left');
        Main.wm.removeKeybinding('swap-right');
        Main.wm.removeKeybinding('swap-up');
        Main.wm.removeKeybinding('swap-down');
        Logger.log('Keyboard shortcuts removed');
    }

    _teardownEarlyManagers() {
        if (this.edgeTilingManager) this.edgeTilingManager.destroy();
        if (this.drawingManager) this.drawingManager.destroy();
        if (this.animationsManager) this.animationsManager.destroy();

        this._removeIndicator();

        if (this._sessionModeUpdatedId) {
            Main.sessionMode.disconnect(this._sessionModeUpdatedId);
            this._sessionModeUpdatedId = 0;
        }
    }

    _disconnectSignals() {
        if (this._tileTimeout && this._timeoutRegistry) {
            this._timeoutRegistry.remove(this._tileTimeout);
            this._tileTimeout = null;
        }
        for(const eventId of this._wmEventIds)
            global.window_manager.disconnect(eventId);
        for(const eventId of this._displayEventIds)
            global.display.disconnect(eventId);
        for(const eventId of this._workspaceManEventIds)
            global.workspace_manager.disconnect(eventId);
        for(const container of this._workspaceEventIds) {
            const workspace = container[0];
            const eventIds = container[1];
            eventIds.forEach((eventId) => workspace.disconnect(eventId));
        }

        if (this._onOverviewShowingId) {
            Main.overview.disconnect(this._onOverviewShowingId);
            this._onOverviewShowingId = 0;
        }
        if (this._onOverviewHidingId) {
            Main.overview.disconnect(this._onOverviewHidingId);
            this._onOverviewHidingId = 0;
        }
        if (this._onOverviewHiddenId) {
            Main.overview.disconnect(this._onOverviewHiddenId);
            this._onOverviewHiddenId = 0;
        }

        const allWindows = global.display.get_tab_list(Meta.TabList.NORMAL, null);
        allWindows.forEach(w => {
            if (this.windowHandler) this.windowHandler.disconnectWindowSignals(w);
        });

        this._wmEventIds = [];
        this._displayEventIds = [];
        this._workspaceManEventIds = [];
        this._workspaceEventIds = [];
    }

    _destroyManagersAndClearRefs() {
        // Clean up handler classes before nulling shared refs, since their destroy()
        // reaches the timeout registry through the extension reference.
        if (this.resizeHandler) this.resizeHandler.destroy();
        if (this.dragHandler) this.dragHandler.destroy();
        if (this.windowHandler?.destroy) this.windowHandler.destroy();
        this.windowHandler = null;
        this.dragHandler = null;
        this.resizeHandler = null;

        if (this.tilingManager) this.tilingManager.destroy();
        if (this.reorderingManager) this.reorderingManager.destroy();
        if (this.swappingManager) this.swappingManager.destroy();
        if (this.windowingManager) this.windowingManager.destroy();

        this.tilingManager = null;
        this.edgeTilingManager = null;
        this.reorderingManager = null;
        this.swappingManager = null;
        this.drawingManager = null;
        this.animationsManager = null;
        this.mosaicRenderer?.destroy();
        this.mosaicRenderer = null;
        MosaicConstraints.destroy();
        this.windowingManager = null;
        this._timeoutRegistry = null;
        this._pendingOverviewHiddenCallbacks = [];
        this._mutterSettings = null;
        this._settingsOverrider = null;
        this._injectionManager = null;
        this._workspaceManager = null;
    }
}
