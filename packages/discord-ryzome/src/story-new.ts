import {
	CommandOptionType,
	SECTION_MAX_LENGTH,
	SLUG_MAX_LENGTH,
} from "./commands.js";
import {
	type CommandInteraction,
	type CommandOption,
	type CommandOutcome,
	optionValue,
	privateMessage,
	workPrivately,
} from "./interaction.js";
import { describeFailure } from "./log.js";
import { type BotServices, errorNote, finishPrivately } from "./services.js";

/** A new story's post gets this forum tag when the forum has one by this name. */
const FIRST_STATUS_TAG = "Pitched";

type Step = "forum" | "bundle" | "post" | "record" | "sign-in";

/** The server's sign-in ended or was replaced while a story was being opened. */
class SignInChangedError extends Error {
	constructor() {
		super("The sign-in changed while the story was being opened");
		this.name = "SignInChangedError";
	}
}

interface StoryRequest {
	guildId: string;
	slug: string;
	section: string | undefined;
}

/**
 * One line of plain text: control characters removed, whitespace collapsed.
 * Unicode format characters go too, because a text-direction override would
 * make a title read differently from what was typed.
 */
function cleanLine(text: string): string {
	return text
		.replace(/\p{Cf}+/gu, "")
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

function failureMessage(step: Step, cause: unknown): string {
	const note = errorNote(cause);

	switch (step) {
		case "forum":
			return `I can't see the story forum${note}. Nothing was created. Ask an admin to check the bot's access to it.`;
		case "bundle":
			return `Ryzome didn't confirm the bundle${note}, so no forum post was opened. A bundle may have been left in Ryzome. Try again.`;
		case "post":
			return `Discord didn't confirm the forum post${note}. An empty bundle was left in Ryzome, and a post may have been opened where /save won't work. Check that the bot can post in the story forum, then try again.`;
		case "record":
			return "The post and the bundle were created, but I couldn't link them, so /save won't work in that post. Run /story new again.";
		case "sign-in":
			return "Ryzome was disconnected or connected again while this story was being opened. The post and the bundle were created but are not linked, so /save won't work in that post. Run /story new again.";
	}
}

async function openStory(
	interaction: CommandInteraction,
	story: StoryRequest,
	services: BotServices,
): Promise<void> {
	const started = Date.now();

	// Which sign-in the story is opened under. Without sign-in there is none.
	const generation = services.connection?.generation(story.guildId);
	let step: Step = "forum";

	try {
		// Looked up first: if the bot cannot see the forum, nothing is created.
		const tagId = await services.discord.findForumTagId(FIRST_STATUS_TAG);

		// The bundle comes before the post, so a failure never leaves a post
		// without a bundle.
		step = "bundle";

		const bundle = await services.library.createStoryBundle({
			title: story.slug,
			description: story.section,
		});

		step = "post";

		const threadId = await services.discord.createStoryPost({
			name: story.slug,
			content: `Story bundle in Ryzome: ${bundle.url}\nUse /save in this post to file a link or a file into it.`,
			tagId,
		});

		// A disconnect that finished meanwhile has deleted this server's records,
		// and a sign-in stored meanwhile may be another account's. The record is
		// then left out: it would bring back a story of the sign-in that is gone.
		// Nothing can change between this look and the record.
		if (services.connection?.generation(story.guildId) !== generation) {
			step = "sign-in";

			throw new SignInChangedError();
		}

		step = "record";
		services.store.link({
			guildId: story.guildId,
			threadId,
			bundleId: bundle.id,
		});

		services.logger.info("story_new", {
			command: "story new",
			outcome: "created",
			guildId: story.guildId,
			threadId,
			durationMs: Date.now() - started,
		});

		await finishPrivately(
			services,
			interaction,
			`Story opened: <#${threadId}>\nIts Ryzome bundle: ${bundle.url}`,
		);
	} catch (cause) {
		const failure = describeFailure(cause);

		services.logger.error("story_new", {
			command: "story new",
			outcome: "failed",
			...failure,
			stage: failure.stage ?? step,
			guildId: story.guildId,
			durationMs: Date.now() - started,
		});

		await finishPrivately(services, interaction, failureMessage(step, cause));
	}
}

/**
 * `/story new`: creates a Ryzome bundle, then a forum post that links to it,
 * and records which post belongs to which bundle.
 */
export function handleStoryNew(
	interaction: CommandInteraction,
	guildId: string,
	options: readonly CommandOption[] | undefined,
	services: BotServices,
): CommandOutcome {
	const slug = cleanLine(
		optionValue(options, "slug", CommandOptionType.String) ?? "",
	);

	const section = cleanLine(
		optionValue(options, "section", CommandOptionType.String) ?? "",
	);

	if (!slug || slug.length > SLUG_MAX_LENGTH) {
		return privateMessage(
			`Give the story a slug of up to ${SLUG_MAX_LENGTH} characters.`,
		);
	}

	if (section.length > SECTION_MAX_LENGTH) {
		return privateMessage(
			`Keep the section to ${SECTION_MAX_LENGTH} characters or fewer.`,
		);
	}

	const story = { guildId, slug, section: section || undefined };

	return workPrivately(() => openStory(interaction, story, services));
}
