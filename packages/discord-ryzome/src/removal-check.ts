import type { AbsenceStore } from "./absence-store.js";
import type { RyzomeConnection } from "./connection.js";
import { describeFailure, type Logger } from "./log.js";
import type { StoryStore } from "./story-store.js";

/** How often the check runs. */
export const REMOVAL_CHECK_INTERVAL_MS = 60 * 60_000;

/** Successful answers in a row that must lack the server before the bot acts. */
const MISSES_BEFORE_ACTING = 2;

/** How long the server must stay missing before its records are deleted. */
export const DELETE_AFTER_MISSING_MS = 24 * 60 * 60_000;

export interface RemovalCheckSettings {
	/** The one server this deployment serves. */
	guildId: string;
	/** Asks Discord which servers the bot is in. */
	listGuildIds(): Promise<string[]>;
	absences: AbsenceStore;
	stories: Pick<StoryStore, "forgetGuild">;
	/** Absent in key mode, where there is no sign-in to cancel. */
	connection?: Pick<RyzomeConnection, "endGrant" | "disconnect">;
	logger: Logger;
	now?: () => number;
}

export interface RemovalCheck {
	/** Runs the check once. It never throws. */
	run(): Promise<void>;
}

/**
 * Discord tells an HTTP-only bot nothing when it is removed from a server, so
 * the bot asks. It acts only on a clear answer: a successful reply that does
 * not list the server. An error, a rate limit or a timeout is "don't know",
 * and starts the count again.
 *
 * - Two misses in a row: the Ryzome sign-in is cancelled.
 * - Still missing 24 hours after the first miss: the server's records are
 *   deleted.
 *
 * The bot never leaves a server by itself.
 */
export function createRemovalCheck(
	settings: RemovalCheckSettings,
): RemovalCheck {
	const { guildId, absences, stories, connection, logger } = settings;
	const now = settings.now ?? Date.now;
	let missesInARow = 0;

	const check = async () => {
		let guildIds: string[];

		try {
			guildIds = await settings.listGuildIds();
		} catch (cause) {
			missesInARow = 0;
			logger.info("removal_check", {
				outcome: "unknown",
				...describeFailure(cause),
				guildId,
			});

			return;
		}

		if (guildIds.includes(guildId)) {
			missesInARow = 0;
			absences.clear(guildId);

			return;
		}

		missesInARow += 1;
		absences.markMissing(guildId, now());

		const missingSince = absences.missingSince(guildId) ?? now();

		if (missesInARow < MISSES_BEFORE_ACTING) {
			logger.info("removal_check", {
				outcome: "missing",
				attempt: missesInARow,
				guildId,
			});

			return;
		}

		if (now() - missingSince >= DELETE_AFTER_MISSING_MS) {
			if (connection) {
				await connection.disconnect(guildId);
			} else {
				stories.forgetGuild(guildId);
				absences.clear(guildId);
			}

			logger.info("removal_check", { outcome: "records-deleted", guildId });

			return;
		}

		const revoked =
			(await connection?.endGrant(guildId)) ?? "nothing-to-revoke";

		logger.info("removal_check", {
			outcome: `missing:${revoked}`,
			attempt: missesInARow,
			guildId,
		});
	};

	return {
		async run() {
			try {
				await check();
			} catch (cause) {
				logger.error("removal_check", {
					outcome: "failed",
					...describeFailure(cause),
					guildId,
				});
			}
		},
	};
}
