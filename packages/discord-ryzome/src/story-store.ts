import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/** The link between one story post in Discord and its Ryzome bundle. */
export interface StoryRecord {
	guildId: string;
	threadId: string;
	bundleId: string;
}

export interface StoryStore {
	link(record: StoryRecord): void;
	/**
	 * The bundle of a story post. Keyed by server as well as post, so one
	 * server can never resolve another server's story.
	 */
	findBundleId(guildId: string, threadId: string): string | undefined;
	close(): void;
}

const storyRowSchema = z.object({ bundle_id: z.string() }).optional();

/**
 * Opens the bot's only stored state: one row per story. It holds no tokens,
 * no user IDs and no text.
 */
export function openStoryStore(path: string): StoryStore {
	mkdirSync(dirname(path), { recursive: true });

	const database = new DatabaseSync(path);

	database.exec(`
		PRAGMA busy_timeout = 1000;
		CREATE TABLE IF NOT EXISTS stories (
			guild_id TEXT NOT NULL,
			thread_id TEXT NOT NULL,
			bundle_id TEXT NOT NULL,
			created_at TEXT NOT NULL,
			PRIMARY KEY (guild_id, thread_id)
		) STRICT;
	`);

	const insert = database.prepare(
		"INSERT INTO stories (guild_id, thread_id, bundle_id, created_at) VALUES (?, ?, ?, ?)",
	);

	const select = database.prepare(
		"SELECT bundle_id FROM stories WHERE guild_id = ? AND thread_id = ?",
	);

	return {
		link(record) {
			insert.run(
				record.guildId,
				record.threadId,
				record.bundleId,
				new Date().toISOString(),
			);
		},

		findBundleId(guildId, threadId) {
			const row = select.get(guildId, threadId);

			return storyRowSchema.parse(row === undefined ? undefined : { ...row })
				?.bundle_id;
		},

		close() {
			database.close();
		},
	};
}
