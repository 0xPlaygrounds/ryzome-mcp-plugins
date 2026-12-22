import { setTimeout as sleepFor } from "node:timers/promises";
import { z } from "zod";
import { type GuildCommands, guildCommands } from "./commands.js";

const DISCORD_API_BASE = "https://discord.com/api/v10";

const USER_AGENT =
	"DiscordBot (https://github.com/0xPlaygrounds/ryzome-mcp-plugins, 0.1)";

/** Message flag that stops Discord from unfurling a link into a preview. */
const SUPPRESS_EMBEDS = 1 << 2;

/** Message flag for a message only the person who ran the command can see. */
const EPHEMERAL = 1 << 6;

/** Nothing the bot posts may ping a member, a role or everyone. */
const NO_MENTIONS = { parse: [] };

const REGISTRATION_ATTEMPTS = 3;

/** The most servers Discord lists in one answer. */
const GUILD_PAGE_SIZE = 200;

/** A private bot is in a handful of servers. A list this long is not believed. */
const MAX_GUILD_PAGES = 25;

/**
 * Discord answers in well under a second. Without a limit, a stalled call
 * would leave the person looking at "thinking" until the interaction expired.
 */
const REQUEST_TIMEOUT_MS = 15_000;

export type DiscordOperation =
	| "registerCommands"
	| "getStoryForum"
	| "createStoryPost"
	| "editReply"
	| "followUp"
	| "listGuilds"
	| "getApplication";

/** Carries the failing call and its status. Discord's response body is not kept. */
export class DiscordApiError extends Error {
	readonly operation: DiscordOperation;
	/** HTTP status, or 0 when the request never got a response. */
	readonly status: number;
	/** Discord's own numeric error code, when it sent one. */
	readonly code?: number;

	constructor(operation: DiscordOperation, status: number, code?: number) {
		super(`Discord ${operation} failed with status ${status}`);
		this.name = "DiscordApiError";
		this.operation = operation;
		this.status = status;
		this.code = code;
	}
}

/** The bot token belongs to another Discord application than the configured one. */
export class ForeignTokenError extends Error {
	constructor() {
		super("The bot token belongs to another Discord application");
		this.name = "ForeignTokenError";
	}
}

export interface StoryPost {
	name: string;
	content: string;
	tagId: string | undefined;
}

export interface DiscordApi {
	/** Replaces the server's commands for this app with the bot's own. */
	registerGuildCommands(): Promise<void>;
	/**
	 * Confirms that the bot token is this application's own. Throws
	 * `ForeignTokenError` when Discord says it belongs to another one.
	 */
	confirmOwnToken(): Promise<void>;
	/** The IDs of every server the bot is in. */
	listGuildIds(): Promise<string[]>;
	/** The ID of a forum tag the bot is allowed to apply, matched by name. */
	findForumTagId(tagName: string): Promise<string | undefined>;
	/** Opens a post in the story forum and returns the new post's ID. */
	createStoryPost(post: StoryPost): Promise<string>;
	/** Replaces the private "working" reply of a deferred interaction. */
	editReply(interactionToken: string, content: string): Promise<void>;
	/**
	 * Replaces the private "working" reply with text the bot did not write
	 * itself. No link in it gets a preview.
	 */
	replyWithoutPreviews(
		interactionToken: string,
		content: string,
	): Promise<void>;
	/**
	 * Sends one more private message after the reply, also without previews.
	 * The reply must have been replaced first: until then Discord takes a
	 * follow-up for the reply itself.
	 */
	followUpPrivately(interactionToken: string, content: string): Promise<void>;
}

export interface DiscordApiSettings {
	applicationId: string;
	botToken: string;
	guildId: string;
	storyForumChannelId: string;
	/** The commands to register. `/story` and `/save` when left out. */
	commands?: GuildCommands;
	fetch?: typeof fetch;
	sleep?: (milliseconds: number) => Promise<void>;
	/** How long one call may take, response body included. */
	requestTimeoutMs?: number;
}

const errorBodySchema = z.object({ code: z.number().int() });

const forumChannelSchema = z.object({
	available_tags: z
		.array(
			z.object({
				id: z.string(),
				name: z.string(),
				moderated: z.boolean().optional(),
			}),
		)
		.optional(),
});

const createdPostSchema = z.object({ id: z.string().regex(/^\d{17,20}$/) });

const applicationSchema = z.object({ id: z.string() });

const guildListSchema = z.array(
	z.object({ id: z.string().regex(/^\d{17,20}$/) }),
);

interface DiscordRequest {
	operation: DiscordOperation;
	method: "GET" | "PUT" | "POST" | "PATCH";
	path: string;
	body?: string;
	/** Follow-ups are authorised by the interaction token in their path. */
	withBotToken: boolean;
}

function isWorthRetrying(status: number): boolean {
	return status === 0 || status === 429 || status >= 500;
}

export function createDiscordApi(settings: DiscordApiSettings): DiscordApi {
	const send = settings.fetch ?? fetch;
	const sleep = settings.sleep ?? sleepFor;
	const requestTimeoutMs = settings.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

	const request = async (call: DiscordRequest): Promise<Response> => {
		const headers = new Headers({ "User-Agent": USER_AGENT });

		if (call.withBotToken) {
			headers.set("Authorization", `Bot ${settings.botToken}`);
		}

		if (call.body !== undefined) {
			headers.set("Content-Type", "application/json");
		}

		const response = await send(`${DISCORD_API_BASE}${call.path}`, {
			method: call.method,
			headers,
			body: call.body,
			signal: AbortSignal.timeout(requestTimeoutMs),
		}).catch(() => {
			throw new DiscordApiError(call.operation, 0);
		});

		if (response.ok) return response;

		const failure = errorBodySchema.safeParse(
			await response.json().catch(() => undefined),
		);

		throw new DiscordApiError(
			call.operation,
			response.status,
			failure.success ? failure.data.code : undefined,
		);
	};

	const registerOnce = () =>
		request({
			operation: "registerCommands",
			method: "PUT",
			path: `/applications/${settings.applicationId}/guilds/${settings.guildId}/commands`,
			body: JSON.stringify(settings.commands ?? guildCommands),
			withBotToken: true,
		});

	// The token comes from the signed payload. It is encoded anyway, so it can
	// only ever be one segment of the path.
	const webhookPath = (interactionToken: string) =>
		`/webhooks/${settings.applicationId}/${encodeURIComponent(interactionToken)}`;

	const editReplyOnce = (
		interactionToken: string,
		content: string,
		flags?: number,
	) =>
		request({
			operation: "editReply",
			method: "PATCH",
			path: `${webhookPath(interactionToken)}/messages/@original`,
			body: JSON.stringify({ content, allowed_mentions: NO_MENTIONS, flags }),
			withBotToken: false,
		});

	const editReply = async (
		interactionToken: string,
		content: string,
		flags?: number,
	) => {
		try {
			await editReplyOnce(interactionToken, content, flags);
		} catch (cause) {
			// A reply edited before Discord has stored the deferred answer is
			// not found yet. One later attempt covers that race.
			const tooEarly = cause instanceof DiscordApiError && cause.status === 404;

			if (!tooEarly) throw cause;

			await sleep(1000);
			await editReplyOnce(interactionToken, content, flags);
		}
	};

	return {
		async registerGuildCommands() {
			for (let attempt = 1; ; attempt += 1) {
				try {
					await registerOnce();

					return;
				} catch (cause) {
					const retryable =
						cause instanceof DiscordApiError && isWorthRetrying(cause.status);

					if (!retryable || attempt >= REGISTRATION_ATTEMPTS) throw cause;

					await sleep(attempt * 1000);
				}
			}
		},

		async confirmOwnToken() {
			const response = await request({
				operation: "getApplication",
				method: "GET",
				path: "/applications/@me",
				withBotToken: true,
			});

			const application = applicationSchema.parse(await response.json());

			if (application.id !== settings.applicationId) {
				throw new ForeignTokenError();
			}
		},

		async listGuildIds() {
			const guildIds: string[] = [];
			let path = `/users/@me/guilds?limit=${GUILD_PAGE_SIZE}`;

			for (let page = 1; page <= MAX_GUILD_PAGES; page += 1) {
				const response = await request({
					operation: "listGuilds",
					method: "GET",
					path,
					withBotToken: true,
				});

				const guilds = guildListSchema.parse(await response.json());

				for (const guild of guilds) guildIds.push(guild.id);

				const last = guilds.at(-1);

				if (!last || guilds.length < GUILD_PAGE_SIZE) return guildIds;

				path = `/users/@me/guilds?limit=${GUILD_PAGE_SIZE}&after=${last.id}`;
			}

			// An answer that cannot be read to its end is no answer at all.
			throw new DiscordApiError("listGuilds", 0);
		},

		async findForumTagId(tagName) {
			const response = await request({
				operation: "getStoryForum",
				method: "GET",
				path: `/channels/${settings.storyForumChannelId}`,
				withBotToken: true,
			});

			const forum = forumChannelSchema.parse(await response.json());
			const wanted = tagName.toLowerCase();

			// A moderated tag needs Manage Threads, which the bot does not ask for.
			return forum.available_tags?.find(
				(tag) => !tag.moderated && tag.name.toLowerCase() === wanted,
			)?.id;
		},

		async createStoryPost(post) {
			const response = await request({
				operation: "createStoryPost",
				method: "POST",
				path: `/channels/${settings.storyForumChannelId}/threads`,
				body: JSON.stringify({
					name: post.name,
					message: {
						content: post.content,
						allowed_mentions: NO_MENTIONS,
						flags: SUPPRESS_EMBEDS,
					},
					applied_tags: post.tagId ? [post.tagId] : [],
				}),
				withBotToken: true,
			});

			return createdPostSchema.parse(await response.json()).id;
		},

		editReply: (interactionToken, content) =>
			editReply(interactionToken, content),

		replyWithoutPreviews: (interactionToken, content) =>
			editReply(interactionToken, content, SUPPRESS_EMBEDS),

		async followUpPrivately(interactionToken, content) {
			await request({
				operation: "followUp",
				method: "POST",
				path: webhookPath(interactionToken),
				body: JSON.stringify({
					content,
					allowed_mentions: NO_MENTIONS,
					flags: EPHEMERAL | SUPPRESS_EMBEDS,
				}),
				withBotToken: false,
			});
		},
	};
}
