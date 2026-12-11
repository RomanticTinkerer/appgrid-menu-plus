# App Grid Menu Plus

A GNOME Shell extension that gives the right-click menu on app icons the kind of options KDE Plasma has. Stock GNOME offers New Window, Pin to Dash, App Details and Quit. This adds about twenty-five more, from launching on a specific workspace to an Uninstall that shows exactly what it will remove.

It works on GNOME Shell 47 to 51. The Dash uses the same menu as the App Grid, so everything shows up there too, and you can switch each item off in the settings.

## What it adds

### Launching

- Recent Files lists up to 10 files you recently opened with the app and opens them in it.
- Launch on Workspace opens a new window on any workspace, or on a fresh one.
- Launch with Options asks for extra command-line arguments and `KEY=VALUE` environment variables first.
- Run in Terminal starts the app in a terminal so you can read its output. The terminal waits for Enter before closing.
- Show Logs opens a terminal that follows the app's log output from the system journal. It's handy when an app crashes on launch and shows nothing on screen.

### Windows

When the app has open windows, a Windows submenu can minimize or restore all of them, keep them on top, move them to another workspace or monitor, or close them all at once.

### Customize

- Rename & Change Icon writes a small override in `~/.local/share/applications/`. Leave both fields empty to go back to the original.
- Keyboard Shortcut binds a global shortcut that launches the app.
- Hide from App Grid hides the icon. The extension settings list hidden apps so you can bring them back.
- Add to Desktop copies the launcher to your Desktop folder and marks it trusted.
- Launch at Login toggles autostart.
- Set as Default App makes the app the default for every file type it can open. A confirm dialog lists the types first.
- Duplicate Launcher creates a second launcher with its own name and extra arguments, such as a browser with a different profile. Uninstall on the copy only removes the copy.

### Folders and app files

- Move to Folder puts the app in an App Grid folder, makes a new folder for it, or takes it out of one.
- Edit Application opens the `.desktop` file in your text editor, shows it in Files, and copies the app ID or launch command. It also opens the app's data folder and clears its cache by moving it to Trash.
- Properties shows the app's name, ID, where it came from (system package, Flatpak, Snap or local), package name, version, launch command and categories.

### Updates

Check for Updates looks for a newer version of just this app, through PackageKit for system packages or Flatpak for Flatpaks. If there is one, it shows the old and new versions and installs the update in the same progress dialog Uninstall uses. It works for core apps too, since updating them is safe.

### Uninstall

Uninstall opens one dialog that checks what will be removed, asks you to confirm, shows progress, then checks the app is really gone. It picks the right method for how the app was installed:

| App type | What Uninstall does |
|---|---|
| System package (apt, dnf and others) | Removes it through PackageKit, the same service GNOME Software uses. The dialog lists every package that goes with it. |
| Flatpak | Runs `flatpak uninstall` for the exact installed ref, system or user. Your app data in `~/.var/app` stays. |
| Snap | Runs `snap remove`. |
| Steam game | Hands off to Steam's own uninstall, which asks you to confirm, then trashes the launcher. |
| App that ships an uninstaller | Runs that uninstaller. |
| AppImage | Moves the AppImage and its launcher to Trash. |
| Local launcher (tarball installs, web apps) | Moves the launcher to Trash and tells you where the program files are. |

Some removals are refused outright, with the reason shown in the dialog:

- Core apps like Files, Settings, Software and the terminal are greyed out.
- Packages the system marks as required, essential or protected are never removed. For example, uninstalling Synaptic on PikaOS would also take out `pika-baseos`, so the extension blocks it.
- Drivers, kernels and core desktop pieces such as PipeWire and D-Bus are blocked too. Uninstalling `nvidia-settings` would otherwise remove the NVIDIA driver with it.

It never runs autoremove. Package removal goes through GNOME's normal password prompt, and if you dismiss that prompt you land back on the confirm step.

### Restart and Force Quit

These two only show while the app is running. Restart asks the app to quit and opens it again once it has closed. If the app is still open after 10 seconds (usually because of an unsaved-changes prompt), Restart leaves it alone and tells you. Force Quit kills the app's processes after you confirm.

## Install

Clone the repo, then pack and install the extension:

```bash
git clone https://github.com/RomanticTinkerer/appgrid-menu-plus.git
cd appgrid-menu-plus
gnome-extensions pack appgrid-menu-plus@local --extra-source=actions.js --extra-source=dialogs.js --force
gnome-extensions install --force appgrid-menu-plus@local.shell-extension.zip
```

On Wayland, log out and back in so GNOME Shell picks up the new extension, then enable it:

```bash
gnome-extensions enable appgrid-menu-plus@local
```

To switch menu items on or off, or unhide apps, open the settings:

```bash
gnome-extensions prefs appgrid-menu-plus@local
```

## Tests

The helpers behind the menu have a self-test that runs without touching your system:

```bash
gjs -m test-actions.js
```

`sweep-uninstall.js` is a read-only dry run of Uninstall for every app on your machine. It prints what each app would be classified as and what would be removed, without removing anything:

```bash
gjs -m sweep-uninstall.js
```

## License

GPL-2.0-or-later, the same as GNOME Shell.

## How it's made

I write long, detailed prompts describing what to build, Claude writes most of the code from them, and I review, test and ship it.
