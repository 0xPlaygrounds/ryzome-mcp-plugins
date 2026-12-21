const MINUTE_MS = 60_000;

const HOUR_MS = 60 * MINUTE_MS;

const DAY_MS = 24 * HOUR_MS;

export interface UsageLimit {
	uses: number;
	/** A rolling window, so "per day" means the last 24 hours and no time zone is involved. */
	windowMs: number;
}

/**
 * How often a command may start work. Every use spends the document and
 * storage allowance of the one Ryzome account behind the server, so each
 * member and the server as a whole get a ceiling.
 */
export const USAGE_LIMITS = {
	"story new": {
		member: { uses: 5, windowMs: HOUR_MS },
		server: { uses: 30, windowMs: DAY_MS },
	},
	save: {
		member: { uses: 20, windowMs: 10 * MINUTE_MS },
		server: { uses: 200, windowMs: DAY_MS },
	},
} as const satisfies Record<string, { member: UsageLimit; server: UsageLimit }>;

export type LimitedCommand = keyof typeof USAGE_LIMITS;

/** A file save holds the whole file in memory, up to 20 MiB, until it is uploaded. */
export const MAX_FILE_SAVES_AT_ONCE = 3;

export type UseVerdict =
	| { allowed: true }
	| {
			allowed: false;
			scope: "member" | "server";
			limit: UsageLimit;
			/** When the oldest counted use leaves the window and one use frees up. */
			retryAfterMs: number;
	  };

export interface UsageLimits {
	/**
	 * Counts one use of a command for the member and for the server, unless
	 * either is at its limit. A refused use is not counted against the other.
	 */
	takeUse(
		command: LimitedCommand,
		guildId: string,
		memberId: string,
	): UseVerdict;
	/**
	 * Claims one of the places for a file save. Returns the function that gives
	 * the place back, or nothing when every place is taken.
	 */
	startFileSave(): (() => void) | undefined;
}

/**
 * Keeps the counts in memory only. A restart clears them, and nothing here is
 * written to the store or the logs: the member's Discord ID is used as a key
 * and dropped once that member's uses have left every window.
 */
export function createUsageLimits(now: () => number = Date.now): UsageLimits {
	/** The times of the counted uses, oldest first, by member or server. */
	const usesByKey = new Map<string, number[]>();
	let fileSaves = 0;
	let nextSweepAt = now() + HOUR_MS;

	const usesWithin = (key: string, limit: UsageLimit, time: number) =>
		(usesByKey.get(key) ?? []).filter((at) => at > time - limit.windowMs);

	const forgetIdleKeys = (time: number) => {
		for (const [key, uses] of usesByKey) {
			const latest = uses.at(-1);

			if (latest === undefined || latest <= time - DAY_MS) {
				usesByKey.delete(key);
			}
		}

		nextSweepAt = time + HOUR_MS;
	};

	return {
		takeUse(command, guildId, memberId) {
			const time = now();

			if (time >= nextSweepAt) forgetIdleKeys(time);

			const limits = USAGE_LIMITS[command];
			const memberKey = `${command}|${guildId}|${memberId}`;
			const serverKey = `${command}|${guildId}`;
			const memberUses = usesWithin(memberKey, limits.member, time);
			const serverUses = usesWithin(serverKey, limits.server, time);

			const counted = [
				{ scope: "member", uses: memberUses, limit: limits.member },
				{ scope: "server", uses: serverUses, limit: limits.server },
			] as const;

			for (const { scope, uses, limit } of counted) {
				const [oldest] = uses;

				if (oldest !== undefined && uses.length >= limit.uses) {
					return {
						allowed: false,
						scope,
						limit,
						retryAfterMs: oldest + limit.windowMs - time,
					};
				}
			}

			usesByKey.set(memberKey, [...memberUses, time]);
			usesByKey.set(serverKey, [...serverUses, time]);

			return { allowed: true };
		},

		startFileSave() {
			if (fileSaves >= MAX_FILE_SAVES_AT_ONCE) return undefined;

			fileSaves += 1;

			let finished = false;

			return () => {
				if (finished) return;

				finished = true;
				fileSaves -= 1;
			};
		},
	};
}

function spellDuration(milliseconds: number): string {
	const minutes = Math.max(1, Math.ceil(milliseconds / MINUTE_MS));

	if (minutes < 60) return minutes === 1 ? "1 minute" : `${minutes} minutes`;

	const hours = Math.ceil(minutes / 60);

	return hours === 1 ? "1 hour" : `${hours} hours`;
}

/** What the person is told when a command is turned away at a limit. */
export function limitMessage(
	command: LimitedCommand,
	refusal: Exclude<UseVerdict, { allowed: true }>,
): string {
	const who =
		refusal.scope === "member" ? "You've reached" : "This server has reached";

	const { uses, windowMs } = refusal.limit;

	return `${who} the limit for /${command}: ${uses} in ${spellDuration(windowMs)}. Try again in about ${spellDuration(refusal.retryAfterMs)}.`;
}
