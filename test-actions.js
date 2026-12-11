import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

function assert(cond, msg) {
    if (!cond)
        throw new Error(`Assertion failed: ${msg}`);
}

function assertEq(actual, expected, msg) {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e)
        throw new Error(`Assertion failed (${msg}): expected ${e}, got ${a}`);
}

function makeFakeApp(desktopPath, id) {
    const appInfo = Gio.DesktopAppInfo.new_from_filename(desktopPath);
    if (!appInfo)
        throw new Error(`Failed to load DesktopAppInfo from ${desktopPath}`);
    return {
        get_id: () => id || GLib.path_get_basename(desktopPath),
        get_name: () => appInfo.get_name(),
        app_info: appInfo,
    };
}

const tmpRoot = GLib.dir_make_tmp('appgrid-menu-plus-test-XXXXXX');
const fakeHome = GLib.build_filenamev([tmpRoot, 'home']);
const fakeData = GLib.build_filenamev([fakeHome, '.local', 'share']);
const fakeConfig = GLib.build_filenamev([fakeHome, '.config']);
const fakeCache = GLib.build_filenamev([fakeHome, '.cache']);
const fakeDesktop = GLib.build_filenamev([fakeHome, 'Desktop']);

GLib.mkdir_with_parents(fakeDesktop, 0o755);
GLib.setenv('HOME', fakeHome, true);
GLib.setenv('XDG_DATA_HOME', fakeData, true);
GLib.setenv('XDG_CONFIG_HOME', fakeConfig, true);
GLib.setenv('XDG_CACHE_HOME', fakeCache, true);
GLib.setenv('XDG_DATA_DIRS', `${tmpRoot}/sys:/usr/local/share:/usr/share`, true);
GLib.setenv('GSETTINGS_BACKEND', 'memory', true);

const actions = await import('./appgrid-menu-plus@local/actions.js');

try {
    const origDir = GLib.build_filenamev([tmpRoot, 'sys', 'applications']);
    GLib.mkdir_with_parents(origDir, 0o755);

    // 1. getCleanCommand
    const flatpakDesktopDir = GLib.build_filenamev([tmpRoot, 'var', 'lib', 'flatpak', 'exports', 'share', 'applications']);
    GLib.mkdir_with_parents(flatpakDesktopDir, 0o755);
    const flatpakDesktop = GLib.build_filenamev([flatpakDesktopDir, 'org.example.FlatApp.desktop']);
    GLib.file_set_contents(flatpakDesktop, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=FlatApp',
        'Exec=/usr/bin/flatpak run --branch=stable --file-forwarding org.example.FlatApp @@u %U @@',
        'Icon=org.example.FlatApp',
        'X-Flatpak=org.example.FlatApp',
        'Categories=Utility;',
    ].join('\n') + '\n');
    const flatApp = makeFakeApp(flatpakDesktop, 'org.example.FlatApp.desktop');
    assertEq(
        actions.getCleanCommand(flatApp),
        '/usr/bin/flatpak run --branch=stable --file-forwarding org.example.FlatApp',
        'flatpak @@u %U @@ cleanup'
    );
    assertEq(actions.getSource(flatApp), 'flatpak', 'getSource flatpak');

    const sysDesktop = GLib.build_filenamev([origDir, 'org.example.Sample.desktop']);
    GLib.file_set_contents(sysDesktop, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Sample App',
        'Name[en_US]=Sample App US',
        'Comment=Original comment',
        'Exec=/usr/bin/true --flag "%F" %i %c %k %%',
        'Icon=sample-icon',
        'Categories=Development;Utility;',
    ].join('\n') + '\n');
    const sysApp = makeFakeApp(sysDesktop, 'org.example.Sample.desktop');
    assertEq(
        actions.getCleanCommand(sysApp),
        '/usr/bin/true --flag %',
        'standard field codes and %% cleanup'
    );
    assertEq(actions.getSource(sysApp), 'system', 'getSource system');

    // 2. setOverride -> resetOverride round trip (marker file)
    const overridePath = actions.setOverride(sysApp, { Name: 'Renamed App', Icon: 'new-icon' });
    assert(GLib.file_test(overridePath, GLib.FileTest.EXISTS), 'override file created');
    const overriddenInfo = Gio.DesktopAppInfo.new_from_filename(overridePath);
    assertEq(overriddenInfo.get_name(), 'Renamed App', 'Name override applied (even with localized keys)');
    assertEq(overriddenInfo.get_string('Icon'), 'new-icon', 'Icon override applied');
    assertEq(overriddenInfo.get_string('Comment'), 'Original comment', 'other keys preserved');
    assertEq(overriddenInfo.get_boolean('X-AppGridMenuPlus'), true, 'marker key added');

    assertEq(actions.resetOverride(sysApp), true, 'resetOverride deletes marker file');
    assert(!GLib.file_test(overridePath, GLib.FileTest.EXISTS), 'override file removed on reset');
    assertEq(actions.resetOverride(sysApp), false, 'second resetOverride returns false');

    // 3. Data safety: non-ours local .desktop edited in place, never gets marker, never deleted
    const localAppsDir = GLib.build_filenamev([fakeData, 'applications']);
    GLib.mkdir_with_parents(localAppsDir, 0o755);
    const nonOursPath = GLib.build_filenamev([localAppsDir, 'user.custom.App.desktop']);
    GLib.file_set_contents(nonOursPath, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=User Custom App',
        'Comment=Keep me',
        'Exec=/usr/bin/true',
        'Icon=user-icon',
    ].join('\n') + '\n');
    const nonOursApp = makeFakeApp(nonOursPath, 'user.custom.App.desktop');
    assertEq(actions.getSource(nonOursApp), 'local', 'getSource local');
    actions.setOverride(nonOursApp, { NoDisplay: true });
    const nonOursKf = new GLib.KeyFile();
    nonOursKf.load_from_file(nonOursPath, GLib.KeyFileFlags.NONE);
    assert(!nonOursKf.get_keys('Desktop Entry')[0].includes('X-AppGridMenuPlus'), 'non-ours file never gets marker');
    assertEq(nonOursKf.get_string('Desktop Entry', 'Comment'), 'Keep me', 'non-ours keys kept');
    assertEq(nonOursKf.get_boolean('Desktop Entry', 'NoDisplay'), true, 'NoDisplay set in place');
    actions.unhide(nonOursPath);
    assert(GLib.file_test(nonOursPath, GLib.FileTest.EXISTS), 'unhide never deletes non-ours file');
    assertEq(actions.resetOverride(nonOursApp), true, 'resetOverride removes NoDisplay on non-ours');
    assert(GLib.file_test(nonOursPath, GLib.FileTest.EXISTS), 'resetOverride never deletes non-ours file');

    // 4. listHiddenApps & unhide (marker file)
    actions.setOverride(sysApp, { NoDisplay: true });
    const hidden = actions.listHiddenApps();
    assertEq(hidden.length, 1, 'listHiddenApps finds 1 hidden app');
    assertEq(hidden[0].id, 'org.example.Sample.desktop', 'hidden app id matches');
    actions.unhide(hidden[0].path);
    assert(!GLib.file_test(hidden[0].path, GLib.FileTest.EXISTS), 'unhide deletes pure-hide marker file');
    assertEq(actions.listHiddenApps().length, 0, 'listHiddenApps empty after unhide');

    // unhide keeps file if Name/Icon was customized
    const hiddenCustomPath = actions.setOverride(sysApp, { Name: 'Custom Hidden', NoDisplay: true });
    assertEq(actions.listHiddenApps().length, 1, 'customized hidden app listed');
    actions.unhide(hiddenCustomPath);
    assert(GLib.file_test(hiddenCustomPath, GLib.FileTest.EXISTS), 'unhide keeps customized marker file');
    const unhiddenKf = new GLib.KeyFile();
    unhiddenKf.load_from_file(hiddenCustomPath, GLib.KeyFileFlags.NONE);
    assertEq(unhiddenKf.get_boolean('Desktop Entry', 'NoDisplay'), false, 'unhide sets NoDisplay=false');
    actions.resetOverride(sysApp);

    // 5. Autostart toggle
    assertEq(actions.isAutostart(sysApp), false, 'autostart initially false');
    actions.setAutostart(sysApp, true);
    assertEq(actions.isAutostart(sysApp), true, 'autostart enabled');
    actions.setAutostart(sysApp, false);
    assertEq(actions.isAutostart(sysApp), false, 'autostart disabled');
    const autostartFile = GLib.build_filenamev([fakeConfig, 'autostart', 'org.example.Sample.desktop']);
    assert(!GLib.file_test(autostartFile, GLib.FileTest.EXISTS), 'autostart marker file deleted on disable');

    // 6. addToDesktop
    const desktopCopy = actions.addToDesktop(sysApp);
    assert(GLib.file_test(desktopCopy, GLib.FileTest.EXISTS), 'desktop shortcut copied');
    const mode = Gio.File.new_for_path(desktopCopy)
        .query_info('unix::mode', Gio.FileQueryInfoFlags.NONE, null)
        .get_attribute_uint32('unix::mode');
    assert((mode & 0o755) === 0o755, 'desktop shortcut executable (0755)');

    // 7. Data/Cache dirs and trashPath
    const appDataDir = GLib.build_filenamev([fakeConfig, 'org.example.Sample']);
    const appCacheDir = GLib.build_filenamev([fakeCache, 'org.example.Sample']);
    GLib.mkdir_with_parents(appDataDir, 0o755);
    GLib.mkdir_with_parents(appCacheDir, 0o755);
    GLib.file_set_contents(GLib.build_filenamev([appCacheDir, 'cache.bin']), '123');
    assertEq(actions.getDataDirs(sysApp), [appDataDir], 'getDataDirs finds matching dir');
    assertEq(actions.getCacheDir(sysApp), appCacheDir, 'getCacheDir finds matching dir');
    actions.trashPath(appCacheDir);
    assert(!GLib.file_test(appCacheDir, GLib.FileTest.EXISTS), 'trashPath moved cache dir to trash');

    // 8. getRecentFiles
    const recentFile1 = GLib.build_filenamev([tmpRoot, 'old.txt']);
    const recentFile2 = GLib.build_filenamev([tmpRoot, 'new.txt']);
    const missingFile = GLib.build_filenamev([tmpRoot, 'missing.txt']);
    GLib.file_set_contents(recentFile1, 'a');
    GLib.file_set_contents(recentFile2, 'b');
    const xbel = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<xbel version="1.0" xmlns:bookmark="http://www.freedesktop.org/standards/desktop-bookmarks">',
        `  <bookmark href="${Gio.File.new_for_path(recentFile1).get_uri()}" visited="2025-01-01T10:00:00Z">`,
        '    <info><metadata owner="http://freedesktop.org"><bookmark:applications>',
        '      <bookmark:application name="org.example.Sample" exec="true %u" count="1"/>',
        '    </bookmark:applications></metadata></info>',
        '  </bookmark>',
        `  <bookmark href="${Gio.File.new_for_path(missingFile).get_uri()}" visited="2025-01-03T10:00:00Z">`,
        '    <info><metadata owner="http://freedesktop.org"><bookmark:applications>',
        '      <bookmark:application name="org.example.Sample" exec="true %u" count="1"/>',
        '    </bookmark:applications></metadata></info>',
        '  </bookmark>',
        `  <bookmark href="${Gio.File.new_for_path(recentFile2).get_uri()}" visited="2025-01-02T10:00:00Z">`,
        '    <title>Newest File</title>',
        '    <info><metadata owner="http://freedesktop.org"><bookmark:applications>',
        '      <bookmark:application name="Sample App" exec="sample-app %u" count="1"/>',
        '    </bookmark:applications></metadata></info>',
        '  </bookmark>',
        '</xbel>',
    ].join('\n');
    GLib.file_set_contents(GLib.build_filenamev([fakeData, 'recently-used.xbel']), xbel);
    const recent = actions.getRecentFiles(sysApp, 10);
    assertEq(recent.length, 2, 'getRecentFiles skips missing file');
    assertEq(recent[0].name, 'Newest File', 'getRecentFiles sorted newest first');
    assertEq(recent[1].name, 'old.txt', 'getRecentFiles falls back to basename');

    // 9. Folders & Shortcuts (safe under GSETTINGS_BACKEND=memory)
    const folderId = actions.createFolder('Dev Tools', 'org.example.Sample.desktop');
    assertEq(actions.folderOf('org.example.Sample.desktop'), folderId, 'folderOf finds created folder');
    assert(actions.listFolders().some(f => f.id === folderId && f.name === 'Dev Tools'), 'listFolders includes created folder');
    const folder2 = actions.createFolder('Other', null);
    actions.moveToFolder('org.example.Sample.desktop', folder2);
    assertEq(actions.folderOf('org.example.Sample.desktop'), folder2, 'moveToFolder updates membership');
    actions.removeFromFolder('org.example.Sample.desktop');
    assertEq(actions.folderOf('org.example.Sample.desktop'), null, 'removeFromFolder clears membership');

    assertEq(actions.getShortcut('org.example.Sample.desktop'), null, 'shortcut initially null');
    actions.setShortcut(sysApp, '<Super><Shift>t');
    assertEq(actions.getShortcut('org.example.Sample.desktop'), '<Super><Shift>t', 'shortcut set');
    actions.setShortcut(sysApp, null);
    assertEq(actions.getShortcut('org.example.Sample.desktop'), null, 'shortcut cleared');

    // 10. Uninstall target detection, planRemoval, removeApp, and cleanup (hermetic with stubbed runners)
    const userFlatpakDir = GLib.build_filenamev([fakeData, 'flatpak', 'exports', 'share', 'applications']);
    GLib.mkdir_with_parents(userFlatpakDir, 0o755);
    const userFlatpakDesktop = GLib.build_filenamev([userFlatpakDir, 'org.example.UserFlat.desktop']);
    GLib.file_set_contents(userFlatpakDesktop, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=UserFlat',
        'Exec=/usr/bin/flatpak run org.example.UserFlat',
        'X-Flatpak=org.example.UserFlat',
    ].join('\n') + '\n');
    const userFlatApp = makeFakeApp(userFlatpakDesktop, 'org.example.UserFlat.desktop');

    // Symlinked Flatpak export for exact app/<id>/<arch>/<branch> ref parsing
    const flatpakRealExportDir = GLib.build_filenamev([
        tmpRoot, 'var', 'lib', 'flatpak', 'app', 'org.example.FlatRef', 'x86_64', 'stable', 'deadbeef', 'export', 'share', 'applications',
    ]);
    GLib.mkdir_with_parents(flatpakRealExportDir, 0o755);
    const flatpakRealDesktop = GLib.build_filenamev([flatpakRealExportDir, 'org.example.FlatRef.desktop']);
    GLib.file_set_contents(flatpakRealDesktop, [
        '[Desktop Entry]',
        'Type=Application',
        'Name=FlatRef',
        'Exec=/usr/bin/flatpak run org.example.FlatRef',
        'X-Flatpak=org.example.FlatRef',
    ].join('\n') + '\n');
    const flatpakExportLink = GLib.build_filenamev([flatpakDesktopDir, 'org.example.FlatRef.desktop']);
    Gio.File.new_for_path(flatpakExportLink).make_symbolic_link(flatpakRealDesktop, null);
    const flatRefApp = makeFakeApp(flatpakExportLink, 'org.example.FlatRef.desktop');

    const spawned = [];
    let mockRun = async argv => {
        spawned.push(argv);
        if (argv[0] === 'flatpak' && argv[1] === 'info')
            return { ok: false, status: 1, stdout: '', stderr: 'not installed' };
        return { ok: true, status: 0, stdout: '', stderr: '' };
    };
    const pkCalls = [];
    let mockPkTx = async (method, params, opts) => {
        pkCalls.push({ method, args: params.deep_unpack(), opts });
        return { exit: 1, packages: [], errors: [] };
    };
    actions._setTestRunners(async argv => mockRun(argv), (m, p, o) => mockPkTx(m, p, o));

    try {
        // getUninstallTarget path rules (sync)
        const userFlatTarget = actions.getUninstallTarget(userFlatApp);
        assertEq(userFlatTarget, {
            kind: 'flatpak',
            label: 'Uninstall…',
            id: 'org.example.UserFlat',
            ref: 'org.example.UserFlat',
            name: 'UserFlat',
            path: userFlatpakDesktop,
            isUser: true,
        }, 'user flatpak uninstall target (fallback bare id)');

        const sysFlatTarget = actions.getUninstallTarget(flatApp);
        assertEq(sysFlatTarget, {
            kind: 'flatpak',
            label: 'Uninstall…',
            id: 'org.example.FlatApp',
            ref: 'org.example.FlatApp',
            name: 'FlatApp',
            path: flatpakDesktop,
            isUser: false,
        }, 'system flatpak uninstall target');

        const flatRefTarget = actions.getUninstallTarget(flatRefApp);
        assertEq(flatRefTarget.ref, 'app/org.example.FlatRef/x86_64/stable', 'flatpak exact ref parsed from symlink');

        // 6e. AppImage under $HOME -> kind appimage, trashes launcher + AppImage
        const homeAppImageBin = GLib.build_filenamev([fakeHome, 'Applications', 'MyApp.AppImage']);
        GLib.mkdir_with_parents(GLib.path_get_dirname(homeAppImageBin), 0o755);
        GLib.file_set_contents(homeAppImageBin, '#!/bin/sh\n');
        GLib.chmod(homeAppImageBin, 0o755);
        const appImageLauncher = GLib.build_filenamev([localAppsDir, 'my-appimage.desktop']);
        GLib.file_set_contents(appImageLauncher, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=My AppImage',
            `Exec=${homeAppImageBin}`,
        ].join('\n') + '\n');
        const appImageApp = makeFakeApp(appImageLauncher, 'my-appimage.desktop');
        const appImageTarget = actions.getUninstallTarget(appImageApp);
        assertEq(appImageTarget, {
            kind: 'launcher',
            label: 'Uninstall…',
            id: 'my-appimage',
            name: 'My AppImage',
            path: appImageLauncher,
        }, 'local AppImage launcher target');
        const appImagePlan = await actions.planRemoval(appImageTarget);
        assertEq(appImagePlan.kind, 'appimage', '6e planRemoval detects appimage');
        const appImageRes = await actions.removeApp(appImageTarget, appImagePlan);
        assertEq(appImageRes.ok, true, '6e appimage removeApp succeeds');
        assert(!GLib.file_test(appImageLauncher, GLib.FileTest.EXISTS), '6e launcher trashed');
        assert(!GLib.file_test(homeAppImageBin, GLib.FileTest.EXISTS), '6e AppImage binary trashed');

        // 6f. Plain local launcher (tarball under $HOME vs web app)
        const tarballDir = GLib.build_filenamev([fakeHome, '.tarball-installations', 'zen']);
        GLib.mkdir_with_parents(tarballDir, 0o755);
        const zenBin = GLib.build_filenamev([tarballDir, 'zen']);
        GLib.file_set_contents(zenBin, '#!/bin/sh\n');
        GLib.chmod(zenBin, 0o755);
        const zenLauncher = GLib.build_filenamev([localAppsDir, 'zen.desktop']);
        GLib.file_set_contents(zenLauncher, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Zen',
            `Exec=${zenBin}`,
        ].join('\n') + '\n');
        const zenTarget = actions.getUninstallTarget(makeFakeApp(zenLauncher, 'zen.desktop'));
        const zenPlan = await actions.planRemoval(zenTarget);
        assertEq(zenPlan.kind, 'launcher', '6f tarball stays launcher');
        assert(zenPlan.notes.some(n => n.includes(tarballDir)), '6f tarball notes program files dir');
        const zenRes = await actions.removeApp(zenTarget, zenPlan);
        assertEq(zenRes.ok, true, '6f launcher removeApp succeeds');
        assert(!GLib.file_test(zenLauncher, GLib.FileTest.EXISTS), '6f launcher trashed');
        assert(GLib.file_test(zenBin, GLib.FileTest.EXISTS), '6f tarball binary untouched');

        const webAppLauncher = GLib.build_filenamev([localAppsDir, 'WebApp-Test123.desktop']);
        GLib.file_set_contents(webAppLauncher, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=WhatsApp',
            'Exec=/usr/bin/firefox --app=https://web.whatsapp.com',
        ].join('\n') + '\n');
        const webAppPlan = await actions.planRemoval(actions.getUninstallTarget(makeFakeApp(webAppLauncher, 'WebApp-Test123.desktop')));
        assertEq(webAppPlan.kind, 'launcher', '6f web app is launcher');
        assert(!webAppPlan.notes.some(n => n.includes('Program files')), '6f web app skips program files note');

        // 6b. Steam game (steam & xdg-open)
        const steamLauncher = GLib.build_filenamev([localAppsDir, 'Hollow Knight.desktop']);
        GLib.file_set_contents(steamLauncher, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Hollow Knight',
            'Exec=xdg-open steam://rungameid/367520',
        ].join('\n') + '\n');
        const steamTarget = actions.getUninstallTarget(makeFakeApp(steamLauncher, 'Hollow Knight.desktop'));
        const steamPlan = await actions.planRemoval(steamTarget);
        assertEq(steamPlan.kind, 'steam', '6b detects steam game');
        assertEq(steamPlan.ids, ['367520'], '6b extracts steam game ID');
        assert(steamPlan.notes.some(n => n.includes('Steam will ask you to confirm')), '6b steam note present');
        spawned.length = 0;
        const steamRes = await actions.removeApp(steamTarget, steamPlan);
        assertEq(steamRes.ok, true, '6b steam removeApp succeeds');
        assertEq(spawned[0], ['steam', 'steam://uninstall/367520'], '6b runs steam uninstall URI');
        assert(!GLib.file_test(steamLauncher, GLib.FileTest.EXISTS), '6b steam launcher trashed');

        // 6d. Bundled uninstaller (spyder-6 & mako patterns; uninstaller itself stays launcher)
        const spyderLauncher = GLib.build_filenamev([localAppsDir, 'spyder-6-spyder_spyder-6.desktop']);
        const spyderUninst = GLib.build_filenamev([localAppsDir, 'spyder-6-spyder-uninstaller_spyder-6-uninstaller.desktop']);
        GLib.file_set_contents(spyderLauncher, '[Desktop Entry]\nType=Application\nName=Spyder 6\nExec=/usr/bin/true spyder\n');
        GLib.file_set_contents(spyderUninst, '[Desktop Entry]\nType=Application\nName=Spyder 6 Uninstaller\nExec=/usr/bin/true uninstall\n');
        const spyderPlan = await actions.planRemoval(actions.getUninstallTarget(makeFakeApp(spyderLauncher, 'spyder-6-spyder_spyder-6.desktop')));
        assertEq(spyderPlan.kind, 'uninstaller', '6d spyder-6 resolves to uninstaller');
        assertEq(spyderPlan.ids, [spyderUninst], '6d spyder-6 uninstaller path');
        const spyderUninstPlan = await actions.planRemoval(actions.getUninstallTarget(makeFakeApp(spyderUninst, 'spyder-6-spyder-uninstaller_spyder-6-uninstaller.desktop')));
        assertEq(spyderUninstPlan.kind, 'launcher', '6d uninstaller itself gets plain launcher');
        const uninstRes = await actions.removeApp(actions.getUninstallTarget(makeFakeApp(spyderLauncher, 'spyder-6-spyder_spyder-6.desktop')), spyderPlan);
        assertEq(uninstRes, { ok: true, cancelled: false, message: "Started Spyder 6's uninstaller" }, '6d launches uninstaller .desktop');

        const makoLauncher = GLib.build_filenamev([localAppsDir, 'io.github.eugeniosegala.mako.desktop']);
        const makoUninst = GLib.build_filenamev([localAppsDir, 'io.github.eugeniosegala.mako.uninstaller.desktop']);
        GLib.file_set_contents(makoLauncher, '[Desktop Entry]\nType=Application\nName=MAKO\nExec=/usr/bin/true mako\n');
        GLib.file_set_contents(makoUninst, '[Desktop Entry]\nType=Application\nName=Uninstall MAKO\nExec=/usr/bin/true mako-uninstall\n');
        const makoPlan = await actions.planRemoval(actions.getUninstallTarget(makeFakeApp(makoLauncher, 'io.github.eugeniosegala.mako.desktop')));
        assertEq(makoPlan.kind, 'uninstaller', '6d mako resolves to uninstaller');
        assertEq(makoPlan.ids, [makoUninst], '6d mako uninstaller path');

        // 6c. Local launcher whose wrapped Exec binary belongs to a package (symlink -> realpath)
        const fakeUsrBin = GLib.build_filenamev([tmpRoot, 'usr', 'bin']);
        const fakeUsrLib = GLib.build_filenamev([tmpRoot, 'usr', 'lib', 'claude-desktop']);
        GLib.mkdir_with_parents(fakeUsrBin, 0o755);
        GLib.mkdir_with_parents(fakeUsrLib, 0o755);
        const realClaudeBin = GLib.build_filenamev([fakeUsrLib, 'claude-desktop']);
        GLib.file_set_contents(realClaudeBin, '#!/bin/sh\n');
        GLib.chmod(realClaudeBin, 0o755);
        const linkClaudeBin = GLib.build_filenamev([fakeUsrBin, 'claude-desktop']);
        Gio.File.new_for_path(linkClaudeBin).make_symbolic_link(realClaudeBin, null);
        GLib.setenv('PATH', `${fakeUsrBin}:${GLib.getenv('PATH') || '/usr/bin:/bin'}`, true);

        const claudeLocal = GLib.build_filenamev([localAppsDir, 'org.example.LocalWrapped.desktop']);
        GLib.file_set_contents(claudeLocal, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=LocalWrapped',
            'Exec=env -S "FOO=1 sh -c \'exec claude-desktop\'" --flag',
        ].join('\n') + '\n');
        const claudeTarget = actions.getUninstallTarget(makeFakeApp(claudeLocal, 'org.example.LocalWrapped.desktop'));
        assertEq(claudeTarget.kind, 'launcher', '6c getUninstallTarget stays sync launcher');
        mockPkTx = async (method, params) => {
            const args = params.deep_unpack();
            if (method === 'SearchFiles') {
                const p = args[1][0];
                return {
                    exit: 1,
                    packages: p === realClaudeBin
                        ? [{ info: 1, packageId: 'claude-desktop;1.0;amd64;installed', summary: '' }]
                        : [],
                    errors: [],
                };
            }
            if (method === 'RemovePackages') {
                return {
                    exit: 1,
                    packages: [{ info: 13, packageId: 'claude-desktop;1.0;amd64;installed', summary: '' }],
                    errors: [],
                };
            }
            return { exit: 1, packages: [], errors: [] };
        };
        const claudePlan = await actions.planRemoval(claudeTarget);
        assertEq(claudePlan.kind, 'package', '6c resolves local launcher to package via Exec realpath');
        assertEq(claudePlan.packages, ['claude-desktop 1.0'], '6c package identified');
        assert(claudePlan.notes.some(n => n.includes(claudeLocal)), '6c notes local launcher will be trashed');
        // Verify-after-success: SearchFiles returns empty after remove
        let removedClaude = false;
        mockPkTx = async method => {
            if (method === 'RemovePackages') {
                removedClaude = true;
                return { exit: 1, packages: [], errors: [] };
            }
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: removedClaude ? [] : [{ info: 1, packageId: 'claude-desktop;1.0;amd64;installed', summary: '' }],
                    errors: [],
                };
            }
            return { exit: 1, packages: [], errors: [] };
        };
        const claudeRm = await actions.removeApp(claudeTarget, claudePlan);
        assertEq(claudeRm.ok, true, '6c removeApp succeeds');
        assert(!GLib.file_test(claudeLocal, GLib.FileTest.EXISTS), '6c local launcher trashed on package removal');

        // 6a. Shadowing override: local non-marker .desktop shadowing system .desktop -> trashed on success
        const shadowPath = GLib.build_filenamev([localAppsDir, 'org.example.Sample.desktop']);
        GLib.file_set_contents(shadowPath, '[Desktop Entry]\nType=Application\nName=Shadow Sample\nExec=/usr/bin/true\n');
        const shadowTarget = actions.getUninstallTarget(makeFakeApp(shadowPath, 'org.example.Sample.desktop'));
        assertEq(shadowTarget.kind, 'package', '6a shadow override resolves to system package');
        assertEq(shadowTarget.path, sysDesktop, '6a uses system desktop path');
        assertEq(shadowTarget.shadowPath, shadowPath, '6a records shadowPath');
        mockPkTx = async method => {
            if (method === 'RemovePackages')
                return { exit: 1, packages: [], errors: [] };
            return { exit: 1, packages: [], errors: [] };
        };
        const shadowRm = await actions.removeApp(shadowTarget, { kind: 'package', ids: ['sample;1.0;amd64;installed'], verifyPath: sysDesktop });
        assertEq(shadowRm.ok, true, '6a shadow removeApp succeeds');
        assert(!GLib.file_test(shadowPath, GLib.FileTest.EXISTS), '6a local shadow override trashed');

        // 6a. Shadowing override of protected app -> still protected
        const consoleShadow = GLib.build_filenamev([localAppsDir, 'org.gnome.Console.desktop']);
        GLib.file_set_contents(consoleShadow, '[Desktop Entry]\nType=Application\nName=Console\nExec=kgx\n');
        assertEq(
            actions.getUninstallTarget(makeFakeApp(consoleShadow, 'org.gnome.Console.desktop')).kind,
            'protected',
            '6a protected app stays protected even with local shadow'
        );

        // System app + marker override resolving original path
        const sysTarget = actions.getUninstallTarget(sysApp);
        assertEq(sysTarget, {
            kind: 'package',
            label: 'Uninstall…',
            id: 'org.example.Sample',
            name: sysApp.get_name(),
            path: sysDesktop,
        }, 'system app detected as package');

        const renamedPath = actions.setOverride(sysApp, { Name: 'Renamed Sample' });
        const renamedApp = makeFakeApp(renamedPath, 'org.example.Sample.desktop');
        assertEq(actions.getUninstallTarget(renamedApp), {
            kind: 'package',
            label: 'Uninstall…',
            id: 'org.example.Sample',
            name: 'Renamed Sample',
            path: sysDesktop,
        }, 'marker override resolves original path');

        // Ordinary gnome-*.desktop is NOT blocked by path prefix anymore
        const gnomeToolDesktop = GLib.build_filenamev([origDir, 'gnome-sample-tool.desktop']);
        GLib.file_set_contents(gnomeToolDesktop, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=GNOME Sample Tool',
            'Exec=/usr/bin/true',
        ].join('\n') + '\n');
        const gnomeToolApp = makeFakeApp(gnomeToolDesktop, 'gnome-sample-tool.desktop');
        assertEq(actions.getUninstallTarget(gnomeToolApp).kind, 'package', 'ordinary gnome-*.desktop is package, not protected');

        // Protected app IDs
        for (const protId of ['org.gnome.Nautilus.desktop', 'org.gnome.Ptyxis.desktop', 'org.gnome.Console.desktop']) {
            const pTarget = actions.getUninstallTarget({
                get_id: () => protId,
                get_name: () => protId,
                app_info: sysApp.app_info,
            });
            assertEq(pTarget.kind, 'protected', `protected ID: ${protId}`);
            assertEq(pTarget.label, 'Uninstall (System App)', `protected label: ${protId}`);
        }

        // Unknown target when no path exists
        assertEq(actions.getUninstallTarget({
            get_id: () => 'missing.app.desktop',
            get_name: () => 'Missing',
            app_info: { get_filename: () => null, get_id: () => 'missing.app.desktop' },
        }), { kind: 'unknown', label: 'Uninstall', id: null, path: null }, 'no path returns unknown');

        // cleanupAfterUninstall removes marker override, autostart, and shortcut
        actions.setAutostart(sysApp, true);
        actions.setShortcut(sysApp, '<Super>k');
        actions.cleanupAfterUninstall(renamedApp);
        assert(!GLib.file_test(renamedPath, GLib.FileTest.EXISTS), 'cleanup removed marker override');
        assertEq(actions.isAutostart(sysApp), false, 'cleanup removed autostart');
        assertEq(actions.getShortcut('org.example.Sample.desktop'), null, 'cleanup removed shortcut');

        // Flatpak removeApp args: --user / --system, exact ref, never --delete-data
        const userFlatPlan = await actions.planRemoval(userFlatTarget);
        assertEq(userFlatPlan.packages, ['org.example.UserFlat'], 'planRemoval for user flatpak');
        const flatRefPlan = await actions.planRemoval(flatRefTarget);
        assertEq(flatRefPlan.ids, ['app/org.example.FlatRef/x86_64/stable'], 'planRemoval uses exact flatpak ref');
        spawned.length = 0;
        await actions.removeApp(userFlatTarget, userFlatPlan);
        assertEq(spawned[0], ['flatpak', 'uninstall', '-y', '--user', 'org.example.UserFlat'], 'user flatpak argv');
        assertEq(spawned[1], ['flatpak', 'info', '--user', 'org.example.UserFlat'], 'user flatpak verify argv');
        await actions.removeApp(flatRefTarget, flatRefPlan);
        assertEq(spawned[2], ['flatpak', 'uninstall', '-y', '--system', 'app/org.example.FlatRef/x86_64/stable'], 'system flatpak exact ref argv');

        // Verify-after-success failure for flatpak
        const prevRun2 = mockRun;
        mockRun = async argv => {
            if (argv[0] === 'flatpak' && argv[1] === 'info')
                return { ok: true, status: 0, stdout: 'installed', stderr: '' };
            return { ok: true, status: 0, stdout: '', stderr: '' };
        };
        const flatStill = await actions.removeApp(flatRefTarget, flatRefPlan);
        assertEq(flatStill, {
            ok: false,
            cancelled: false,
            message: 'The removal finished but FlatRef is still installed.',
        }, 'flatpak verify-after-success detects still-installed');
        mockRun = prevRun2;

        // Snap removeApp argv & exit 126 cancelled
        const prevRun = mockRun;
        mockRun = async argv => {
            spawned.push(argv);
            return { ok: false, status: 126, stdout: '', stderr: 'Request dismissed' };
        };
        spawned.length = 0;
        const snapCancel = await actions.removeApp({ kind: 'snap', id: 'hello' }, { packages: ['hello'] });
        assertEq(spawned[0], ['pkexec', 'snap', 'remove', 'hello'], 'snap remove argv');
        assertEq(snapCancel, { ok: false, cancelled: true, message: 'Uninstall cancelled' }, 'snap pkexec 126 cancelled');
        mockRun = prevRun;

        // 4. Symlinked system launcher -> retry SearchFiles on realpath
        const realNvidia = GLib.build_filenamev([tmpRoot, 'opt', 'nvidia', 'nvidia-settings.desktop']);
        GLib.mkdir_with_parents(GLib.path_get_dirname(realNvidia), 0o755);
        GLib.file_set_contents(realNvidia, '[Desktop Entry]\nType=Application\nName=NVIDIA\nExec=/usr/bin/true\n');
        const linkNvidia = GLib.build_filenamev([origDir, 'nvidia-settings.desktop']);
        Gio.File.new_for_path(linkNvidia).make_symbolic_link(realNvidia, null);
        const nvidiaTarget = actions.getUninstallTarget(makeFakeApp(linkNvidia, 'nvidia-settings.desktop'));
        pkCalls.length = 0;
        mockPkTx = async (method, params) => {
            const args = params.deep_unpack();
            pkCalls.push({ method, args });
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: args[1][0] === realNvidia
                        ? [{ info: 1, packageId: 'nvidia-settings-620;620.0;amd64;installed', summary: '' }]
                        : [],
                    errors: [],
                };
            }
            return {
                exit: 1,
                packages: [{ info: 13, packageId: 'nvidia-settings-620;620.0;amd64;installed', summary: '' }],
                errors: [],
            };
        };
        const nvidiaPlan = await actions.planRemoval(nvidiaTarget);
        assertEq(nvidiaPlan.packages, ['nvidia-settings-620 620.0'], 'symlinked launcher resolved via realpath');
        assertEq(pkCalls[0].args[1][0], linkNvidia, 'SearchFiles tries symlink path first');
        assertEq(pkCalls[1].args[1][0], realNvidia, 'SearchFiles retries on realpath');

        // 2. Meta package warning & ordinary extras warning (via fake dpkg-query)
        mockRun = async argv => {
            if (argv[0] === 'dpkg-query') {
                return {
                    ok: true,
                    status: 0,
                    stdout: [
                        'gnome-calculator\toptional\tno\tno\tgnome',
                        'pika-gnome-desktop\toptional\tno\tno\tmetapackages',
                        'helper-lib\toptional\tno\tno\tlibs',
                    ].join('\n') + '\n',
                    stderr: '',
                };
            }
            return { ok: true, status: 0, stdout: '', stderr: '' };
        };
        pkCalls.length = 0;
        mockPkTx = async (method, params) => {
            pkCalls.push({ method, args: params.deep_unpack() });
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: [{ info: 1, packageId: 'gnome-calculator;1:51.1-1;amd64;auto:_pika-pika-nest', summary: '' }],
                    errors: [],
                };
            }
            if (method === 'RemovePackages') {
                return {
                    exit: 1,
                    packages: [
                        { info: 13, packageId: 'gnome-calculator;1:51.1-1;amd64;manual:_pika-pika-nest', summary: '' },
                        { info: 13, packageId: 'pika-gnome-desktop;4.0.0-101pika11+b1;amd64;manual:_pika-pika-cockatiel', summary: '' },
                        { info: 13, packageId: 'helper-lib;1.2;amd64;auto:installed', summary: '' },
                    ],
                    errors: [],
                };
            }
            return { exit: 1, packages: [], errors: [] };
        };
        const simPlan = await actions.planRemoval(sysTarget);
        assertEq(simPlan.packages, [
            'gnome-calculator 1:51.1-1',
            'pika-gnome-desktop 4.0.0-101pika11+b1',
            'helper-lib 1.2',
        ], 'planRemoval formats simulate list');
        assertEq(simPlan.warnings, [
            "Also removes pika-gnome-desktop (a meta package; your apps stay, but desktop updates won't add new default apps).",
            'Also removes: helper-lib.',
        ], 'meta package warning and ordinary extras warning formatted');
        assertEq(pkCalls[0], { method: 'SearchFiles', args: [4, [sysDesktop]] }, 'SearchFiles uses INSTALLED filter and target path');
        assertEq(pkCalls[1], {
            method: 'RemovePackages',
            args: [4, ['gnome-calculator;1:51.1-1;amd64;auto:_pika-pika-nest'], true, false],
        }, 'RemovePackages simulate uses SIMULATE flag, allow_deps=true, autoremove=false');

        // 1. dpkg-query priority/essential/protected blocking + HARD_BLOCK_PACKAGES
        mockRun = async argv => {
            if (argv[0] === 'dpkg-query') {
                return {
                    ok: true,
                    status: 0,
                    stdout: [
                        'pika-baseos\trequired\tno\tno\tmetapackages',
                        'core-pkg\toptional\tyes\tno\tadmin',
                        'prot-pkg\toptional\tno\tyes\tadmin',
                        'imp-pkg\timportant\tno\tno\tutils',
                    ].join('\n') + '\n',
                    stderr: '',
                };
            }
            return { ok: true, status: 0, stdout: '', stderr: '' };
        };
        mockPkTx = async method => {
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: [{ info: 1, packageId: 'foo;1.0;amd64;installed', summary: '' }],
                    errors: [],
                };
            }
            return {
                exit: 1,
                packages: [
                    { info: 13, packageId: 'foo;1.0;amd64;installed', summary: '' },
                    { info: 13, packageId: 'pika-baseos;4.0;amd64;installed', summary: '' },
                    { info: 13, packageId: 'core-pkg;1.0;amd64;installed', summary: '' },
                    { info: 13, packageId: 'prot-pkg;1.0;amd64;installed', summary: '' },
                    { info: 13, packageId: 'imp-pkg;1.0;amd64;installed', summary: '' },
                    { info: 13, packageId: 'nautilus:amd64;51.0;amd64;installed', summary: '' },
                ],
                errors: [],
            };
        };
        const blockedPlan = await actions.planRemoval(sysTarget);
        assertEq(blockedPlan.blocked, [
            'pika-baseos', 'core-pkg', 'prot-pkg', 'imp-pkg', 'nautilus:amd64',
        ], 'dpkg-query and HARD_BLOCK_PACKAGES block critical packages');
        assert(blockedPlan.error.includes('pika-baseos is a required system package'), 'required reason named');
        assert(blockedPlan.error.includes('core-pkg is an essential system package'), 'essential reason named');
        assert(blockedPlan.error.includes('prot-pkg is a protected system package'), 'protected reason named');
        assert(blockedPlan.error.includes('imp-pkg is an important system package'), 'important reason named');
        mockRun = prevRun;

        // 3. Dependency error rewrite (and non-dep fallback)
        mockPkTx = async method => {
            if (method === 'SearchFiles')
                return { exit: 1, packages: [{ info: 1, packageId: 'pika-welcome;1.0;amd64;installed', summary: '' }], errors: [] };
            return {
                exit: 2,
                packages: [],
                errors: [{
                    code: 10,
                    details: 'The following packages have unmet dependencies:\n  pika-gnome-settings: Depends: pika-gnome-layouts but it is not going to be installed',
                }],
            };
        };
        const depErrPlan = await actions.planRemoval(sysTarget);
        assertEq(depErrPlan.error, "Can't remove this: pika-gnome-settings needs pika-gnome-layouts.", 'dependency error rewritten');

        // 5. Unowned system launcher (including dev launcher with env PYTHONPATH=... python3)
        const devSysDesktop = GLib.build_filenamev([origDir, 'dev-treasury.desktop']);
        GLib.file_set_contents(devSysDesktop, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Dev App',
            'Exec=env PYTHONPATH=/tmp/dev /usr/bin/python3 -m devapp',
        ].join('\n') + '\n');
        const searchedPaths = [];
        mockPkTx = async (_method, params) => {
            searchedPaths.push(params.deep_unpack()[1][0]);
            return { exit: 1, packages: [], errors: [] };
        };
        const devPlan = await actions.planRemoval(actions.getUninstallTarget(makeFakeApp(devSysDesktop, 'dev-treasury.desktop')));
        assertEq(searchedPaths, [devSysDesktop], 'interpreter Exec is not searched as package owner');
        assertEq(
            devPlan.error,
            `This app wasn't installed by a package manager, so it can't be removed from here. Launcher: ${devSysDesktop}`,
            'unowned system launcher reports friendly error'
        );

        // 10. PackageKit missing (ServiceUnknown / NameHasNoOwner)
        mockPkTx = async () => {
            throw new Error('GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name org.freedesktop.PackageKit was not provided');
        };
        const missingPkPlan = await actions.planRemoval(sysTarget);
        assertEq(
            missingPkPlan.error,
            "PackageKit isn't available, so system packages can't be removed from here.",
            'PackageKit ServiceUnknown rewritten cleanly'
        );

        // removeApp: package success, progress, & verify-after-success
        pkCalls.length = 0;
        const progressEvents = [];
        mockPkTx = async (method, params, opts) => {
            pkCalls.push({ method, args: params.deep_unpack() });
            if (method === 'RemovePackages')
                opts?.onProgress?.(0.5, 'Removing packages…');
            return { exit: 1, packages: [], errors: [] };
        };
        const okRes = await actions.removeApp(sysTarget, simPlan, (f, t) => progressEvents.push([f, t]));
        assertEq(okRes, { ok: true, cancelled: false, message: 'Application uninstalled' }, 'package removeApp succeeds');
        assertEq(pkCalls[0], {
            method: 'RemovePackages',
            args: [0, simPlan.ids, true, false],
        }, 'real RemovePackages uses flags=0, allow_deps=true, autoremove=false');
        assertEq(pkCalls[1], {
            method: 'SearchFiles',
            args: [4, [sysDesktop]],
        }, 'verify-after-success checks SearchFiles on same path');
        assert(progressEvents.some(([f, t]) => f === 0.5 && t === 'Removing packages…'), 'onProgress forwarded');

        // 9. verify-after-success detects package still installed
        mockPkTx = async method => {
            if (method === 'SearchFiles')
                return { exit: 1, packages: [{ info: 1, packageId: 'still;1.0;amd64;installed', summary: '' }], errors: [] };
            return { exit: 1, packages: [], errors: [] };
        };
        const stillPkg = await actions.removeApp(sysTarget, simPlan);
        assertEq(stillPkg, {
            ok: false,
            cancelled: false,
            message: `The removal finished but ${sysApp.get_name()} is still installed.`,
        }, 'package verify-after-success catches still-installed package');

        // removeApp: NOT_AUTHORIZED (48) error code -> cancelled
        mockPkTx = async () => ({
            exit: 2,
            packages: [],
            errors: [{ code: 48, details: 'Authorization failed' }],
        });
        assertEq(await actions.removeApp(sysTarget, simPlan), {
            ok: false,
            cancelled: true,
            message: 'Uninstall cancelled',
        }, 'ErrorCode 48 (NOT_AUTHORIZED) treated as cancelled');

        // removeApp: D-Bus RefusedByPolicy -> cancelled
        mockPkTx = async () => {
            throw new Error('GDBus.Error:org.freedesktop.PackageKit.Transaction.RefusedByPolicy: Not authorized');
        };
        assertEq(await actions.removeApp(sysTarget, simPlan), {
            ok: false,
            cancelled: true,
            message: 'Uninstall cancelled',
        }, 'D-Bus RefusedByPolicy treated as cancelled');

        // removeApp: real failure -> error details
        mockPkTx = async () => ({
            exit: 2,
            packages: [],
            errors: [{ code: 4, details: 'dpkg lock held' }],
        });
        assertEq(await actions.removeApp(sysTarget, simPlan), {
            ok: false,
            cancelled: false,
            message: 'dpkg lock held',
        }, 'PackageKit ErrorCode details returned on failure');

        // 11. Check for Updates & Update (package + flatpak + protected)
        const protPkgTarget = actions.getUpdateTarget({
            get_id: () => 'org.gnome.Nautilus.desktop',
            get_name: () => 'Files',
            app_info: sysApp.app_info,
        });
        assertEq(protPkgTarget.kind, 'package', 'getUpdateTarget includes protected system apps');
        assertEq(actions.getUpdateTarget(appImageApp), null, 'getUpdateTarget hides plain local launchers');

        // Package: RefreshCache fails (skipped with note), GetUpdates finds no update -> upToDate
        pkCalls.length = 0;
        mockPkTx = async (method, params) => {
            pkCalls.push({ method, args: params.deep_unpack() });
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: [{ info: 1, packageId: 'gnome-calculator;1:51.0-1;amd64;installed', summary: '' }],
                    errors: [],
                };
            }
            if (method === 'RefreshCache')
                return { exit: 2, packages: [], errors: [{ code: 48, details: 'Auth dismissed' }] };
            if (method === 'GetUpdates')
                return { exit: 1, packages: [], errors: [] };
            return { exit: 1, packages: [], errors: [] };
        };
        const upToDateRes = await actions.checkForUpdates(sysTarget);
        assertEq(upToDateRes.upToDate, true, 'package upToDate when GetUpdates has no match');
        assertEq(upToDateRes.currentVersion, '1:51.0-1', 'package currentVersion parsed');
        assert(upToDateRes.notes.some(n => n.includes('cached info')), 'RefreshCache failure recorded as note');
        assertEq(pkCalls.map(c => c.method), ['SearchFiles', 'RefreshCache', 'GetUpdates'], 'checkForUpdates PK call sequence');
        assertEq(pkCalls[1].args, [false], 'RefreshCache(false)');
        assertEq(pkCalls[2].args, [0], 'GetUpdates(0)');

        // Package: update available + SIMULATE extra packages + UpdatePackages(ONLY_TRUSTED) + verify version changed
        pkCalls.length = 0;
        let updatedCalc = false;
        mockPkTx = async (method, params, opts) => {
            const args = params.deep_unpack();
            pkCalls.push({ method, args });
            if (method === 'SearchFiles') {
                return {
                    exit: 1,
                    packages: [{
                        info: 1,
                        packageId: updatedCalc
                            ? 'gnome-calculator;1:51.1-1;amd64;installed'
                            : 'gnome-calculator;1:51.0-1;amd64;installed',
                        summary: '',
                    }],
                    errors: [],
                };
            }
            if (method === 'RefreshCache')
                return { exit: 1, packages: [], errors: [] };
            if (method === 'GetUpdates') {
                return {
                    exit: 1,
                    packages: [{ info: 5, packageId: 'gnome-calculator;1:51.1-1;amd64;pika', summary: 'Calculator' }],
                    errors: [],
                };
            }
            if (method === 'UpdatePackages') {
                if (args[0] === 4) {
                    return {
                        exit: 1,
                        packages: [
                            { info: 11, packageId: 'gnome-calculator;1:51.1-1;amd64;pika', summary: '' },
                            { info: 12, packageId: 'libcalc-common;2.0;amd64;pika', summary: '' },
                        ],
                        errors: [],
                    };
                }
                opts?.onProgress?.(0.75, 'Updating packages…');
                updatedCalc = true;
                return { exit: 1, packages: [], errors: [] };
            }
            return { exit: 1, packages: [], errors: [] };
        };
        const pkgUpdatePlan = await actions.checkForUpdates(sysTarget);
        assertEq(pkgUpdatePlan.upToDate, false, 'package update detected');
        assertEq(pkgUpdatePlan.currentVersion, '1:51.0-1', 'old version');
        assertEq(pkgUpdatePlan.newVersion, '1:51.1-1', 'new version');
        assertEq(pkgUpdatePlan.extraPackages, ['libcalc-common 2.0'], 'simulate extra packages listed');
        assert(pkgUpdatePlan.notes.some(n => n.includes('libcalc-common 2.0')), 'extra packages in notes');

        const updProg = [];
        const pkgUpdateRes = await actions.updateApp(sysTarget, pkgUpdatePlan, (f, t) => updProg.push([f, t]));
        assertEq(pkgUpdateRes.ok, true, 'package updateApp succeeds');
        assert(pkgUpdateRes.message.includes('1:51.1-1'), 'verified new version in message');
        const realUpdCall = pkCalls.find(c => c.method === 'UpdatePackages' && c.args[0] === 2);
        assert(Boolean(realUpdCall), 'UpdatePackages called with ONLY_TRUSTED (1<<1 = 2)');
        assertEq(realUpdCall.args[1], ['gnome-calculator;1:51.1-1;amd64;pika'], 'UpdatePackages passed newId');
        assert(updProg.some(([f]) => f === 0.75), 'update progress forwarded');

        // Package: polkit cancelled -> cancelled: true
        mockPkTx = async () => ({ exit: 2, packages: [], errors: [{ code: 48, details: 'Not authorized' }] });
        assertEq(await actions.updateApp(sysTarget, pkgUpdatePlan), {
            ok: false,
            cancelled: true,
            message: 'Update cancelled',
        }, 'package update polkit dismissal treated as cancelled');

        // Flatpak: checkForUpdates + updateApp + verify
        spawned.length = 0;
        let flatUpdated = false;
        mockRun = async argv => {
            spawned.push(argv);
            if (argv[0] === 'flatpak' && argv[1] === 'info')
                return { ok: true, status: 0, stdout: '           Ref: app/org.example.FlatRef/x86_64/stable\n       Version: 1.0.0\n', stderr: '' };
            if (argv[0] === 'flatpak' && argv[1] === 'remote-ls') {
                return {
                    ok: true,
                    status: 0,
                    stdout: flatUpdated ? '' : 'org.example.FlatRef/x86_64/stable\n',
                    stderr: '',
                };
            }
            if (argv[0] === 'flatpak' && argv[1] === 'update') {
                flatUpdated = true;
                return { ok: true, status: 0, stdout: '', stderr: '' };
            }
            return { ok: true, status: 0, stdout: '', stderr: '' };
        };
        const flatUpdCheck = await actions.checkForUpdates(flatRefTarget);
        assertEq(flatUpdCheck.upToDate, false, 'flatpak update detected matching app/<id>/<arch>/<branch>');
        assertEq(flatUpdCheck.currentVersion, '1.0.0', 'flatpak current version parsed');
        assertEq(spawned[1], ['flatpak', 'remote-ls', '--updates', '--system', '--columns=ref'], 'flatpak remote-ls argv');

        spawned.length = 0;
        const flatUpdRun = await actions.updateApp(flatRefTarget, flatUpdCheck);
        assertEq(flatUpdRun.ok, true, 'flatpak updateApp succeeds');
        assertEq(spawned[0], ['flatpak', 'update', '-y', '--system', 'app/org.example.FlatRef/x86_64/stable'], 'flatpak update argv has no --noninteractive');
        assertEq(spawned[1], ['flatpak', 'remote-ls', '--updates', '--system', '--columns=ref'], 'flatpak verify-after-update runs remote-ls');

        const flatUpToDate = await actions.checkForUpdates(flatRefTarget);
        assertEq(flatUpToDate.upToDate, true, 'flatpak upToDate after update');

        // 12. insertExecArgs & duplicateLauncher & duplicate treated as plain launcher
        assertEq(
            actions.insertExecArgs('/usr/bin/app', '--profile "Work Dir"'),
            "/usr/bin/app '--profile' 'Work Dir'",
            'insertExecArgs without field codes'
        );
        assertEq(
            actions.insertExecArgs('/usr/bin/app --flag "%F" %i %%', '--new-win'),
            "/usr/bin/app --flag '--new-win' \"%F\" %i %%",
            'insertExecArgs before field codes and ignores %%'
        );
        assertEq(
            actions.insertExecArgs('/usr/bin/flatpak run --branch=stable org.example.FlatApp @@u %U @@', '--ozone=wayland'),
            "/usr/bin/flatpak run --branch=stable org.example.FlatApp '--ozone=wayland' @@u %U @@",
            'insertExecArgs before Flatpak @@u marker'
        );

        const dbusDesktop = GLib.build_filenamev([origDir, 'org.example.DbusApp.desktop']);
        GLib.file_set_contents(dbusDesktop, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=DbusApp',
            'Exec=/usr/bin/true --base %U',
            'Icon=dbus-icon',
            'DBusActivatable=true',
        ].join('\n') + '\n');
        const dbusApp = makeFakeApp(dbusDesktop, 'org.example.DbusApp.desktop');
        const dup1 = actions.duplicateLauncher(dbusApp, 'DbusApp Work', '--profile "A B"');
        assertEq(dup1.id, 'org.example.DbusApp-copy-1.desktop', 'first duplicate numbered -copy-1');
        const dup2 = actions.duplicateLauncher(dbusApp, 'DbusApp Play', '');
        assertEq(dup2.id, 'org.example.DbusApp-copy-2.desktop', 'second duplicate numbered -copy-2');

        const dup1Kf = new GLib.KeyFile();
        dup1Kf.load_from_file(dup1.path, GLib.KeyFileFlags.NONE);
        assertEq(dup1Kf.get_string('Desktop Entry', 'Name'), 'DbusApp Work', 'duplicate Name updated');
        assertEq(dup1Kf.get_string('Desktop Entry', 'Icon'), 'dbus-icon', 'duplicate Icon kept');
        assertEq(dup1Kf.get_string('Desktop Entry', 'Exec'), "/usr/bin/true --base '--profile' 'A B' %U", 'duplicate Exec args inserted and quoted');
        assert(!dup1Kf.get_keys('Desktop Entry')[0].includes('DBusActivatable'), 'duplicate removes DBusActivatable');
        assertEq(dup1Kf.get_boolean('Desktop Entry', 'X-AppGridMenuPlus'), true, 'duplicate sets marker');
        assertEq(dup1Kf.get_boolean('Desktop Entry', 'X-AppGridMenuPlus-Duplicate'), true, 'duplicate sets Duplicate marker');

        const dup1App = makeFakeApp(dup1.path, dup1.id);
        const dupTarget = actions.getUninstallTarget(dup1App);
        assertEq(dupTarget.kind, 'launcher', 'duplicate classified as plain launcher');
        assertEq(actions.getUpdateTarget(dup1App), null, 'duplicate hidden from Check for Updates');

        // planRemoval on duplicate does NOT run package lookup on Exec binary
        pkCalls.length = 0;
        const dupPlan = await actions.planRemoval(dupTarget);
        assertEq(dupPlan.kind, 'launcher', 'duplicate planRemoval stays launcher (never touches package)');
        assertEq(pkCalls.length, 0, 'duplicate planRemoval never queries PackageKit');

        // Rename & Change Icon and resetOverride/unhide do not delete the duplicate
        actions.setOverride(dup1App, { Name: 'Renamed Copy', Icon: 'copy-icon', NoDisplay: true });
        actions.unhide(dup1.path);
        assert(GLib.file_test(dup1.path, GLib.FileTest.EXISTS), 'unhide keeps duplicate file');
        actions.resetOverride(dup1App);
        assert(GLib.file_test(dup1.path, GLib.FileTest.EXISTS), 'resetOverride keeps duplicate file');

        // 13. setDefaultApp against temp XDG_CONFIG_HOME
        const mimeDesktop = GLib.build_filenamev([origDir, 'org.example.MimeApp.desktop']);
        GLib.file_set_contents(mimeDesktop, [
            '[Desktop Entry]',
            'Type=Application',
            'Name=MimeApp',
            'Exec=/usr/bin/true %f',
            'MimeType=text/x-agmp-test;application/x-agmp-other;',
        ].join('\n') + '\n');
        const mimeApp = makeFakeApp(mimeDesktop, 'org.example.MimeApp.desktop');
        assertEq(actions.getSupportedTypes(mimeApp), ['text/x-agmp-test', 'application/x-agmp-other'], 'getSupportedTypes');
        assertEq(actions.setDefaultApp(mimeApp), 2, 'setDefaultApp sets 2 MIME types');
        const mimeAppsContent = GLib.file_get_contents(GLib.build_filenamev([fakeConfig, 'mimeapps.list']))[1];
        const mimeAppsStr = new TextDecoder().decode(mimeAppsContent);
        assert(mimeAppsStr.includes('text/x-agmp-test=org.example.MimeApp.desktop'), 'mimeapps.list updated in temp XDG_CONFIG_HOME');

        // 14. getJournalUnitPatterns
        const dashApp = {
            get_id: () => 'libreoffice-base.desktop',
            get_name: () => 'LibreOffice Base',
            app_info: sysApp.app_info,
        };
        assertEq(
            actions.getJournalUnitPatterns(dashApp),
            ['app-gnome-libreoffice\\x2dbase-*.scope', 'app-libreoffice\\x2dbase-*.scope'],
            'getJournalUnitPatterns escapes dashes'
        );
        assertEq(
            actions.getJournalUnitPatterns(flatApp),
            [
                'app-gnome-org.example.FlatApp-*.scope',
                'app-org.example.FlatApp-*.scope',
                'app-flatpak-org.example.FlatApp-*.scope',
            ],
            'getJournalUnitPatterns includes app-flatpak scope for Flatpaks'
        );
    } finally {
        actions._setTestRunners(null, null);
    }

    const props = await actions.getProperties(sysApp);
    assertEq(props.map(([k]) => k), [
        'Name', 'ID', 'Source', 'Package', 'Version', 'Command', 'Desktop File', 'Categories',
    ], 'getProperties returns expected rows');

    print('ALL TESTS PASSED');
} catch (e) {
    printerr(`TEST FAILED: ${e.message}\n${e.stack}`);
    throw e;
} finally {
    Gio.Subprocess.new(['rm', '-rf', tmpRoot], Gio.SubprocessFlags.NONE).wait(null);
}
