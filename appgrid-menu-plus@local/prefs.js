import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';
import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {listHiddenApps, unhide} from './actions.js';

const GROUPS = [
    ['Launch', [
        ['recent-files', 'Recent Files'],
        ['launch-on-workspace', 'Launch on Workspace'],
        ['launch-with-options', 'Launch with Options'],
        ['run-in-terminal', 'Run in Terminal'],
        ['show-logs', 'Show Logs'],
    ]],
    ['Windows', [
        ['windows-submenu', 'Windows submenu'],
    ]],
    ['Customize', [
        ['rename-icon', 'Rename & Change Icon'],
        ['keyboard-shortcut', 'Keyboard Shortcut'],
        ['hide-from-grid', 'Hide from App Grid'],
        ['add-to-desktop', 'Add to Desktop'],
        ['launch-at-login', 'Launch at Login'],
        ['set-default-app', 'Set as Default App'],
        ['duplicate-launcher', 'Duplicate Launcher'],
    ]],
    ['Folders', [
        ['move-to-folder', 'Move to Folder'],
    ]],
    ['Edit Application', [
        ['edit-application', 'Edit Application submenu'],
        ['open-data-folder', 'Open Data Folder'],
        ['clear-cache', 'Clear Cache'],
    ]],
    ['App', [
        ['properties', 'Properties'],
        ['check-updates', 'Check for Updates'],
        ['uninstall', 'Uninstall'],
        ['restart-app', 'Restart'],
    ]],
    ['Danger', [
        ['force-quit', 'Force Quit'],
    ]],
];

export default class AppGridMenuPlusPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const page = new Adw.PreferencesPage();

        for (const [groupTitle, items] of GROUPS) {
            const group = new Adw.PreferencesGroup({title: groupTitle});
            for (const [key, title] of items) {
                const row = new Adw.SwitchRow({title, use_markup: false});
                settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
                group.add(row);
            }
            page.add(group);
        }

        const hiddenGroup = new Adw.PreferencesGroup({
            title: 'Hidden apps',
            description: 'Apps hidden with Hide from App Grid.',
        });

        let hidden = [];
        try {
            hidden = listHiddenApps();
        } catch (e) {
            window.add_toast(new Adw.Toast({title: `Failed to list hidden apps: ${e.message}`}));
        }

        const addPlaceholder = () => {
            hiddenGroup.add(new Adw.ActionRow({
                title: 'No hidden apps',
                sensitive: false,
            }));
        };

        let remaining = hidden.length;
        if (remaining === 0) {
            addPlaceholder();
        } else {
            for (const app of hidden) {
                const row = new Adw.ActionRow({
                    title: app.name,
                    subtitle: app.id,
                    use_markup: false,
                });
                const button = new Gtk.Button({
                    label: 'Unhide',
                    valign: Gtk.Align.CENTER,
                });
                button.connect('clicked', () => {
                    try {
                        unhide(app.path);
                        hiddenGroup.remove(row);
                        remaining -= 1;
                        if (remaining === 0)
                            addPlaceholder();
                    } catch (e) {
                        window.add_toast(new Adw.Toast({title: `Failed to unhide ${app.name}: ${e.message}`}));
                    }
                });
                row.add_suffix(button);
                hiddenGroup.add(row);
            }
        }

        page.add(hiddenGroup);
        window.add(page);
    }
}
