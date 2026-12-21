import { createHash } from "node:crypto";
import { buildDocumentAppUrl, type RyzomeClient } from "@ryzome-ai/ryzome-core";
import type { SavableLink } from "./save-link.js";

/** The one field the bot reads from a document Ryzome has just created. */
interface Created {
	_id: { $oid: string };
}

/**
 * The five client calls the bot makes, all public methods of ryzome-core's
 * client. Each takes the client's own arguments, and each result is narrowed
 * to the fields the bot reads.
 */
export interface RyzomeGateway {
	createBundle(
		...input: Parameters<RyzomeClient["createBundle"]>
	): Promise<Created>;
	createDocument(
		...input: Parameters<RyzomeClient["createDocument"]>
	): Promise<Created>;
	patchBundle(...input: Parameters<RyzomeClient["patchBundle"]>): Promise<void>;
	requestUploadUrl(
		...input: Parameters<RyzomeClient["requestUploadUrl"]>
	): Promise<{ url: string; fields: Record<string, string> }>;
	uploadFile(...input: Parameters<RyzomeClient["uploadFile"]>): Promise<void>;
}

export interface NewStory {
	title: string;
	description: string | undefined;
}

export interface StoryBundle {
	id: string;
	url: string;
}

export interface SavedFile {
	bytes: Uint8Array;
	fileName: string;
	fileType: string;
}

/** What the commands need from Ryzome: a bundle per story, and things added to it. */
export interface StoryLibrary {
	createStoryBundle(story: NewStory): Promise<StoryBundle>;
	bundleUrl(bundleId: string): string;
	addLink(bundleId: string, link: SavableLink): Promise<void>;
	addFile(bundleId: string, file: SavedFile): Promise<void>;
}

/**
 * None of these calls is retried. A lost response can follow a create that
 * went through, so a retry could store the same thing twice.
 */
export function createStoryLibrary(
	ryzome: RyzomeGateway,
	appUrl: string,
): StoryLibrary {
	const addToBundle = (bundleId: string, documentId: string) =>
		ryzome.patchBundle(bundleId, {
			operations: [{ _type: "addDocument", id: documentId }],
		});

	return {
		async createStoryBundle(story) {
			const bundle = await ryzome.createBundle({
				title: story.title,
				description: story.description,
				documentIds: [],
			});

			return {
				id: bundle._id.$oid,
				url: buildDocumentAppUrl(appUrl, bundle._id.$oid),
			};
		},

		bundleUrl: (bundleId) => buildDocumentAppUrl(appUrl, bundleId),

		async addLink(bundleId, link) {
			// Without a title, Ryzome's API files a link as "Untitled Website 1",
			// so the one made from the link's own text is sent.
			const document = await ryzome.createDocument({
				title: link.title,
				content:
					link.kind === "youtube"
						? { _type: "Youtube", _content: { videoId: link.videoId } }
						: { _type: "Website", _content: { url: link.url } },
			});

			await addToBundle(bundleId, document._id.$oid);
		},

		async addFile(bundleId, file) {
			// Ryzome signs uploads only for a key that is the SHA-256 of the
			// bytes, the same key the app uses, so the account purge covers it.
			const key = createHash("sha256").update(file.bytes).digest("hex");
			const upload = await ryzome.requestUploadUrl(key);

			await ryzome.uploadFile(
				upload.url,
				upload.fields,
				file.bytes,
				file.fileType,
			);

			const document = await ryzome.createDocument({
				title: file.fileName,
				content: {
					_type: "File",
					_content: {
						_type: "s3Object",
						key,
						file_type: file.fileType,
						download_url: "",
					},
				},
			});

			await addToBundle(bundleId, document._id.$oid);
		},
	};
}
