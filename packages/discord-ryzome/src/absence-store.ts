import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export interface AbsenceStore {
	/** When the server was first found missing, in milliseconds, if it still is. */
	missingSince(guildId: string): number | undefined;
	/** Records the first time the server was found missing. A later call keeps that time. */
	markMissing(guildId: string, at: number): void;
	/** Forgets the absence: the server was seen again, or its records are gone. */
	clear(guildId: string): void;
}

const absenceRowSchema = z.object({ missing_since: z.string() });

/**
 * The `absences` table: the server's ID and the time the bot was first found
 * to be gone from it. It is kept in the file, so a restart does not start the
 * wait before deletion again.
 */
export function createAbsenceStore(database: DatabaseSync): AbsenceStore {
	database.exec(`
		CREATE TABLE IF NOT EXISTS absences (
			guild_id TEXT PRIMARY KEY,
			missing_since TEXT NOT NULL
		) STRICT;
	`);

	const select = database.prepare(
		"SELECT missing_since FROM absences WHERE guild_id = ?",
	);

	const insert = database.prepare(
		"INSERT OR IGNORE INTO absences (guild_id, missing_since) VALUES (?, ?)",
	);

	const remove = database.prepare("DELETE FROM absences WHERE guild_id = ?");

	return {
		missingSince(guildId) {
			const row = select.get(guildId);

			if (row === undefined) return undefined;

			return Date.parse(absenceRowSchema.parse({ ...row }).missing_since);
		},

		markMissing(guildId, at) {
			insert.run(guildId, new Date(at).toISOString());
		},

		clear(guildId) {
			remove.run(guildId);
		},
	};
}
