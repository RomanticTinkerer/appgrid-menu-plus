// Dialogs used by the App Grid Menu Plus extension.
//
// They are built on the shell's own ModalDialog so they look native, take a
// modal grab (which closes the popup menu behind them) and destroy themselves
// once closed.

import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

import * as Animation from 'resource:///org/gnome/shell/ui/animation.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as ShellEntry from 'resource:///org/gnome/shell/ui/shellEntry.js';

// Keys that only change the modifier state: pressing them alone can never be
// a shortcut, so the capture dialog keeps waiting.
const MODIFIER_KEYS = new Set([
    'Shift_L', 'Shift_R',
    'Control_L', 'Control_R',
    'Alt_L', 'Alt_R',
    'Super_L', 'Super_R',
    'Meta_L', 'Meta_R',
    'Hyper_L', 'Hyper_R',
    'Caps_Lock', 'Num_Lock', 'Shift_Lock',
    'ISO_Level3_Shift', 'ISO_Level5_Shift', 'Mode_switch',
]);

const MODIFIER_MASK =
    Clutter.ModifierType.SHIFT_MASK |
    Clutter.ModifierType.CONTROL_MASK |
    Clutter.ModifierType.MOD1_MASK |
    Clutter.ModifierType.SUPER_MASK |
    Clutter.ModifierType.MOD4_MASK;

const ENTER_KEYS = [
    Clutter.KEY_Return,
    Clutter.KEY_KP_Enter,
    Clutter.KEY_ISO_Enter,
];

// GNOME 48 renamed St.BoxLayout:vertical to orientation, so pick whichever
// one this shell has (47 has only the former, 48+ only the latter).
const VERTICAL = St.BoxLayout.find_property('orientation')
    ? {orientation: Clutter.Orientation.VERTICAL}
    : {vertical: true};

// Promise plumbing shared by the interactive dialogs: settle() resolves exactly
// once, and the destroy handler covers the dialog being torn down from the
// outside (e.g. the extension being disabled while it is open).
function _dialogPromise(dialog, resolve, cancelValue) {
    let done = false;

    const settle = value => {
        if (done)
            return;

        done = true;
        dialog.close();
        resolve(value);
    };

    dialog.connect('destroy', () => {
        if (done)
            return;

        done = true;
        resolve(cancelValue);
    });

    const open = () => {
        if (dialog.open())
            return;

        done = true;
        dialog.destroy();
        resolve(cancelValue);
    };

    return {settle, open};
}

function _newDialog() {
    return new ModalDialog.ModalDialog({styleClass: 'prompt-dialog'});
}

function _addMessageContent(dialog, title, description) {
    const content = new Dialog.MessageDialogContent({title: title ?? ''});

    if (description)
        content.description = description;

    dialog.contentLayout.add_child(content);

    return content;
}

// Vertical box with the shell's own dialog spacing.
function _newBox() {
    return new St.BoxLayout({
        ...VERTICAL,
        style_class: 'prompt-dialog-password-layout',
        x_expand: true,
    });
}

function _isModifierKey(keyval) {
    const name = Clutter.keyval_name(keyval);

    return name !== null && MODIFIER_KEYS.has(name);
}

// Builds a GTK accelerator string like '<Super><Shift>t' from the Clutter
// state of the captured key press, or null when the key cannot be a shortcut.
function _accelerator(keyval, state) {
    const name = Clutter.keyval_name(keyval);

    if (name === null)
        return null;

    const isFunctionKey = /^F([1-9]|1[0-2])$/.test(name);

    if (!(state & MODIFIER_MASK) && !isFunctionKey)
        return null;

    let accel = '';

    if (state & Clutter.ModifierType.CONTROL_MASK)
        accel += '<Control>';
    if (state & Clutter.ModifierType.MOD1_MASK)
        accel += '<Alt>';
    if (state & Clutter.ModifierType.SHIFT_MASK)
        accel += '<Shift>';
    if (state & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK))
        accel += '<Super>';

    // gtk_accelerator_parse() wants lowercase for letter keys but keeps the
    // canonical name for everything else ('F5', 'Return', 'space').
    return accel + (name.length === 1 ? name.toLowerCase() : name);
}

/**
 * @param {object} params
 * @param {string} params.title
 * @param {string} [params.description]
 * @param {{label: string, text?: string, hint?: string}[]} params.fields
 * @param {string} [params.okLabel]
 * @returns {Promise<string[]|null>} field values, or null when cancelled
 */
export function promptDialog({title, description, fields = [], okLabel = 'OK'}) {
    return new Promise(resolve => {
        const dialog = _newDialog();
        const {settle, open} = _dialogPromise(dialog, resolve, null);

        const content = _addMessageContent(dialog, title, description);
        const box = _newBox();
        content.add_child(box);

        const entries = [];
        const submit = () => settle(entries.map(entry => entry.get_text()));

        for (const [i, field] of fields.entries()) {
            const label = new St.Label({
                text: field.label ?? '',
                x_align: Clutter.ActorAlign.START,
            });

            const entry = new St.Entry({
                style_class: 'prompt-dialog-password-entry',
                text: field.text ?? '',
                hint_text: field.hint ?? '',
                can_focus: true,
                x_expand: true,
            });
            entry.label_actor = label;
            ShellEntry.addContextMenu(entry);

            // Handle Return before ClutterText does, so only the last field
            // submits and the others just move on.
            entry.clutter_text.connect('key-press-event', (actor, event) => {
                if (!ENTER_KEYS.includes(event.get_key_symbol()))
                    return Clutter.EVENT_PROPAGATE;

                if (i < entries.length - 1) {
                    entries[i + 1].clutter_text.grab_key_focus();
                    return Clutter.EVENT_STOP;
                }

                submit();
                return Clutter.EVENT_STOP;
            });

            box.add_child(label);
            box.add_child(entry);
            entries.push(entry);
        }

        dialog.addButton({
            label: 'Cancel',
            action: () => settle(null),
            key: Clutter.KEY_Escape,
        });
        dialog.addButton({
            label: okLabel,
            action: submit,
            default: true,
        });

        if (entries.length > 0)
            dialog.setInitialKeyFocus(entries[0].clutter_text);

        open();
    });
}

/**
 * @param {object} params
 * @param {string} params.title
 * @param {string} [params.description]
 * @param {string} [params.okLabel]
 * @param {boolean} [params.destructive]
 * @returns {Promise<boolean>}
 */
export function confirmDialog({
    title,
    description,
    okLabel = 'OK',
    destructive = true,
}) {
    return new Promise(resolve => {
        const dialog = _newDialog();
        const {settle, open} = _dialogPromise(dialog, resolve, false);

        _addMessageContent(dialog, title, description);

        dialog.addButton({
            label: 'Cancel',
            action: () => settle(false),
            key: Clutter.KEY_Escape,
        });
        const okButton = dialog.addButton({
            label: okLabel,
            action: () => settle(true),
            default: true,
        });

        if (destructive)
            okButton.add_style_class_name('destructive-action');

        open();
    });
}

/**
 * @param {object} params
 * @param {string} params.title
 * @param {[string, string][]} params.rows
 */
export function infoDialog({title, rows = []}) {
    const dialog = _newDialog();
    const content = _addMessageContent(dialog, title);
    const box = _newBox();

    for (const [label, value] of rows) {
        const row = _newBox();

        row.add_child(new St.Label({
            text: label ?? '',
            x_align: Clutter.ActorAlign.START,
        }));

        const valueLabel = new St.Label({
            text: value ?? '',
            x_align: Clutter.ActorAlign.START,
            x_expand: true,
        });
        valueLabel.clutter_text.line_wrap = true;
        valueLabel.clutter_text.selectable = true;
        row.add_child(valueLabel);

        box.add_child(row);
    }

    content.add_child(box);

    dialog.addButton({
        label: 'Close',
        action: () => dialog.close(),
        default: true,
        key: Clutter.KEY_Escape,
    });

    if (!dialog.open())
        dialog.destroy();
}

/**
 * @param {object} params
 * @param {string} params.title
 * @param {string} [params.description]
 * @param {string|null} [params.current]
 * @returns {Promise<string|null>} accelerator, '' to clear, null when cancelled
 */
export function shortcutDialog({title, description, current = null}) {
    return new Promise(resolve => {
        const dialog = _newDialog();
        const {settle, open} = _dialogPromise(dialog, resolve, null);

        const content = _addMessageContent(dialog, title, description);
        const box = _newBox();

        box.add_child(new St.Label({
            text: current || 'None',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        box.add_child(new St.Label({
            text: 'Press the new shortcut. Esc cancels, Backspace clears.',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        content.add_child(box);

        dialog.addButton({
            label: 'Cancel',
            action: () => settle(null),
            key: Clutter.KEY_Escape,
        });

        dialog.connect('key-press-event', (actor, event) => {
            const keyval = event.get_key_symbol();
            const state = event.get_state();

            if (keyval === Clutter.KEY_Escape) {
                settle(null);
                return Clutter.EVENT_STOP;
            }

            if (_isModifierKey(keyval))
                return Clutter.EVENT_PROPAGATE;

            if (keyval === Clutter.KEY_BackSpace && !(state & MODIFIER_MASK)) {
                settle('');
                return Clutter.EVENT_STOP;
            }

            const accel = _accelerator(keyval, state);

            if (accel === null)
                return Clutter.EVENT_PROPAGATE;

            settle(accel);
            return Clutter.EVENT_STOP;
        });

        open();
    });
}

/**
 * Stateful task dialog: checking -> confirm/error/done -> running -> result.
 *
 * @param {object} params
 * @param {string} params.title
 * @param {() => Promise<{description?: string, warning?: string, error?: string, done?: boolean, message?: string, okLabel?: string, destructive?: boolean}>} params.load
 * @param {(onProgress: (fraction: number|null, text: string) => void) => Promise<{ok: boolean, cancelled?: boolean, message?: string}>} [params.run]
 * @param {(onProgress: (fraction: number|null, text: string) => void) => Promise<{ok: boolean, cancelled?: boolean, message?: string}>} [params.remove]
 * @param {string} [params.checkingText]
 * @param {string} [params.busyText]
 * @param {string} [params.okLabel]
 * @param {string} [params.loadErrorText]
 * @param {string} [params.okResultText]
 * @param {string} [params.failedResultText]
 * @param {boolean} [params.destructive]
 * @returns {Promise<void>}
 */
export function taskDialog({
    title,
    load,
    run,
    remove,
    checkingText = 'Checking…',
    busyText = 'Working…',
    okLabel = 'OK',
    loadErrorText = 'Check failed.',
    okResultText = 'Done.',
    failedResultText = 'Failed.',
    destructive = true,
}) {
    return new Promise(resolve => {
        const dialog = _newDialog();
        const {settle, open} = _dialogPromise(dialog, resolve, undefined);
        const execute = run || remove;

        let alive = true;
        dialog.connect('destroy', () => {
            alive = false;
        });

        const close = () => {
            alive = false;
            settle(undefined);
        };

        const content = _addMessageContent(dialog, title);

        const warningLabel = new St.Label({
            style_class: 'prompt-dialog-error-label',
            visible: false,
            x_expand: true,
        });
        warningLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        warningLabel.clutter_text.line_wrap = true;
        content.add_child(warningLabel);

        const spinner = new Animation.Spinner(16, {hideOnStop: true});
        const statusLabel = new St.Label({
            y_align: Clutter.ActorAlign.CENTER,
        });
        statusLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        statusLabel.clutter_text.line_wrap = true;

        const statusRow = new St.BoxLayout({
            style_class: 'prompt-dialog-password-layout',
            x_align: Clutter.ActorAlign.CENTER,
        });
        statusRow.add_child(spinner);
        statusRow.add_child(statusLabel);
        content.add_child(statusRow);

        const setButtons = buttons => {
            dialog.clearButtons();
            dialog.buttonLayout.visible = buttons.length > 0;
            for (const info of buttons) {
                const btn = dialog.addButton(info);
                if (info.destructive)
                    btn.add_style_class_name('destructive-action');
            }
            const focusTarget = buttons.length > 0
                ? dialog.dialogLayout.initialKeyFocus
                : dialog.dialogLayout;
            focusTarget.grab_key_focus();
        };

        const showSpinner = text => {
            content.description = null;
            warningLabel.visible = false;
            statusLabel.text = text;
            statusRow.visible = true;
            spinner.play();
        };

        const showResult = text => {
            spinner.stop();
            statusRow.visible = false;
            warningLabel.visible = false;
            content.description = text;
            setButtons([{
                label: 'Close',
                action: close,
                default: true,
                key: Clutter.KEY_Escape,
            }]);
        };

        let plan = null;

        const startTask = async () => {
            setButtons([]);
            showSpinner(busyText);

            const onProgress = (fraction, text) => {
                if (!alive)
                    return;
                const pct = typeof fraction === 'number' && Number.isFinite(fraction)
                    ? ` (${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%)`
                    : '';
                statusLabel.text = `${text || busyText}${pct}`;
            };

            let res;
            try {
                res = await execute(onProgress);
            } catch (e) {
                res = {ok: false, cancelled: false, message: e?.message || String(e)};
            }

            if (!alive)
                return;

            if (res?.cancelled) {
                showConfirm();
                return;
            }

            showResult(res?.ok
                ? (res.message || okResultText)
                : (res?.message || failedResultText));
        };

        const showConfirm = () => {
            spinner.stop();
            statusRow.visible = false;
            content.description = plan.description || '';
            if (plan.warning) {
                warningLabel.text = plan.warning;
                warningLabel.visible = true;
            } else {
                warningLabel.visible = false;
            }
            setButtons([
                {label: 'Cancel', action: close, key: Clutter.KEY_Escape},
                {
                    label: plan.okLabel || okLabel,
                    action: startTask,
                    default: true,
                    destructive: plan.destructive ?? destructive,
                },
            ]);
        };

        showSpinner(checkingText);
        setButtons([{label: 'Cancel', action: close, key: Clutter.KEY_Escape}]);
        open();

        if (!alive)
            return;

        Promise.resolve()
            .then(() => load())
            .then(loaded => {
                if (!alive)
                    return;
                if (!loaded || loaded.error) {
                    showResult(loaded?.error || loadErrorText);
                    return;
                }
                if (loaded.done) {
                    showResult(loaded.message || okResultText);
                    return;
                }
                plan = loaded;
                showConfirm();
            })
            .catch(e => {
                if (!alive)
                    return;
                showResult(e?.message || String(e));
            });
    });
}
