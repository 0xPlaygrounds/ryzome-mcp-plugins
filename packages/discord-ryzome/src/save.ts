import { CommandOptionType } from "./commands.js";
import {
	type CommandInteraction,
	type CommandOutcome,
	optionValue,
	privateMessage,
	workPrivately,
} from "./interaction.js";
import { describeFailure } from "./log.js";
import {
	type AcceptedFile,
	checkAttachment,
	type FileRefusal,
	FileRefusedError,
	hasExpectedContents,
} from "./save-file.js";
import { classifyLink, type SavableLink } from "./save-link.js";
import { type BotServices, errorNote, finishPrivately } from "./services.js";

interface SaveTarget {
	guildId: string;
	threadId: string;
	bundleId: string;
}

function refusalMessage(refusal: FileRefusal, bundleUrl: string): string {
	switch (refusal) {
		case "not-a-discord-file":
			return "That file didn't come from Discord's own file storage, so I didn't save it.";
		case "recording":
			return `Audio and video stay out of Discord saves. Add the recording in Ryzome instead: ${bundleUrl}`;
		case "unsupported-type":
			return "I can save PDF, Word, Excel and PowerPoint files and PNG, JPEG, GIF and WebP images. Text files and other types aren't supported yet.";
		case "too-large":
			return `That file is over 20 MB. Add it in Ryzome instead: ${bundleUrl}`;
		case "contents-mismatch":
			return "That file's contents don't match its type, so I didn't save it.";
		case "download-failed":
			return "I couldn't fetch that file from Discord. Try again.";
	}
}

async function saveLink(
	interaction: CommandInteraction,
	target: SaveTarget,
	link: SavableLink,
	services: BotServices,
): Promise<void> {
	const started = Date.now();

	const logged = {
		command: "save link",
		guildId: target.guildId,
		threadId: target.threadId,
	};

	try {
		await services.library.addLink(target.bundleId, link);

		services.logger.info("save", {
			...logged,
			outcome: "saved",
			durationMs: Date.now() - started,
		});

		// The bot never opens a link, so it cannot use the page's own title.
		const titledWith =
			link.kind === "youtube"
				? '"YouTube video" and the video\'s ID'
				: "the link's site and path";

		await finishPrivately(
			services,
			interaction,
			`Saved the link to this story's bundle: ${services.library.bundleUrl(target.bundleId)}\nIts title there is ${titledWith}.`,
		);
	} catch (cause) {
		services.logger.error("save", {
			...logged,
			outcome: "failed",
			...describeFailure(cause),
			durationMs: Date.now() - started,
		});

		await finishPrivately(
			services,
			interaction,
			`Ryzome didn't save that link${errorNote(cause)}. Try again.`,
		);
	}
}

async function saveFile(
	interaction: CommandInteraction,
	target: SaveTarget,
	file: AcceptedFile,
	services: BotServices,
): Promise<void> {
	const started = Date.now();
	const bundleUrl = services.library.bundleUrl(target.bundleId);

	const logged = {
		command: "save file",
		guildId: target.guildId,
		threadId: target.threadId,
	};

	try {
		const bytes = await services.downloadFile(file.url);

		if (!hasExpectedContents(bytes, file.fileType)) {
			throw new FileRefusedError("contents-mismatch");
		}

		await services.library.addFile(target.bundleId, {
			bytes,
			fileName: file.fileName,
			fileType: file.fileType,
		});

		services.logger.info("save", {
			...logged,
			outcome: "saved",
			bytes: bytes.byteLength,
			durationMs: Date.now() - started,
		});

		await finishPrivately(
			services,
			interaction,
			`Saved the file to this story's bundle: ${bundleUrl}\nRyzome now holds its own copy. Deleting the file in Discord doesn't remove that copy. The holder of the Ryzome account removes it in Ryzome.`,
		);
	} catch (cause) {
		if (cause instanceof FileRefusedError) {
			services.logger.info("save", {
				...logged,
				outcome: "refused",
				stage: cause.refusal,
			});

			await finishPrivately(
				services,
				interaction,
				refusalMessage(cause.refusal, bundleUrl),
			);

			return;
		}

		services.logger.error("save", {
			...logged,
			outcome: "failed",
			...describeFailure(cause),
			durationMs: Date.now() - started,
		});

		await finishPrivately(
			services,
			interaction,
			`Ryzome didn't save that file${errorNote(cause)}. Try again.`,
		);
	}
}

/**
 * Runs one file save, unless as many as the service allows are already under
 * way. The place is claimed here, inside the work itself, and not when the
 * command arrives: work that never starts can then never keep a place.
 */
async function saveFileInTurn(
	interaction: CommandInteraction,
	target: SaveTarget,
	file: AcceptedFile,
	services: BotServices,
): Promise<void> {
	const finished = services.limits.startFileSave();

	if (!finished) {
		services.logger.info("save", {
			command: "save file",
			outcome: "refused",
			stage: "busy",
			guildId: target.guildId,
			threadId: target.threadId,
		});

		await finishPrivately(
			services,
			interaction,
			"I'm saving other files right now. Try again in a minute.",
		);

		return;
	}

	try {
		await saveFile(interaction, target, file, services);
	} finally {
		finished();
	}
}

/**
 * `/save`: adds one link or one uploaded file to the bundle of the story post
 * the command is used in. The bundle is found from the server and the post in
 * the signed payload. Nothing the person types can name another bundle.
 */
export function handleSave(
	interaction: CommandInteraction,
	guildId: string,
	services: BotServices,
): CommandOutcome {
	const threadId = interaction.channel_id;

	const bundleId = threadId
		? services.store.findBundleId(guildId, threadId)
		: undefined;

	if (!threadId || !bundleId) {
		return privateMessage(
			"Use /save inside a story post that was opened with /story new.",
		);
	}

	const target = { guildId, threadId, bundleId };
	const { options, resolved } = interaction.data;
	const linkText = optionValue(options, "link", CommandOptionType.String);
	const fileKey = optionValue(options, "file", CommandOptionType.Attachment);

	if (linkText !== undefined && fileKey !== undefined) {
		return privateMessage("Save one thing at a time: a link or a file.");
	}

	if (linkText !== undefined) {
		const link = classifyLink(linkText);

		if (!link) {
			return privateMessage(
				"That isn't a web link I can save. Use a full address that starts with https://.",
			);
		}

		return workPrivately(() => saveLink(interaction, target, link, services));
	}

	if (fileKey === undefined) {
		return privateMessage("Add a link or a file to save.");
	}

	const attachment = resolved?.attachments?.[fileKey];

	if (!attachment) {
		return privateMessage("I couldn't read that file. Try again.");
	}

	const check = checkAttachment(attachment);

	if (!check.accepted) {
		services.logger.info("save", {
			command: "save file",
			outcome: "refused",
			stage: check.refusal,
			guildId,
			threadId,
		});

		return privateMessage(
			refusalMessage(check.refusal, services.library.bundleUrl(bundleId)),
		);
	}

	return workPrivately(() =>
		saveFileInTurn(interaction, target, check.file, services),
	);
}
