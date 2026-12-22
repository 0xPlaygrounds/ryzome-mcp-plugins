import type { Attachment } from "./interaction.js";

/** Discord's default per-file limit. Members with paid plans can upload more. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

const DOWNLOAD_TIMEOUT_MS = 60_000;

/** The only hosts a file is ever fetched from. */
const DISCORD_FILE_HOSTS = new Set([
	"cdn.discordapp.com",
	"media.discordapp.net",
]);

const SAVABLE_FILE_TYPES = new Map([
	["pdf", "application/pdf"],
	[
		"docx",
		"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	],
	["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
	[
		"pptx",
		"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	],
	["png", "image/png"],
	["jpg", "image/jpeg"],
	["jpeg", "image/jpeg"],
	["gif", "image/gif"],
	["webp", "image/webp"],
]);

const RECORDING_EXTENSIONS = new Set([
	"aac",
	"aiff",
	"avi",
	"flac",
	"m4a",
	"m4v",
	"mkv",
	"mov",
	"mp3",
	"mp4",
	"mpeg",
	"mpg",
	"oga",
	"ogg",
	"opus",
	"wav",
	"webm",
	"wma",
	"wmv",
]);

/** PDF readers accept a header anywhere in the first kilobyte, and so does Ryzome. */
const PDF_HEADER_WINDOW = 1024;

export type FileRefusal =
	| "not-a-discord-file"
	| "recording"
	| "unsupported-type"
	| "too-large"
	| "contents-mismatch"
	| "download-failed"
	/** Every place for a file save is taken. */
	| "busy";

export class FileRefusedError extends Error {
	readonly refusal: FileRefusal;

	constructor(refusal: FileRefusal) {
		super(`File refused: ${refusal}`);
		this.name = "FileRefusedError";
		this.refusal = refusal;
	}
}

export interface AcceptedFile {
	url: string;
	fileName: string;
	/** The media type stored in Ryzome, chosen from the file's extension. */
	fileType: string;
}

export type AttachmentCheck =
	| { accepted: true; file: AcceptedFile }
	| { accepted: false; refusal: FileRefusal };

function isDiscordFileUrl(url: string): boolean {
	if (!URL.canParse(url)) return false;

	const parsed = new URL(url);

	return (
		parsed.protocol === "https:" &&
		DISCORD_FILE_HOSTS.has(parsed.hostname) &&
		parsed.port === "" &&
		parsed.username === "" &&
		parsed.password === ""
	);
}

function extensionOf(fileName: string): string {
	const dot = fileName.lastIndexOf(".");

	return dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
}

/**
 * Strips control characters and Unicode format characters, such as
 * text-direction overrides, so a file name is safe to use as a title.
 */
function cleanFileName(fileName: string): string {
	return fileName
		.replace(/\p{Cf}+/gu, "")
		.replace(/\p{Cc}+/gu, " ")
		.trim()
		.slice(0, 120);
}

/**
 * Decides, from the signed payload alone and before anything is downloaded,
 * whether an uploaded file may be saved.
 */
export function checkAttachment(attachment: Attachment): AttachmentCheck {
	if (!isDiscordFileUrl(attachment.url)) {
		return { accepted: false, refusal: "not-a-discord-file" };
	}

	const extension = extensionOf(attachment.filename);
	const declaredType = attachment.content_type?.toLowerCase() ?? "";

	const isRecording =
		declaredType.startsWith("audio/") ||
		declaredType.startsWith("video/") ||
		RECORDING_EXTENSIONS.has(extension);

	if (isRecording) return { accepted: false, refusal: "recording" };

	const fileType = SAVABLE_FILE_TYPES.get(extension);

	if (!fileType) return { accepted: false, refusal: "unsupported-type" };

	if (attachment.size > MAX_FILE_BYTES) {
		return { accepted: false, refusal: "too-large" };
	}

	return {
		accepted: true,
		file: {
			url: attachment.url,
			fileName: cleanFileName(attachment.filename),
			fileType,
		},
	};
}

function startsWith(bytes: Uint8Array, signature: number[], offset = 0) {
	return signature.every((byte, index) => bytes[offset + index] === byte);
}

const ZIP = [0x50, 0x4b, 0x03, 0x04];

/**
 * Whether a file's first bytes are what its type promises. A file with a
 * borrowed extension is refused here instead of being stored under a type it
 * does not have.
 */
export function hasExpectedContents(
	bytes: Uint8Array,
	fileType: string,
): boolean {
	switch (fileType) {
		case "application/pdf":
			return Buffer.from(bytes.subarray(0, PDF_HEADER_WINDOW)).includes(
				"%PDF-",
			);
		case "image/png":
			return startsWith(
				bytes,
				[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
			);
		case "image/jpeg":
			return startsWith(bytes, [0xff, 0xd8, 0xff]);
		case "image/gif":
			return startsWith(bytes, [0x47, 0x49, 0x46, 0x38]);
		case "image/webp":
			return (
				startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
				startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)
			);
		default:
			return startsWith(bytes, ZIP);
	}
}

export type FileDownloader = (url: string) => Promise<Uint8Array>;

/**
 * Builds the one function that fetches a file. It goes only to Discord's file
 * hosts, follows no redirect, and stops reading at the size limit whatever
 * the payload or the response headers claimed.
 */
export function createFileDownloader(
	fetchFile: typeof fetch = fetch,
	maxBytes: number = MAX_FILE_BYTES,
): FileDownloader {
	return async (url) => {
		if (!isDiscordFileUrl(url)) {
			throw new FileRefusedError("not-a-discord-file");
		}

		const response = await fetchFile(url, {
			redirect: "error",
			signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
		}).catch(() => {
			throw new FileRefusedError("download-failed");
		});

		if (!response.ok || !response.body) {
			await response.body?.cancel();

			throw new FileRefusedError("download-failed");
		}

		if (Number(response.headers.get("content-length")) > maxBytes) {
			await response.body.cancel();

			throw new FileRefusedError("too-large");
		}

		const chunks: Uint8Array[] = [];
		let received = 0;

		try {
			// Leaving the loop early cancels the stream.
			for await (const chunk of response.body) {
				received += chunk.byteLength;

				if (received > maxBytes) throw new FileRefusedError("too-large");

				chunks.push(chunk);
			}
		} catch (cause) {
			if (cause instanceof FileRefusedError) throw cause;

			throw new FileRefusedError("download-failed");
		}

		return Buffer.concat(chunks);
	};
}
