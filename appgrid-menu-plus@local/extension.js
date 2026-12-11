import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension, InjectionManager} from 'resource:///org/gnome/shell/extensions/extension.js';
import {AppMenu} from 'resource:///org/gnome/shell/ui/appMenu.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import * as Actions from './actions.js';
import * as Dialogs from './dialogs.js';

let _taskOpen = false;

export default class AppGridMenuPlusExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._sections = new Set();
        this._cleanups = new Set();
        this._injectionManager = new InjectionManager();

        const ext = this;
        this._injectionManager.overrideMethod(AppMenu.prototype, 'open', originalOpen => {
            return function (...args) {
                ext._populateMenu(this);
                return originalOpen.apply(this, args);
            };
        });
    }

    disable() {
        this._injectionManager?.clear();
        this._injectionManager = null;

        for (const fn of [...(this._cleanups || [])])
            fn();
        this._cleanups?.clear();
        this._cleanups = null;

        for (const section of [...this._sections])
            section.destroy();
        this._sections.clear();
        _taskOpen = false;

        this._settings = null;
    }

    _restartWait(app) {
        if (app.state === Shell.AppState.STOPPED)
            return Promise.resolve(true);

        return new Promise(resolve => {
            let sigId = 0;
            let timerId = 0;
            let settled = false;

            const finish = ok => {
                if (settled)
                    return;
                settled = true;
                if (sigId) {
                    app.disconnect(sigId);
                    sigId = 0;
                }
                if (timerId) {
                    GLib.Source.remove(timerId);
                    timerId = 0;
                }
                this._cleanups?.delete(cancel);
                resolve(ok);
            };
            const cancel = () => finish(false);
            this._cleanups?.add(cancel);

            sigId = app.connect('notify::state', () => {
                if (app.state === Shell.AppState.STOPPED)
                    finish(true);
            });
            timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 10_000, () => {
                timerId = 0;
                finish(false);
                return GLib.SOURCE_REMOVE;
            });

            app.request_quit();
            if (app.state === Shell.AppState.STOPPED)
                finish(true);
        });
    }

    _ensureSections(menu) {
        if (menu._agmpSections)
            return menu._agmpSections;

        const insertAfter = anchor => {
            const section = new PopupMenu.PopupMenuSection();
            const pos = menu._getMenuItems().indexOf(anchor);
            menu.addMenuItem(section, pos === -1 ? undefined : pos + 1);
            this._sections.add(section);
            section.connect('destroy', () => {
                this._sections.delete(section);
                delete menu._agmpSections;
            });
            return section;
        };

        menu._agmpSections = {
            a: insertAfter(menu._onGpuMenuItem),
            b: insertAfter(menu._toggleFavoriteItem),
            c: insertAfter(menu._detailsItem),
        };
        return menu._agmpSections;
    }

    _addAction(container, label, errTitle, fn) {
        return container.addAction(label, () => {
            this._runAction(errTitle, fn);
        });
    }

    async _runAction(errTitle, fn) {
        try {
            await fn();
        } catch (e) {
            Main.notifyError(errTitle, e.message);
        }
    }

    _populateMenu(menu) {
        const app = menu._app;
        if (!app) {
            if (menu._agmpSections) {
                menu._agmpSections.a.removeAll();
                menu._agmpSections.b.removeAll();
                menu._agmpSections.c.removeAll();
            }
            return;
        }

        const {a, b, c} = this._ensureSections(menu);
        a.removeAll();
        b.removeAll();
        c.removeAll();

        this._buildSectionA(a, app);
        this._buildSectionB(b, app);
        this._buildSectionC(c, app);
    }

    _buildSectionA(section, app) {
        const _ = this.gettext.bind(this);
        if (!app.app_info)
            return;

        if (this._settings.get_boolean('recent-files')) {
            let recent = [];
            try {
                recent = Actions.getRecentFiles(app);
            } catch {
                recent = [];
            }
            if (recent.length > 0) {
                const sub = new PopupMenu.PopupSubMenuMenuItem(_('Recent Files'));
                for (const file of recent) {
                    this._addAction(sub.menu, file.name, _('Failed to open recent file'), () => {
                        app.app_info.launch_uris([file.uri], global.create_app_launch_context(0, -1));
                        Main.overview.hide();
                    });
                }
                section.addMenuItem(sub);
            }
        }

        if (this._settings.get_boolean('launch-on-workspace')) {
            const wsManager = global.workspace_manager;
            const sub = new PopupMenu.PopupSubMenuMenuItem(_('Launch on Workspace'));
            for (let i = 0; i < wsManager.n_workspaces; i++) {
                const wsIndex = i;
                sub.menu.addAction(`Workspace ${wsIndex + 1}`, () => {
                    wsManager.get_workspace_by_index(wsIndex)?.activate(global.get_current_time());
                    app.open_new_window(-1);
                    Main.overview.hide();
                });
            }
            sub.menu.addAction(_('New Workspace'), () => {
                wsManager.append_new_workspace(true, global.get_current_time());
                app.open_new_window(-1);
                Main.overview.hide();
            });
            section.addMenuItem(sub);
        }

        if (this._settings.get_boolean('launch-with-options')) {
            this._addAction(section, _('Launch with Options…'), _('Failed to launch application'), async () => {
                const res = await Dialogs.promptDialog({
                    title: _('Launch with Options'),
                    description: app.get_name(),
                    fields: [
                        {label: _('Arguments'), hint: '--flag value'},
                        {label: _('Environment (KEY=VALUE space separated)'), hint: 'FOO=bar'},
                    ],
                    okLabel: _('Launch'),
                });
                if (!res)
                    return;
                const [args, env] = res;
                Actions.launchWithOptions(app, args, env);
                Main.overview.hide();
            });
        }

        if (this._settings.get_boolean('run-in-terminal')) {
            this._addAction(section, _('Run in Terminal'), _('Failed to run in terminal'), () => {
                Actions.runInTerminal(app);
                Main.overview.hide();
            });
        }

        if (this._settings.get_boolean('show-logs')) {
            this._addAction(section, _('Show Logs'), _('Failed to show logs'), () => {
                Actions.showLogs(app);
                Main.overview.hide();
            });
        }
    }

    _buildSectionB(section, app) {
        const _ = this.gettext.bind(this);
        const appId = app.get_id();

        if (this._settings.get_boolean('windows-submenu')) {
            const windows = app.get_windows();
            if (windows.length > 0) {
                const sub = new PopupMenu.PopupSubMenuMenuItem(_('Windows'));
                sub.menu.addAction(_('Minimize All'), () => {
                    for (const w of app.get_windows())
                        w.minimize();
                });
                sub.menu.addAction(_('Restore All'), () => {
                    for (const w of app.get_windows())
                        w.unminimize();
                });

                const above = windows[0].is_above();
                sub.menu.addAction(`${above ? '✓ ' : ''}${_('Always on Top')}`, () => {
                    for (const w of app.get_windows()) {
                        if (above)
                            w.unmake_above();
                        else
                            w.make_above();
                    }
                });

                const wsManager = global.workspace_manager;
                const currentWs = windows[0].get_workspace()?.index() ?? -1;
                for (let i = 0; i < wsManager.n_workspaces; i++) {
                    if (i === currentWs)
                        continue;
                    const wsIndex = i;
                    sub.menu.addAction(`Move to Workspace ${wsIndex + 1}`, () => {
                        for (const w of app.get_windows())
                            w.change_workspace_by_index(wsIndex, false);
                    });
                }

                const nMonitors = global.display.get_n_monitors();
                if (nMonitors > 1) {
                    sub.menu.addAction(_('Move to Next Monitor'), () => {
                        for (const w of app.get_windows())
                            w.move_to_monitor((w.get_monitor() + 1) % nMonitors);
                    });
                }

                sub.menu.addAction(_('Close All Windows'), () => {
                    const time = global.get_current_time();
                    for (const w of app.get_windows())
                        w.delete(time);
                });
                section.addMenuItem(sub);
            }
        }

        // Window-backed apps have no .desktop file, so the rest doesn't apply.
        if (!app.app_info)
            return;

        const customSub = new PopupMenu.PopupSubMenuMenuItem(_('Customize'));
        if (this._settings.get_boolean('rename-icon')) {
            this._addAction(customSub.menu, _('Rename & Change Icon…'), _('Failed to update app'), async () => {
                const currentIcon = app.app_info?.get_string?.('Icon') ?? '';
                const res = await Dialogs.promptDialog({
                    title: _('Rename & Change Icon'),
                    description: _('Leave both empty to reset to defaults.'),
                    fields: [
                        {label: _('Name'), text: app.get_name() ?? ''},
                        {label: _('Icon (name or path)'), text: currentIcon},
                    ],
                    okLabel: _('Save'),
                });
                if (!res)
                    return;
                const name = res[0].trim();
                const icon = res[1].trim();
                if (!name && !icon) {
                    Actions.resetOverride(app);
                } else {
                    const fields = {};
                    if (name)
                        fields.Name = name;
                    if (icon)
                        fields.Icon = icon;
                    Actions.setOverride(app, fields);
                }
            });
        }

        if (this._settings.get_boolean('keyboard-shortcut')) {
            let current = null;
            try {
                current = appId ? Actions.getShortcut(appId) : null;
            } catch {
                current = null;
            }
            const label = current
                ? `${_('Keyboard Shortcut…')} (${current})`
                : _('Keyboard Shortcut…');
            this._addAction(customSub.menu, label, _('Failed to set shortcut'), async () => {
                const accel = await Dialogs.shortcutDialog({
                    title: _('Keyboard Shortcut'),
                    description: `Press a key combination for ${app.get_name()}, or BackSpace to clear.`,
                    current,
                });
                if (accel === null)
                    return;
                Actions.setShortcut(app, accel || null);
                Main.notify(app.get_name(), accel ? `Shortcut set: ${accel}` : _('Shortcut cleared'));
            });
        }

        if (this._settings.get_boolean('hide-from-grid')) {
            this._addAction(customSub.menu, _('Hide from App Grid'), _('Failed to hide app'), () => {
                Actions.setOverride(app, {NoDisplay: true});
                Main.notify(app.get_name(), _('Hidden from App Grid'));
            });
        }

        if (this._settings.get_boolean('add-to-desktop')) {
            this._addAction(customSub.menu, _('Add to Desktop'), _('Failed to add to Desktop'), () => {
                Actions.addToDesktop(app);
                Main.notify(app.get_name(), _('Added to Desktop'));
            });
        }

        if (this._settings.get_boolean('launch-at-login')) {
            let active = false;
            try {
                active = Actions.isAutostart(app);
            } catch {
                active = false;
            }
            const autostartItem = new PopupMenu.PopupSwitchMenuItem(_('Launch at Login'), active);
            let reverting = false;
            autostartItem.connect('toggled', (_item, state) => {
                if (reverting)
                    return;
                try {
                    Actions.setAutostart(app, state);
                } catch (e) {
                    reverting = true;
                    autostartItem.setToggleState(!state);
                    reverting = false;
                    Main.notifyError(_('Failed to update autostart'), e.message);
                }
            });
            customSub.menu.addMenuItem(autostartItem);
        }

        if (this._settings.get_boolean('set-default-app')) {
            const supported = Actions.getSupportedTypes(app);
            if (supported.length > 0) {
                this._addAction(customSub.menu, _('Set as Default App'), _('Failed to set default app'), async () => {
                    const names = Actions.describeMimeTypes(supported, 5);
                    const extra = supported.length > names.length
                        ? ` (+${supported.length - names.length} more)`
                        : '';
                    const ok = await Dialogs.confirmDialog({
                        title: _('Set as Default App'),
                        description: `Make ${app.get_name()} the default app for ${supported.length} file ${supported.length === 1 ? 'type' : 'types'}?\n\n${names.join(', ')}${extra}`,
                        okLabel: _('Set as Default'),
                        destructive: false,
                    });
                    if (!ok)
                        return;
                    const count = Actions.setDefaultApp(app);
                    Main.notify(app.get_name(), `${app.get_name()} now opens ${count} file ${count === 1 ? 'type' : 'types'}`);
                });
            }
        }

        if (this._settings.get_boolean('duplicate-launcher')) {
            this._addAction(customSub.menu, _('Duplicate Launcher…'), _('Failed to duplicate launcher'), async () => {
                const res = await Dialogs.promptDialog({
                    title: _('Duplicate Launcher'),
                    description: app.get_name(),
                    fields: [
                        {label: _('Name'), text: `${app.get_name()} (2)`},
                        {label: _('Extra arguments'), hint: '--flag value'},
                    ],
                    okLabel: _('Create'),
                });
                if (!res)
                    return;
                const [name, extraArgs] = res;
                const created = Actions.duplicateLauncher(app, name, extraArgs);
                Main.notify(created.name, _('Launcher created'));
            });
        }

        if (customSub.menu.numMenuItems > 0)
            section.addMenuItem(customSub);
        else
            customSub.destroy();

        if (this._settings.get_boolean('move-to-folder') && appId) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(_('Move to Folder'));
            let folders = [];
            let currentFolder = null;
            try {
                folders = Actions.listFolders();
                currentFolder = Actions.folderOf(appId);
            } catch {
                folders = [];
            }
            for (const folder of folders) {
                const item = this._addAction(sub.menu, folder.name || folder.id, _('Failed to move to folder'), () => {
                    Actions.moveToFolder(appId, folder.id);
                });
                item.setOrnament(folder.id === currentFolder
                    ? PopupMenu.Ornament.CHECK
                    : PopupMenu.Ornament.NONE);
            }
            this._addAction(sub.menu, _('New Folder…'), _('Failed to create folder'), async () => {
                const res = await Dialogs.promptDialog({
                    title: _('New Folder'),
                    description: `Create a folder for ${app.get_name()}.`,
                    fields: [{label: _('Name')}],
                    okLabel: _('Create'),
                });
                const name = res?.[0]?.trim();
                if (name)
                    Actions.createFolder(name, appId);
            });
            if (currentFolder) {
                this._addAction(sub.menu, _('Remove from Folder'), _('Failed to remove from folder'), () => {
                    Actions.removeFromFolder(appId);
                });
            }
            section.addMenuItem(sub);
        }

        if (this._settings.get_boolean('edit-application')) {
            const sub = new PopupMenu.PopupSubMenuMenuItem(_('Edit Application'));
            const desktopPath = app.app_info?.get_filename?.() ?? null;

            const openDesktopItem = this._addAction(sub.menu, _('Open .desktop File'), _('Failed to open .desktop file'), () => {
                Actions.openInEditor(desktopPath);
                Main.overview.hide();
            });
            openDesktopItem.setSensitive(Boolean(desktopPath));

            const showFilesItem = this._addAction(sub.menu, _('Show in Files'), _('Failed to show in Files'), () => {
                Actions.showInFiles(desktopPath);
                Main.overview.hide();
            });
            showFilesItem.setSensitive(Boolean(desktopPath));

            const copyIdItem = this._addAction(sub.menu, _('Copy App ID'), _('Failed to copy App ID'), () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, appId);
                Main.notify(app.get_name(), `Copied ${appId}`);
            });
            copyIdItem.setSensitive(Boolean(appId));

            this._addAction(sub.menu, _('Copy Launch Command'), _('Failed to copy launch command'), () => {
                const cmd = Actions.getCleanCommand(app);
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, cmd);
                Main.notify(app.get_name(), `Copied ${cmd}`);
            });

            if (this._settings.get_boolean('open-data-folder')) {
                let dataDirs = [];
                try {
                    dataDirs = Actions.getDataDirs(app);
                } catch {
                    dataDirs = [];
                }
                if (dataDirs.length > 0) {
                    this._addAction(sub.menu, _('Open Data Folder'), _('Failed to open data folder'), () => {
                        for (const dir of dataDirs)
                            Actions.openFolder(dir);
                        Main.overview.hide();
                    });
                }
            }

            if (this._settings.get_boolean('clear-cache')) {
                let cacheDir = null;
                try {
                    cacheDir = Actions.getCacheDir(app);
                } catch {
                    cacheDir = null;
                }
                if (cacheDir) {
                    this._addAction(sub.menu, _('Clear Cache…'), _('Failed to clear cache'), async () => {
                        const ok = await Dialogs.confirmDialog({
                            title: _('Clear Cache'),
                            description: `Move ${cacheDir} to Trash?`,
                            okLabel: _('Move to Trash'),
                            destructive: true,
                        });
                        if (ok)
                            Actions.trashPath(cacheDir);
                    });
                }
            }

            section.addMenuItem(sub);
        }
    }

    _buildSectionC(section, app) {
        const _ = this.gettext.bind(this);

        if (app.app_info && this._settings.get_boolean('properties')) {
            this._addAction(section, _('Properties…'), _('Failed to load properties'), async () => {
                const rows = await Actions.getProperties(app);
                Dialogs.infoDialog({
                    title: `${app.get_name()} — ${_('Properties')}`,
                    rows,
                });
            });
        }

        if (app.app_info && this._settings.get_boolean('check-updates')) {
            const updateTarget = Actions.getUpdateTarget(app);
            if (updateTarget) {
                const appName = app.get_name() || app.get_id();
                this._addAction(section, _('Check for Updates…'), _('Update check failed'), async () => {
                    if (_taskOpen)
                        return;
                    _taskOpen = true;
                    try {
                        let plan = null;
                        await Dialogs.taskDialog({
                            title: _('Check for Updates'),
                            checkingText: _('Checking for updates…'),
                            busyText: _('Updating…'),
                            okLabel: _('Update'),
                            loadErrorText: _('Failed to check for updates.'),
                            okResultText: _('Updated.'),
                            failedResultText: _('Update failed.'),
                            destructive: false,
                            load: async () => {
                                const res = await Actions.checkForUpdates(updateTarget);
                                if (res.error)
                                    return {error: res.error};
                                if (res.upToDate) {
                                    const msg = res.currentVersion
                                        ? `${appName} is up to date (version ${res.currentVersion}).`
                                        : `${appName} is up to date.`;
                                    const notes = res.notes?.length ? `\n\n${res.notes.join('\n')}` : '';
                                    return {done: true, message: `${msg}${notes}`};
                                }
                                plan = res;
                                const header = res.kind === 'package'
                                    ? `${res.packageName} ${res.currentVersion} → ${res.newVersion}`
                                    : res.currentVersion
                                        ? `Update available for ${appName} (${res.ref}, installed ${res.currentVersion})`
                                        : `Update available for ${appName} (${res.ref})`;
                                const notes = [...(res.notes || [])];
                                if (app.state === Shell.AppState.RUNNING)
                                    notes.push(`${appName} is running. Restart it after updating to use the new version.`);
                                return {
                                    description: notes.length > 0 ? `${header}\n\n${notes.join('\n')}` : header,
                                    okLabel: _('Update'),
                                    destructive: false,
                                };
                            },
                            run: onProgress => Actions.updateApp(updateTarget, plan, onProgress),
                        });
                    } finally {
                        _taskOpen = false;
                    }
                });
            }
        }

        if (app.app_info && this._settings.get_boolean('uninstall')) {
            const target = Actions.getUninstallTarget(app);
            const appName = app.get_name() || app.get_id();
            const uninstallItem = this._addAction(section, _(target.label), _('Uninstall failed'), async () => {
                if (_taskOpen)
                    return;
                _taskOpen = true;
                try {
                    let plan = null;
                    await Dialogs.taskDialog({
                        title: _('Uninstall Application'),
                        checkingText: _('Checking what will be removed…'),
                        busyText: _('Removing…'),
                        okLabel: _('Uninstall'),
                        loadErrorText: _('Failed to check what will be removed.'),
                        okResultText: _('Uninstalled.'),
                        failedResultText: _('Uninstall failed.'),
                        destructive: true,
                        load: async () => {
                            const res = await Actions.planRemoval(target);
                            if (res.error)
                                return {error: res.error};
                            if (res.blocked?.length > 0) {
                                return {
                                    error: `${_("Won't remove protected packages:")} ${res.blocked.join(', ')}`,
                                };
                            }
                            plan = res;

                            const question = res.kind === 'launcher'
                                ? `Remove ${appName}'s launcher?`
                                : res.kind === 'steam'
                                    ? `Uninstall ${appName} in Steam?`
                                    : `Uninstall ${appName}?`;
                            const notes = [...(res.notes || [])];
                            if (app.state === Shell.AppState.RUNNING)
                                notes.push(`${appName} is running. It keeps running until you close it.`);

                            return {
                                description: notes.length > 0
                                    ? `${question}\n\n${notes.join('\n')}`
                                    : question,
                                warning: res.warnings?.length ? res.warnings.join('\n') : undefined,
                                okLabel: res.kind === 'launcher' ? _('Remove') : _('Uninstall'),
                            };
                        },
                        run: async onProgress => {
                            const res = await Actions.removeApp(target, plan, onProgress);
                            if (res.ok && plan?.kind !== 'uninstaller')
                                Actions.cleanupAfterUninstall(app);
                            return res;
                        },
                    });
                } finally {
                    _taskOpen = false;
                }
            });
            uninstallItem.setSensitive(
                target.kind !== 'protected' && target.kind !== 'unknown'
            );
        }

        if (this._settings.get_boolean('restart-app') && app.state === Shell.AppState.RUNNING) {
            this._addAction(section, _('Restart'), _('Restart failed'), async () => {
                const appName = app.get_name() || app.get_id();
                const closed = await this._restartWait(app);
                if (!this._settings)
                    return;
                if (closed) {
                    app.activate();
                    Main.overview.hide();
                } else {
                    Main.notify(appName, `${appName} didn't close. Save your work and try again, or use Force Quit.`);
                }
            });
        }

        if (this._settings.get_boolean('force-quit') && app.state === Shell.AppState.RUNNING) {
            const forceQuitItem = this._addAction(section, _('Force Quit'), _('Force Quit failed'), async () => {
                const ok = await Dialogs.confirmDialog({
                    title: _('Force Quit'),
                    description: `Force quit ${app.get_name()}? Unsaved data may be lost.`,
                    okLabel: _('Force Quit'),
                    destructive: true,
                });
                if (ok) {
                    const pids = app.get_pids();
                    if (pids.length > 0)
                        Actions.forceQuit(pids);
                }
            });
            forceQuitItem.add_style_class_name('destructive-action');
            forceQuitItem.label.set_style('color: #ff7b63;');
        }
    }
}
