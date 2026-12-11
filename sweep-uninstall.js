import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const actions = await import('./appgrid-menu-plus@local/actions.js');

const gridApps = Gio.AppInfo.get_all().filter(a => a.should_show());
const seenFiles = new Set(gridApps.map(a => a.get_filename()).filter(Boolean));

const localApps = [];
const localDir = GLib.build_filenamev([GLib.get_user_data_dir(), 'applications']);
if (GLib.file_test(localDir, GLib.FileTest.IS_DIR)) {
    const dir = Gio.File.new_for_path(localDir);
    const enumerator = dir.enumerate_children('standard::name', Gio.FileQueryInfoFlags.NONE, null);
    for (let info; (info = enumerator.next_file(null)) !== null;) {
        const name = info.get_name();
        if (!name.endsWith('.desktop'))
            continue;
        const path = GLib.build_filenamev([localDir, name]);
        if (seenFiles.has(path))
            continue;
        const ai = Gio.DesktopAppInfo.new_from_filename(path);
        if (ai)
            localApps.push(ai);
    }
    enumerator.close(null);
}

for (const ai of [...gridApps, ...localApps]) {
    const app = {
        get_id: () => ai.get_id(),
        get_name: () => ai.get_name(),
        app_info: ai,
    };
    const target = actions.getUninstallTarget(app);
    const plan = await actions.planRemoval(target);
    const cols = [
        ai.get_id(),
        target.kind,
        target.label,
        plan.kind || '',
        (plan.packages || []).join(', '),
        (plan.blocked || []).join(', '),
        plan.error || '',
        [...(plan.notes || []), ...(plan.warnings || [])].join(' ; '),
    ];
    print(cols.join(' | '));
}
