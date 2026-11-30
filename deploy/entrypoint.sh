#!/bin/sh
# Container start: make sure the data folder belongs to the app's user, then run
# as that user. Docker creates a missing bind-mounted folder (./data) as root, so
# without this the app couldn't write its database, media or federation key.
set -e
if [ "$(id -u)" = "0" ]; then
	for dir in /app/data "${MEDIA_DIR:-}" "$(dirname "${DATABASE_PATH:-/app/data/x}")"; do
		[ -n "$dir" ] || continue
		mkdir -p "$dir"
		# The folder, or anything in it (an old database, its -wal/-shm files), not the app's: hand it all over.
		other=$(find "$dir" ! -user 1000 -print -quit 2>/dev/null || true)
		if [ -n "$other" ]; then
			echo "[ENTRYPOINT] $other belongs to uid $(stat -c %u "$other"); giving $dir to the app (uid 1000)"
			chown -R 1000:1000 "$dir"
		fi
	done
	exec su-exec node "$@"
fi
exec "$@"
