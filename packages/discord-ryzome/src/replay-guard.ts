export interface ReplayGuard {
	/**
	 * Remembers an ID. Returns false when the same ID was already seen and has
	 * not been forgotten yet.
	 */
	firstSight(id: string): boolean;
}

/**
 * Remembers each ID for a fixed time, in memory. It closes the gap the
 * signature's time window leaves open: inside that window a captured request
 * still carries a valid signature, so it is told apart by its ID.
 */
export function createReplayGuard(
	rememberMs: number,
	now: () => number = Date.now,
): ReplayGuard {
	// Every ID is kept equally long, so insertion order is also the order in
	// which they are forgotten.
	const forgetAt = new Map<string, number>();

	return {
		firstSight(id) {
			const time = now();

			for (const [seen, expiry] of forgetAt) {
				if (expiry > time) break;

				forgetAt.delete(seen);
			}

			if (forgetAt.has(id)) return false;

			forgetAt.set(id, time + rememberMs);

			return true;
		},
	};
}
