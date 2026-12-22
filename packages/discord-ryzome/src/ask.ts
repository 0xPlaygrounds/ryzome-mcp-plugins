import type { AskLibrary, ConversationFate } from "./ask-library.js";
import { answerMessages, failureMessage } from "./ask-reply.js";
import { CommandOptionType, QUESTION_MAX_LENGTH } from "./commands.js";
import { NotConnectedError, RyzomeUnreachableError } from "./connection.js";
import {
	type CommandInteraction,
	type CommandOutcome,
	optionValue,
	privateMessage,
	workPrivately,
} from "./interaction.js";
import { describeFailure } from "./log.js";
import { DISCONNECTED_MESSAGE } from "./ryzome-command.js";
import { type BotServices, errorNote, finishPrivately } from "./services.js";
import { MAX_ASKS_AT_ONCE } from "./usage-limits.js";

/** Who asks, read from the signed payload. */
export interface Asker {
	guildId: string;
	memberId: string;
}

interface Question extends Asker {
	threadId: string;
	bundleId: string;
	text: string;
}

/**
 * Added to the reply when the conversation of a question could not be
 * deleted. It then still holds the question and whatever was answered.
 */
const NOT_REMOVED_NOTE =
	"I couldn't delete the conversation this question left in Ryzome. It is in the account's conversations as \"Asked from Discord\".";

/**
 * Added to the reply when the bot left the conversation on purpose, because
 * its run may still be going. Whoever holds the account can see the run there.
 */
const KEPT_NOTE =
	"I left this question's conversation in Ryzome, because its run may still be going there. It is in the account's conversations as \"Asked from Discord\".";

/** What the reply says about a conversation that is still in the account. */
function conversationNote(conversation: ConversationFate): string {
	switch (conversation.state) {
		case "removed":
			return "";
		case "kept":
			return KEPT_NOTE;
		case "not-removed":
			return NOT_REMOVED_NOTE;
	}
}

function errorMessage(cause: unknown): string {
	if (cause instanceof NotConnectedError) return DISCONNECTED_MESSAGE;

	if (cause instanceof RyzomeUnreachableError) {
		return "I couldn't reach Ryzome's sign-in service, so the question wasn't answered. Try again in a minute.";
	}

	return `Ryzome didn't answer the question${errorNote(cause)}. Try again.`;
}

/**
 * Posts an answer: the first message replaces the private "working" reply,
 * and each further one follows it, private as well. A failure is logged and
 * ends the posting, since the later parts would make no sense alone.
 */
async function postAnswer(
	services: BotServices,
	interaction: CommandInteraction,
	messages: readonly string[],
): Promise<void> {
	const [first = "", ...others] = messages;

	try {
		await services.discord.replyWithoutPreviews(interaction.token, first);

		for (const message of others) {
			await services.discord.followUpPrivately(interaction.token, message);
		}
	} catch (cause) {
		services.logger.error("reply_failed", {
			...describeFailure(cause),
			interactionId: interaction.id,
		});
	}
}

async function ask(
	interaction: CommandInteraction,
	question: Question,
	library: AskLibrary,
	services: BotServices,
): Promise<void> {
	const started = Date.now();

	const { result, runId, conversation } = await library.ask({
		bundleId: question.bundleId,
		question: question.text,
	});

	const durationMs = Date.now() - started;

	// The run's ID is the one thing that ties a line to Ryzome's own record
	// of what that run did.
	const logged = {
		command: "ask",
		guildId: question.guildId,
		threadId: question.threadId,
		runId,
	};

	if (conversation.state === "not-removed") {
		services.logger.error("ask", {
			...logged,
			outcome: "conversation-not-removed",
			...describeFailure(conversation.cause),
		});
	}

	if (conversation.state === "kept") {
		services.logger.info("ask", { ...logged, outcome: "conversation-kept" });
	}

	const footer = conversationNote(conversation);

	if (result.outcome === "answered") {
		services.logger.info("ask", { ...logged, outcome: "answered", durationMs });

		await postAnswer(
			services,
			interaction,
			answerMessages(result.answer, footer),
		);

		return;
	}

	if (result.outcome === "failed") {
		services.logger.info("ask", {
			...logged,
			outcome: "no-answer",
			stage: result.failure,
			durationMs,
		});
	} else {
		services.logger.error("ask", {
			...logged,
			outcome: "failed",
			...describeFailure(result.cause),
			durationMs,
		});
	}

	const explanation =
		result.outcome === "failed"
			? failureMessage(result.failure)
			: errorMessage(result.cause);

	await finishPrivately(
		services,
		interaction,
		[explanation, footer].filter(Boolean).join("\n"),
	);
}

/**
 * Runs one question, unless the member already has one under way or the
 * server has as many as it may. The place is claimed here, inside the work
 * itself, and not when the command arrives: work that never starts can then
 * never keep a place.
 */
async function askInTurn(
	interaction: CommandInteraction,
	question: Question,
	library: AskLibrary,
	services: BotServices,
): Promise<void> {
	const place = services.limits.startAsk(question.guildId, question.memberId);

	if (!place.started) {
		services.logger.info("ask", {
			command: "ask",
			outcome: "refused",
			stage: `${place.busy}-busy`,
			guildId: question.guildId,
			threadId: question.threadId,
		});

		await finishPrivately(
			services,
			interaction,
			place.busy === "member"
				? "Your earlier question is still waiting for its answer. Ask again once it has arrived."
				: `${MAX_ASKS_AT_ONCE} questions from this server are already waiting for their answers. Try again in a minute.`,
		);

		return;
	}

	try {
		await ask(interaction, question, library, services);
	} finally {
		place.finished();
	}
}

/**
 * `/ask`: puts one question to Ryzome's AI with the bundle of the story post
 * attached, and posts the answer privately. The bundle is found from the
 * server and the post in the signed payload. Nothing the person types can
 * name another bundle.
 *
 * That is all the bot decides. The run is not held to that bundle: it acts
 * with every permission of the sign-in. So the command is off unless
 * `DISCORD_ASK_ROLE_ID` names the one role that may use it.
 */
export function handleAsk(
	interaction: CommandInteraction,
	asker: Asker,
	library: AskLibrary,
	services: BotServices,
): CommandOutcome {
	const threadId = interaction.channel_id;

	const bundleId = threadId
		? services.store.findBundleId(asker.guildId, threadId)
		: undefined;

	if (!threadId || !bundleId) {
		return privateMessage(
			"Use /ask inside a story post that was opened with /story new.",
		);
	}

	const text = optionValue(
		interaction.data.options,
		"question",
		CommandOptionType.String,
	)?.trim();

	if (!text) return privateMessage("Add a question to ask.");

	if (text.length > QUESTION_MAX_LENGTH) {
		return privateMessage(
			`That question is over ${QUESTION_MAX_LENGTH} characters. Shorten it and ask again.`,
		);
	}

	const question = { ...asker, threadId, bundleId, text };

	return workPrivately(() =>
		askInTurn(interaction, question, library, services),
	);
}
