import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createStoryLibrary, type RyzomeGateway } from "../story-library.js";
import { BUNDLE_ID, PDF_BYTES } from "./support.js";

const DOCUMENT_ID = "b".repeat(24);

function gateway() {
	const calls: string[] = [];

	const note =
		<Arguments extends unknown[], Result>(name: string, result: Result) =>
		async (..._arguments: Arguments) => {
			calls.push(name);

			return result;
		};

	const document = { _id: { $oid: DOCUMENT_ID } };

	const ryzome = {
		createBundle: vi.fn(note("createBundle", { _id: { $oid: BUNDLE_ID } })),
		createDocument: vi.fn(note("createDocument", document)),
		patchBundle: vi.fn(note("patchBundle", undefined)),
		requestUploadUrl: vi.fn(
			note("requestUploadUrl", {
				url: "https://uploads.example/bucket",
				fields: { policy: "made-up" },
			}),
		),
		uploadFile: vi.fn(note("uploadFile", undefined)),
	};

	const client: RyzomeGateway = ryzome;

	return { ryzome, calls, client };
}

describe("createStoryLibrary", () => {
	it("creates an empty bundle and returns its Ryzome address", async () => {
		const { ryzome, client } = gateway();

		const bundle = await createStoryLibrary(
			client,
			"https://ryzome.example/",
		).createStoryBundle({ title: "City budget", description: "News" });

		expect(ryzome.createBundle).toHaveBeenCalledWith({
			title: "City budget",
			description: "News",
			documentIds: [],
		});
		expect(bundle).toEqual({
			id: BUNDLE_ID,
			url: `https://ryzome.example/workspace?document=${BUNDLE_ID}`,
		});
	});

	it("stores a link as a website or a YouTube document and adds it to the bundle", async () => {
		const { ryzome, client } = gateway();
		const library = createStoryLibrary(client, "https://ryzome.example");

		await library.addLink(BUNDLE_ID, {
			kind: "website",
			url: "https://example.com/report?draft=2",
			title: "example.com/report",
		});
		await library.addLink(BUNDLE_ID, {
			kind: "youtube",
			videoId: "abcdefghijk",
			title: "YouTube video abcdefghijk",
		});

		expect(ryzome.createDocument.mock.calls).toEqual([
			[
				{
					title: "example.com/report",
					content: {
						_type: "Website",
						_content: { url: "https://example.com/report?draft=2" },
					},
				},
			],
			[
				{
					title: "YouTube video abcdefghijk",
					content: { _type: "Youtube", _content: { videoId: "abcdefghijk" } },
				},
			],
		]);
		expect(ryzome.patchBundle).toHaveBeenCalledWith(BUNDLE_ID, {
			operations: [{ _type: "addDocument", id: DOCUMENT_ID }],
		});
	});

	it("uploads a file under the SHA-256 of its bytes, then files it in the bundle", async () => {
		const { ryzome, calls, client } = gateway();
		const key = createHash("sha256").update(PDF_BYTES).digest("hex");

		await createStoryLibrary(client, "https://ryzome.example").addFile(
			BUNDLE_ID,
			{
				bytes: PDF_BYTES,
				fileName: "Budget report.pdf",
				fileType: "application/pdf",
			},
		);

		expect(calls).toEqual([
			"requestUploadUrl",
			"uploadFile",
			"createDocument",
			"patchBundle",
		]);
		expect(ryzome.requestUploadUrl).toHaveBeenCalledWith(key);
		expect(ryzome.uploadFile).toHaveBeenCalledWith(
			"https://uploads.example/bucket",
			{ policy: "made-up" },
			PDF_BYTES,
			"application/pdf",
		);
		expect(ryzome.createDocument).toHaveBeenCalledWith({
			title: "Budget report.pdf",
			content: {
				_type: "File",
				_content: {
					_type: "s3Object",
					key,
					file_type: "application/pdf",
					download_url: "",
				},
			},
		});
		expect(ryzome.patchBundle).toHaveBeenCalledWith(BUNDLE_ID, {
			operations: [{ _type: "addDocument", id: DOCUMENT_ID }],
		});
	});
});
