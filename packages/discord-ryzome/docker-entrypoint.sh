#!/bin/sh
# A host may mount the data volume as root. When the container is started as
# root, give the data directory to the node user and drop to that user before
# the service starts. When it is started as any other user, start directly.
set -eu

data_dir="$(dirname "${DISCORD_RYZOME_DB_PATH:-/data/discord-ryzome.sqlite}")"

if [ "$(id -u)" = "0" ]; then
	# The owner change is recursive. Pointed at the root directory, at the
	# service's own directory or at a relative path, it would hand the
	# service's code to the node user, so those are refused.
	case "$data_dir" in
		/ | /repo | /repo/* | [!/]*)
			echo "DISCORD_RYZOME_DB_PATH must name a file in a data directory of its own, such as /data" >&2
			exit 1
			;;
	esac

	chown -R node:node "$data_dir"
	exec setpriv --reuid=node --regid=node --init-groups "$@"
fi

exec "$@"
