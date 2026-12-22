export interface ReplayGuard {
	/**
	 * Remembers an ID. Returns false when the same ID was already seen and has
	 * not been forgotten yet.
	 */
	firstSight(id: string): boolean;
	/** How many IDs are remembered right now. */
	readonly size: number;
}

/**
 * Remembers each ID for a fixed time, in memory. It closes the gap the
 * signature's time window leaves open: inside that window a captured request
 * still carries a valid signature, so it is told apart by its ID.
 *
 * Each ID is dropped by a timer of its own, so it is gone when its time is up
 * even if no later request arrives.
 */
export function createReplayGuard(rememberMs: number): ReplayGuard {
	const seen = new Set<string>();

	return {
		firstSight(id) {
			if (seen.has(id)) return false;

			seen.add(id);
			// Unref'd: a shutdown never waits for an ID to be forgotten.
			setTimeout(() => seen.delete(id), rememberMs).unref();

			return true;
		},

		get size() {
			return seen.size;
		},
	};
}
