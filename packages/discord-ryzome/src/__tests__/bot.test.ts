import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunningBot, startBot } from "../bot.js";
import { loadConfig, type Startup } from "../config.js";
import { DiscordApiError } from "../discord-api.js";
import { createLogger } from "../log.js";
import { REMOVAL_CHECK_INTERVAL_MS } from "../removal-check.js";
import {
	CLIENT_ID,
	discordSigner,
	ISSUER,
	signInFixture,
	TOKEN_KEY,
} from "./sign-in-support.js";
import {
	ADMINISTRATOR,
	BUNDLE_ID,
	EDITORS_ROLE_ID,
	GUILD_ID,
	OTHER_GUILD_ID,
	STORY_THREAD_ID,
	temporaryStorePath,
} from "./support.js";

const signer = discordSigner();

/** A complete, made-up environment for a copy that signs in to Ryzome. */
function signInEnvironment() {
	return {
		DISCORD_APPLICATION_ID: "700000000000000001",
		DISCORD_PUBLIC_KEY: signer.publicKeyHex,
		DISCORD_BOT_TOKEN: "made-up-bot-token",
		DISCORD_GUILD_ID: GUILD_ID,
		DISCORD_STORY_FORUM_CHANNEL_ID: "700000000000000003",
		DISCORD_EDITORS_ROLE_ID: EDITORS_ROLE_ID,
		DISCORD_RYZOME_DB_PATH: temporaryStorePath(),
		RYZOME_OAUTH_CLIENT_ID: CLIENT_ID,
		DISCORD_RYZOME_PUBLIC_URL: "https://bot.example",
		DISCORD_RYZOME_TOKEN_KEY: TOKEN_KEY.toString("base64"),
		RYZOME_OAUTH_ISSUER: ISSUER,
	};
}

/** The same start as the real one, on a free port. */
function onFreePort(startup: Startup): Startup {
	return startup.mode === "setup"
		? { ...startup, port: 0 }
		: { mode: "serving", config: { ...startup.config, port: 0 } };
}

const connectCommand = {
	id: "700000000000000010",
	type: 2,
	token: "made-up-interaction-token",
	guild_id: GUILD_ID,
	member: {
		roles: [EDITORS_ROLE_ID],
		permissions: ADMINISTRATOR,
		user: { id: "700000000000000011" },
	},
	data: { name: "ryzome", options: [{ type: 1, name: "connect" }] },
};

type SentInteraction = { type: 1 } | typeof connectCommand;

let running: RunningBot | undefined;

/** Discord as the bot sees it: in its server, with a token Discord accepts. */
const inItsServer: typeof fetch = async (input) =>
	String(input).includes("/users/@me/guilds")
		? Response.json([{ id: GUILD_ID }])
		: Response.json([]);

async function start(env: NodeJS.ProcessEnv, answer = inItsServer) {
	const logLines: string[] = [];
	const send = vi.fn<typeof fetch>(answer);

	running = await startBot(onFreePort(loadConfig(env)), {
		logger: createLogger((line) => logLines.push(line)),
		fetch: send,
	});

	const url = `http://127.0.0.1:${running.port}`;

	const interact = (payload: SentInteraction) => {
		const body = JSON.stringify(payload);

		return fetch(`${url}/interactions`, {
			method: "POST",
			headers: signer.headersFor(body),
			body,
		});
	};

	const registered = () =>
		send.mock.calls
			.filter(([, init]) => init?.method === "PUT")
			.map(([, init]) =>
				JSON.parse(String(init?.body)).map(
					(command: { name: string }) => command.name,
				),
			);

	return { url, send, logLines, interact, registered };
}

afterEach(async () => {
	await running?.stop(1000);
	running = undefined;
});

describe("startBot", () => {
	it("while the server ID is missing, registers nothing, calls no one, opens no file and refuses all but PING", async () => {
		const complete = signInEnvironment();
		const env = { ...complete, DISCORD_GUILD_ID: undefined };
		const bot = await start(env);
		const ping = await bot.interact({ type: 1 });
		const command = await bot.interact(connectCommand);

		expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
		expect(await ping.json()).toEqual({ type: 1 });
		expect(await command.json()).toMatchObject({
			type: 4,
			data: { content: "This bot isn't set up yet.", flags: 64 },
		});
		expect((await fetch(`${bot.url}/oauth/callback`)).status).toBe(404);
		expect(bot.send).not.toHaveBeenCalled();
		expect(existsSync(complete.DISCORD_RYZOME_DB_PATH ?? "")).toBe(false);

		const [setup] = bot.logLines.map((line) => JSON.parse(line));

		expect(setup).toMatchObject({
			event: "setup_needed",
			missing: ["DISCORD_GUILD_ID"],
		});

		for (const value of Object.values(env)) {
			expect(bot.logLines.join("\n")).not.toContain(value ?? "no value");
		}
	});

	it("without the public key, refuses every interaction, PING included", async () => {
		const bot = await start({
			...signInEnvironment(),
			DISCORD_PUBLIC_KEY: undefined,
		});

		expect((await bot.interact({ type: 1 })).status).toBe(401);
		expect((await bot.interact(connectCommand)).status).toBe(401);
		expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
		expect(bot.send).not.toHaveBeenCalled();
	});

	it("with sign-in set up, registers /ryzome, serves the callback and hands out a sign-in link", async () => {
		const bot = await start(signInEnvironment());
		const reply = await (await bot.interact(connectCommand)).json();

		expect(bot.registered()).toEqual([["story", "save", "ryzome"]]);
		expect(reply.data.content).toContain(
			"<https://auth.example/v1/oauth2/authorize?",
		);
		expect(reply.data.content).toContain(
			encodeURIComponent("https://bot.example/oauth/callback"),
		);
		expect((await fetch(`${bot.url}/oauth/callback`)).status).toBe(400);
		// The removal check asked Discord once, at the start.
		expect(
			bot.send.mock.calls.filter(([url]) =>
				String(url).includes("/users/@me/guilds"),
			),
		).toHaveLength(1);
	});

	it("with an API key, registers no /ryzome and serves no callback", async () => {
		const {
			RYZOME_OAUTH_CLIENT_ID: _clientId,
			DISCORD_RYZOME_PUBLIC_URL: _publicUrl,
			DISCORD_RYZOME_TOKEN_KEY: _tokenKey,
			...discordOnly
		} = signInEnvironment();

		const bot = await start({
			...discordOnly,
			RYZOME_API_KEY: "made-up-ryzome-key",
		});

		const reply = await (await bot.interact(connectCommand)).json();

		expect(bot.registered()).toEqual([["story", "save"]]);
		expect(reply.data.content).toBe("I don't know that command.");
		expect((await fetch(`${bot.url}/oauth/callback`)).status).toBe(404);
	});
});

/**
 * A copy whose file already holds a sign-in and a story for its server, and a
 * Discord that the test can take the bot out of.
 */
async function establishedInstall() {
	const env = signInEnvironment();
	const install = signInFixture({ path: env.DISCORD_RYZOME_DB_PATH });

	await install.signIn();
	install.stories.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});

	const discord = { botIsInServer: false, tokenIsGood: true };

	const answer: typeof fetch = async (input, init) => {
		const url = String(input);

		if (url.startsWith(ISSUER)) return install.server.fetch(input, init);

		if (!discord.tokenIsGood) {
			return Response.json({ code: 0 }, { status: 401 });
		}

		if (url.includes("/users/@me/guilds")) {
			return Response.json([
				{ id: discord.botIsInServer ? GUILD_ID : OTHER_GUILD_ID },
			]);
		}

		// Discord's answer to a command registration for a server the bot is not in.
		return discord.botIsInServer
			? Response.json([])
			: Response.json({ code: 50001 }, { status: 403 });
	};

	const guildListsAsked = (send: ReturnType<typeof vi.fn<typeof fetch>>) =>
		send.mock.calls.filter(([url]) => String(url).includes("/users/@me/guilds"))
			.length;

	return { env, install, discord, answer, guildListsAsked };
}

describe("startBot after the bot was removed from its server", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("stays up without commands, lets the hourly check decide, and cancels the sign-in at its second miss", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

		const { env, install, answer, guildListsAsked } =
			await establishedInstall();

		const bot = await start(env, answer);

		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));

		const command = await bot.interact(connectCommand);

		const refusals = bot.logLines
			.map((line) => JSON.parse(line))
			.filter((line) => line.event === "commands_not_registered");

		expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
		expect(await (await bot.interact({ type: 1 })).json()).toEqual({ type: 1 });
		expect((await command.json()).data.content).toBe(
			"This bot isn't set up yet.",
		);
		expect(refusals).toEqual([
			expect.objectContaining({
				outcome: "kept-running-for-removal-check",
				stage: "discord:registerCommands",
				status: 403,
			}),
		]);

		// The refused registration and the first check make one miss, not two.
		expect(install.server.revoked).toEqual([]);
		expect(install.grants.find(GUILD_ID)?.state).toBe("connected");

		await vi.advanceTimersByTimeAsync(REMOVAL_CHECK_INTERVAL_MS);
		await vi.waitFor(() =>
			expect(install.grants.find(GUILD_ID)).toBeUndefined(),
		);

		expect(install.server.revoked).toContain("made-up-refresh-token-1");
		expect(install.stories.findBundleId(GUILD_ID, STORY_THREAD_ID)).toBe(
			BUNDLE_ID,
		);
	});

	it("registers the commands and serves them again once the server is back", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

		const { env, discord, answer, guildListsAsked } =
			await establishedInstall();

		const bot = await start(env, answer);

		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));

		expect(bot.registered()).toHaveLength(1);

		discord.botIsInServer = true;
		await vi.advanceTimersByTimeAsync(REMOVAL_CHECK_INTERVAL_MS);
		await vi.waitFor(() => expect(bot.registered()).toHaveLength(2));

		const reply = await (await bot.interact(connectCommand)).json();

		expect(reply.data.content).toContain(`<${ISSUER}/oauth2/authorize?`);
	});

	it("still refuses to start when the bot token is refused, or when nothing of the server's is stored", async () => {
		const established = await establishedInstall();

		established.discord.tokenIsGood = false;

		await expect(
			start(established.env, established.answer),
		).rejects.toMatchObject({ status: 401 });

		const fresh = await establishedInstall();

		await expect(
			start(signInEnvironment(), fresh.answer),
		).rejects.toBeInstanceOf(DiscordApiError);
	});
});
