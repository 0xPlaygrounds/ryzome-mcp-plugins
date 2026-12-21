import { CommandOptionType } from "./commands.js";
import {
	type CommandOutcome,
	pong,
	privateMessage,
	type ReceivedInteraction,
} from "./interaction.js";
import { handleSave } from "./save.js";
import type { BotServices } from "./services.js";
import { handleStoryNew } from "./story-new.js";

export type InteractionRouter = (
	received: ReceivedInteraction,
) => CommandOutcome;

/**
 * Decides what a verified interaction may do. Two gates come before any
 * command: the server must be the one this deployment serves, and the member
 * must hold the Editors role. Both are read from the signed payload, because
 * a server's admins can change who Discord lets run a command.
 */
export function createInteractionRouter(
	services: BotServices,
): InteractionRouter {
	return (received) => {
		if (received.kind === "ping") return { reply: pong };

		if (received.kind === "unsupported") {
			return privateMessage("I only answer the /story and /save commands.");
		}

		const { interaction } = received;
		const guildId = interaction.guild_id;

		if (guildId !== services.guildId) {
			services.logger.info("interaction_refused", {
				outcome: "other-server",
				interactionId: interaction.id,
			});

			return privateMessage("This bot isn't set up for this server.");
		}

		if (!interaction.member?.roles.includes(services.editorsRoleId)) {
			services.logger.info("interaction_refused", {
				outcome: "not-an-editor",
				interactionId: interaction.id,
				guildId,
			});

			return privateMessage("Only editors can use this command.");
		}

		const { name, options } = interaction.data;

		if (name === "save") return handleSave(interaction, guildId, services);

		const subcommand = options?.[0];

		if (
			name === "story" &&
			subcommand?.type === CommandOptionType.Subcommand &&
			subcommand.name === "new"
		) {
			return handleStoryNew(interaction, guildId, subcommand.options, services);
		}

		return privateMessage("I don't know that command.");
	};
}
