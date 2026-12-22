import type { AskLibrary } from "./ask-library.js";
import type { RyzomeConnection } from "./connection.js";
import type { DiscordApi } from "./discord-api.js";
import type { CommandInteraction } from "./interaction.js";
import { describeFailure, type Logger } from "./log.js";
import type { FileDownloader } from "./save-file.js";
import type { StoryLibrary } from "./story-library.js";
import type { StoryStore } from "./story-store.js";
import type { UsageLimits } from "./usage-limits.js";

/** `/ask` while it is on: the one role that may use it, and what answers it. */
export interface AskAccess {
	roleId: string;
	library: AskLibrary;
}

/** Everything a command needs, passed in so tests can stand in for the outside world. */
export interface BotServices {
	/** The one server this deployment serves. */
	guildId: string;
	editorsRoleId: string;
	discord: DiscordApi;
	library: StoryLibrary;
	store: StoryStore;
	downloadFile: FileDownloader;
	limits: UsageLimits;
	logger: Logger;
	/** The server's sign-in to Ryzome. Absent when the bot uses an API key. */
	connection?: RyzomeConnection;
	/** Present only while `/ask` is on. Without it the command is unknown. */
	ask?: AskAccess;
}

/**
 * Replaces the private "working" reply with the result. A failure to do so is
 * logged and swallowed: by then the work itself is done or already reported.
 */
export async function finishPrivately(
	services: BotServices,
	interaction: CommandInteraction,
	content: string,
): Promise<void> {
	try {
		await services.discord.editReply(interaction.token, content);
	} catch (cause) {
		services.logger.error("reply_failed", {
			...describeFailure(cause),
			interactionId: interaction.id,
		});
	}
}

/** A short note for the person, such as " (error 403)", when a status is known. */
export function errorNote(cause: unknown): string {
	const { status } = describeFailure(cause);

	return status ? ` (error ${status})` : "";
}
