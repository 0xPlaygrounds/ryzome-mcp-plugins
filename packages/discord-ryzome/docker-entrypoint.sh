#!/bin/sh
# A host may mount the data volume as root. When the container is started as
# root, give the data directory to the node user and drop to that user before
# the service starts. When it is started as any other user, start directly.
set -eu

if [ "$(id -u)" = "0" ]; then
	# The owner change is recursive and runs as root, so it is allowed in one
	# place only: /data, where the volume is mounted, or a directory under it.
	# The path is resolved first, so that no other spelling of it leads outside.
	data_dir="$(realpath -m -- "$(dirname -- "${DISCORD_RYZOME_DB_PATH:-/data/discord-ryzome.sqlite}")")"

	case "$data_dir/" in
		/data/*) ;;
		*)
			echo "DISCORD_RYZOME_DB_PATH must name a file in /data or in a directory under it" >&2
			exit 1
			;;
	esac

	# On a new volume a directory under /data is not there yet, and only root
	# can make it. It is made after the check above, so nowhere else.
	mkdir -p -- "$data_dir"
	chown -R node:node "$data_dir"
	exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
