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
 * storage allowance of the one Ryzome account behind the server, and every
 * `/ask` its AI credits, so each member and the server as a whole get a
 * ceiling.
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
	ask: {
		member: { uses: 5, windowMs: 10 * MINUTE_MS },
		server: { uses: 60, windowMs: DAY_MS },
	},
} as const satisfies Record<string, { member: UsageLimit; server: UsageLimit }>;

export type LimitedCommand = keyof typeof USAGE_LIMITS;

/** A file save holds the whole file in memory, up to 20 MiB, until it is uploaded. */
export const MAX_FILE_SAVES_AT_ONCE = 3;

/**
 * A question waits on a run of Ryzome's AI for up to ten minutes. A member
 * has one under way at a time, and a server this many.
 */
export const MAX_ASKS_AT_ONCE = 3;

/** A place for one question, or who already holds every place there is. */
export type AskPlace =
	| { started: true; finished: () => void }
	| { started: false; busy: "member" | "server" };

export type UseVerdict =
	| {
			allowed: true;
			/** Takes this use off both counts again, for a command that could not start its work after all. */
			giveBack(): void;
	  }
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
	 * A counted use can be given back.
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
	/**
	 * Claims the member's one place for a question, and one of the server's.
	 * `finished` gives both back.
	 */
	startAsk(guildId: string, memberId: string): AskPlace;
	/**
	 * How many counts are in memory right now: one for each member and command
	 * with a use inside its window, and one for each server and command.
	 */
	readonly size: number;
}

/**
 * Keeps the counts in memory only. A restart clears them, and nothing here is
 * written to the store or the logs. The member's Discord ID is the key of that
 * member's count. A timer drops each count once its newest use has left the
 * window, so the ID is gone on time even if no later command arrives. A
 * question under way also holds its member's ID, until it ends.
 */
export function createUsageLimits(): UsageLimits {
	/** The times of the counted uses, oldest first, by member or by server. */
	const counts = new Map<string, { times: number[]; forget: NodeJS.Timeout }>();
	let fileSaves = 0;

	/** The members with a question under way, by server. */
	const asking = new Map<string, Set<string>>();

	const usesInWindow = (key: string, limit: UsageLimit, time: number) =>
		(counts.get(key)?.times ?? []).filter((at) => at > time - limit.windowMs);

	/** Keeps a count's uses, and ends the count one window after the newest of them. */
	const keep = (key: string, limit: UsageLimit, times: number[]) => {
		clearTimeout(counts.get(key)?.forget);

		const newest = times.at(-1);

		if (newest === undefined) {
			counts.delete(key);

			return;
		}

		const forget = setTimeout(
			() => counts.delete(key),
			newest + limit.windowMs - Date.now(),
		);

		// Unref'd: a shutdown never waits for a count to be dropped.
		forget.unref();
		counts.set(key, { times, forget });
	};

	return {
		takeUse(command, guildId, memberId) {
			const time = Date.now();
			const limits = USAGE_LIMITS[command];

			const counted = [
				{
					scope: "member",
					key: `${command}|${guildId}|${memberId}`,
					limit: limits.member,
				},
				{ scope: "server", key: `${command}|${guildId}`, limit: limits.server },
			] as const;

			for (const { scope, key, limit } of counted) {
				const times = usesInWindow(key, limit, time);
				const [oldest] = times;

				if (oldest !== undefined && times.length >= limit.uses) {
					return {
						allowed: false,
						scope,
						limit,
						retryAfterMs: oldest + limit.windowMs - time,
					};
				}
			}

			for (const { key, limit } of counted) {
				keep(key, limit, [...usesInWindow(key, limit, time), time]);
			}

			let givenBack = false;

			return {
				allowed: true,
				giveBack() {
					if (givenBack) return;

					givenBack = true;

					for (const { key, limit } of counted) {
						const times = [...(counts.get(key)?.times ?? [])];
						const index = times.lastIndexOf(time);

						if (index === -1) continue;

						times.splice(index, 1);
						keep(key, limit, times);
					}
				},
			};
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

		startAsk(guildId, memberId) {
			const members = asking.get(guildId) ?? new Set<string>();

			if (members.has(memberId)) return { started: false, busy: "member" };

			if (members.size >= MAX_ASKS_AT_ONCE) {
				return { started: false, busy: "server" };
			}

			members.add(memberId);
			asking.set(guildId, members);

			let finished = false;

			return {
				started: true,
				finished() {
					// Given back once. A second call must not free the place of a
					// question the member has asked since.
					if (finished) return;

					finished = true;
					members.delete(memberId);

					if (members.size === 0) asking.delete(guildId);
				},
			};
		},

		get size() {
			return counts.size;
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
