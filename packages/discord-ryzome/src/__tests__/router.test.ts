import { describe, expect, it } from "vitest";
import { parseInteraction } from "../interaction.js";
import { createInteractionRouter } from "../router.js";
import {
	BUNDLE_ID,
	GUILD_ID,
	MEMBER_ID,
	OTHER_GUILD_ID,
	OTHER_MEMBER_ID,
	OTHER_ROLE_ID,
	receivedCommand,
	STORY_THREAD_ID,
	saveLinkCommand,
	storyNewCommand,
	testServices,
} from "./support.js";

const EPHEMERAL = 64;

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
