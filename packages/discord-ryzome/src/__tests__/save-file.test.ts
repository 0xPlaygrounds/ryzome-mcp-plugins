import { describe, expect, it, vi } from "vitest";
import {
	checkAttachment,
	createFileDownloader,
	FileRefusedError,
	hasExpectedContents,
} from "../save-file.js";
import { DISCORD_FILE_URL } from "./support.js";

function attachment(filename: string, url: string = DISCORD_FILE_URL) {
	return { filename, size: 1024, url };
}

async function refusalOf(download: Promise<Uint8Array>): Promise<string> {
	try {
		await download;
	} catch (cause) {
		if (cause instanceof FileRefusedError) return cause.refusal;
	}

	return "downloaded";
}

describe("checkAttachment", () => {
	it("accepts a savable file from Discord's file storage", () => {
		expect(checkAttachment(attachment("Budget.DOCX"))).toEqual({
			accepted: true,
			file: {
				url: DISCORD_FILE_URL,
				fileName: "Budget.DOCX",
				fileType:
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			},
		});
	});

	it("strips Unicode format characters from a file name before it becomes a title", () => {
		// A right-to-left override and a zero-width space.
		expect(
			checkAttachment(attachment("Budget \u202Etfard\u200B.pdf")),
		).toMatchObject({ accepted: true, file: { fileName: "Budget tfard.pdf" } });
	});

	it.each([
		"https://cdn.discordapp.com.example/report.pdf",
		"https://example.com/cdn.discordapp.com/report.pdf",
		"http://cdn.discordapp.com/report.pdf",
		"https://cdn.discordapp.com:8443/report.pdf",
		"https://user@cdn.discordapp.com/report.pdf",
		"not a url",
	])("refuses a file addressed as %s", (url) => {
		expect(checkAttachment(attachment("report.pdf", url))).toEqual({
			accepted: false,
			refusal: "not-a-discord-file",
		});
	});

	it.each(["notes.txt", "data.csv", "program.exe", "README", "old.doc"])(
		"refuses %s as an unsupported type",
		(filename) => {
			expect(checkAttachment(attachment(filename))).toEqual({
				accepted: false,
				refusal: "unsupported-type",
			});
		},
	);
});

describe("hasExpectedContents", () => {
	it("checks the leading bytes of each savable type", () => {
		const png = Buffer.from([
			0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0,
		]);

		const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0]);

		expect(
			hasExpectedContents(Buffer.from("%PDF-1.7"), "application/pdf"),
		).toBe(true);
		expect(hasExpectedContents(png, "image/png")).toBe(true);
		expect(hasExpectedContents(png, "application/pdf")).toBe(false);
		expect(hasExpectedContents(png, "image/jpeg")).toBe(false);
		expect(
			hasExpectedContents(
				zip,
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			),
		).toBe(true);
		expect(
			hasExpectedContents(
				Buffer.from("plain text"),
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
			),
		).toBe(false);
	});
});

describe("createFileDownloader", () => {
	it("never fetches an address outside Discord's file storage", async () => {
		const fetchFile = vi.fn<typeof fetch>();
		const download = createFileDownloader(fetchFile);

		expect(await refusalOf(download("https://files.example/report.pdf"))).toBe(
			"not-a-discord-file",
		);
		expect(fetchFile).not.toHaveBeenCalled();
	});

	it("returns the bytes and follows no redirect", async () => {
		const fetchFile = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("%PDF-1.7 made-up"));

		const bytes = await createFileDownloader(fetchFile)(DISCORD_FILE_URL);

		expect(Buffer.from(bytes).toString()).toBe("%PDF-1.7 made-up");
		expect(fetchFile).toHaveBeenCalledWith(
			DISCORD_FILE_URL,
			expect.objectContaining({ redirect: "error" }),
		);
	});

	it("stops reading a stream that passes the size limit", async () => {
		const cancelled = vi.fn();
		let sent = 0;

		const endless = new ReadableStream<Uint8Array>({
			pull(controller) {
				sent += 1;
				controller.enqueue(new Uint8Array(4));
			},
			cancel: cancelled,
		});

		const fetchFile = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response(endless));

		expect(
			await refusalOf(createFileDownloader(fetchFile, 10)(DISCORD_FILE_URL)),
		).toBe("too-large");
		expect(cancelled).toHaveBeenCalled();
		expect(sent).toBeLessThan(10);
	});

	it("refuses a response that announces more than the limit", async () => {
		const fetchFile = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				new Response("small", { headers: { "content-length": "999" } }),
			);

		expect(
			await refusalOf(createFileDownloader(fetchFile, 10)(DISCORD_FILE_URL)),
		).toBe("too-large");
	});

	it("reports a failed fetch without passing the error on", async () => {
		const failing = vi
			.fn<typeof fetch>()
			.mockRejectedValue(new Error(`fetch failed for ${DISCORD_FILE_URL}`));

		const missing = vi
			.fn<typeof fetch>()
			.mockResolvedValue(new Response("gone", { status: 404 }));

		expect(
			await refusalOf(createFileDownloader(failing)(DISCORD_FILE_URL)),
		).toBe("download-failed");
		expect(
			await refusalOf(createFileDownloader(missing)(DISCORD_FILE_URL)),
		).toBe("download-failed");
	});
});
