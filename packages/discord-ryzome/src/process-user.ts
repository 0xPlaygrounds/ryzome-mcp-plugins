/** Raised at startup when the service was started as the root user. */
export class RootUserError extends Error {
	constructor() {
		super(
			"Refusing to run as the root user. Start the service as another user. The container image does this by itself when its entrypoint is left in place.",
		);
		this.name = "RootUserError";
	}
}

/**
 * Stops the service before it reads a secret or opens the store when it runs
 * as root. The image's entrypoint drops to the `node` user, but a host's own
 * start command can replace that entrypoint, so the service checks for itself.
 *
 * `uid` is `process.getuid()`, which is missing on platforms without user IDs.
 */
export function refuseRootUser(uid: number | undefined): void {
	if (uid === 0) throw new RootUserError();
}
