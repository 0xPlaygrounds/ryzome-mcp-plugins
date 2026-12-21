import { describe, expect, it, vi } from "vitest";
import { signInGuildCommands } from "../commands.js";
import { createDiscordApi, DiscordApiError } from "../discord-api.js";

// Made-up IDs and token: none belongs to a real application or server.
const settings = {
	applicationId: "500000000000000001",
	botToken: "made-up-bot-token",
	guildId: "500000000000000002",
	storyForumChannelId: "500000000000000003",
};

function guildPage(first: number, count: number) {
	return Array.from({ length: count }, (_, index) => ({
		id: String(600000000000000000n + BigInt(first + index)),
		name: "made-up server",
	}));
}

describe("createDiscordApi", () => {
	it("lists every server the bot is in, page by page, with the bot token", async () => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json(guildPage(0, 200)))
			.mockResolvedValueOnce(Response.json(guildPage(200, 3)));

		const guildIds = await createDiscordApi({
			...settings,
			fetch: send,
		}).listGuildIds();

		const [firstUrl, firstInit] = send.mock.calls[0] ?? [];
		const [secondUrl] = send.mock.calls[1] ?? [];

		expect(guildIds).toHaveLength(203);
		expect(guildIds.at(-1)).toBe("600000000000000202");
		expect(String(firstUrl)).toBe(
			"https://discord.com/api/v10/users/@me/guilds?limit=200",
		);
		expect(new Headers(firstInit?.headers).get("Authorization")).toBe(
			"Bot made-up-bot-token",
		);
		expect(String(secondUrl)).toBe(
			"https://discord.com/api/v10/users/@me/guilds?limit=200&after=600000000000000199",
		);
	});

	it("gives no list when Discord refuses or the answer cannot be read", async () => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ code: 0 }, { status: 429 }))
			.mockResolvedValueOnce(Response.json({ message: "made-up" }));

		const api = createDiscordApi({ ...settings, fetch: send });

		await expect(api.listGuildIds()).rejects.toBeInstanceOf(DiscordApiError);
		await expect(api.listGuildIds()).rejects.toThrow();
	});

	it("registers /ryzome only when given the sign-in commands", async () => {
		const send = vi.fn<typeof fetch>(async () => Response.json([]));

		await createDiscordApi({
			...settings,
			fetch: send,
		}).registerGuildCommands();
		await createDiscordApi({
			...settings,
			commands: signInGuildCommands,
			fetch: send,
		}).registerGuildCommands();

		const names = send.mock.calls.map(([, init]) =>
			JSON.parse(String(init?.body)).map(
				(command: { name: string }) => command.name,
			),
		);

		expect(names).toEqual([
			["story", "save"],
			["story", "save", "ryzome"],
		]);
	});
});
