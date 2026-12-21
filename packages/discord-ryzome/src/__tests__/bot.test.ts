import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunningBot, startBot } from "../bot.js";
import { loadConfig, type Startup } from "../config.js";
import { createLogger } from "../log.js";
import { discordSigner, TOKEN_KEY } from "./sign-in-support.js";
import {
	ADMINISTRATOR,
	EDITORS_ROLE_ID,
	GUILD_ID,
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
		RYZOME_OAUTH_CLIENT_ID: "made-up-client-id",
		DISCORD_RYZOME_PUBLIC_URL: "https://bot.example",
		DISCORD_RYZOME_TOKEN_KEY: TOKEN_KEY.toString("base64"),
		RYZOME_OAUTH_ISSUER: "https://auth.example/v1",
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

async function start(env: NodeJS.ProcessEnv) {
	const logLines: string[] = [];

	const send = vi.fn<typeof fetch>(async (input) =>
		String(input).includes("/users/@me/guilds")
			? Response.json([{ id: GUILD_ID }])
			: Response.json([]),
	);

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
