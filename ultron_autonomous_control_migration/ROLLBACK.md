# Rollback & Troubleshooting

Rollback to the exact pre-install snapshot:
```bash
./ultron_autonomous_control_migration/rollback.sh ~/Documents/OpenUltron-Complete-Source
```

Note: This package creates backups only under `.ultron_backups/autonomous_control_latest` and never modifies `.env`, `~/.config/ultron/secrets.env`, `src/ultron/`, `scripts/start-ultron-linux.sh`, or `openultron-ydotoold.service`.
