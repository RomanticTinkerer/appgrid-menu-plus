import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(
    Gio.Subprocess.prototype,
    'communicate_utf8_async',
    'communicate_utf8_finish'
);
Gio._promisify(
    Gio.DBusConnection.prototype,
    'call',
    'call_finish'
);

const GROUP = 'Desktop Entry';
const MARKER_KEY = 'X-AppGridMenuPlus';
const CUSTOMIZED_KEY = 'X-AppGridMenuPlus-Customized';
const DUPLICATE_KEY = 'X-AppGridMenuPlus-Duplicate';
const APP_FOLDERS_SCHEMA = 'org.gnome.desktop.app-folders';
const APP_FOLDER_SCHEMA = 'org.gnome.desktop.app-folders.folder';
const MEDIA_KEYS_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys';
const CUSTOM_KB_SCHEMA = 'org.gnome.settings-daemon.plugins.media-keys.custom-keybinding';
const FIELD_CODE_RE = /(?:^|\s)(?:"%[fFuUdDnNickvm]"|'%[fFuUdDnNickvm]'|%[fFuUdDnNickvm])(?=\s|$)/g;
const FLATPAK_MARKER_RE = /(?:^|\s)@@u?(?=\s|$)/g;
const GENERIC_EXECS = new Set(['flatpak', 'env', 'sh', 'bash', 'gio', 'python', 'python3']);
const INTERPRETER_EXECS = new Set([
    ...GENERIC_EXECS,
    'dash', 'zsh', 'fish', 'node', 'nodejs', 'ruby', 'perl', 'java', 'javaw',
    'wine', 'wine64', 'xdg-open', 'gapplication', 'dbus-launch', 'pkexec', 'sudo',
]);
const BROWSER_EXECS = new Set([
    'firefox', 'firefox-esr', 'chromium', 'chromium-browser', 'google-chrome',
    'brave', 'brave-browser', 'vivaldi', 'microsoft-edge', 'epiphany', 'zen', 'zen-browser',
]);

const PROTECTED_APP_IDS = new Set([
    'org.gnome.Nautilus',
    'org.gnome.Settings',
    'org.gnome.Shell',
    'org.gnome.Terminal',
    'org.gnome.Ptyxis',
    'org.gnome.Console',
    'org.freedesktop.Tracker3.Miner.Files',
    'org.gnome.Software',
    'gnome-session',
    'polkit-gnome-authentication-agent-1',
]);

const HARD_BLOCK_PACKAGES = new Set([
    'gnome-shell',
    'gnome-session',
    'gnome-session-bin',
    'mutter',
    'gdm3',
    'gnome-settings-daemon',
    'nautilus',
    'systemd',
    'apt',
    'dpkg',
    'sudo',
    'polkitd',
    'pkexec',
    'network-manager',
    'xdg-desktop-portal',
    'xdg-desktop-portal-gnome',
]);

function appId(app) {
    const id = app?.get_id?.() || app?.app_info?.get_id?.();
    if (!id)
        throw new Error('App has no desktop ID');
    return id;
}

function appDesktopPath(app) {
    return app?.app_info?.get_filename?.() || null;
}

function userCacheDir() {
    return GLib.getenv('XDG_CACHE_HOME') ||
        GLib.build_filenamev([GLib.getenv('HOME') || GLib.get_home_dir(), '.cache']);
}

function localAppsDir() {
    return GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
}

function autostartDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'autostart']);
}

function ensureDir(dir) {
    if (GLib.mkdir_with_parents(dir, 0o755) !== 0)
        throw new Error(`Failed to create directory: ${dir}`);
}

function loadKeyFile(path) {
    const kf = new GLib.KeyFile();
    kf.load_from_file(
        path,
        GLib.KeyFileFlags.KEEP_COMMENTS | GLib.KeyFileFlags.KEEP_TRANSLATIONS
    );
    return kf;
}

function kfHasKey(kf, key) {
    try {
        kf.get_value(GROUP, key);
        return true;
    } catch {
        return false;
    }
}

function kfBool(kf, key) {
    try {
        return kf.get_boolean(GROUP, key);
    } catch {
        return false;
    }
}

function kfString(kf, key) {
    try {
        return kf.get_string(GROUP, key);
    } catch {
        return null;
    }
}

function stripLocalizedKeys(kf, prefix) {
    try {
        for (const key of kf.get_keys(GROUP)[0]) {
            if (key.startsWith(`${prefix}[`))
                kf.remove_key(GROUP, key);
        }
    } catch {
        // Group has no localized keys to clear.
    }
}

function hasOurMarker(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
        return false;
    try {
        return kfBool(loadKeyFile(path), MARKER_KEY);
    } catch {
        return false;
    }
}

function isDuplicateLauncher(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.IS_REGULAR))
        return false;
    try {
        return kfBool(loadKeyFile(path), DUPLICATE_KEY);
    } catch {
        return false;
    }
}

function isOverrideMarker(path) {
    return hasOurMarker(path) && !isDuplicateLauncher(path);
}

function findOriginalDesktop(id, excludePath = null) {
    const envDirs = (GLib.getenv('XDG_DATA_DIRS') || '').split(':').filter(Boolean);
    const dirs = [
        GLib.build_filenamev([GLib.get_user_data_dir(), 'flatpak', 'exports', 'share']),
        GLib.build_filenamev([GLib.get_home_dir(), '.local', 'share', 'flatpak', 'exports', 'share']),
        '/var/lib/flatpak/exports/share',
        ...new Set([...envDirs, ...GLib.get_system_data_dirs()]),
    ];
    for (const dir of dirs) {
        const candidate = GLib.build_filenamev([dir, 'applications', id]);
        if (candidate !== excludePath && GLib.file_test(candidate, GLib.FileTest.IS_REGULAR))
            return candidate;
    }
    return null;
}

function candidateNames(app) {
    const idNoExt = appId(app).replace(/\.desktop$/, '');
    const execPath = (app?.app_info?.get_executable?.() || '').trim();
    const execBase = execPath ? GLib.path_get_basename(execPath) : '';
    const lowerName = (app?.get_name?.() || '').trim().toLowerCase();

    const names = new Set();
    if (idNoExt)
        names.add(idNoExt);
    if (execBase && !GENERIC_EXECS.has(execBase))
        names.add(execBase);
    if (lowerName)
        names.add(lowerName);
    return [...names].filter(n => n && n !== '.' && n !== '..');
}

function flatpakId(app) {
    const key = app?.app_info?.get_string?.('X-Flatpak');
    return (key || appId(app).replace(/\.desktop$/, '')).trim();
}

async function defaultRunAsync(argv, { detached = false } = {}) {
    try {
        const flags = detached
            ? Gio.SubprocessFlags.NONE
            : Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
        const proc = Gio.Subprocess.new(argv, flags);
        if (detached)
            return { ok: true, status: 0, stdout: '', stderr: '' };
        const [stdout, stderr] = await proc.communicate_utf8_async(null, null);
        const status = proc.get_if_exited() ? proc.get_exit_status() : -1;
        return { ok: proc.get_successful(), status, stdout: stdout ?? '', stderr: stderr ?? '' };
    } catch (e) {
        return { ok: false, status: -1, stdout: '', stderr: e.message || '' };
    }
}

const PK_BUS = 'org.freedesktop.PackageKit';
const PK_PATH = '/org/freedesktop/PackageKit';
const PK_IFACE = 'org.freedesktop.PackageKit';
const PK_TX_IFACE = 'org.freedesktop.PackageKit.Transaction';
const PK_FILTER_INSTALLED = 1 << 2;
const PK_TX_FLAG_ONLY_TRUSTED = 1 << 1;
const PK_TX_FLAG_SIMULATE = 1 << 2;
const PK_INFO_REMOVING = 13;
const PK_INFO_OBSOLETING = 15;
const PK_EXIT_SUCCESS = 1;
const PK_EXIT_CANCELLED = 3;
const PK_EXIT_CANCELLED_PRIORITY = 9;
const PK_ERROR_TRANSACTION_CANCELLED = 17;
// Verified from PackageKitGlib.ErrorEnum.NOT_AUTHORIZED via gjs GIR introspection
const PK_ERROR_NOT_AUTHORIZED = 48;
const PK_PLAN_TIMEOUT_MS = 120_000;

const PK_STATUS_TEXT = {
    1: 'Waiting…',
    6: 'Removing packages…',
    7: 'Refreshing package list…',
    8: 'Downloading packages…',
    9: 'Installing packages…',
    10: 'Updating packages…',
    11: 'Cleaning up…',
    13: 'Resolving dependencies…',
    14: 'Checking signatures…',
    18: 'Finished',
    19: 'Cancelling…',
    27: 'Loading cache…',
    30: 'Waiting for lock…',
    31: 'Waiting for authorization…',
};

async function defaultPkTx(method, params, { onProgress, timeoutMs = 0 } = {}) {
    const bus = Gio.DBus.system;
    const [txPath] = (await bus.call(
        PK_BUS,
        PK_PATH,
        PK_IFACE,
        'CreateTransaction',
        null,
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        null
    )).deep_unpack();

    return new Promise((resolve, reject) => {
        const packages = [];
        const errors = [];
        const subs = [];
        let timerId = 0;
        let settled = false;
        let fraction = null;
        let statusText = 'Working…';

        const cleanup = () => {
            if (timerId) {
                GLib.Source.remove(timerId);
                timerId = 0;
            }
            while (subs.length > 0)
                bus.signal_unsubscribe(subs.pop());
        };

        const finish = (fn, val) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            fn(val);
        };

        if (onProgress) {
            subs.push(bus.signal_subscribe(
                PK_BUS,
                'org.freedesktop.DBus.Properties',
                'PropertiesChanged',
                txPath,
                null,
                Gio.DBusSignalFlags.NONE,
                (_c, _s, _p, _i, _sig, v) => {
                    const [, changed] = v.deep_unpack();
                    const unpackNum = val => (typeof val === 'number' ? val : val.unpack());
                    let updated = false;
                    if ('Percentage' in changed) {
                        const pct = unpackNum(changed.Percentage);
                        fraction = pct >= 0 && pct <= 100 ? pct / 100 : null;
                        updated = true;
                    }
                    if ('Status' in changed) {
                        statusText = PK_STATUS_TEXT[unpackNum(changed.Status)] || 'Working…';
                        updated = true;
                    }
                    if (updated)
                        onProgress(fraction, statusText);
                }
            ));
        }

        subs.push(bus.signal_subscribe(
            PK_BUS,
            PK_TX_IFACE,
            null,
            txPath,
            null,
            Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, sig, v) => {
                const args = v.deep_unpack();
                if (sig === 'Package') {
                    packages.push({ info: args[0], packageId: args[1], summary: args[2] });
                } else if (sig === 'ErrorCode') {
                    errors.push({ code: args[0], details: args[1] });
                } else if (sig === 'Finished') {
                    finish(resolve, { exit: args[0], packages, errors });
                }
            }
        ));

        if (timeoutMs > 0) {
            timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
                timerId = 0;
                finish(reject, new Error('PackageKit request timed out'));
                return GLib.SOURCE_REMOVE;
            });
        }

        bus.call(
            PK_BUS,
            txPath,
            PK_TX_IFACE,
            method,
            params,
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null
        ).catch(e => finish(reject, e));
    });
}

let runAsync = defaultRunAsync;
let runPkTx = defaultPkTx;

export function _setTestRunners(runFn, pkTxFn) {
    runAsync = runFn || defaultRunAsync;
    runPkTx = pkTxFn || defaultPkTx;
}

function findTerminal() {
    for (const term of ['xdg-terminal-exec', 'kgx', 'ptyxis']) {
        const bin = GLib.find_program_in_path(term);
        if (bin)
            return bin;
    }
    throw new Error('No supported terminal found (tried xdg-terminal-exec, kgx, ptyxis)');
}

function spawnArgvInTerminal(argv) {
    const term = findTerminal();
    Gio.Subprocess.new(
        [term, '--', 'sh', '-c', '"$@"; printf "\\nPress Enter to close "; read -r _', '_', ...argv],
        Gio.SubprocessFlags.NONE
    );
}

function folderSettings(id) {
    return new Gio.Settings({
        schema_id: APP_FOLDER_SCHEMA,
        path: `/org/gnome/desktop/app-folders/folders/${id}/`,
    });
}

function shortcutPath(id) {
    const safe = id.replace(/\.desktop$/, '').replace(/[^a-zA-Z0-9_-]/g, '-');
    return `/org/gnome/settings-daemon/plugins/media-keys/custom-keybindings/appgrid-menu-plus-${safe}/`;
}

export function getSource(app) {
    const path = appDesktopPath(app) || '';
    if (path.includes('/flatpak/'))
        return 'flatpak';
    if (path.includes('/snapd/') || path.includes('/snap/'))
        return 'snap';
    if (path.startsWith(`${localAppsDir()}/`))
        return 'local';
    return 'system';
}

function stripFieldCodes(raw) {
    if (!raw)
        return '';
    return raw
        .replace(FLATPAK_MARKER_RE, ' ')
        .replace(FIELD_CODE_RE, ' ')
        .replace(/%%/g, '%')
        .replace(/\s+/g, ' ')
        .trim();
}

export function getCleanCommand(app) {
    const raw = app?.app_info?.get_commandline?.() || app?.app_info?.get_executable?.() || '';
    return stripFieldCodes(raw);
}

export function setOverride(app, fields = {}) {
    const id = appId(app);
    const dir = localAppsDir();
    const targetPath = GLib.build_filenamev([dir, id]);
    const existed = GLib.file_test(targetPath, GLib.FileTest.EXISTS);

    let kf;
    if (existed) {
        kf = loadKeyFile(targetPath);
    } else {
        const srcPath = appDesktopPath(app);
        if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.EXISTS))
            throw new Error(`Cannot locate source .desktop file for ${id}`);
        ensureDir(dir);
        kf = loadKeyFile(srcPath);
        kf.set_boolean(GROUP, MARKER_KEY, true);
    }

    const ours = kfBool(kf, MARKER_KEY);

    if (typeof fields.Name === 'string' && fields.Name.length > 0) {
        stripLocalizedKeys(kf, 'Name');
        kf.set_string(GROUP, 'Name', fields.Name);
        if (ours)
            kf.set_boolean(GROUP, CUSTOMIZED_KEY, true);
    }
    if (typeof fields.Icon === 'string' && fields.Icon.length > 0) {
        stripLocalizedKeys(kf, 'Icon');
        kf.set_string(GROUP, 'Icon', fields.Icon);
        if (ours)
            kf.set_boolean(GROUP, CUSTOMIZED_KEY, true);
    }
    if (typeof fields.NoDisplay === 'boolean')
        kf.set_boolean(GROUP, 'NoDisplay', fields.NoDisplay);

    kf.save_to_file(targetPath);
    return targetPath;
}

export function resetOverride(app) {
    const targetPath = GLib.build_filenamev([localAppsDir(), appId(app)]);
    if (!GLib.file_test(targetPath, GLib.FileTest.EXISTS))
        return false;

    const kf = loadKeyFile(targetPath);
    if (kfBool(kf, MARKER_KEY) && !kfBool(kf, DUPLICATE_KEY)) {
        return Gio.File.new_for_path(targetPath).delete(null);
    }

    if (kfHasKey(kf, 'NoDisplay')) {
        kf.remove_key(GROUP, 'NoDisplay');
        kf.save_to_file(targetPath);
        return true;
    }
    return false;
}

export function listHiddenApps() {
    const dirPath = localAppsDir();
    if (!GLib.file_test(dirPath, GLib.FileTest.IS_DIR))
        return [];

    const dir = Gio.File.new_for_path(dirPath);
    const enumerator = dir.enumerate_children(
        'standard::name,standard::type',
        Gio.FileQueryInfoFlags.NONE,
        null
    );

    const hidden = [];
    for (let info; (info = enumerator.next_file(null)) !== null;) {
        const name = info.get_name();
        if (!name.endsWith('.desktop'))
            continue;
        const fullPath = GLib.build_filenamev([dirPath, name]);
        try {
            const kf = loadKeyFile(fullPath);
            if (!kfBool(kf, MARKER_KEY) || !kfBool(kf, 'NoDisplay'))
                continue;
            let appName = name;
            try {
                appName = kf.get_locale_string(GROUP, 'Name', null) || name;
            } catch {
                appName = kfString(kf, 'Name') || name;
            }
            hidden.push({ id: name, name: appName, path: fullPath });
        } catch {
            // Skip unreadable or malformed desktop files.
        }
    }
    enumerator.close(null);
    return hidden.sort((a, b) => a.name.localeCompare(b.name));
}

export function unhide(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`Desktop file not found: ${path}`);

    const kf = loadKeyFile(path);
    const ours = kfBool(kf, MARKER_KEY) && !kfBool(kf, DUPLICATE_KEY);
    let customized = kfBool(kf, CUSTOMIZED_KEY);

    if (ours && !customized) {
        const sysPath = findOriginalDesktop(GLib.path_get_basename(path));
        if (sysPath) {
            const sysKf = loadKeyFile(sysPath);
            if (kfString(kf, 'Name') !== kfString(sysKf, 'Name') ||
                kfString(kf, 'Icon') !== kfString(sysKf, 'Icon'))
                customized = true;
        }
    }

    if (ours && !customized) {
        Gio.File.new_for_path(path).delete(null);
        return;
    }

    kf.set_boolean(GROUP, 'NoDisplay', false);
    kf.save_to_file(path);
}

export function isAutostart(app) {
    const path = GLib.build_filenamev([autostartDir(), appId(app)]);
    if (!GLib.file_test(path, GLib.FileTest.EXISTS))
        return false;

    const kf = loadKeyFile(path);
    if (kfBool(kf, 'Hidden'))
        return false;
    if (kfHasKey(kf, 'X-GNOME-Autostart-enabled'))
        return kfBool(kf, 'X-GNOME-Autostart-enabled');
    return true;
}

export function setAutostart(app, enabled) {
    const id = appId(app);
    const dir = autostartDir();
    const targetPath = GLib.build_filenamev([dir, id]);
    const existed = GLib.file_test(targetPath, GLib.FileTest.EXISTS);

    if (enabled) {
        ensureDir(dir);
        let kf;
        if (existed) {
            kf = loadKeyFile(targetPath);
        } else {
            const srcPath = appDesktopPath(app);
            if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.EXISTS))
                throw new Error(`Cannot locate source .desktop file for ${id}`);
            kf = loadKeyFile(srcPath);
            kf.set_boolean(GROUP, MARKER_KEY, true);
        }
        kf.set_boolean(GROUP, 'X-GNOME-Autostart-enabled', true);
        if (kfHasKey(kf, 'Hidden'))
            kf.set_boolean(GROUP, 'Hidden', false);
        kf.save_to_file(targetPath);
        return;
    }

    if (!existed)
        return;

    const kf = loadKeyFile(targetPath);
    if (kfBool(kf, MARKER_KEY)) {
        Gio.File.new_for_path(targetPath).delete(null);
        return;
    }

    kf.set_boolean(GROUP, 'X-GNOME-Autostart-enabled', false);
    kf.save_to_file(targetPath);
}

export function addToDesktop(app) {
    const srcPath = appDesktopPath(app);
    if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.EXISTS))
        throw new Error(`App has no .desktop file: ${appId(app)}`);

    const desktopDir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DESKTOP) ||
        GLib.build_filenamev([GLib.get_home_dir(), 'Desktop']);
    ensureDir(desktopDir);

    const destPath = GLib.build_filenamev([desktopDir, appId(app)]);
    const srcFile = Gio.File.new_for_path(srcPath);
    const destFile = Gio.File.new_for_path(destPath);
    srcFile.copy(destFile, Gio.FileCopyFlags.OVERWRITE, null, null);
    destFile.set_attribute_uint32('unix::mode', 0o755, Gio.FileQueryInfoFlags.NONE, null);
    try {
        destFile.set_attribute_string('metadata::trusted', 'true', Gio.FileQueryInfoFlags.NONE, null);
    } catch {
        // gvfsd-metadata may be unavailable in headless sessions.
    }
    return destPath;
}

export function listFolders() {
    const root = new Gio.Settings({ schema_id: APP_FOLDERS_SCHEMA });
    return root.get_strv('folder-children').map(id => {
        const fs = folderSettings(id);
        return {
            id,
            name: fs.get_string('name') || id,
            apps: fs.get_strv('apps'),
        };
    });
}

export function folderOf(appIdStr) {
    const match = listFolders().find(f => f.apps.includes(appIdStr));
    return match ? match.id : null;
}

export function removeFromFolder(appIdStr) {
    const root = new Gio.Settings({ schema_id: APP_FOLDERS_SCHEMA });
    let appCats = null;

    for (const id of root.get_strv('folder-children')) {
        const fs = folderSettings(id);
        const apps = fs.get_strv('apps');
        if (apps.includes(appIdStr))
            fs.set_strv('apps', apps.filter(a => a !== appIdStr));

        const categories = fs.get_strv('categories');
        if (categories.length > 0) {
            if (appCats === null) {
                try {
                    const info = Gio.DesktopAppInfo.new(appIdStr);
                    appCats = info?.get_categories?.()?.split(';').filter(Boolean) ?? [];
                } catch {
                    appCats = [];
                }
            }
            if (categories.some(c => appCats.includes(c))) {
                const excluded = fs.get_strv('excluded-apps');
                if (!excluded.includes(appIdStr))
                    fs.set_strv('excluded-apps', [...excluded, appIdStr]);
            }
        }
    }
}

export function moveToFolder(appIdStr, folderId) {
    const root = new Gio.Settings({ schema_id: APP_FOLDERS_SCHEMA });
    if (!root.get_strv('folder-children').includes(folderId))
        throw new Error(`Unknown app folder: ${folderId}`);

    removeFromFolder(appIdStr);
    const fs = folderSettings(folderId);
    const apps = fs.get_strv('apps');
    if (!apps.includes(appIdStr))
        fs.set_strv('apps', [...apps, appIdStr]);

    const excluded = fs.get_strv('excluded-apps');
    if (excluded.includes(appIdStr))
        fs.set_strv('excluded-apps', excluded.filter(a => a !== appIdStr));
}

export function createFolder(name, appIdStr) {
    const cleanName = (name || '').trim();
    if (!cleanName)
        throw new Error('Folder name cannot be empty');

    const root = new Gio.Settings({ schema_id: APP_FOLDERS_SCHEMA });
    const existing = new Set(root.get_strv('folder-children'));
    const base = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'folder';
    let id = base;
    let n = 2;
    while (existing.has(id))
        id = `${base}-${n++}`;

    if (appIdStr)
        removeFromFolder(appIdStr);

    const fs = folderSettings(id);
    fs.set_string('name', cleanName);
    fs.set_strv('apps', appIdStr ? [appIdStr] : []);
    root.set_strv('folder-children', [...existing, id]);
    return id;
}

export function getShortcut(appIdStr) {
    const mk = new Gio.Settings({ schema_id: MEDIA_KEYS_SCHEMA });
    const path = shortcutPath(appIdStr);
    if (!mk.get_strv('custom-keybindings').includes(path))
        return null;
    const kb = new Gio.Settings({ schema_id: CUSTOM_KB_SCHEMA, path });
    return kb.get_string('binding') || null;
}

export function setShortcut(app, accel) {
    const id = appId(app);
    const mk = new Gio.Settings({ schema_id: MEDIA_KEYS_SCHEMA });
    const path = shortcutPath(id);
    const list = mk.get_strv('custom-keybindings');
    const kb = new Gio.Settings({ schema_id: CUSTOM_KB_SCHEMA, path });

    if (!accel) {
        kb.reset('name');
        kb.reset('command');
        kb.reset('binding');
        if (list.includes(path))
            mk.set_strv('custom-keybindings', list.filter(p => p !== path));
        return;
    }

    const desktopPath = appDesktopPath(app);
    if (!desktopPath)
        throw new Error(`App has no .desktop file: ${id}`);

    kb.set_string('name', app?.get_name?.() || id);
    kb.set_string('command', `gio launch ${GLib.shell_quote(desktopPath)}`);
    kb.set_string('binding', accel);
    if (!list.includes(path))
        mk.set_strv('custom-keybindings', [...list, path]);
}

function isFlatpakApp(app) {
    return getSource(app) === 'flatpak' || Boolean(app?.app_info?.has_key?.('X-Flatpak'));
}

export function getDataDirs(app) {
    if (isFlatpakApp(app)) {
        const dir = GLib.build_filenamev([GLib.get_home_dir(), '.var', 'app', flatpakId(app)]);
        return GLib.file_test(dir, GLib.FileTest.IS_DIR) ? [dir] : [];
    }

    const dirs = new Set();
    for (const x of candidateNames(app)) {
        for (const base of [GLib.get_user_config_dir(), GLib.get_user_data_dir()]) {
            const p = GLib.build_filenamev([base, x]);
            if (GLib.file_test(p, GLib.FileTest.IS_DIR))
                dirs.add(p);
        }
    }
    return [...dirs];
}

export function getCacheDir(app) {
    if (isFlatpakApp(app)) {
        const dir = GLib.build_filenamev([GLib.get_home_dir(), '.var', 'app', flatpakId(app), 'cache']);
        return GLib.file_test(dir, GLib.FileTest.IS_DIR) ? dir : null;
    }

    for (const x of candidateNames(app)) {
        const p = GLib.build_filenamev([userCacheDir(), x]);
        if (GLib.file_test(p, GLib.FileTest.IS_DIR))
            return p;
    }
    return null;
}

export function trashPath(path) {
    if (!path)
        throw new Error('No path provided to trash');
    const file = Gio.File.new_for_path(path);
    if (!file.query_exists(null))
        throw new Error(`Path does not exist: ${path}`);
    if (!file.trash(null))
        throw new Error(`Failed to move to trash: ${path}`);
}

export function openFolder(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`Folder does not exist: ${path}`);
    const uri = Gio.File.new_for_path(path).get_uri();
    if (!Gio.AppInfo.launch_default_for_uri(uri, null))
        throw new Error(`Failed to open folder: ${path}`);
}

export function openInEditor(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`File does not exist: ${path}`);
    const editor = Gio.AppInfo.get_default_for_type('text/plain', false);
    if (!editor)
        throw new Error('No default application for text/plain');
    if (!editor.launch([Gio.File.new_for_path(path)], null))
        throw new Error(`Failed to open in editor: ${path}`);
}

export function showInFiles(path) {
    if (!path || !GLib.file_test(path, GLib.FileTest.EXISTS))
        throw new Error(`Path does not exist: ${path}`);
    const uri = Gio.File.new_for_path(path).get_uri();
    Gio.DBus.session.call(
        'org.freedesktop.FileManager1',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1',
        'ShowItems',
        new GLib.Variant('(ass)', [[uri], '']),
        null,
        Gio.DBusCallFlags.NONE,
        -1,
        null,
        (conn, res) => {
            try {
                conn.call_finish(res);
            } catch {
                try {
                    openFolder(GLib.path_get_dirname(path));
                } catch {
                    // Best-effort fallback failed silently in async D-Bus callback.
                }
            }
        }
    );
}

export function runInTerminal(app) {
    const cmd = getCleanCommand(app);
    if (!cmd)
        throw new Error(`App has no launch command: ${appId(app)}`);

    try {
        const [ok, argv] = GLib.shell_parse_argv(cmd);
        if (ok && argv.length > 0) {
            spawnArgvInTerminal(argv);
            return;
        }
    } catch {
        // Fall through to shell command fallback if desktop Exec uses shell syntax.
    }

    const term = findTerminal();
    Gio.Subprocess.new(
        [term, '--', 'sh', '-c', `${cmd}; printf "\\nPress Enter to close "; read -r _`],
        Gio.SubprocessFlags.NONE
    );
}

export function launchWithOptions(app, args = '', env = '') {
    const cmd = getCleanCommand(app);
    if (!cmd)
        throw new Error(`App has no launch command: ${appId(app)}`);

    const [, baseArgv] = GLib.shell_parse_argv(cmd);
    const extraArgv = args && args.trim() ? GLib.shell_parse_argv(args.trim())[1] : [];
    const argv = [...baseArgv, ...extraArgv];

    const launcher = new Gio.SubprocessLauncher(Gio.SubprocessFlags.NONE);
    if (typeof env === 'string' && env.trim()) {
        const [, pairs] = GLib.shell_parse_argv(env.trim());
        for (const pair of pairs) {
            const eq = pair.indexOf('=');
            if (eq <= 0)
                throw new Error(`Invalid environment entry (expected KEY=VALUE): ${pair}`);
            launcher.setenv(pair.slice(0, eq), pair.slice(eq + 1), true);
        }
    } else if (env && typeof env === 'object') {
        for (const [k, v] of Object.entries(env))
            launcher.setenv(k, String(v), true);
    }

    return launcher.spawnv(argv);
}

export function insertExecArgs(rawExec, extraArgs = '') {
    if (!rawExec || !extraArgs || !extraArgs.trim())
        return rawExec || '';

    const [ok, argv] = GLib.shell_parse_argv(extraArgs.trim());
    if (!ok || argv.length === 0)
        return rawExec;

    const quoted = argv.map(arg => GLib.shell_quote(arg)).join(' ');
    let insertAt = -1;
    for (const re of [FIELD_CODE_RE, FLATPAK_MARKER_RE]) {
        re.lastIndex = 0;
        const m = re.exec(rawExec);
        if (m && (insertAt === -1 || m.index < insertAt))
            insertAt = m.index;
    }

    if (insertAt === -1)
        return `${rawExec.trimEnd()} ${quoted}`;

    const before = rawExec.slice(0, insertAt).trimEnd();
    const after = rawExec.slice(insertAt).trimStart();
    return before ? `${before} ${quoted} ${after}` : `${quoted} ${after}`;
}

export function duplicateLauncher(app, name, extraArgs = '') {
    const id = appId(app);
    const srcPath = appDesktopPath(app);
    if (!srcPath || !GLib.file_test(srcPath, GLib.FileTest.EXISTS))
        throw new Error(`Cannot locate source .desktop file for ${id}`);

    const stem = id.replace(/\.desktop$/, '');
    const dir = localAppsDir();
    ensureDir(dir);

    let n = 1;
    let destId;
    let destPath;
    do {
        destId = `${stem}-copy-${n++}.desktop`;
        destPath = GLib.build_filenamev([dir, destId]);
    } while (GLib.file_test(destPath, GLib.FileTest.EXISTS));

    const kf = loadKeyFile(srcPath);
    const newName = (name || '').trim() || `${app?.get_name?.() || stem} (2)`;
    stripLocalizedKeys(kf, 'Name');
    kf.set_string(GROUP, 'Name', newName);

    if (extraArgs && extraArgs.trim()) {
        const rawExec = kfString(kf, 'Exec');
        if (!rawExec)
            throw new Error(`App has no Exec command: ${id}`);
        kf.set_string(GROUP, 'Exec', insertExecArgs(rawExec, extraArgs));
    }

    if (kfHasKey(kf, 'DBusActivatable'))
        kf.remove_key(GROUP, 'DBusActivatable');
    if (kfHasKey(kf, CUSTOMIZED_KEY))
        kf.remove_key(GROUP, CUSTOMIZED_KEY);

    kf.set_boolean(GROUP, MARKER_KEY, true);
    kf.set_boolean(GROUP, DUPLICATE_KEY, true);
    kf.save_to_file(destPath);
    return { id: destId, name: newName, path: destPath };
}

export function getSupportedTypes(app) {
    return [...new Set((app?.app_info?.get_supported_types?.() || []).filter(Boolean))];
}

export function describeMimeTypes(mimes, limit = 5) {
    const shown = [];
    const seen = new Set();
    for (const mime of mimes || []) {
        if (shown.length >= limit)
            break;
        let desc = '';
        try {
            desc = Gio.content_type_get_description(mime) || '';
        } catch {
            desc = '';
        }
        const label = desc || mime;
        if (!seen.has(label)) {
            seen.add(label);
            shown.push(label);
        }
    }
    return shown;
}

export function setDefaultApp(app) {
    const info = app?.app_info;
    if (!info)
        throw new Error('App has no desktop entry');
    const types = getSupportedTypes(app);
    if (types.length === 0)
        throw new Error('App does not support any file types');
    for (const mime of types) {
        if (!info.set_as_default_for_type(mime))
            throw new Error(`Failed to set default for ${mime}`);
    }
    return types.length;
}

function escapeSystemdUnit(str) {
    const bytes = new TextEncoder().encode(str || '');
    let out = '';
    for (const b of bytes) {
        const ch = String.fromCharCode(b);
        if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) ||
            ch === ':' || ch === '_' || ch === '.')
            out += ch;
        else
            out += `\\x${b.toString(16).padStart(2, '0')}`;
    }
    return out;
}

export function getJournalUnitPatterns(app) {
    const stem = appId(app).replace(/\.desktop$/, '');
    const escaped = escapeSystemdUnit(stem);
    const patterns = [
        `app-gnome-${escaped}-*.scope`,
        `app-${escaped}-*.scope`,
    ];
    if (isFlatpakApp(app))
        patterns.push(`app-flatpak-${escapeSystemdUnit(flatpakId(app))}-*.scope`);
    return [...new Set(patterns)];
}

export function showLogs(app) {
    const argv = ['journalctl', '--user', '-f', '-n', '200', '-o', 'short-iso'];
    for (const pat of getJournalUnitPatterns(app))
        argv.push('--user-unit', pat);
    spawnArgvInTerminal(argv);
}

// Drivers, kernels and core desktop plumbing. An app's settings tool can drag
// its driver out with it: removing nvidia-settings removes the NVIDIA driver.
const HARD_BLOCK_RE = /^linux-(image|modules|headers)-|(^|-)driver(-|$)|^firmware-|^(xwayland|pipewire|wireplumber|dbus|gvfs|gnome-control-center|gnome-keyring)$/;

function isBlockedPkg(pkg) {
    const name = pkg?.split(':')[0];
    return Boolean(name && (HARD_BLOCK_PACKAGES.has(name) || HARD_BLOCK_RE.test(name)));
}

function isUserFlatpakPath(path) {
    if (!path)
        return false;
    const userDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'flatpak']);
    return path.includes('/.local/share/flatpak/') || path.startsWith(`${userDir}/`);
}

function realPath(path) {
    if (!path)
        return path;
    let cur = GLib.canonicalize_filename(path, null);
    for (let hops = 0; hops < 40; hops++) {
        const parts = cur.split('/').filter(Boolean);
        let built = '';
        let linked = false;
        for (let i = 0; i < parts.length; i++) {
            built = `${built}/${parts[i]}`;
            if (GLib.file_test(built, GLib.FileTest.IS_SYMLINK)) {
                try {
                    const target = GLib.file_read_link(built);
                    const next = GLib.canonicalize_filename(target, GLib.path_get_dirname(built));
                    cur = GLib.build_filenamev([next, ...parts.slice(i + 1)]);
                    linked = true;
                } catch {
                    return cur;
                }
                break;
            }
        }
        if (!linked)
            return built || '/';
    }
    return cur;
}

function flatpakRef(path, id) {
    const resolved = realPath(path);
    const m = resolved?.match(/\/app\/([^/]+)\/([^/]+)\/([^/]+)\/[^/]+\/export\//);
    if (m && m[2] !== 'current' && m[3] !== 'active')
        return `app/${m[1]}/${m[2]}/${m[3]}`;
    return id;
}

function nonEmptyLines(text) {
    return (text || '').split('\n').map(l => l.trim()).filter(Boolean);
}

function lastNonEmptyLine(text) {
    return nonEmptyLines(text).pop() || '';
}

function formatPkError(errOrMsg) {
    const msg = typeof errOrMsg === 'string' ? errOrMsg : (errOrMsg?.message || String(errOrMsg));
    if (/ServiceUnknown|NameHasNoOwner/i.test(msg))
        return "PackageKit isn't available, so system packages can't be removed from here.";
    return msg;
}

function formatDepError(details, fallback = 'Failed to simulate package removal') {
    if (!details)
        return fallback;
    const deps = [];
    const re = /^\s*([^\s:]+)\s*:\s*(?:Pre)?Depends:\s*(\S+)/gm;
    for (let m; (m = re.exec(details)) !== null;) {
        const item = `${m[1]} needs ${m[2]}`;
        if (!deps.includes(item))
            deps.push(item);
    }
    if (deps.length > 0)
        return `Can't remove this: ${deps.join('; ')}.`;
    return nonEmptyLines(details)[0] || fallback;
}

function formatPkgId(packageId) {
    const [name = '', version = ''] = (packageId || '').split(';');
    return version ? `${name} ${version}` : name;
}

function isSystemBinDir(dir) {
    return Boolean(
        dir && (dir.startsWith('/usr/') || dir === '/bin' || dir === '/sbin' || dir === '/lib' || dir === '/lib64')
    );
}

function isUnderHome(path) {
    if (!path)
        return false;
    const home = GLib.get_home_dir().replace(/\/+$/, '');
    return path === home || path.startsWith(`${home}/`);
}

function shellArgv(cmd) {
    const cleaned = stripFieldCodes(cmd);
    if (!cleaned)
        return [];
    try {
        const [ok, argv] = GLib.shell_parse_argv(cleaned);
        if (ok && argv.length > 0)
            return argv;
    } catch {
        // Fall back to first command segment if shell syntax is unparseable.
    }
    const first = cleaned.split(/\s*(?:&&|\|\||;)\s*/)[0]?.trim();
    if (!first)
        return [];
    try {
        const [ok, argv] = GLib.shell_parse_argv(first);
        if (ok && argv.length > 0)
            return argv;
    } catch {
        // Fall back to simple whitespace split.
    }
    return first.split(/\s+/).filter(Boolean);
}

function unwrapArgv(initialArgv) {
    let argv = [...initialArgv];
    for (let depth = 0; depth < 5 && argv.length > 0; depth++) {
        while (argv.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))
            argv.shift();
        if (argv.length === 0)
            break;

        const base = GLib.path_get_basename(argv[0]);
        if (base === 'env') {
            argv.shift();
            while (argv.length > 0) {
                if (argv[0] === '--') {
                    argv.shift();
                    break;
                }
                if (argv[0] === '-S' || argv[0] === '--split-string') {
                    argv.shift();
                    if (argv.length > 0 && /\s/.test(argv[0]))
                        argv = [...shellArgv(argv[0]), ...argv.slice(1)];
                    continue;
                }
                if (['-u', '-C', '--unset', '--chdir'].includes(argv[0])) {
                    argv.splice(0, 2);
                    continue;
                }
                if (argv[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0])) {
                    argv.shift();
                    continue;
                }
                break;
            }
            continue;
        }

        if (base === 'sh' || base === 'bash' || base === 'dash') {
            let cIdx = -1;
            for (let i = 1; i < argv.length; i++) {
                if (!argv[i].startsWith('-'))
                    break;
                if (argv[i] === '-c' || /^-[^-]*c/.test(argv[i])) {
                    cIdx = i;
                    break;
                }
            }
            if (cIdx !== -1 && argv[cIdx + 1]) {
                argv = shellArgv(argv[cIdx + 1]);
                continue;
            }
        }
        if (base === 'exec') {
            argv.shift();
            while (argv[0]?.startsWith('-')) {
                if (argv[0] === '-a')
                    argv.shift();
                argv.shift();
            }
            continue;
        }
        if (base === 'cd') {
            const sep = argv.findIndex(a => a === '&&' || a === ';');
            if (sep !== -1 && sep + 1 < argv.length) {
                argv = argv.slice(sep + 1);
                continue;
            }
        }
        break;
    }
    while (argv.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[0]))
        argv.shift();
    return argv;
}

function resolveExecInfo(desktopPath) {
    if (!desktopPath || !GLib.file_test(desktopPath, GLib.FileTest.EXISTS))
        return null;
    let kf;
    try {
        kf = loadKeyFile(desktopPath);
    } catch {
        return null;
    }

    const rawExec = kfString(kf, 'Exec');
    if (!rawExec)
        return null;
    const workDir = kfString(kf, 'Path');
    const categories = (kfString(kf, 'Categories') || '').split(';').filter(Boolean);
    const argv = unwrapArgv(shellArgv(rawExec));
    if (argv.length === 0)
        return null;

    const base = GLib.path_get_basename(argv[0]);
    const steamArg = argv.find(a => /^steam:\/\/rungameid\/\d+/i.test(a));
    const steamId = steamArg && (base === 'steam' || base === 'xdg-open' || rawExec.includes('steam://rungameid/'))
        ? steamArg.match(/(\d+)/)[1]
        : null;

    const isWebApp =
        categories.includes('WebApps') ||
        kfHasKey(kf, 'X-WebApp-URL') ||
        kfHasKey(kf, 'X-WebApp-Browser') ||
        GLib.path_get_basename(desktopPath).startsWith('WebApp-') ||
        (BROWSER_EXECS.has(base) && argv.slice(1).some(a =>
            a.startsWith('--app=') || /^https?:\/\//i.test(a) || a.includes('WebApp-')
        ));

    const binPath = argv[0].includes('/')
        ? GLib.canonicalize_filename(argv[0], workDir || GLib.get_home_dir())
        : GLib.find_program_in_path(argv[0]);
    const realBin = binPath ? realPath(binPath) : null;
    const realBase = realBin ? GLib.path_get_basename(realBin) : '';
    const isInterpreter =
        INTERPRETER_EXECS.has(base) ||
        /^python[\d.]*$/i.test(base) ||
        INTERPRETER_EXECS.has(realBase) ||
        /^python[\d.]*$/i.test(realBase);

    return {
        rawExec,
        argv,
        base,
        binPath,
        realBin,
        isWebApp,
        isInterpreter,
        steamId,
    };
}

function findLocalUninstaller(targetPath, targetId, ownExec) {
    if (!targetPath || !targetId || /uninstall/i.test(ownExec || ''))
        return null;
    const dirPath = GLib.path_get_dirname(targetPath);
    if (!GLib.file_test(dirPath, GLib.FileTest.IS_DIR))
        return null;

    const dir = Gio.File.new_for_path(dirPath);
    const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    const normTarget = targetId.replace(/\.desktop$/, '').toLowerCase();

    try {
        for (let info; (info = enumerator.next_file(null)) !== null;) {
            const fname = info.get_name();
            if (!fname.endsWith('.desktop'))
                continue;
            const candidatePath = GLib.build_filenamev([dirPath, fname]);
            if (candidatePath === targetPath)
                continue;
            const normCand = fname.replace(/\.desktop$/, '').toLowerCase();
            const stripped = normCand.replace(/[-._]?uninstall(?:er)?/g, '');
            const matchesId =
                stripped === normTarget ||
                normCand.startsWith(`${normTarget}.`) ||
                normCand.startsWith(`${normTarget}-`) ||
                normCand.startsWith(`${normTarget}_`);
            if (!matchesId)
                continue;
            try {
                const kf = loadKeyFile(candidatePath);
                const exec = kfString(kf, 'Exec') || '';
                if (!/uninstall/i.test(exec))
                    continue;
                const name = kfString(kf, 'Name') || fname.replace(/\.desktop$/, '');
                return { path: candidatePath, name };
            } catch {
                // Skip unreadable or malformed desktop files.
            }
        }
    } finally {
        enumerator.close(null);
    }
    return null;
}

async function searchFilesOnce(path) {
    const res = await runPkTx(
        'SearchFiles',
        new GLib.Variant('(tas)', [PK_FILTER_INSTALLED, [path]]),
        { timeoutMs: PK_PLAN_TIMEOUT_MS }
    );
    if (res.exit !== PK_EXIT_SUCCESS && res.errors?.length > 0)
        throw new Error(res.errors[0].details || 'PackageKit search failed');
    return res.packages?.[0]?.packageId || null;
}

async function searchFilesOwner(path) {
    if (!path)
        return null;
    const pkgId = await searchFilesOnce(path);
    if (pkgId)
        return { pkgId, matchedPath: path };

    const rp = realPath(path);
    if (rp && rp !== path) {
        const realPkgId = await searchFilesOnce(rp);
        if (realPkgId)
            return { pkgId: realPkgId, matchedPath: rp };
    }
    return null;
}

async function inspectDpkgPackages(names) {
    const unique = [...new Set(names.filter(Boolean))];
    const map = new Map();
    if (unique.length === 0)
        return map;

    const res = await runAsync([
        'dpkg-query',
        '-W',
        '-f=${Package}\t${Priority}\t${Essential}\t${Protected}\t${Section}\n',
        ...unique,
    ]);
    for (const line of (res.stdout || '').split('\n')) {
        if (!line.trim())
            continue;
        const [pkg, priority = '', essential = '', protectedPkg = '', section = ''] = line.split('\t');
        if (pkg) {
            map.set(pkg.split(':')[0], {
                priority: priority.trim(),
                essential: essential.trim(),
                protectedPkg: protectedPkg.trim(),
                section: section.trim(),
            });
        }
    }
    return map;
}

function blockReasonFor(pkgName, meta) {
    if (meta?.essential === 'yes')
        return `${pkgName} is an essential system package`;
    if (meta?.protectedPkg === 'yes')
        return `${pkgName} is a protected system package`;
    if (meta?.priority === 'required')
        return `${pkgName} is a required system package`;
    if (meta?.priority === 'important')
        return `${pkgName} is an important system package`;
    if (isBlockedPkg(pkgName))
        return `${pkgName} is a protected system package`;
    return null;
}

function makePlan(kind, extra = {}) {
    return {
        kind,
        packages: [],
        blocked: [],
        error: null,
        ids: [],
        notes: [],
        warnings: [],
        ...extra,
    };
}

async function buildPackagePlan(pkgId, verifyPath, extraNotes = []) {
    const simRes = await runPkTx(
        'RemovePackages',
        new GLib.Variant('(tasbb)', [PK_TX_FLAG_SIMULATE, [pkgId], true, false]),
        { timeoutMs: PK_PLAN_TIMEOUT_MS }
    );
    if (simRes.exit !== PK_EXIT_SUCCESS || simRes.errors?.length > 0) {
        return makePlan('package', {
            error: formatDepError(simRes.errors?.[0]?.details),
            ids: [pkgId],
            verifyPath,
        });
    }

    const removing = (simRes.packages || [])
        .filter(p => p.info === PK_INFO_REMOVING)
        .map(p => p.packageId);
    const resolvedIds = removing.length > 0 ? removing : [pkgId];
    const packages = resolvedIds.map(formatPkgId);

    const rawNames = resolvedIds.map(id => id.split(';')[0]);
    const dpkgInfo = await inspectDpkgPackages(rawNames);

    const blocked = [];
    const blockedReasons = [];
    const seenBlocked = new Set();
    for (const rawName of rawNames) {
        const baseName = rawName.split(':')[0];
        const reason = blockReasonFor(rawName, dpkgInfo.get(baseName));
        if (reason && !seenBlocked.has(rawName)) {
            seenBlocked.add(rawName);
            blocked.push(rawName);
            blockedReasons.push(reason);
        }
    }

    if (blocked.length > 0) {
        return makePlan('package', {
            packages,
            blocked,
            error: `Can't remove this: ${blockedReasons.join(', ')}.`,
            ids: [pkgId],
            verifyPath,
        });
    }

    const primaryBase = pkgId.split(';')[0].split(':')[0];
    const metaExtras = [];
    const otherExtras = [];
    const seenExtras = new Set();
    for (const rawName of rawNames) {
        const baseName = rawName.split(':')[0];
        if (baseName === primaryBase || seenExtras.has(baseName))
            continue;
        seenExtras.add(baseName);
        if (dpkgInfo.get(baseName)?.section === 'metapackages')
            metaExtras.push(baseName);
        else
            otherExtras.push(baseName);
    }

    const warnings = [];
    if (metaExtras.length === 1) {
        warnings.push(
            `Also removes ${metaExtras[0]} (a meta package; your apps stay, but desktop updates won't add new default apps).`
        );
    } else if (metaExtras.length > 1) {
        warnings.push(
            `Also removes ${metaExtras.join(', ')} (meta packages; your apps stay, but desktop updates won't add new default apps).`
        );
    }
    if (otherExtras.length > 0)
        warnings.push(`Also removes: ${otherExtras.join(', ')}.`);

    return makePlan('package', {
        packages,
        ids: [pkgId],
        verifyPath,
        notes: [`Packages to remove: ${packages.join(', ')}`, ...extraNotes],
        warnings,
    });
}

function classifyTarget(app, { allowProtected = false } = {}) {
    const id = app?.get_id?.() || app?.app_info?.get_id?.() || null;
    if (!id)
        return { kind: 'unknown', label: 'Uninstall', id: null, path: null };

    const normId = id.replace(/\.desktop$/, '');
    const name = app?.get_name?.() || normId;
    const rawPath = appDesktopPath(app);
    const isDup = isDuplicateLauncher(rawPath);
    const isMarker = !isDup && hasOurMarker(rawPath);
    const localPrefix = `${localAppsDir()}/`;
    const isLocal = Boolean(rawPath?.startsWith(localPrefix));
    const origPath = (!isDup && (isMarker || isLocal)) ? findOriginalDesktop(id, rawPath) : null;
    const detectPath = isMarker ? origPath : (origPath || rawPath);
    const shadowPath = (!isMarker && !isDup && isLocal && origPath) ? rawPath : null;

    if (!allowProtected && PROTECTED_APP_IDS.has(normId)) {
        return {
            kind: 'protected',
            label: 'Uninstall (System App)',
            id: normId,
            name,
            path: detectPath || rawPath || null,
        };
    }

    // Flatpak launchers always live under .../flatpak/exports, so the path is
    // enough and avoids matching a Flatpak twin of a native package.
    if (detectPath?.includes('/flatpak/')) {
        const fpId = flatpakId(app);
        return {
            kind: 'flatpak',
            label: 'Uninstall…',
            id: fpId,
            ref: flatpakRef(detectPath, fpId),
            name,
            path: detectPath,
            isUser: isUserFlatpakPath(detectPath),
            ...(shadowPath ? { shadowPath } : {}),
        };
    }

    if (detectPath && (detectPath.startsWith('/snap/') || detectPath.startsWith('/var/lib/snapd/'))) {
        const snapName = detectPath.match(/\/snap\/([^/]+)\//)?.[1] ||
            (detectPath.startsWith('/var/lib/snapd/') ? normId.split('_')[0] : null);
        if (snapName) {
            if (!allowProtected && isBlockedPkg(snapName)) {
                return {
                    kind: 'protected',
                    label: 'Uninstall (System App)',
                    id: snapName,
                    name,
                    path: detectPath,
                };
            }
            return {
                kind: 'snap',
                label: 'Uninstall…',
                id: snapName,
                name,
                path: detectPath,
                ...(shadowPath ? { shadowPath } : {}),
            };
        }
    }

    if (!isMarker && isLocal && !origPath) {
        return {
            kind: 'launcher',
            label: 'Uninstall…',
            id: normId,
            name,
            path: rawPath,
        };
    }

    if (detectPath && GLib.file_test(detectPath, GLib.FileTest.EXISTS)) {
        return {
            kind: 'package',
            label: 'Uninstall…',
            id: normId,
            name,
            path: detectPath,
            ...(shadowPath ? { shadowPath } : {}),
        };
    }

    return { kind: 'unknown', label: 'Uninstall', id: null, path: null };
}

export function getUninstallTarget(app) {
    return classifyTarget(app, { allowProtected: false });
}

export function getUpdateTarget(app) {
    const target = classifyTarget(app, { allowProtected: true });
    return (target.kind === 'package' || target.kind === 'flatpak') ? target : null;
}

async function findPackageOwner(desktopPath) {
    let owner = await searchFilesOwner(desktopPath);
    if (!owner) {
        const execInfo = resolveExecInfo(desktopPath);
        if (execInfo?.binPath && !execInfo.isWebApp && !execInfo.isInterpreter && !isUnderHome(execInfo.binPath))
            owner = await searchFilesOwner(execInfo.binPath);
    }
    return owner;
}

export async function planRemoval(target) {
    if (!target || target.kind === 'protected' || target.kind === 'unknown') {
        return makePlan(target?.kind || 'unknown', {
            error: target?.kind === 'protected' ? 'This is a protected system app' : 'Cannot uninstall this app',
        });
    }

    if (target.kind === 'flatpak') {
        if (!target.id)
            return makePlan('flatpak', { error: 'No package ID' });
        const ref = target.ref || target.id;
        const notes = [
            `Package: ${ref} (Flatpak)`,
            `App data in ~/.var/app/${target.id} will be kept.`,
        ];
        if (target.shadowPath)
            notes.push(`Your local launcher override (${target.shadowPath}) will also be moved to Trash.`);
        return makePlan('flatpak', { packages: [ref], ids: [ref], notes });
    }

    if (target.kind === 'snap') {
        if (!target.id)
            return makePlan('snap', { error: 'No package ID' });
        const notes = [`Package: ${target.id} (Snap)`];
        if (target.shadowPath)
            notes.push(`Your local launcher override (${target.shadowPath}) will also be moved to Trash.`);
        return makePlan('snap', { packages: [target.id], ids: [target.id], notes });
    }

    try {
        if (target.kind === 'launcher') {
            if (!target.path)
                return makePlan('launcher', { error: 'No launcher path' });

            if (isDuplicateLauncher(target.path)) {
                return makePlan('launcher', {
                    packages: [target.path],
                    notes: [`Launcher: ${target.path}`],
                });
            }

            const execInfo = resolveExecInfo(target.path);

            // 6b. Steam game
            if (execInfo?.steamId) {
                return makePlan('steam', {
                    packages: [execInfo.steamId],
                    ids: [execInfo.steamId],
                    notes: [
                        'Steam will ask you to confirm before removing the game.',
                        `The launcher (${target.path}) will be moved to Trash.`,
                    ],
                });
            }

            // 6c. Exec binary owned by a package
            if (execInfo?.binPath && !execInfo.isWebApp && !execInfo.isInterpreter && !isUnderHome(execInfo.binPath)) {
                const binOwner = await searchFilesOwner(execInfo.binPath);
                if (binOwner) {
                    return await buildPackagePlan(binOwner.pkgId, binOwner.matchedPath, [
                        `Your local launcher (${target.path}) will also be moved to Trash.`,
                    ]);
                }
            }

            // 6d. App ships its own uninstaller
            const uninstaller = findLocalUninstaller(target.path, target.id, execInfo?.rawExec);
            if (uninstaller) {
                return makePlan('uninstaller', {
                    packages: [uninstaller.path],
                    ids: [uninstaller.path],
                    notes: [`This starts ${uninstaller.name} (${uninstaller.path}).`],
                });
            }

            // 6e. AppImage under $HOME
            const appImagePath = [execInfo?.binPath, execInfo?.realBin].find(
                p => p && p.toLowerCase().endsWith('.appimage') && isUnderHome(p)
            );
            if (appImagePath) {
                return makePlan('appimage', {
                    packages: [appImagePath, target.path],
                    ids: [appImagePath],
                    notes: [`Moves ${appImagePath} and its launcher (${target.path}) to Trash.`],
                });
            }

            // 6f. Plain local launcher
            const notes = [`Launcher: ${target.path}`];
            const binDir = execInfo?.binPath ? GLib.path_get_dirname(execInfo.binPath) : null;
            if (binDir && !execInfo.isWebApp && !isSystemBinDir(binDir))
                notes.push(`Program files in ${binDir} won't be removed.`);

            return makePlan('launcher', { packages: [target.path], notes });
        }

        if (target.kind !== 'package' || !target.path)
            return makePlan('unknown', { error: 'No desktop file path' });

        // 4-5. Check desktop path (and realpath), falling back to Exec binary owner
        const owner = await findPackageOwner(target.path);

        if (!owner) {
            return makePlan('package', {
                error: `This app wasn't installed by a package manager, so it can't be removed from here. Launcher: ${target.path}`,
            });
        }

        const extraNotes = target.shadowPath
            ? [`Your local launcher override (${target.shadowPath}) will also be moved to Trash.`]
            : [];
        return await buildPackagePlan(owner.pkgId, owner.matchedPath, extraNotes);
    } catch (e) {
        return makePlan(target.kind || 'unknown', { error: formatPkError(e) });
    }
}

async function verifyRemoved(target, plan, kind, appName) {
    const stillInstalled = {
        ok: false,
        cancelled: false,
        message: `The removal finished but ${appName} is still installed.`,
    };

    if (kind === 'package') {
        const verifyPath = plan?.verifyPath || target.path;
        if (verifyPath) {
            try {
                const still = await searchFilesOnce(verifyPath);
                if (still)
                    return stillInstalled;
            } catch {
                // Ignore verification lookup errors if removal itself succeeded.
            }
        }
        return null;
    }

    if (kind === 'flatpak') {
        const ref = target.ref || plan?.ids?.[0] || target.id;
        const info = await runAsync(['flatpak', 'info', target.isUser ? '--user' : '--system', ref]);
        if (info.ok)
            return stillInstalled;
        return null;
    }

    if (kind === 'launcher') {
        const path = target.path || plan?.packages?.[0];
        if (path && GLib.file_test(path, GLib.FileTest.EXISTS))
            return stillInstalled;
        return null;
    }

    if (kind === 'appimage') {
        const appImagePath = plan?.ids?.[0];
        if ((target.path && GLib.file_test(target.path, GLib.FileTest.EXISTS)) ||
            (appImagePath && GLib.file_test(appImagePath, GLib.FileTest.EXISTS)))
            return stillInstalled;
        return null;
    }

    return null;
}

function trashIfExists(path) {
    if (path && GLib.file_test(path, GLib.FileTest.EXISTS)) {
        try {
            trashPath(path);
        } catch {
            // Best-effort cleanup of local shadow/launcher file.
        }
    }
}

function pkTxErrorResult(res, cancelMsg) {
    const err = res.errors?.[0];
    if (
        res.exit === PK_EXIT_CANCELLED ||
        res.exit === PK_EXIT_CANCELLED_PRIORITY ||
        err?.code === PK_ERROR_NOT_AUTHORIZED ||
        err?.code === PK_ERROR_TRANSACTION_CANCELLED
    )
        return { ok: false, cancelled: true, message: cancelMsg };

    return {
        ok: false,
        cancelled: false,
        message: err?.details ? formatPkError(err.details) : `PackageKit exited with code ${res.exit}`,
    };
}

export async function removeApp(target, plan, onProgress) {
    const kind = plan?.kind || target?.kind;
    if (!target || !kind || kind === 'protected' || kind === 'unknown')
        return { ok: false, cancelled: false, message: 'No uninstall target' };

    const appName = target.name || target.id || 'the app';

    try {
        if (kind === 'launcher') {
            const path = target.path || plan?.packages?.[0];
            if (!path)
                return { ok: false, cancelled: false, message: 'No launcher path' };
            onProgress?.(null, 'Removing launcher…');
            trashPath(path);
            const failed = await verifyRemoved(target, plan, kind, appName);
            if (failed)
                return failed;
            return { ok: true, cancelled: false, message: 'Launcher moved to Trash' };
        }

        if (kind === 'appimage') {
            const appImagePath = plan?.ids?.[0];
            if (!target.path || !appImagePath)
                return { ok: false, cancelled: false, message: 'Missing AppImage or launcher path' };
            onProgress?.(null, 'Moving AppImage and launcher to Trash…');
            trashPath(target.path);
            if (GLib.file_test(appImagePath, GLib.FileTest.EXISTS))
                trashPath(appImagePath);
            const failed = await verifyRemoved(target, plan, kind, appName);
            if (failed)
                return failed;
            return { ok: true, cancelled: false, message: `${appName} and its launcher moved to Trash` };
        }

        if (kind === 'steam') {
            const gameId = plan?.ids?.[0];
            if (!gameId)
                return { ok: false, cancelled: false, message: 'No Steam app ID' };
            onProgress?.(null, 'Opening Steam…');
            const res = await runAsync(['steam', `steam://uninstall/${gameId}`], { detached: true });
            if (!res.ok)
                return { ok: false, cancelled: false, message: lastNonEmptyLine(res.stderr) || 'Failed to launch Steam' };
            trashIfExists(target.path);
            return { ok: true, cancelled: false, message: 'Steam opened to uninstall; launcher moved to Trash' };
        }

        if (kind === 'uninstaller') {
            const uninstallerPath = plan?.ids?.[0];
            if (!uninstallerPath)
                return { ok: false, cancelled: false, message: 'No uninstaller path' };
            onProgress?.(null, 'Starting uninstaller…');
            const info = Gio.DesktopAppInfo.new_from_filename(uninstallerPath);
            if (!info || !info.launch([], null))
                return { ok: false, cancelled: false, message: `Failed to start ${appName}'s uninstaller` };
            return { ok: true, cancelled: false, message: `Started ${appName}'s uninstaller` };
        }

        if (kind === 'flatpak') {
            const ref = target.ref || plan?.ids?.[0] || target.id;
            if (!ref)
                return { ok: false, cancelled: false, message: 'No Flatpak ID' };
            onProgress?.(null, 'Uninstalling Flatpak…');
            const res = await runAsync([
                'flatpak',
                'uninstall',
                '-y',
                target.isUser ? '--user' : '--system',
                ref,
            ]);
            if (res.ok) {
                const failed = await verifyRemoved(target, plan, kind, appName);
                if (failed)
                    return failed;
                trashIfExists(target.shadowPath);
                return { ok: true, cancelled: false, message: `${target.id} uninstalled` };
            }
            const msg = lastNonEmptyLine(res.stderr) || lastNonEmptyLine(res.stdout) || `Exit status ${res.status}`;
            if (/not allowed for user|NotAuthorized|RefusedByPolicy|dismissed|cancelled|canceled/i.test(msg))
                return { ok: false, cancelled: true, message: 'Uninstall cancelled' };
            return { ok: false, cancelled: false, message: msg };
        }

        if (kind === 'snap') {
            if (!target.id)
                return { ok: false, cancelled: false, message: 'No snap name' };
            onProgress?.(null, 'Uninstalling snap…');
            const res = await runAsync(['pkexec', 'snap', 'remove', target.id]);
            if (res.ok) {
                trashIfExists(target.shadowPath);
                return { ok: true, cancelled: false, message: `${target.id} uninstalled` };
            }
            if (res.status === 126 || res.status === 127)
                return { ok: false, cancelled: true, message: 'Uninstall cancelled' };
            return {
                ok: false,
                cancelled: false,
                message: lastNonEmptyLine(res.stderr) || lastNonEmptyLine(res.stdout) || `Exit status ${res.status}`,
            };
        }

        if (kind === 'package') {
            const ids = plan?.ids;
            if (!Array.isArray(ids) || ids.length === 0)
                return { ok: false, cancelled: false, message: 'No package IDs to remove' };
            if (plan?.blocked?.length > 0) {
                return {
                    ok: false,
                    cancelled: false,
                    message: plan.error || `Won't remove protected packages: ${plan.blocked.join(', ')}`,
                };
            }

            onProgress?.(null, 'Waiting for authorization…');
            const res = await runPkTx(
                'RemovePackages',
                new GLib.Variant('(tasbb)', [0, ids, true, false]),
                { onProgress }
            );
            if (res.exit === PK_EXIT_SUCCESS) {
                const failed = await verifyRemoved(target, plan, kind, appName);
                if (failed)
                    return failed;
                trashIfExists(target.shadowPath);
                if (target.kind === 'launcher')
                    trashIfExists(target.path);
                return { ok: true, cancelled: false, message: 'Application uninstalled' };
            }

            return pkTxErrorResult(res, 'Uninstall cancelled');
        }

        return { ok: false, cancelled: false, message: `Unsupported target kind: ${kind}` };
    } catch (e) {
        const msg = formatPkError(e);
        if (/RefusedByPolicy|NotAuthorized/i.test(msg))
            return { ok: false, cancelled: true, message: 'Uninstall cancelled' };
        return { ok: false, cancelled: false, message: msg };
    }
}

function normalizeFlatpakRef(ref) {
    return (ref || '').trim().replace(/^(?:app|runtime)\//, '');
}

function flatpakRefInUpdates(stdout, ref, id) {
    const norm = normalizeFlatpakRef(ref);
    const bareId = (id || norm.split('/')[0] || '').trim();
    const matchExact = norm.includes('/');
    for (const line of nonEmptyLines(stdout)) {
        const lineNorm = normalizeFlatpakRef(line.split(/\s+/)[0]);
        if (matchExact ? lineNorm === norm : lineNorm.split('/')[0] === bareId)
            return true;
    }
    return false;
}

function matchPackageUpdate(packages, pkgId) {
    const [pkgName = '', , pkgArch = ''] = (pkgId || '').split(';');
    const pkgBase = pkgName.split(':')[0];
    let fallback = null;
    for (const p of packages || []) {
        const [name = '', , arch = ''] = (p.packageId || '').split(';');
        if (name === pkgName && (!pkgArch || !arch || arch === pkgArch))
            return p;
        if (!fallback && name.split(':')[0] === pkgBase)
            fallback = p;
    }
    return fallback;
}

export async function checkForUpdates(target) {
    if (!target || (target.kind !== 'package' && target.kind !== 'flatpak'))
        return { kind: target?.kind || 'unknown', error: 'Updates are only supported for system packages and Flatpaks.' };

    if (target.kind === 'flatpak') {
        if (!target.id)
            return { kind: 'flatpak', error: 'No Flatpak ID' };
        const scopeFlag = target.isUser ? '--user' : '--system';
        let ref = target.ref || target.id;
        let currentVersion = null;

        const info = await runAsync(['flatpak', 'info', scopeFlag, ref]);
        if (info.ok) {
            const verMatch = info.stdout.match(/^\s*Version:\s*(.+)$/m);
            if (verMatch)
                currentVersion = verMatch[1].trim();
            const refMatch = info.stdout.match(/^\s*Ref:\s*(.+)$/m);
            if (refMatch && !ref.includes('/'))
                ref = refMatch[1].trim();
        }

        const updates = await runAsync(['flatpak', 'remote-ls', '--updates', scopeFlag, '--columns=ref']);
        if (!updates.ok) {
            return {
                kind: 'flatpak',
                error: lastNonEmptyLine(updates.stderr) || lastNonEmptyLine(updates.stdout) || 'Failed to check Flatpak updates.',
            };
        }

        const hasUpdate = flatpakRefInUpdates(updates.stdout, ref, target.id);
        return {
            kind: 'flatpak',
            upToDate: !hasUpdate,
            ref,
            currentVersion,
            notes: [],
        };
    }

    if (!target.path)
        return { kind: 'package', error: 'No desktop file path' };

    try {
        const owner = await findPackageOwner(target.path);
        if (!owner) {
            return {
                kind: 'package',
                error: `This app wasn't installed by a package manager, so updates can't be checked from here. Launcher: ${target.path}`,
            };
        }

        const [pkgName = '', currentVersion = ''] = owner.pkgId.split(';');
        const notes = [];

        try {
            const refreshRes = await runPkTx(
                'RefreshCache',
                new GLib.Variant('(b)', [false]),
                { timeoutMs: PK_PLAN_TIMEOUT_MS }
            );
            if (refreshRes.exit !== PK_EXIT_SUCCESS || refreshRes.errors?.length > 0) {
                const reason = refreshRes.errors?.[0]?.details;
                notes.push(reason
                    ? `Couldn't refresh package cache (${lastNonEmptyLine(reason)}); showing cached info.`
                    : "Couldn't refresh package cache; showing cached info.");
            }
        } catch (e) {
            const msg = formatPkError(e);
            if (/ServiceUnknown|NameHasNoOwner/i.test(msg)) {
                return {
                    kind: 'package',
                    error: "PackageKit isn't available, so system package updates can't be checked from here.",
                };
            }
            notes.push("Couldn't refresh package cache; showing cached info.");
        }

        const updatesRes = await runPkTx(
            'GetUpdates',
            new GLib.Variant('(t)', [0]),
            { timeoutMs: PK_PLAN_TIMEOUT_MS }
        );
        if (updatesRes.exit !== PK_EXIT_SUCCESS || updatesRes.errors?.length > 0) {
            return {
                kind: 'package',
                error: updatesRes.errors?.[0]?.details || 'Failed to check for updates.',
            };
        }

        const match = matchPackageUpdate(updatesRes.packages, owner.pkgId);
        if (!match) {
            return {
                kind: 'package',
                upToDate: true,
                packageName: pkgName,
                currentVersion,
                verifyPath: owner.matchedPath,
                notes,
            };
        }

        const newId = match.packageId;
        const [, newVersion = ''] = newId.split(';');
        const simRes = await runPkTx(
            'UpdatePackages',
            new GLib.Variant('(tas)', [PK_TX_FLAG_SIMULATE, [newId]]),
            { timeoutMs: PK_PLAN_TIMEOUT_MS }
        );
        if (simRes.exit !== PK_EXIT_SUCCESS || simRes.errors?.length > 0) {
            return {
                kind: 'package',
                error: formatDepError(simRes.errors?.[0]?.details, 'Failed to simulate package update'),
            };
        }

        const primaryBase = pkgName.split(':')[0];
        const extraPkgs = [];
        const removedPkgs = [];
        const seen = new Set([primaryBase]);
        for (const p of simRes.packages || []) {
            const [pName = '', pVer = ''] = (p.packageId || '').split(';');
            const pBase = pName.split(':')[0];
            if (!pBase || seen.has(pBase))
                continue;
            seen.add(pBase);
            const label = pVer ? `${pName} ${pVer}` : pName;
            if (p.info === PK_INFO_REMOVING || p.info === PK_INFO_OBSOLETING)
                removedPkgs.push(label);
            else
                extraPkgs.push(label);
        }

        if (extraPkgs.length > 0)
            notes.push(`Also updates/installs: ${extraPkgs.join(', ')}.`);
        if (removedPkgs.length > 0)
            notes.push(`Also removes: ${removedPkgs.join(', ')}.`);

        return {
            kind: 'package',
            upToDate: false,
            packageName: pkgName,
            currentVersion,
            newVersion,
            newId,
            verifyPath: owner.matchedPath,
            extraPackages: extraPkgs,
            notes,
        };
    } catch (e) {
        const msg = formatPkError(e);
        if (/ServiceUnknown|NameHasNoOwner/i.test(e?.message || '')) {
            return {
                kind: 'package',
                error: "PackageKit isn't available, so system package updates can't be checked from here.",
            };
        }
        return { kind: 'package', error: msg };
    }
}

export async function updateApp(target, plan, onProgress) {
    const kind = plan?.kind || target?.kind;
    if (!target || (kind !== 'package' && kind !== 'flatpak'))
        return { ok: false, cancelled: false, message: 'No update target' };

    const appName = target.name || target.id || 'the app';

    try {
        if (kind === 'flatpak') {
            const ref = plan?.ref || target.ref || target.id;
            if (!ref)
                return { ok: false, cancelled: false, message: 'No Flatpak ref' };
            const scopeFlag = target.isUser ? '--user' : '--system';
            onProgress?.(null, 'Updating Flatpak…');
            const res = await runAsync(['flatpak', 'update', '-y', scopeFlag, ref]);
            if (!res.ok) {
                const msg = lastNonEmptyLine(res.stderr) || lastNonEmptyLine(res.stdout) || `Exit status ${res.status}`;
                if (/not allowed for user|NotAuthorized|RefusedByPolicy|dismissed|cancelled|canceled/i.test(msg))
                    return { ok: false, cancelled: true, message: 'Update cancelled' };
                return { ok: false, cancelled: false, message: msg };
            }

            const verify = await runAsync(['flatpak', 'remote-ls', '--updates', scopeFlag, '--columns=ref']);
            if (verify.ok && flatpakRefInUpdates(verify.stdout, ref, target.id)) {
                return {
                    ok: false,
                    cancelled: false,
                    message: `The update finished, but ${appName} still has an update listed.`,
                };
            }
            return { ok: true, cancelled: false, message: `${appName} updated.` };
        }

        const newId = plan?.newId;
        if (!newId)
            return { ok: false, cancelled: false, message: 'No update package ID' };

        onProgress?.(null, 'Waiting for authorization…');
        const res = await runPkTx(
            'UpdatePackages',
            new GLib.Variant('(tas)', [PK_TX_FLAG_ONLY_TRUSTED, [newId]]),
            { onProgress }
        );
        if (res.exit !== PK_EXIT_SUCCESS)
            return pkTxErrorResult(res, 'Update cancelled');

        let verifiedVersion = plan.newVersion || '';
        const verifyPath = plan.verifyPath || target.path;
        if (verifyPath) {
            try {
                const nowId = await searchFilesOnce(verifyPath);
                if (nowId) {
                    const nowVer = nowId.split(';')[1] || '';
                    if (plan.currentVersion && nowVer === plan.currentVersion && plan.newVersion !== plan.currentVersion) {
                        return {
                            ok: false,
                            cancelled: false,
                            message: `The update finished, but ${appName} is still at version ${nowVer}.`,
                        };
                    }
                    if (nowVer)
                        verifiedVersion = nowVer;
                }
            } catch {
                // Ignore verification lookup errors if UpdatePackages succeeded.
            }
        }

        return {
            ok: true,
            cancelled: false,
            message: verifiedVersion
                ? `${appName} updated to ${verifiedVersion}.`
                : `${appName} updated.`,
        };
    } catch (e) {
        const msg = formatPkError(e);
        if (/RefusedByPolicy|NotAuthorized/i.test(msg))
            return { ok: false, cancelled: true, message: 'Update cancelled' };
        return { ok: false, cancelled: false, message: msg };
    }
}

export function cleanupAfterUninstall(app) {
    for (const fn of [
        () => resetOverride(app),
        () => setAutostart(app, false),
        () => setShortcut(app, null),
    ]) {
        try {
            fn();
        } catch {
            // Cleanup failures must not mark the uninstall as failed.
        }
    }
}

export async function getProperties(app) {
    const id = appId(app);
    const name = app?.get_name?.() || id;
    const source = getSource(app);
    const path = appDesktopPath(app) || '—';
    const detectPath = path !== '—' && isOverrideMarker(path) ? findOriginalDesktop(id) || path : path;
    const cmd = getCleanCommand(app) || '—';
    const categories = app?.app_info?.get_categories?.()?.split(';').filter(Boolean).join(', ') || '—';

    let pkg = '—';
    let version = '—';

    if (source === 'flatpak' || app?.app_info?.has_key?.('X-Flatpak')) {
        const ref = flatpakId(app);
        pkg = ref;
        const info = await runAsync(['flatpak', 'info', ref]);
        if (info.ok) {
            const m = info.stdout.match(/^\s*Version:\s*(.+)$/m);
            if (m)
                version = m[1].trim();
        }
    } else if ((source === 'system' || isOverrideMarker(path)) && detectPath !== '—') {
        const dpkg = await runAsync(['dpkg', '-S', detectPath]);
        if (dpkg.ok) {
            const firstLine = dpkg.stdout.trim().split('\n')[0] || '';
            const sep = firstLine.indexOf(': ');
            if (sep > 0) {
                pkg = firstLine.slice(0, sep).trim();
                const q = await runAsync(['dpkg-query', '-W', '-f=${Version}', pkg]);
                if (q.ok && q.stdout.trim())
                    version = q.stdout.trim();
            }
        }
    }

    return [
        ['Name', name],
        ['ID', id],
        ['Source', source],
        ['Package', pkg],
        ['Version', version],
        ['Command', cmd],
        ['Desktop File', path],
        ['Categories', categories],
    ];
}

export function getRecentFiles(app, limit = 10) {
    const xbelPath = GLib.build_filenamev([GLib.get_user_data_dir(), 'recently-used.xbel']);
    if (!GLib.file_test(xbelPath, GLib.FileTest.EXISTS))
        return [];

    const bm = new GLib.BookmarkFile();
    try {
        bm.load_from_file(xbelPath);
    } catch {
        return [];
    }

    const targets = new Set(candidateNames(app).map(s => s.toLowerCase()));
    const rawName = app?.app_info?.get_string?.('Name')?.trim().toLowerCase();
    if (rawName)
        targets.add(rawName);
    if (app?.app_info?.has_key?.('X-Flatpak'))
        targets.add(flatpakId(app).toLowerCase());

    const items = [];
    for (const uri of bm.get_uris()) {
        let apps;
        try {
            apps = bm.get_applications(uri);
        } catch {
            continue;
        }
        if (!apps.some(a => targets.has(a.toLowerCase())))
            continue;

        if (uri.startsWith('file://') && !Gio.File.new_for_uri(uri).query_exists(null))
            continue;

        let ts = 0;
        for (const fn of ['get_visited_date_time', 'get_modified_date_time', 'get_added_date_time']) {
            try {
                const dt = bm[fn](uri);
                if (dt) {
                    ts = dt.to_unix();
                    break;
                }
            } catch {
                // Timestamp attribute absent on bookmark entry.
            }
        }

        let name = null;
        try {
            name = bm.get_title(uri);
        } catch {
            // Bookmark title absent; fall back to basename.
        }
        if (!name) {
            const localPath = uri.startsWith('file://') ? Gio.File.new_for_uri(uri).get_path() : null;
            name = localPath ? GLib.path_get_basename(localPath) : decodeURIComponent(uri.split('/').pop() || uri);
        }

        items.push({ uri, name, ts });
    }

    items.sort((a, b) => b.ts - a.ts);
    return items.slice(0, limit).map(({ uri, name }) => ({ uri, name }));
}

export function forceQuit(pids) {
    const valid = (pids || []).filter(p => Number.isInteger(p) && p > 0);
    if (valid.length === 0)
        return;
    const proc = Gio.Subprocess.new(
        ['kill', '-9', ...valid.map(String)],
        Gio.SubprocessFlags.STDERR_PIPE
    );
    if (!proc.wait_check(null))
        throw new Error(`Failed to force quit PIDs: ${valid.join(', ')}`);
}
