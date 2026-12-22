import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { DiscordApi } from "../discord-api.js";
import {
	type CommandInteraction,
	parseInteraction,
	type ReceivedInteraction,
} from "../interaction.js";
import { createLogger } from "../log.js";
import { openRecords } from "../records.js";
import type { FileDownloader } from "../save-file.js";
import type { BotServices } from "../services.js";
import type { StoryLibrary } from "../story-library.js";
import { createStoryStore, type StoryStore } from "../story-store.js";
import { createUsageLimits } from "../usage-limits.js";

// Every ID below is made up. None belongs to a real server, role, post or person.
export const GUILD_ID = "200000000000000001";

export const OTHER_GUILD_ID = "200000000000000002";

export const EDITORS_ROLE_ID = "200000000000000003";

export const OTHER_ROLE_ID = "200000000000000004";

/** The one role that may use `/ask` in the tests that switch it on. */
export const CHIEF_EDITOR_ROLE_ID = "200000000000000015";

export const STORY_THREAD_ID = "200000000000000005";

export const OTHER_THREAD_ID = "200000000000000006";

export const NEW_THREAD_ID = "200000000000000007";

export const INTERACTION_ID = "200000000000000008";

export const ATTACHMENT_ID = "200000000000000009";

export const MEMBER_ID = "200000000000000011";

export const OTHER_MEMBER_ID = "200000000000000013";

export const BUNDLE_ID = "a".repeat(24);

export const BUNDLE_URL = `https://ryzome.example/workspace?document=${BUNDLE_ID}`;

export const INTERACTION_TOKEN = "made-up-interaction-token";

export function temporaryStorePath(): string {
	return join(mkdtempSync(join(tmpdir(), "discord-ryzome-")), "stories.sqlite");
}

/** A made-up Discord application key, and what Discord would sign a body with. */
export function discordSigner() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");

	const publicKeyHex = Buffer.from(
		publicKey.export({ format: "jwk" }).x ?? "",
		"base64url",
	).toString("hex");

	const signatureFor = (timestamp: string, body: string) =>
		sign(null, Buffer.from(timestamp + body), privateKey).toString("hex");

	const headersFor = (
		body: string,
		timestamp = String(Math.floor(Date.now() / 1000)),
	) => ({
		"X-Signature-Ed25519": signatureFor(timestamp, body),
		"X-Signature-Timestamp": timestamp,
	});

	return { publicKeyHex, signatureFor, headersFor };
}

/** Records that the usual story post belongs to the usual bundle. */
export function linkStory(store: Pick<StoryStore, "link">): void {
	store.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});
}

/**
 * Stand-ins for Discord and Ryzome, a real store, real limits, and a real
 * logger that writes to `logLines`.
 */
export function testServices() {
	const logLines: string[] = [];

	const discord = {
		registerGuildCommands: vi.fn<DiscordApi["registerGuildCommands"]>(),
		findForumTagId: vi
			.fn<DiscordApi["findForumTagId"]>()
			.mockResolvedValue("tag-pitched"),
		createStoryPost: vi
			.fn<DiscordApi["createStoryPost"]>()
			.mockResolvedValue(NEW_THREAD_ID),
		editReply: vi.fn<DiscordApi["editReply"]>().mockResolvedValue(),
		replyWithoutPreviews: vi
			.fn<DiscordApi["replyWithoutPreviews"]>()
			.mockResolvedValue(),
		followUpPrivately: vi
			.fn<DiscordApi["followUpPrivately"]>()
			.mockResolvedValue(),
		confirmOwnToken: vi.fn<DiscordApi["confirmOwnToken"]>().mockResolvedValue(),
		listGuildIds: vi
			.fn<DiscordApi["listGuildIds"]>()
			.mockResolvedValue([GUILD_ID]),
	};

	const library = {
		createStoryBundle: vi
			.fn<StoryLibrary["createStoryBundle"]>()
			.mockResolvedValue({ id: BUNDLE_ID, url: BUNDLE_URL }),
		bundleUrl: vi.fn<StoryLibrary["bundleUrl"]>().mockReturnValue(BUNDLE_URL),
		addLink: vi.fn<StoryLibrary["addLink"]>().mockResolvedValue(),
		addFile: vi.fn<StoryLibrary["addFile"]>().mockResolvedValue(),
	};

	const downloadFile = vi.fn<FileDownloader>();
	const store = createStoryStore(openRecords(temporaryStorePath()));

	const services: BotServices = {
		guildId: GUILD_ID,
		editorsRoleId: EDITORS_ROLE_ID,
		discord,
		library,
		store,
		downloadFile,
		limits: createUsageLimits(),
		logger: createLogger((line) => logLines.push(line)),
	};

	return { services, discord, library, downloadFile, store, logLines };
}

export interface CommandPayload {
	name: string;
	options?: object[];
	resolved?: object;
}

export interface PayloadOverrides {
	guildId?: string | null;
	channelId?: string;
	roles?: string[];
	/** The member's permission bits, as Discord sends them. None when left out. */
	permissions?: string;
	memberId?: string;
	interactionId?: string;
}

/** Discord's permission bits for Manage Server and Administrator, as it sends them. */
export const MANAGE_SERVER = "32";

export const ADMINISTRATOR = "8";

export function ryzomeCommand(
	subcommand: "connect" | "disconnect" | "status",
): CommandPayload {
	return { name: "ryzome", options: [{ type: 1, name: subcommand }] };
}

/** A command interaction as Discord sends it, decoded the way the server decodes it. */
export function receivedCommand(
	data: CommandPayload,
	overrides: PayloadOverrides = {},
): ReceivedInteraction {
	const guildId =
		overrides.guildId === undefined ? GUILD_ID : overrides.guildId;

	const payload = {
		id: overrides.interactionId ?? INTERACTION_ID,
		application_id: "200000000000000010",
		type: 2,
		token: INTERACTION_TOKEN,
		// Left out of the JSON when the command comes from a direct message.
		guild_id: guildId ?? undefined,
		channel_id: overrides.channelId ?? STORY_THREAD_ID,
		member: {
			roles: overrides.roles ?? [EDITORS_ROLE_ID],
			permissions: overrides.permissions ?? "0",
			user: {
				id: overrides.memberId ?? MEMBER_ID,
				username: "made-up-editor",
			},
		},
		data: { id: "200000000000000012", type: 1, ...data },
	};

	const received = parseInteraction(Buffer.from(JSON.stringify(payload)));

	if (!received) throw new Error("The test payload is not a valid interaction");

	return received;
}

export function commandInteraction(
	data: CommandPayload,
	overrides: PayloadOverrides = {},
): CommandInteraction {
	const received = receivedCommand(data, overrides);

	if (received.kind !== "command") throw new Error("Expected a command");

	return received.interaction;
}

export function storyNewCommand(
	slug: string,
	section?: string,
): CommandPayload {
	return {
		name: "story",
		options: [
			{
				type: 1,
				name: "new",
				options: [
					{ type: 3, name: "slug", value: slug },
					...(section ? [{ type: 3, name: "section", value: section }] : []),
				],
			},
		],
	};
}

export function saveLinkCommand(link: string): CommandPayload {
	return { name: "save", options: [{ type: 3, name: "link", value: link }] };
}

export function askCommand(question = "A made-up question?"): CommandPayload {
	return {
		name: "ask",
		options: [{ type: 3, name: "question", value: question }],
	};
}

export interface TestAttachment {
	filename: string;
	size?: number;
	url?: string;
	content_type?: string;
}

export const DISCORD_FILE_URL =
	"https://cdn.discordapp.com/ephemeral-attachments/1/2/made-up-file?ex=1&is=2&hm=3";

export function saveFileCommand(attachment: TestAttachment): CommandPayload {
	return {
		name: "save",
		options: [{ type: 11, name: "file", value: ATTACHMENT_ID }],
		resolved: {
			attachments: {
				[ATTACHMENT_ID]: {
					id: ATTACHMENT_ID,
					size: 1024,
					url: DISCORD_FILE_URL,
					...attachment,
				},
			},
		},
	};
}

export const PDF_BYTES = Buffer.from("%PDF-1.7\nmade-up contents");
