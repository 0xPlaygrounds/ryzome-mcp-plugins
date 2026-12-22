import { describe, expect, it, vi } from "vitest";
import type { AskLibrary } from "../ask-library.js";
import { SIGN_INS_PER_HOUR } from "../pending-sign-ins.js";
import { createInteractionRouter, createSetupRouter } from "../router.js";
import { DISCONNECTED_MESSAGE } from "../ryzome-command.js";
import { USAGE_LIMITS } from "../usage-limits.js";
import {
	ACCESS_TOKEN_SECONDS,
	ISSUER,
	signInFixture,
} from "./sign-in-support.js";
import {
	ADMINISTRATOR,
	CHIEF_EDITOR_ROLE_ID,
	GUILD_ID,
	INTERACTION_TOKEN,
	linkStory,
	MANAGE_SERVER,
	OTHER_GUILD_ID,
	OTHER_ROLE_ID,
	receivedCommand,
	ryzomeCommand,
	saveLinkCommand,
	storyNewCommand,
	testServices,
} from "./support.js";

const EPHEMERAL = 64;

/** The bot's services in sign-in mode, with a real connection over the fake sign-in service. */
function signInServices() {
	const fixture = signInFixture();
	const base = testServices();
	const services = { ...base.services, connection: fixture.connection };

	return {
		...base,
		fixture,
		services,
		route: createInteractionRouter(services),
	};
}

function contentOf(outcome: ReturnType<ReturnType<typeof createSetupRouter>>) {
	return outcome.reply.type === 4 ? outcome.reply.data.content : "";
}

describe("/ryzome connect", () => {
	it("refuses a member without Manage Server, editor or not, and makes no link", () => {
		const { route, fixture } = signInServices();

		// "16" is Manage Channels: some other permission is not enough.
		for (const permissions of ["0", "16", "2147483648"]) {
			for (const subcommand of ["connect", "disconnect"] as const) {
				const outcome = route(
					receivedCommand(ryzomeCommand(subcommand), { permissions }),
				);

				expect(outcome.reply).toMatchObject({
					type: 4,
					data: {
						content:
							"Only someone with the Manage Server permission can connect or disconnect Ryzome.",
						flags: EPHEMERAL,
					},
				});
				expect(outcome.followUp).toBeUndefined();
			}
		}

		// No link was made, so the hourly allowance is untouched.
		for (let link = 1; link <= SIGN_INS_PER_HOUR; link += 1) {
			expect(fixture.connection.startSignIn(GUILD_ID, "1")).toBeDefined();
		}
	});

	it("gives a member with Manage Server, or an administrator, a private one-time link", () => {
		const { route } = signInServices();

		// Manage Server among other bits, as a real member's permissions come.
		const mixed = String((1n << 40n) | (1n << 10n) | BigInt(MANAGE_SERVER));

		for (const permissions of [MANAGE_SERVER, ADMINISTRATOR, mixed]) {
			const outcome = route(
				receivedCommand(ryzomeCommand("connect"), {
					permissions,
					roles: [OTHER_ROLE_ID],
				}),
			);

			const link = /<(https:\/\/[^>]+)>/.exec(contentOf(outcome))?.[1] ?? "";

			expect(outcome.reply).toMatchObject({
				type: 4,
				data: { flags: EPHEMERAL },
			});
			expect(link.startsWith(`${ISSUER}/oauth2/authorize?`)).toBe(true);
			expect(new URL(link).searchParams.get("state")).toHaveLength(43);
		}
	});

	it("stops after five links in an hour", () => {
		const { route } = signInServices();

		const connect = () =>
			contentOf(
				route(
					receivedCommand(ryzomeCommand("connect"), {
						permissions: MANAGE_SERVER,
					}),
				),
			);

		for (let link = 1; link <= SIGN_INS_PER_HOUR; link += 1) connect();

		expect(connect()).not.toContain("https://");
	});

	it("is refused from another server, and unknown while the bot uses an API key", () => {
		const { route } = signInServices();
		const keyMode = createInteractionRouter(testServices().services);

		const fromElsewhere = route(
			receivedCommand(ryzomeCommand("connect"), {
				guildId: OTHER_GUILD_ID,
				permissions: ADMINISTRATOR,
			}),
		);

		const withKey = keyMode(
			receivedCommand(ryzomeCommand("connect"), { permissions: ADMINISTRATOR }),
		);

		expect(contentOf(fromElsewhere)).toBe(
			"This bot isn't set up for this server.",
		);
		expect(contentOf(withKey)).toBe("I don't know that command.");
	});
});

describe("/ryzome status and disconnect", () => {
	it("shows status to editors and to managers, and to no one else", async () => {
		const { route, fixture } = signInServices();

		const status = (overrides: Parameters<typeof receivedCommand>[1]) =>
			contentOf(route(receivedCommand(ryzomeCommand("status"), overrides)));

		expect(status({ roles: [OTHER_ROLE_ID] })).toBe(
			"Only editors can use this command.",
		);
		expect(status({})).toContain("isn't connected yet");

		await fixture.signIn();

		const connected = status({
			roles: [OTHER_ROLE_ID],
			permissions: MANAGE_SERVER,
		});

		expect(connected).toContain("Ryzome is connected");
		expect(connected).toContain("documents:write");
		expect(connected.split("\n").at(-1)).toBe(
			"Commands on: /story new, /save.",
		);
		expect(connected).not.toContain("/ask");
	});

	it("names /ask among the commands while it is on, with what a run of it can reach", async () => {
		const { services, fixture } = signInServices();

		const route = createInteractionRouter({
			...services,
			ask: {
				roleId: CHIEF_EDITOR_ROLE_ID,
				library: { ask: vi.fn<AskLibrary["ask"]>() },
			},
		});

		await fixture.signIn();

		const connected = contentOf(
			route(receivedCommand(ryzomeCommand("status"))),
		);

		expect(connected.split("\n").slice(-2)).toEqual([
			"Commands on: /story new, /save, /ask.",
			"/ask is for the chief editor only. A run it starts can read and edit everything in the connected Ryzome account, and it can use the web.",
		]);
	});

	it("disconnects for a manager: the sign-in and the story records go", async () => {
		const { route, fixture, discord, store } = signInServices();

		await fixture.signIn();
		linkStory(store);

		const outcome = route(
			receivedCommand(ryzomeCommand("disconnect"), {
				permissions: MANAGE_SERVER,
			}),
		);

		expect(outcome.reply).toEqual({ type: 5, data: { flags: EPHEMERAL } });

		await outcome.followUp?.();

		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
		expect(fixture.server.revoked).toContain("made-up-refresh-token-1");
		expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			expect.stringContaining("Ryzome is disconnected."),
		);
	});
});

describe("story commands in sign-in mode", () => {
	it("are refused, with nothing started, while the server has no working sign-in", () => {
		const { route, discord, library, store } = signInServices();

		linkStory(store);

		for (const command of [
			storyNewCommand("city budget"),
			saveLinkCommand("https://example.com/report"),
		]) {
			const outcome = route(receivedCommand(command));

			expect(contentOf(outcome)).toBe(DISCONNECTED_MESSAGE);
			expect(outcome.followUp).toBeUndefined();
		}

		expect(discord.findForumTagId).not.toHaveBeenCalled();
		expect(library.createStoryBundle).not.toHaveBeenCalled();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("are not counted against the limits while they are refused for the missing sign-in", async () => {
		const { route, fixture, library } = signInServices();
		const run = () => route(receivedCommand(storyNewCommand("city budget")));

		// As many refusals as the member may open stories in an hour.
		for (let use = 1; use <= USAGE_LIMITS["story new"].member.uses; use += 1) {
			expect(contentOf(run()), `use ${use}`).toBe(DISCONNECTED_MESSAGE);
		}

		await fixture.signIn();
		await run().followUp?.();

		expect(library.createStoryBundle).toHaveBeenCalledOnce();
	});

	it("are counted once the sign-in gives a token, so a member's limit holds with sign-in too", async () => {
		const { route, fixture, library } = signInServices();
		const run = () => route(receivedCommand(storyNewCommand("city budget")));
		const allowed = USAGE_LIMITS["story new"].member.uses;

		await fixture.signIn();

		for (let use = 1; use <= allowed; use += 1) {
			await run().followUp?.();
		}

		const refused = run();

		expect(contentOf(refused)).toContain("You've reached");
		expect(refused.followUp).toBeUndefined();
		expect(library.createStoryBundle).toHaveBeenCalledTimes(allowed);
	});

	it("are not counted while Ryzome's sign-in service cannot be reached, so retries don't use up the member's limit", async () => {
		const { route, fixture, library } = signInServices();
		const run = () => route(receivedCommand(storyNewCommand("city budget")));

		await fixture.signIn();
		fixture.clock.now += ACCESS_TOKEN_SECONDS * 1000;
		fixture.server.outage.on = true;

		// As many tries as the member may open stories in an hour.
		for (let use = 1; use <= USAGE_LIMITS["story new"].member.uses; use += 1) {
			await run().followUp?.();
		}

		expect(library.createStoryBundle).not.toHaveBeenCalled();

		fixture.server.outage.on = false;
		await run().followUp?.();

		expect(library.createStoryBundle).toHaveBeenCalledOnce();
	});

	it.each([
		{ failure: "lost", message: DISCONNECTED_MESSAGE, state: "broken" },
		{
			failure: "unreachable",
			message:
				"I couldn't reach Ryzome's sign-in service. Nothing was created or saved. Try again in a minute.",
			state: "connected",
		},
	] as const)(
		"create nothing when the sign-in cannot give a token ($failure)",
		async ({ failure, message, state }) => {
			const { route, fixture, discord, library } = signInServices();

			await fixture.signIn();
			fixture.clock.now += ACCESS_TOKEN_SECONDS * 1000;
			fixture.server.failNext(failure);

			const outcome = route(receivedCommand(storyNewCommand("city budget")));

			expect(outcome.reply).toEqual({ type: 5, data: { flags: EPHEMERAL } });

			await outcome.followUp?.();

			expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
				INTERACTION_TOKEN,
				message,
			);
			expect(discord.findForumTagId).not.toHaveBeenCalled();
			expect(library.createStoryBundle).not.toHaveBeenCalled();
			expect(discord.createStoryPost).not.toHaveBeenCalled();
			expect(fixture.connection.status(GUILD_ID).state).toBe(state);
		},
	);
});

describe("/ask in sign-in mode", () => {
	it("is refused, with nothing asked or counted, while the server has no working sign-in", async () => {
		const { services, fixture, store } = signInServices();
		const asking = { ask: vi.fn<AskLibrary["ask"]>() };

		const route = createInteractionRouter({
			...services,
			ask: { roleId: CHIEF_EDITOR_ROLE_ID, library: asking },
		});

		linkStory(store);

		const ask = () =>
			route(
				receivedCommand(
					{
						name: "ask",
						options: [
							{ type: 3, name: "question", value: "A made-up question?" },
						],
					},
					{ roles: [CHIEF_EDITOR_ROLE_ID] },
				),
			);

		// As many refusals as the member may ask in ten minutes.
		for (let use = 1; use <= USAGE_LIMITS.ask.member.uses; use += 1) {
			const outcome = ask();

			expect(contentOf(outcome), `use ${use}`).toBe(DISCONNECTED_MESSAGE);
			expect(outcome.followUp).toBeUndefined();
		}

		expect(asking.ask).not.toHaveBeenCalled();

		await fixture.signIn();

		expect(ask().followUp).toBeDefined();
	});
});

describe("createSetupRouter", () => {
	it("answers PING and refuses every command", () => {
		const route = createSetupRouter();

		expect(route({ kind: "ping" })).toEqual({ reply: { type: 1 } });

		for (const command of [
			storyNewCommand("city budget"),
			saveLinkCommand("https://example.com/report"),
			ryzomeCommand("connect"),
		]) {
			const outcome = route(
				receivedCommand(command, { permissions: ADMINISTRATOR }),
			);

			expect(contentOf(outcome)).toBe("This bot isn't set up yet.");
			expect(outcome.followUp).toBeUndefined();
		}

		expect(contentOf(route({ kind: "unsupported" }))).toBe(
			"This bot isn't set up yet.",
		);
	});
});
