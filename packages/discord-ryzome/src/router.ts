import { handleAsk } from "./ask.js";
import { CommandOptionType } from "./commands.js";
import { NotConnectedError, RyzomeUnreachableError } from "./connection.js";
import {
	type CommandInteraction,
	type CommandOutcome,
	pong,
	privateMessage,
	type ReceivedInteraction,
} from "./interaction.js";
import { describeFailure } from "./log.js";
import { DISCONNECTED_MESSAGE, handleRyzome } from "./ryzome-command.js";
import { handleSave } from "./save.js";
import { type BotServices, finishPrivately } from "./services.js";
import { handleStoryNew } from "./story-new.js";
import { type LimitedCommand, limitMessage } from "./usage-limits.js";

export type InteractionRouter = (
	received: ReceivedInteraction,
) => CommandOutcome;

/**
 * The router of a copy that is not set up yet. It answers Discord's PING, so
 * the interactions address can be saved, and refuses everything else.
 */
export function createSetupRouter(): InteractionRouter {
	return (received) =>
		received.kind === "ping"
			? { reply: pong }
			: privateMessage("This bot isn't set up yet.");
}

/** What the person is told when the sign-in gave no access token. */
function noTokenMessage(cause: unknown): string {
	if (cause instanceof NotConnectedError) return DISCONNECTED_MESSAGE;

	return cause instanceof RyzomeUnreachableError
		? "I couldn't reach Ryzome's sign-in service. Nothing was created or saved. Try again in a minute."
		: "Something went wrong before I could start. Nothing was created or saved. Try again.";
}

/**
 * In sign-in mode, makes sure the server's sign-in gives a current access
 * token before a command's work starts. A sign-in that has just ended is
 * then reported as that, before anything is created anywhere, and the use
 * that was counted for the command is given back.
 */
function afterSignInCheck(
	outcome: CommandOutcome,
	interaction: CommandInteraction,
	services: BotServices,
	giveUseBack: () => void,
): CommandOutcome {
	const { connection, guildId } = services;
	const { followUp } = outcome;

	if (!connection || !followUp) return outcome;

	return {
		reply: outcome.reply,
		followUp: async () => {
			try {
				await connection.accessToken(guildId);
			} catch (cause) {
				giveUseBack();
				services.logger.info("interaction_refused", {
					outcome: "no-access-token",
					...describeFailure(cause),
					interactionId: interaction.id,
					guildId,
				});

				await finishPrivately(services, interaction, noTokenMessage(cause));

				return;
			}

			await followUp();
		},
	};
}

/**
 * Decides what a verified interaction may do. Two gates come before any
 * story command: the server must be the one this deployment serves, and the
 * member must hold the role the command needs. That is the Editors role, and
 * for `/ask` the one role named in the settings instead. Both are read from
 * the signed payload, because a server's admins can change who Discord lets
 * run a command.
 *
 * `/ryzome` comes after the server gate and has its own gate, since the
 * person who connects Ryzome need not be an editor. In sign-in mode the story
 * commands are refused while the server has no working sign-in.
 *
 * `/ask` is known only while it is on. Without it the name is answered like
 * any command the bot does not have.
 *
 * A command that passes its own checks and is about to start work is then
 * counted against the limits for the member and for the server. A command
 * that is refused, or answered at once, is not counted.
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

		if (interaction.data.name === "ryzome") {
			return handleRyzome(interaction, guildId, services);
		}

		// Set only for `/ask` while it is on. While it is off, the name passes
		// the same gates as any command the bot does not have.
		const ask = interaction.data.name === "ask" ? services.ask : undefined;

		if (
			!interaction.member?.roles.includes(ask?.roleId ?? services.editorsRoleId)
		) {
			services.logger.info("interaction_refused", {
				outcome: ask ? "not-a-chief-editor" : "not-an-editor",
				interactionId: interaction.id,
				guildId,
			});

			return privateMessage(
				ask
					? "Only the chief editor can use /ask."
					: "Only editors can use this command.",
			);
		}

		if (
			services.connection &&
			services.connection.status(guildId).state !== "connected"
		) {
			services.logger.info("interaction_refused", {
				outcome: "disconnected",
				interactionId: interaction.id,
				guildId,
			});

			return privateMessage(DISCONNECTED_MESSAGE);
		}

		const { name, options } = interaction.data;
		const subcommand = options?.[0];
		let command: LimitedCommand;
		let outcome: CommandOutcome;

		if (name === "save") {
			command = "save";
			outcome = handleSave(interaction, guildId, services);
		} else if (
			name === "story" &&
			subcommand?.type === CommandOptionType.Subcommand &&
			subcommand.name === "new"
		) {
			command = "story new";
			outcome = handleStoryNew(
				interaction,
				guildId,
				subcommand.options,
				services,
			);
		} else if (ask) {
			command = "ask";
			outcome = handleAsk(
				interaction,
				{ guildId, memberId: interaction.member.user.id },
				ask.library,
				services,
			);
		} else {
			return privateMessage("I don't know that command.");
		}

		// No work has started yet: the slower part only runs once the reply is
		// sent, so a command turned away here has changed nothing.
		if (!outcome.followUp) return outcome;

		const verdict = services.limits.takeUse(
			command,
			guildId,
			interaction.member.user.id,
		);

		// In sign-in mode the work starts only once the sign-in has given a
		// current access token.
		if (verdict.allowed) {
			return afterSignInCheck(outcome, interaction, services, verdict.giveBack);
		}

		services.logger.info("interaction_refused", {
			command,
			outcome: `${verdict.scope}-limit`,
			interactionId: interaction.id,
			guildId,
		});

		return privateMessage(limitMessage(command, verdict));
	};
}
