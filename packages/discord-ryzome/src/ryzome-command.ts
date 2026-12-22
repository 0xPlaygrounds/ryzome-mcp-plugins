import { CommandOptionType } from "./commands.js";
import type { ConnectionStatus, RevokeOutcome } from "./connection.js";
import {
	type CommandInteraction,
	type CommandOutcome,
	privateMessage,
	workPrivately,
} from "./interaction.js";
import { describeFailure } from "./log.js";
import { type BotServices, finishPrivately } from "./services.js";

/** Discord's permission bits for Administrator and Manage Server. */
const ADMINISTRATOR = 1n << 3n;

const MANAGE_SERVER = 1n << 5n;

/** Shown by every command that needs Ryzome while the server has no usable sign-in. */
export const DISCONNECTED_MESSAGE =
	"Ryzome is disconnected. Someone with Manage Server needs to run /ryzome connect.";

const KEPT_IN_RYZOME =
	"Everything saved in Ryzome is still there, in the account that was signed in.";

/**
 * Whether the member may manage the server. Discord sends the member's
 * permissions inside the signed payload, and gives an administrator every
 * permission, so either bit passes.
 */
export function canManageServer(permissions: string | undefined): boolean {
	if (permissions === undefined) return false;

	return (BigInt(permissions) & (ADMINISTRATOR | MANAGE_SERVER)) !== 0n;
}

/**
 * Said wherever the bot shows that `/ask` is on. The run is not held to one
 * story, so whoever reads the status should know what the one role can reach.
 */
export const ASK_WARNING =
	"/ask is for the chief editor only. A run it starts can read and edit everything in the connected Ryzome account, and it can use the web.";

function statusMessage(status: ConnectionStatus, askOn: boolean): string {
	switch (status.state) {
		case "not-connected":
			return "Ryzome isn't connected yet. Someone with Manage Server needs to run /ryzome connect.";
		case "broken":
			return `${DISCONNECTED_MESSAGE} The earlier sign-in stopped working.`;
		case "connected": {
			const since = Math.floor(Date.parse(status.connectedAt) / 1000);

			return [
				`Ryzome is connected, since <t:${since}:f>.`,
				`Permissions: \`${status.scope}\``,
				askOn
					? `Commands on: /story new, /save, /ask.\n${ASK_WARNING}`
					: "Commands on: /story new, /save.",
			].join("\n");
		}
	}
}

function disconnectMessage(outcome: RevokeOutcome): string {
	const removed =
		"I removed the sign-in and this server's story records from the bot, so /save no longer works in the older posts.";

	switch (outcome) {
		case "revoked":
			return `Ryzome is disconnected. ${removed} ${KEPT_IN_RYZOME}`;
		case "not-confirmed":
			return `${removed} Ryzome didn't confirm that the sign-in was cancelled. The bot has deleted its own copy of it. To be sure it is cancelled, ask whoever runs this bot. ${KEPT_IN_RYZOME}`;
		case "nothing-to-revoke":
			return `Ryzome wasn't connected. I removed this server's story records from the bot. ${KEPT_IN_RYZOME}`;
	}
}

/**
 * `/ryzome connect`, `disconnect` and `status`. Connect and disconnect are for
 * members who may manage the server. Status is also open to editors. The gate
 * is checked here, in the bot, because a server's admins can change who
 * Discord lets run a command.
 */
export function handleRyzome(
	interaction: CommandInteraction,
	guildId: string,
	services: BotServices,
): CommandOutcome {
	const { connection } = services;
	const subcommand = interaction.data.options?.[0];

	if (!connection || subcommand?.type !== CommandOptionType.Subcommand) {
		return privateMessage("I don't know that command.");
	}

	const member = interaction.member;
	const isManager = canManageServer(member?.permissions);

	if (subcommand.name === "status") {
		if (!isManager && !member?.roles.includes(services.editorsRoleId)) {
			services.logger.info("interaction_refused", {
				outcome: "not-an-editor",
				interactionId: interaction.id,
				guildId,
			});

			return privateMessage("Only editors can use this command.");
		}

		return privateMessage(
			statusMessage(connection.status(guildId), services.ask !== undefined),
		);
	}

	if (subcommand.name !== "connect" && subcommand.name !== "disconnect") {
		return privateMessage("I don't know that command.");
	}

	const memberId = member?.user.id;

	if (!isManager || memberId === undefined) {
		services.logger.info("interaction_refused", {
			outcome: "not-a-manager",
			interactionId: interaction.id,
			guildId,
		});

		return privateMessage(
			"Only someone with the Manage Server permission can connect or disconnect Ryzome.",
		);
	}

	if (subcommand.name === "connect") {
		const link = connection.startSignIn(guildId, memberId);

		if (!link) {
			return privateMessage(
				"Too many sign-in links were made for this server in the last hour. Try again later.",
			);
		}

		// The angle brackets stop Discord from opening the link to preview it.
		return privateMessage(
			[
				"Sign in with the Ryzome account that should hold this server's stories:",
				`<${link}>`,
				"The link works once, for 10 minutes. It connects whichever account signs in, so don't pass it on.",
			].join("\n"),
		);
	}

	return workPrivately(async () => {
		try {
			const outcome = await connection.disconnect(guildId);

			await finishPrivately(services, interaction, disconnectMessage(outcome));
		} catch (cause) {
			services.logger.error("disconnect", {
				outcome: "failed",
				...describeFailure(cause),
				guildId,
			});

			await finishPrivately(
				services,
				interaction,
				"I couldn't finish disconnecting. Try again.",
			);
		}
	});
}
