# GNOME Wayland setup

## Install user-scoped desktop input

The repository's Linux desktop tools call `ydotool`; on Wayland it needs a running daemon with access to `/dev/uinput`. Run:

```bash
cd /path/to/OpenUltron
./scripts/install-ydotoold-system.sh
```

Enter the Linux password in the terminal prompt. This installs a system service whose socket is owned by the current user and mode `0600`. It does not add the user to the system-wide `input` group. Restart Ultron after installation so the API process inherits `YDOTOOL_SOCKET`.

Verify:

```bash
systemctl status openultron-ydotoold.service --no-pager
test -S "/run/openultron-ydotoold/$(id -u).sock" && echo "ydotool socket ready"
```

The daemon can send synthetic input system-wide for this user's session. Ultron tool actions still need to use the recent, user-approved screen context and the confirmation gates in the brain. Test only with a harmless visible target.

## Emergency stop and overlay

GNOME shortcut: `Ctrl+Alt+Shift+Esc` stops Ultron's current voice/screen task. The guidance overlay service is disabled because it previously interfered with the cursor. Keep it disabled until cursor and keyboard non-interference are independently verified.

## Limitations

Wayland compositors and individual apps can reject synthetic input or restrict global window capture. App launch can work while click/type fails. Do not describe either as universal compatibility.
