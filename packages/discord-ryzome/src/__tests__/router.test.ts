import { describe, expect, it, vi } from "vitest";
import type { AskLibrary } from "../ask-library.js";
import { parseInteraction } from "../interaction.js";
import { createInteractionRouter } from "../router.js";
import {
	BUNDLE_ID,
	CHIEF_EDITOR_ROLE_ID,
	EDITORS_ROLE_ID,
	GUILD_ID,
	MEMBER_ID,
	OTHER_GUILD_ID,
	OTHER_MEMBER_ID,
	OTHER_ROLE_ID,
	OTHER_THREAD_ID,
	receivedCommand,
	STORY_THREAD_ID,
	saveLinkCommand,
	storyNewCommand,
	testServices,
} from "./support.js";

const EPHEMERAL = 64;

const askCommand = {
	name: "ask",
	options: [{ type: 3, name: "question", value: "A made-up question?" }],
};

/** A member whose only role is the one `/ask` needs. */
const asChiefEditor = { roles: [CHIEF_EDITOR_ROLE_ID] };

/** The services of a copy with `/ask` on, with one story post on record. */
function servicesWithAsk() {
	const context = testServices();

	const asking = {
		ask: vi.fn<AskLibrary["ask"]>().mockResolvedValue({
			result: { outcome: "answered", answer: "A made-up answer." },
			conversation: { state: "removed" },
		}),
	};

	context.store.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});

	return {
		...context,
		asking,
		route: createInteractionRouter({
			...context.services,
			ask: { roleId: CHIEF_EDITOR_ROLE_ID, library: asking },
		}),
	};
}

describe("createInteractionRouter", () => {
	it("answers Discord's PING with PONG", () => {
		const { services } = testServices();
		const ping = parseInteraction(Buffer.from('{"type":1}'));

		expect(ping && createInteractionRouter(services)(ping)).toEqual({
			reply: { type: 1 },
		});
	});

	it("refuses a command from another server without calling anything", () => {
		const { services, discord, library } = testServices();
		const route = createInteractionRouter(services);

		for (const guildId of [OTHER_GUILD_ID, null]) {
			const outcome = route(
				receivedCommand(storyNewCommand("city budget"), { guildId }),
			);

			expect(outcome.reply).toMatchObject({
				type: 4,
				data: { flags: EPHEMERAL },
			});
			expect(outcome.followUp).toBeUndefined();
		}

		expect(discord.findForumTagId).not.toHaveBeenCalled();
		expect(library.createStoryBundle).not.toHaveBeenCalled();
	});

	it("refuses a member without the Editors role, for every command", () => {
		const { services, discord, library, store } = testServices();
		const route = createInteractionRouter(services);

		store.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		const commands = [
			storyNewCommand("city budget"),
			saveLinkCommand("https://example.com/report"),
		];

		for (const command of commands) {
			const outcome = route(
				receivedCommand(command, { roles: [OTHER_ROLE_ID] }),
			);

			expect(outcome.reply).toMatchObject({
				type: 4,
				data: {
					content: "Only editors can use this command.",
					flags: EPHEMERAL,
				},
			});
			expect(outcome.followUp).toBeUndefined();
		}

		expect(discord.findForumTagId).not.toHaveBeenCalled();
		expect(library.createStoryBundle).not.toHaveBeenCalled();
		expect(library.addLink).not.toHaveBeenCalled();
	});

	it("starts the work for an editor in the configured server", () => {
		const { services } = testServices();

		const outcome = createInteractionRouter(services)(
			receivedCommand(storyNewCommand("city budget")),
		);

		expect(outcome.reply).toEqual({ type: 5, data: { flags: EPHEMERAL } });
		expect(outcome.followUp).toBeDefined();
	});

	it("turns a member away privately at the limit, and starts no work", () => {
		const { services, library, store, logLines } = testServices();
		const route = createInteractionRouter(services);

		store.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		const save = (memberId: string) =>
			route(
				receivedCommand(saveLinkCommand("https://example.com/report"), {
					memberId,
				}),
			);

		for (let use = 0; use < 20; use += 1) {
			expect(save(MEMBER_ID).followUp).toBeDefined();
		}

		const refused = save(MEMBER_ID);

		expect(refused.reply).toMatchObject({
			type: 4,
			data: { flags: EPHEMERAL },
		});
		expect(refused.followUp).toBeUndefined();
		expect(library.addLink).not.toHaveBeenCalled();

		// The limit is the member's own: someone else in the server still saves.
		expect(save(OTHER_MEMBER_ID).followUp).toBeDefined();

		// The member's ID is a key in memory only. It reaches no log line.
		expect(logLines.join("\n")).toContain("member-limit");
		expect(logLines.join("\n")).not.toContain(MEMBER_ID);
	});

	it("counts only a command that starts work", () => {
		const { services, store } = testServices();
		const route = createInteractionRouter(services);

		store.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		// Refused on its own checks 25 times: more than the member's 20 saves.
		for (let attempt = 0; attempt < 25; attempt += 1) {
			const outcome = route(receivedCommand(saveLinkCommand("not a link")));

			expect(outcome.followUp).toBeUndefined();
		}

		expect(
			route(receivedCommand(saveLinkCommand("https://example.com/report")))
				.followUp,
		).toBeDefined();
	});

	it("does not know /ask while it is off, and counts nothing for it", () => {
		const { services, store, discord } = testServices();
		const route = createInteractionRouter(services);

		store.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		const outcome = route(receivedCommand(askCommand));

		expect(outcome.reply).toEqual({
			type: 4,
			data: {
				content: "I don't know that command.",
				flags: EPHEMERAL,
				allowed_mentions: { parse: [] },
			},
		});
		expect(outcome.followUp).toBeUndefined();
		expect(services.limits.size).toBe(0);
		expect(discord.editReply).not.toHaveBeenCalled();
	});

	it("starts /ask in a story post for a member with the chief editor role, and needs no other role", async () => {
		const { route, asking, discord } = servicesWithAsk();
		const outcome = route(receivedCommand(askCommand, asChiefEditor));

		expect(outcome.reply).toEqual({ type: 5, data: { flags: EPHEMERAL } });

		await outcome.followUp?.();

		expect(asking.ask).toHaveBeenCalledExactlyOnceWith({
			bundleId: BUNDLE_ID,
			question: "A made-up question?",
		});
		expect(discord.replyWithoutPreviews).toHaveBeenCalledOnce();
	});

	it.each([
		["an editor", [EDITORS_ROLE_ID]],
		["a member with neither role", [OTHER_ROLE_ID]],
	])(
		"refuses /ask to %s, privately, with nothing asked or counted",
		(_who, roles) => {
			const { route, asking, services, logLines } = servicesWithAsk();
			const outcome = route(receivedCommand(askCommand, { roles }));

			expect(outcome.reply).toEqual({
				type: 4,
				data: {
					content: "Only the chief editor can use /ask.",
					flags: EPHEMERAL,
					allowed_mentions: { parse: [] },
				},
			});
			expect(outcome.followUp).toBeUndefined();
			expect(services.limits.size).toBe(0);
			expect(asking.ask).not.toHaveBeenCalled();
			expect(logLines.join("\n")).toContain("not-a-chief-editor");
		},
	);

	it("refuses /ask from another server, whatever the roles", () => {
		const { route, asking } = servicesWithAsk();

		const outcome = route(
			receivedCommand(askCommand, {
				...asChiefEditor,
				guildId: OTHER_GUILD_ID,
			}),
		);

		expect(outcome.reply).toMatchObject({
			type: 4,
			data: { flags: EPHEMERAL },
		});
		expect(outcome.followUp).toBeUndefined();
		expect(asking.ask).not.toHaveBeenCalled();
	});

	it("keeps the Editors role for /save while /ask is on", () => {
		const { route } = servicesWithAsk();
		const save = saveLinkCommand("https://example.com/report");

		expect(route(receivedCommand(save)).followUp).toBeDefined();
		expect(route(receivedCommand(save, asChiefEditor)).reply).toMatchObject({
			type: 4,
			data: { content: "Only editors can use this command." },
		});
	});

	it("holds /ask to five in ten minutes for one member, and counts only one that starts work", () => {
		const { route, asking } = servicesWithAsk();

		const ask = (memberId: string) =>
			route(receivedCommand(askCommand, { ...asChiefEditor, memberId }));

		// Refused on its own checks: outside a story post.
		for (let attempt = 0; attempt < 10; attempt += 1) {
			const outside = route(
				receivedCommand(askCommand, {
					...asChiefEditor,
					channelId: OTHER_THREAD_ID,
				}),
			);

			expect(outside.followUp).toBeUndefined();
		}

		for (let use = 0; use < 5; use += 1) {
			expect(ask(MEMBER_ID).followUp).toBeDefined();
		}

		const refused = ask(MEMBER_ID);

		expect(refused.followUp).toBeUndefined();
		expect(refused.reply).toMatchObject({
			type: 4,
			data: {
				content:
					"You've reached the limit for /ask: 5 in 10 minutes. Try again in about 10 minutes.",
			},
		});
		expect(ask(OTHER_MEMBER_ID).followUp).toBeDefined();
		// No work was run: a follow-up only starts once the reply is sent.
		expect(asking.ask).not.toHaveBeenCalled();
	});

	it("holds /story new to its own limit of five an hour for one member", () => {
		const { services } = testServices();
		const route = createInteractionRouter(services);
		const open = () => route(receivedCommand(storyNewCommand("city budget")));

		for (let use = 0; use < 5; use += 1) {
			expect(open().followUp).toBeDefined();
		}

		expect(open().followUp).toBeUndefined();
	});
});
