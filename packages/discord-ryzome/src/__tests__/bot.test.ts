import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RunningBot, startBot } from "../bot.js";
import { loadConfig, type Startup } from "../config.js";
import { KEEP_ALIVE_AFTER_MS } from "../connection.js";
import { DiscordApiError, ForeignTokenError } from "../discord-api.js";
import { createLogger } from "../log.js";
import {
	DELETE_AFTER_MISSING_MS,
	REMOVAL_CHECK_INTERVAL_MS,
} from "../removal-check.js";
import { DISCONNECTED_MESSAGE } from "../ryzome-command.js";
import { SCOPES_WITH_ASK } from "../ryzome-oauth.js";
import { fakeRyzome, RYZOME_API_URL, RYZOME_APP_URL } from "./fake-ryzome.js";
import {
	ASK_SCOPE,
	CLIENT_ID,
	FULL_SCOPE,
	fakeSignInServer,
	ISSUER,
	START_TIME,
	signInFixture,
	TOKEN_KEY,
} from "./sign-in-support.js";
import {
	ADMINISTRATOR,
	BUNDLE_ID,
	CHIEF_EDITOR_ROLE_ID,
	discordSigner,
	EDITORS_ROLE_ID,
	GUILD_ID,
	linkStory,
	OTHER_GUILD_ID,
	STORY_THREAD_ID,
	temporaryStorePath,
} from "./support.js";

const signer = discordSigner();

const APPLICATION_ID = "700000000000000001";

const OTHER_APPLICATION_ID = "700000000000000002";

/** A complete, made-up environment for a copy that signs in to Ryzome. */
function signInEnvironment() {
	return {
		DISCORD_APPLICATION_ID: APPLICATION_ID,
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

const statusCommand = {
	...connectCommand,
	id: "700000000000000012",
	data: { name: "ryzome", options: [{ type: 1, name: "status" }] },
};

/** `/ask` as the chief editor sends it from the story post on record. */
const askCommand = {
	...connectCommand,
	id: "700000000000000013",
	channel_id: STORY_THREAD_ID,
	member: { ...connectCommand.member, roles: [CHIEF_EDITOR_ROLE_ID] },
	data: {
		name: "ask",
		options: [{ type: 3, name: "question", value: "A made-up question?" }],
	},
};

type SentInteraction =
	| { type: 1 }
	| typeof connectCommand
	| typeof statusCommand
	| typeof askCommand;

let running: RunningBot | undefined;

/** Discord as the bot sees it: in its server, with its own token. */
const inItsServer: typeof fetch = async (input) => {
	const url = String(input);

	if (url.endsWith("/applications/@me")) {
		return Response.json({ id: APPLICATION_ID });
	}

	return url.includes("/users/@me/guilds")
		? Response.json([{ id: GUILD_ID }])
		: Response.json([]);
};

async function start(
	env: NodeJS.ProcessEnv,
	answer = inItsServer,
	// A refused registration is tried again without the wait in between.
	sleep: (milliseconds: number) => Promise<void> = async () => {},
) {
	const logLines: string[] = [];
	const send = vi.fn<typeof fetch>(answer);

	running = await startBot(onFreePort(loadConfig(env)), {
		logger: createLogger((line) => logLines.push(line)),
		fetch: send,
		sleep,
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

	it("gives a signed /ryzome connect that is sent again no second sign-in link, so the first link still works", async () => {
		const ryzome = fakeSignInServer();

		const bot = await start(signInEnvironment(), (input, init) =>
			String(input).startsWith(ISSUER)
				? ryzome.fetch(input, init)
				: inItsServer(input, init),
		);

		// The same signed request twice, as someone who captured it would send it.
		const body = JSON.stringify(connectCommand);
		const headers = signer.headersFor(body);

		const send = () =>
			fetch(`${bot.url}/interactions`, { method: "POST", headers, body });

		const first = await send();
		const repeat = await send();

		expect(first.status).toBe(200);
		expect(repeat.status).toBe(409);
		expect(await repeat.text()).toBe("");

		const reply = await first.json();
		const [, link] = /<(https:[^>]+)>/.exec(reply.data.content) ?? [];

		// A second link would have ended the first one. It still signs in.
		const approval = ryzome.approve(link ?? "");
		const query = new URLSearchParams({ ...approval, iss: ISSUER });
		const landed = await fetch(`${bot.url}/oauth/callback?${query}`);

		expect(landed.status).toBe(200);
		expect(ryzome.requestsTo("token", "authorization_code")).toHaveLength(1);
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

/** What the file of an established copy holds for its server. */
interface Held {
	signIn: boolean;
	story: boolean;
}

/**
 * A copy whose file already holds a sign-in and a story for its server, and a
 * Discord that the test can take the bot out of.
 */
async function establishedInstall(held: Held = { signIn: true, story: true }) {
	const env = signInEnvironment();
	const install = signInFixture({ path: env.DISCORD_RYZOME_DB_PATH });

	if (held.signIn) await install.signIn();

	if (held.story) {
		linkStory(install.stories);
	}

	const discord = {
		botIsInServer: false,
		tokenIsGood: true,
		/** The application Discord says the bot token belongs to. */
		tokenApplicationId: APPLICATION_ID,
		/** How Discord refuses a registration while the bot is not in the server. */
		registrationRefusal: 403,
	};

	const answer: typeof fetch = async (input, init) => {
		const url = String(input);

		if (url.startsWith(ISSUER)) return install.server.fetch(input, init);

		if (!discord.tokenIsGood) {
			return Response.json({ code: 0 }, { status: 401 });
		}

		if (url.endsWith("/applications/@me")) {
			return Response.json({ id: discord.tokenApplicationId });
		}

		if (url.includes("/users/@me/guilds")) {
			return Response.json([
				{ id: discord.botIsInServer ? GUILD_ID : OTHER_GUILD_ID },
			]);
		}

		// Discord's answer to a command registration for a server the bot is not in.
		return discord.botIsInServer
			? Response.json([])
			: Response.json({ code: 50001 }, { status: discord.registrationRefusal });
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

	it.each([
		{ kept: "a sign-in alone", held: { signIn: true, story: false } },
		{ kept: "a story alone", held: { signIn: false, story: true } },
	])(
		"stays up with $kept on record, also when Discord answers 404",
		async ({ held }) => {
			const established = await establishedInstall(held);

			established.discord.registrationRefusal = 404;

			const bot = await start(established.env, established.answer);

			const refusals = bot.logLines
				.map((line) => JSON.parse(line))
				.filter((line) => line.event === "commands_not_registered");

			expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
			expect(refusals).toEqual([
				expect.objectContaining({
					outcome: "kept-running-for-removal-check",
					status: 404,
				}),
			]);
		},
	);

	it("stays up with only the note of an absence on record, so the hourly check deletes it once 24 hours have passed", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });

		const { env, install, answer, guildListsAsked } = await establishedInstall({
			signIn: false,
			story: false,
		});

		// The server went missing a day ago. Its sign-in was cancelled then, and
		// it never had a story: the note is all that is left of it.
		install.absences.markMissing(
			GUILD_ID,
			Date.now() - DELETE_AFTER_MISSING_MS,
		);

		const bot = await start(env, answer);

		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));

		expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
		expect(install.absences.missingSince(GUILD_ID)).toBeDefined();

		await vi.advanceTimersByTimeAsync(REMOVAL_CHECK_INTERVAL_MS);
		await vi.waitFor(() =>
			expect(install.absences.missingSince(GUILD_ID)).toBeUndefined(),
		);
	});

	it.each([429, 500])(
		"still refuses to start when Discord answers the registration with %i, whatever is stored",
		async (status) => {
			const established = await establishedInstall();

			established.discord.registrationRefusal = status;

			await expect(
				start(established.env, established.answer),
			).rejects.toMatchObject({ status });
			expect(established.install.server.revoked).toEqual([]);
		},
	);

	it("refuses to start with another application's bot token, whatever is stored, and cancels nothing", async () => {
		const established = await establishedInstall();

		established.discord.tokenApplicationId = OTHER_APPLICATION_ID;

		await expect(
			start(established.env, established.answer),
		).rejects.toBeInstanceOf(ForeignTokenError);
		expect(established.install.server.revoked).toEqual([]);
		expect(established.install.grants.find(GUILD_ID)?.state).toBe("connected");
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

describe("startBot with a sign-in that has been idle", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const timers = ["setInterval", "clearInterval", "Date"] as const;

	const refreshes = (install: ReturnType<typeof signInFixture>) =>
		install.server.requestsTo("token", "refresh_token");

	it("refreshes it from the hourly run once a week has passed", async () => {
		vi.useFakeTimers({ toFake: [...timers], now: START_TIME });

		const { env, install, discord, answer, guildListsAsked } =
			await establishedInstall();

		discord.botIsInServer = true;

		const bot = await start(env, answer);

		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));

		expect(refreshes(install)).toEqual([]);

		vi.setSystemTime(START_TIME + KEEP_ALIVE_AFTER_MS);
		await vi.advanceTimersByTimeAsync(REMOVAL_CHECK_INTERVAL_MS);
		await vi.waitFor(() => expect(refreshes(install)).toHaveLength(1));
	});

	it("leaves it alone while the server is marked missing, so a sign-in that is being cancelled is not renewed", async () => {
		vi.useFakeTimers({
			toFake: [...timers],
			now: START_TIME + KEEP_ALIVE_AFTER_MS,
		});

		const { env, install, answer, guildListsAsked } =
			await establishedInstall();

		const bot = await start(env, answer);

		// The first hourly run misses the server, and would refresh right after.
		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));
		await running?.stop(1000);
		running = undefined;

		expect(install.absences.missingSince(GUILD_ID)).toBeDefined();
		expect(refreshes(install)).toEqual([]);
	});

	it("keeps running, and renews nothing, when the hourly run cannot read the records file", async () => {
		vi.useFakeTimers({ toFake: [...timers], now: START_TIME });

		const { env, install, discord, answer, guildListsAsked } =
			await establishedInstall();

		discord.botIsInServer = true;

		const bot = await start(env, answer);

		await vi.waitFor(() => expect(guildListsAsked(bot.send)).toBe(1));

		// From here on, every look at the note of an absence fails.
		install.records.exec("DROP TABLE absences");
		vi.setSystemTime(START_TIME + KEEP_ALIVE_AFTER_MS);
		await vi.advanceTimersByTimeAsync(REMOVAL_CHECK_INTERVAL_MS);

		await vi.waitFor(() =>
			expect(bot.logLines.map((line) => JSON.parse(line))).toContainEqual(
				expect.objectContaining({ event: "grant_refresh", outcome: "failed" }),
			),
		);

		expect(refreshes(install)).toEqual([]);
		expect((await fetch(`${bot.url}/healthz`)).status).toBe(200);
	});

	it("lets a refresh under way finish before it closes the file", async () => {
		vi.useFakeTimers({
			toFake: [...timers],
			now: START_TIME + KEEP_ALIVE_AFTER_MS,
		});

		const { env, install, discord, answer } = await establishedInstall();

		discord.botIsInServer = true;

		const answerRefresh = install.server.holdNextAnswer();

		await start(env, answer);
		// The first hourly run finds the sign-in a week idle and refreshes it.
		await vi.waitFor(() => expect(refreshes(install)).toHaveLength(1));

		let stopped = false;

		const stopping = running?.stop(1000).then(() => {
			stopped = true;
		});

		running = undefined;
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(stopped).toBe(false);

		answerRefresh();
		await stopping;

		// The file holds the token that refresh brought, not one half-way spent.
		const reopened = signInFixture({
			path: env.DISCORD_RYZOME_DB_PATH,
			server: install.server,
		});

		expect(reopened.connection.status(GUILD_ID).state).toBe("connected");
		expect(await reopened.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-3",
		);
		expect(refreshes(install).map((sent) => sent.fields.refresh_token)).toEqual(
			["made-up-refresh-token-1", "made-up-refresh-token-2"],
		);
	});
});

/** The scopes a sign-in link of the running bot asks for. */
async function scopesAskedFor(bot: Awaited<ReturnType<typeof start>>) {
	const reply = await (await bot.interact(connectCommand)).json();
	const [, link] = /<(https:[^>]+)>/.exec(reply.data.content) ?? [];

	return new URL(link ?? "").searchParams.get("scope");
}

/**
 * A copy with `/ask` on whose file holds a story and a sign-in with all ten
 * permissions, a Discord the bot is in, and a fake Ryzome behind the global
 * `fetch`, which ryzome-core's client uses.
 */
async function installWithAsk() {
	const env = {
		...signInEnvironment(),
		DISCORD_ASK_ROLE_ID: CHIEF_EDITOR_ROLE_ID,
		RYZOME_API_URL,
		RYZOME_APP_URL,
	};

	const install = signInFixture({
		path: env.DISCORD_RYZOME_DB_PATH,
		scopes: SCOPES_WITH_ASK,
	});

	install.server.grant.scope = ASK_SCOPE;
	await install.signIn();
	install.stories.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});

	const ryzome = fakeRyzome();

	vi.stubGlobal("fetch", ryzome.fetch);

	const answer: typeof fetch = (input, init) =>
		String(input).startsWith(ISSUER)
			? install.server.fetch(input, init)
			: inItsServer(input, init);

	/** What the bot sent to Discord for the interaction, in order. */
	const posted = (bot: Awaited<ReturnType<typeof start>>) =>
		bot.send.mock.calls
			.filter(([url]) => String(url).includes("/webhooks/"))
			.map(([url, init]) => ({
				method: init?.method,
				path: String(url).split("/webhooks/")[1],
				body: JSON.parse(String(init?.body)),
			}));

	return { env, install, ryzome, answer, posted };
}

describe("startBot and /ask", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("without DISCORD_ASK_ROLE_ID, registers the commands and asks for the permissions it did before, and does not know /ask", async () => {
		const { env, install, discord, answer } = await establishedInstall();
		const ryzome = fakeRyzome();

		vi.stubGlobal("fetch", ryzome.fetch);
		discord.botIsInServer = true;

		const bot = await start({ ...env, RYZOME_API_URL }, answer);

		const reply = await (
			await bot.interact({ ...askCommand, member: connectCommand.member })
		).json();

		const status = await (await bot.interact(statusCommand)).json();

		expect(bot.registered()).toEqual([["story", "save", "ryzome"]]);
		expect(reply).toEqual({
			type: 4,
			data: {
				content: "I don't know that command.",
				flags: 64,
				allowed_mentions: { parse: [] },
			},
		});
		expect(await scopesAskedFor(bot)).toBe(FULL_SCOPE);
		expect(status.data.content).toContain("Commands on: /story new, /save.");
		// The sign-in made without /ask stands, and Ryzome's API was not called.
		expect(install.server.revoked).toEqual([]);
		expect(install.grants.find(GUILD_ID)?.state).toBe("connected");
		expect(ryzome.requests).toEqual([]);
		expect(bot.logLines.join("\n")).not.toContain("ask");
	});

	it("with DISCORD_ASK_ROLE_ID set, registers /ask last and asks for the three permissions on top", async () => {
		const bot = await start({
			...signInEnvironment(),
			DISCORD_ASK_ROLE_ID: CHIEF_EDITOR_ROLE_ID,
		});

		expect(bot.registered()).toEqual([["story", "save", "ryzome", "ask"]]);
		expect(await scopesAskedFor(bot)).toBe(ASK_SCOPE);
	});

	it("with DISCORD_ASK_ROLE_ID set and an API key, starts, registers no /ask and says so in one log line", async () => {
		const {
			RYZOME_OAUTH_CLIENT_ID: _clientId,
			DISCORD_RYZOME_PUBLIC_URL: _publicUrl,
			DISCORD_RYZOME_TOKEN_KEY: _tokenKey,
			...discordOnly
		} = signInEnvironment();

		const bot = await start({
			...discordOnly,
			RYZOME_API_KEY: "made-up-ryzome-key",
			DISCORD_ASK_ROLE_ID: CHIEF_EDITOR_ROLE_ID,
		});

		const reply = await (
			await bot.interact({ ...askCommand, member: connectCommand.member })
		).json();

		expect(bot.registered()).toEqual([["story", "save"]]);
		expect(reply.data.content).toBe("I don't know that command.");
		expect(
			bot.logLines
				.map((line) => JSON.parse(line))
				.filter((line) => line.event === "ask_off"),
		).toEqual([expect.objectContaining({ outcome: "needs-sign-in" })]);
	});

	it("answers a question from a story post through Ryzome, privately, and leaves no conversation behind", async () => {
		const { env, ryzome, answer, posted } = await installWithAsk();
		const bot = await start(env, answer);
		const reply = await (await bot.interact(askCommand)).json();

		expect(reply).toEqual({ type: 5, data: { flags: 64 } });

		await vi.waitFor(() => expect(posted(bot)).toHaveLength(1));

		expect(posted(bot)).toEqual([
			{
				method: "PATCH",
				path: `${APPLICATION_ID}/made-up-interaction-token/messages/@original`,
				body: {
					content: "A made-up answer.",
					allowed_mentions: { parse: [] },
					flags: 4,
				},
			},
		]);
		expect(ryzome.requests.map((request) => request.route)).toEqual([
			"createConversation",
			"addMessage",
			"startRun",
			"getRun",
			"getRun",
			"listMessages",
			"deleteConversations",
		]);
		expect(ryzome.requestsTo("addMessage")[0]?.body).toMatchObject({
			context: [{ $oid: BUNDLE_ID }],
		});
		expect(ryzome.requestsTo("startRun")[0]?.body).toMatchObject({
			mode: "chat",
		});
		// Every call carried the access token of the server's sign-in.
		expect(new Set(ryzome.requests.map((sent) => sent.authorization))).toEqual(
			new Set(["Bearer made-up-access-token-2"]),
		);
		expect(ryzome.everyConversationId()).toHaveLength(1);
		expect(ryzome.liveConversations()).toEqual([]);
		expect(ryzome.strays).toEqual([]);

		const logged = bot.logLines.join("\n");

		expect(logged).not.toContain("made-up question");
		expect(logged).not.toContain("A made-up answer");
		expect(logged).not.toContain("made-up-access-token");
	});

	it("when /ask is turned on, ends the sign-in that was approved without it, and serves nothing until someone signs in again", async () => {
		const { env, install, discord, answer } = await establishedInstall();
		const ryzome = fakeRyzome();

		vi.stubGlobal("fetch", ryzome.fetch);
		discord.botIsInServer = true;

		const bot = await start(
			{ ...env, DISCORD_ASK_ROLE_ID: CHIEF_EDITOR_ROLE_ID, RYZOME_API_URL },
			answer,
		);

		// The first hourly check, at the start, cancels it at Ryzome.
		await vi.waitFor(() =>
			expect(install.server.revoked).toEqual(["made-up-refresh-token-1"]),
		);

		const asked = await (await bot.interact(askCommand)).json();
		const status = await (await bot.interact(statusCommand)).json();

		expect(install.server.requestsTo("token", "refresh_token")).toEqual([]);
		expect(asked.data.content).toBe(DISCONNECTED_MESSAGE);
		expect(status.data.content).toContain("Ryzome is disconnected");
		expect(ryzome.requests).toEqual([]);
	});

	it("when it stops while a question waits, says so, keeps the conversation of the run that goes on and does not wait for it", async () => {
		const { env, ryzome, answer, posted } = await installWithAsk();

		ryzome.behaviour.looksUntilEnd = Number.POSITIVE_INFINITY;

		// Each wait between two looks gives the rest of the bot its turn.
		const bot = await start(
			env,
			answer,
			() => new Promise((resolve) => setImmediate(resolve)),
		);

		await bot.interact(askCommand);
		await vi.waitFor(() =>
			expect(ryzome.requestsTo("getRun").length).toBeGreaterThan(0),
		);

		await running?.stop(1000);
		running = undefined;

		expect(posted(bot)).toEqual([
			expect.objectContaining({
				method: "PATCH",
				body: {
					content:
						"The bot is restarting, so I stopped waiting for the answer. I can't cancel the run from here. It may still finish in Ryzome and use credits. Ask again in a minute.\nI left this question's conversation in Ryzome, because its run may still be going there. It is in the account's conversations as \"Asked from Discord\".",
					allowed_mentions: { parse: [] },
				},
			}),
		]);
		expect(ryzome.requestsTo("deleteConversations")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([
			{ id: ryzome.everyConversationId()[0], title: "Asked from Discord" },
		]);
		expect(ryzome.strays).toEqual([]);
	});
});
