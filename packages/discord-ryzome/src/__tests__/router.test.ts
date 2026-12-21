import { describe, expect, it } from "vitest";
import { parseInteraction } from "../interaction.js";
import { createInteractionRouter } from "../router.js";
import {
	BUNDLE_ID,
	GUILD_ID,
	OTHER_GUILD_ID,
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
});
