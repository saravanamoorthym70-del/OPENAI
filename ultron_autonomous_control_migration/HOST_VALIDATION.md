# Ubuntu Host Validation Checklist (Not Tested in Cloud Container)

Run on your Ubuntu 26.04.1 LTS GNOME Wayland host after installation:
1. Start the Node server and local agent (`127.0.0.1:47821`) and confirm `/v1/health` reports `ok: true`.
2. Call `GET /v1/permissions` and `GET /v1/capabilities/registry` with your authenticated session token.
3. Verify Level 3 hard-block responses (`403`) on `sudo`, `bash -c`, `rm -rf /`, `mkfs.ext4`, `ufw disable`, and `.env` reads.
4. Test `list_processes`, `list_services` (systemd system & user units), and `get_installed_apps` (GNOME `.desktop` entries).
5. Verify active terminal cancellation (`POST /v1/terminal/cancel/:jobId`) and `POST /v1/permissions/revoke-all`.
6. Confirm Visual OS Agent (`drag_and_drop`, YouTube autoplay, `stop_all`) and voice/TTS continue working normally.
