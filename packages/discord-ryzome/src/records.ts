import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Opens the bot's SQLite file for the sign-in records. It is the same file
 * that holds the story records, reached through a connection of its own.
 * Deleted rows are overwritten, so a removed grant leaves no sealed token
 * behind in the file.
 */
export function openRecords(path: string): DatabaseSync {
	mkdirSync(dirname(path), { recursive: true });

	const database = new DatabaseSync(path);

	database.exec("PRAGMA busy_timeout = 1000; PRAGMA secure_delete = ON;");

	return database;
}
