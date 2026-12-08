#!/bin/sh
# Copy Cutlist's data to deploy/backups/<date>.tar.gz while it runs, using SQLite's own backup
# so the databases are consistent. Keeps the newest 14. Run from cron, e.g. daily at 03:00:
#   0 3 * * * cd /path/to/cutlist && ./deploy/backup.sh
set -eu
cd "$(dirname "$0")/.."
stamp=$(date +%Y-%m-%d-%H%M)
mkdir -p deploy/backups
docker compose exec -T cutlist node -e '
  const { DatabaseSync, backup } = require("node:sqlite");
  const { readdirSync, existsSync, mkdirSync } = require("node:fs");
  const out = "/data/.snapshot"; mkdirSync(out + "/workspaces", { recursive: true });
  (async () => {
    await backup(new DatabaseSync("/data/accounts.db"), out + "/accounts.db");
    if (existsSync("/data/workspaces")) for (const id of readdirSync("/data/workspaces")) {
      const f = `/data/workspaces/${id}/cutlist.db`;
      if (!existsSync(f)) continue;
      mkdirSync(`${out}/workspaces/${id}`, { recursive: true });
      await backup(new DatabaseSync(f), `${out}/workspaces/${id}/cutlist.db`);
    }
  })().catch((e) => { console.error(e); process.exit(1); });
'
# The databases from the snapshot, everything else (styles, uploads) straight from the data folder.
tar -czf "deploy/backups/cutlist-$stamp.tar.gz" -C deploy/data \
  --exclude='./accounts.db*' --exclude='./workspaces/*/cutlist.db*' --exclude='./.snapshot' . \
  -C .snapshot .
rm -rf deploy/data/.snapshot
ls -1t deploy/backups/cutlist-*.tar.gz | tail -n +15 | xargs -r rm --
echo "Backed up to deploy/backups/cutlist-$stamp.tar.gz"
