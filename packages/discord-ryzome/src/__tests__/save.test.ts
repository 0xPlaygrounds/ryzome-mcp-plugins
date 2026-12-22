import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import { describe, expect, it } from "vitest";
import { handleSave } from "../save.js";
import { FileRefusedError } from "../save-file.js";
import {
	BUNDLE_ID,
	BUNDLE_URL,
	type CommandPayload,
	commandInteraction,
	DISCORD_FILE_URL,
	GUILD_ID,
	INTERACTION_TOKEN,
	OTHER_GUILD_ID,
	OTHER_THREAD_ID,
	PDF_BYTES,
	STORY_THREAD_ID,
	saveFileCommand,
	saveLinkCommand,
	testServices,
} from "./support.js";

function storyServices() {
	const context = testServices();

	context.store.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});

	return context;
}

function save(
	command: CommandPayload,
	services: ReturnType<typeof testServices>["services"],
) {
	return handleSave(commandInteraction(command), GUILD_ID, services);
}

describe("/save", () => {
	it("is refused outside a story post", () => {
		const { services, library } = storyServices();

		const outcome = handleSave(
			commandInteraction(saveLinkCommand("https://example.com/report"), {
				channelId: OTHER_THREAD_ID,
			}),
			GUILD_ID,
			services,
		);

		expect(outcome.reply).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(outcome.followUp).toBeUndefined();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("does not find a story post under another server's ID", () => {
		const { services, library } = storyServices();

		const outcome = handleSave(
			commandInteraction(saveLinkCommand("https://example.com/report")),
			OTHER_GUILD_ID,
			services,
		);

		expect(outcome.followUp).toBeUndefined();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("adds a link to the bundle recorded for the post", async () => {
		const { services, library, discord } = storyServices();

		const outcome = save(
			saveLinkCommand("https://example.com/report"),
			services,
		);

		expect(outcome.reply).toEqual({ type: 5, data: { flags: 64 } });
		await outcome.followUp?.();

		expect(library.addLink).toHaveBeenCalledWith(BUNDLE_ID, {
			kind: "website",
			url: "https://example.com/report",
			title: "example.com/report",
		});
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("Saved the link"),
		);
	});

	it.each([
		["https://example.com/report", "the link's site and path"],
		["https://youtu.be/abcdefghijk", '"YouTube video" and the video\'s ID'],
	])(
		"tells the person how the saved link %s is titled in the bundle",
		async (link, titledWith) => {
			const { services, discord } = storyServices();

			await save(saveLinkCommand(link), services).followUp?.();

			expect(discord.editReply).toHaveBeenCalledWith(
				INTERACTION_TOKEN,
				expect.stringContaining(`Its title there is ${titledWith}.`),
			);
		},
	);

	it("refuses text that is not a web link without calling Ryzome", () => {
		const { services, library } = storyServices();
		const outcome = save(saveLinkCommand("javascript:alert(1)"), services);

		expect(outcome.reply.type).toBe(4);
		expect(outcome.followUp).toBeUndefined();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("takes one thing at a time", () => {
		const { services, library, downloadFile } = storyServices();
		const both = saveFileCommand({ filename: "report.pdf" });

		both.options?.push({ type: 3, name: "link", value: "https://example.com" });

		expect(save(both, services).followUp).toBeUndefined();
		expect(save({ name: "save" }, services).followUp).toBeUndefined();
		expect(downloadFile).not.toHaveBeenCalled();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("downloads an accepted file and stores it in the post's bundle", async () => {
		const { services, library, downloadFile, discord } = storyServices();

		downloadFile.mockResolvedValue(PDF_BYTES);
		await save(
			saveFileCommand({ filename: "Budget report.pdf" }),
			services,
		).followUp?.();

		expect(downloadFile).toHaveBeenCalledWith(DISCORD_FILE_URL);
		expect(library.addFile).toHaveBeenCalledWith(BUNDLE_ID, {
			bytes: PDF_BYTES,
			fileName: "Budget report.pdf",
			fileType: "application/pdf",
		});
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("Saved the file"),
		);
	});

	it.each([
		[
			"a file from another host",
			{ filename: "report.pdf", url: "https://files.example/report.pdf" },
		],
		[
			"a file over the size limit",
			{ filename: "report.pdf", size: 20 * 1024 * 1024 + 1 },
		],
		[
			"audio, by its type",
			{ filename: "notes.pdf", content_type: "audio/mpeg" },
		],
		["video, by its extension", { filename: "Interview.MP4" }],
		[
			"a type that is not on the list",
			{ filename: "notes.txt", content_type: "text/plain" },
		],
	])("refuses %s before any download", (_label, attachment) => {
		const { services, library, downloadFile } = storyServices();
		const outcome = save(saveFileCommand(attachment), services);

		expect(outcome.reply).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(outcome.followUp).toBeUndefined();
		expect(downloadFile).not.toHaveBeenCalled();
		expect(library.addFile).not.toHaveBeenCalled();
	});

	it("sends a recording to Ryzome's own upload, and not to the unsupported-type answer", () => {
		const { services } = storyServices();

		// By extension alone, with no type declared: without the recording rule
		// this file would only be refused as an unsupported type.
		const outcome = save(
			saveFileCommand({ filename: "Interview.MP4" }),
			services,
		);

		expect(outcome.reply).toMatchObject({
			type: 4,
			data: { content: expect.stringContaining(BUNDLE_URL) },
		});
	});

	it("runs three file saves at a time and tells a fourth to try again", async () => {
		const { services, library, downloadFile, discord } = storyServices();
		const downloads: Array<(bytes: Uint8Array) => void> = [];

		downloadFile.mockImplementation(
			() =>
				new Promise((resolve) => {
					downloads.push(resolve);
				}),
		);

		const start = () =>
			save(saveFileCommand({ filename: "report.pdf" }), services).followUp?.();

		const running = [start(), start(), start()];

		await start();

		expect(downloadFile).toHaveBeenCalledTimes(3);
		expect(discord.editReply).toHaveBeenLastCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("Try again"),
		);

		// A finished save gives its place back, whether it worked or not.
		library.addFile.mockRejectedValueOnce(new Error("made-up failure"));

		for (const finish of downloads) finish(PDF_BYTES);

		await Promise.all(running);

		const next = start();

		expect(downloadFile).toHaveBeenCalledTimes(4);
		downloads.at(-1)?.(PDF_BYTES);
		await next;
		expect(library.addFile).toHaveBeenCalledTimes(4);
	});

	it("refuses a file whose bytes are not what its type says", async () => {
		const { services, library, downloadFile, discord } = storyServices();

		downloadFile.mockResolvedValue(Buffer.from("MZ made-up program bytes"));
		await save(
			saveFileCommand({ filename: "report.pdf" }),
			services,
		).followUp?.();

		expect(library.addFile).not.toHaveBeenCalled();
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("don't match its type"),
		);
	});

	it("reports a download that passed the size limit", async () => {
		const { services, library, downloadFile, discord } = storyServices();

		downloadFile.mockRejectedValue(new FileRefusedError("too-large"));
		await save(
			saveFileCommand({ filename: "report.pdf" }),
			services,
		).followUp?.();

		expect(library.addFile).not.toHaveBeenCalled();
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("over 20 MB"),
		);
	});

	it("keeps links, file names and error bodies out of the logs and the reply", async () => {
		const { services, library, downloadFile, discord, logLines } =
			storyServices();

		downloadFile.mockResolvedValue(PDF_BYTES);
		library.addFile.mockRejectedValue(
			new RyzomeApiError({
				stage: "uploadFile",
				method: "POST",
				path: "https://uploads.example/bucket?X-Amz-Signature=made-up-signature",
				status: 403,
				body: "<Error>made-up-error-body</Error>",
				retryable: false,
			}),
		);
		await save(
			saveFileCommand({ filename: "Source memo.pdf" }),
			services,
		).followUp?.();

		const written = [...logLines, ...discord.editReply.mock.calls.flat()].join(
			"\n",
		);

		expect(written).toContain("ryzome:uploadFile");
		expect(written).toContain("403");

		for (const secret of [
			"X-Amz-Signature",
			"made-up-error-body",
			"Source memo",
			"ephemeral-attachments",
			INTERACTION_TOKEN.slice(8),
		]) {
			expect(logLines.join("\n")).not.toContain(secret);
		}

		expect(written).not.toContain("made-up-error-body");
		expect(written).not.toContain("X-Amz-Signature");
	});

	it("keeps a saved link and its title out of the logs and the reply when Ryzome fails", async () => {
		const { services, library, discord, logLines } = storyServices();
		const link = "https://source.example/leaked-memo?token=made-up-token";

		// Ryzome's error echoes the request back, link and title included.
		library.addLink.mockRejectedValue(
			new RyzomeApiError({
				stage: "createDocument",
				method: "POST",
				path: "/document",
				status: 422,
				body: JSON.stringify({
					title: "source.example/leaked-memo",
					url: link,
				}),
				retryable: false,
			}),
		);
		await save(saveLinkCommand(link), services).followUp?.();

		const written = [...logLines, ...discord.editReply.mock.calls.flat()].join(
			"\n",
		);

		expect(written).toContain("ryzome:createDocument");
		expect(written).toContain("422");

		for (const secret of ["source.example", "leaked-memo", "made-up-token"]) {
			expect(written).not.toContain(secret);
		}
	});
});
