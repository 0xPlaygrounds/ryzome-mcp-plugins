import { describe, expect, it, vi } from "vitest";
import {
	createDiscordApi,
	DiscordApiError,
	ForeignTokenError,
} from "../discord-api.js";

const settings = {
	applicationId: "400000000000000001",
	botToken: "made-up-bot-token",
	guildId: "400000000000000002",
	storyForumChannelId: "400000000000000003",
};

function discordWith(...responses: Response[]) {
	const send = vi.fn<typeof fetch>();

	for (const response of responses) send.mockResolvedValueOnce(response);

	const sleep = vi.fn(async () => {});
	const api = createDiscordApi({ ...settings, fetch: send, sleep });

	const sent = (index: number) => {
		const [url, init] = send.mock.calls[index] ?? [];

		return {
			url: String(url),
			method: init?.method,
			headers: new Headers(init?.headers),
			body: init?.body ? JSON.parse(String(init.body)) : undefined,
		};
	};

	return { api, send, sleep, sent };
}

function guildPage(first: number, count: number) {
	return Array.from({ length: count }, (_, index) => ({
		id: String(600000000000000000n + BigInt(first + index)),
		name: "made-up server",
	}));
}

async function failureOf(call: Promise<unknown>): Promise<DiscordApiError> {
	try {
		await call;
	} catch (cause) {
		if (cause instanceof DiscordApiError) return cause;
	}

	throw new Error("Expected a DiscordApiError");
}

describe("createDiscordApi", () => {
	it("opens a story post that cannot mention anyone", async () => {
		const { api, sent } = discordWith(
			Response.json({ id: "400000000000000004" }),
		);

		const threadId = await api.createStoryPost({
			name: "@everyone budget",
			content: "Story bundle: https://ryzome.example/x",
			tagId: "tag-pitched",
		});

		const request = sent(0);

		expect(threadId).toBe("400000000000000004");
		expect(request.url).toBe(
			"https://discord.com/api/v10/channels/400000000000000003/threads",
		);
		expect(request.headers.get("Authorization")).toBe("Bot made-up-bot-token");
		expect(request.body).toMatchObject({
			name: "@everyone budget",
			applied_tags: ["tag-pitched"],
			message: { allowed_mentions: { parse: [] }, flags: 4 },
		});
	});

	it("picks a forum tag by name and skips one only moderators may apply", async () => {
		const forum = {
			available_tags: [
				{ id: "tag-moderated", name: "Pitched", moderated: true },
				{ id: "tag-open", name: "pitched", moderated: false },
				{ id: "tag-other", name: "Copy", moderated: false },
			],
		};

		const { api } = discordWith(Response.json(forum), Response.json({}));

		expect(await api.findForumTagId("Pitched")).toBe("tag-open");
		expect(await api.findForumTagId("Pitched")).toBeUndefined();
	});

	it("edits a reply with the interaction token alone, and tries once more when it is too early", async () => {
		const { api, sent, sleep } = discordWith(
			Response.json({ code: 10015 }, { status: 404 }),
			Response.json({}),
		);

		await api.editReply("made-up-interaction-token", "Saved");

		expect(sleep).toHaveBeenCalledOnce();
		expect(sent(1).url).toBe(
			"https://discord.com/api/v10/webhooks/400000000000000001/made-up-interaction-token/messages/@original",
		);
		expect(sent(1).headers.has("Authorization")).toBe(false);
		expect(sent(1).body).toEqual({
			content: "Saved",
			allowed_mentions: { parse: [] },
		});
	});

	it("replaces a reply with text it did not write without previews or pings, and tries once more when it is too early", async () => {
		const { api, sent, sleep } = discordWith(
			Response.json({ code: 10015 }, { status: 404 }),
			Response.json({}),
		);

		await api.replyWithoutPreviews(
			"made-up-interaction-token",
			"See https://example.com @everyone",
		);

		expect(sleep).toHaveBeenCalledOnce();
		expect(sent(1).method).toBe("PATCH");
		expect(sent(1).url).toBe(
			"https://discord.com/api/v10/webhooks/400000000000000001/made-up-interaction-token/messages/@original",
		);
		expect(sent(1).headers.has("Authorization")).toBe(false);
		expect(sent(1).body).toEqual({
			content: "See https://example.com @everyone",
			allowed_mentions: { parse: [] },
			flags: 4,
		});
	});

	it("sends a follow-up privately, without previews or pings, with the interaction token alone", async () => {
		const { api, sent } = discordWith(Response.json({}));

		await api.followUpPrivately("made-up/../token?x=1#y", "More of the answer");

		expect(sent(0).method).toBe("POST");
		expect(sent(0).url).toBe(
			"https://discord.com/api/v10/webhooks/400000000000000001/made-up%2F..%2Ftoken%3Fx%3D1%23y",
		);
		expect(sent(0).headers.has("Authorization")).toBe(false);
		expect(sent(0).body).toEqual({
			content: "More of the answer",
			allowed_mentions: { parse: [] },
			// Private, and no previews.
			flags: 64 | 4,
		});
	});

	it("names the follow-up when Discord refuses one, and does not send it again", async () => {
		const { api, send } = discordWith(
			Response.json({ code: 50027, message: "made-up words" }, { status: 401 }),
		);

		const failure = await failureOf(
			api.followUpPrivately("made-up-interaction-token", "More"),
		);

		expect(failure).toMatchObject({
			operation: "followUp",
			status: 401,
			code: 50027,
		});
		expect(failure.message).not.toContain("made-up words");
		expect(send).toHaveBeenCalledOnce();
	});

	it("keeps the interaction token to one segment of the address, whatever it holds", async () => {
		const { api, sent } = discordWith(Response.json({}));

		await api.editReply("made-up/../token?x=1#y", "Saved");

		expect(sent(0).url).toBe(
			"https://discord.com/api/v10/webhooks/400000000000000001/made-up%2F..%2Ftoken%3Fx%3D1%23y/messages/@original",
		);
	});

	it("gives up on a call that Discord does not answer in time", async () => {
		// Answers only by failing once the caller gives up, as fetch does.
		const send = vi.fn<typeof fetch>(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
				}),
		);

		const api = createDiscordApi({
			...settings,
			fetch: send,
			requestTimeoutMs: 20,
		});

		expect(
			await failureOf(api.editReply("made-up-interaction-token", "Saved")),
		).toMatchObject({ operation: "editReply", status: 0 });
	});

	it("registers the two commands for the one server, retrying a server error", async () => {
		const { api, send, sent } = discordWith(
			new Response("unavailable", { status: 503 }),
			Response.json([]),
		);

		await api.registerGuildCommands();

		expect(send).toHaveBeenCalledTimes(2);
		expect(sent(1).method).toBe("PUT");
		expect(sent(1).url).toBe(
			"https://discord.com/api/v10/applications/400000000000000001/guilds/400000000000000002/commands",
		);
		expect(
			sent(1).body.map((command: { name: string }) => command.name),
		).toEqual(["story", "save"]);
	});

	it("does not retry a refused token, and keeps Discord's reply text out of the error", async () => {
		const { api, send } = discordWith(
			Response.json(
				{ code: 0, message: "made-up reply text" },
				{ status: 401 },
			),
		);

		const failure = await failureOf(api.registerGuildCommands());

		expect(send).toHaveBeenCalledOnce();
		expect(failure).toMatchObject({
			operation: "registerCommands",
			status: 401,
			code: 0,
		});
		expect(failure.message).not.toContain("made-up reply text");
	});

	it("lists every server the bot is in, page by page, with the bot token", async () => {
		const { api, sent } = discordWith(
			Response.json(guildPage(0, 200)),
			Response.json(guildPage(200, 3)),
		);

		const guildIds = await api.listGuildIds();

		expect(guildIds).toHaveLength(203);
		expect(guildIds.at(-1)).toBe("600000000000000202");
		expect(sent(0).url).toBe(
			"https://discord.com/api/v10/users/@me/guilds?limit=200",
		);
		expect(sent(0).headers.get("Authorization")).toBe("Bot made-up-bot-token");
		expect(sent(1).url).toBe(
			"https://discord.com/api/v10/users/@me/guilds?limit=200&after=600000000000000199",
		);
	});

	it("gives no list when Discord refuses or the answer cannot be read", async () => {
		const { api } = discordWith(
			Response.json({ code: 0 }, { status: 429 }),
			Response.json({ message: "made-up" }),
		);

		await expect(api.listGuildIds()).rejects.toBeInstanceOf(DiscordApiError);
		await expect(api.listGuildIds()).rejects.toThrow();
	});

	it("accepts the bot token only when Discord says it is this application's own", async () => {
		const { api, sent } = discordWith(
			Response.json({ id: settings.applicationId }),
			Response.json({ id: "400000000000000009" }),
			Response.json({ code: 0 }, { status: 401 }),
		);

		await expect(api.confirmOwnToken()).resolves.toBeUndefined();
		await expect(api.confirmOwnToken()).rejects.toBeInstanceOf(
			ForeignTokenError,
		);
		await expect(api.confirmOwnToken()).rejects.toMatchObject({
			operation: "getApplication",
			status: 401,
		});

		expect(sent(0).url).toBe("https://discord.com/api/v10/applications/@me");
		expect(sent(0).headers.get("Authorization")).toBe("Bot made-up-bot-token");
	});
});
