import { describe, expect, it, vi } from "vitest";
import { DiscordApiError } from "../discord-api.js";
import { handleStoryNew } from "../story-new.js";
import { signInFixture } from "./sign-in-support.js";
import {
	BUNDLE_ID,
	BUNDLE_URL,
	commandInteraction,
	GUILD_ID,
	INTERACTION_TOKEN,
	NEW_THREAD_ID,
	storyNewCommand,
	testServices,
} from "./support.js";

type SignInFixture = ReturnType<typeof signInFixture>;

function storyNew(
	slug: string,
	section: string | undefined,
	services: ReturnType<typeof testServices>["services"],
) {
	const interaction = commandInteraction(storyNewCommand(slug, section));
	const subcommand = interaction.data.options?.[0];
	const options = subcommand?.type === 1 ? subcommand.options : undefined;

	return handleStoryNew(interaction, GUILD_ID, options, services);
}

describe("/story new", () => {
	it("creates the bundle, then the post, then the record that links them", async () => {
		const { services, discord, library, store } = testServices();
		const outcome = storyNew("City budget", "News", services);

		expect(outcome.reply).toEqual({ type: 5, data: { flags: 64 } });
		await outcome.followUp?.();

		expect(library.createStoryBundle).toHaveBeenCalledWith({
			title: "City budget",
			description: "News",
		});
		expect(discord.createStoryPost).toHaveBeenCalledWith({
			name: "City budget",
			content: expect.stringContaining(BUNDLE_URL),
			tagId: "tag-pitched",
		});
		expect(library.createStoryBundle.mock.invocationCallOrder[0]).toBeLessThan(
			discord.createStoryPost.mock.invocationCallOrder[0] ?? 0,
		);
		expect(store.findBundleId(GUILD_ID, NEW_THREAD_ID)).toBe(BUNDLE_ID);
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining(`<#${NEW_THREAD_ID}>`),
		);
	});

	it("turns the slug into one clean line before it becomes a post title", async () => {
		const { services, discord } = testServices();

		await storyNew(
			"  City\n council\u0007\tbudget ",
			undefined,
			services,
		).followUp?.();

		expect(discord.createStoryPost).toHaveBeenCalledWith(
			expect.objectContaining({ name: "City council budget" }),
		);
	});

	it("strips Unicode format characters, so a title reads the way it was typed", async () => {
		const { services, discord, library } = testServices();

		// A right-to-left override, a zero-width space and a byte-order mark.
		await storyNew(
			"Budget \u202Etfard\u202C",
			"Ne\u200Bws\uFEFF",
			services,
		).followUp?.();

		expect(library.createStoryBundle).toHaveBeenCalledWith({
			title: "Budget tfard",
			description: "News",
		});
		expect(discord.createStoryPost).toHaveBeenCalledWith(
			expect.objectContaining({ name: "Budget tfard" }),
		);
	});

	it("refuses an empty or overlong slug before anything is created", () => {
		const { services, discord, library } = testServices();

		for (const slug of [" \n ", "x".repeat(81)]) {
			const outcome = storyNew(slug, undefined, services);

			expect(outcome.reply.type).toBe(4);
			expect(outcome.followUp).toBeUndefined();
		}

		expect(discord.findForumTagId).not.toHaveBeenCalled();
		expect(library.createStoryBundle).not.toHaveBeenCalled();
	});

	it("takes a section of 40 characters and refuses one of 41", () => {
		const { services } = testServices();

		expect(
			storyNew("City budget", "x".repeat(40), services).followUp,
		).toBeDefined();

		const outcome = storyNew("City budget", "x".repeat(41), services);

		expect(outcome.reply.type).toBe(4);
		expect(outcome.followUp).toBeUndefined();
	});

	it("creates nothing when the bot cannot see the story forum", async () => {
		const { services, discord, library } = testServices();

		discord.findForumTagId.mockRejectedValue(
			new DiscordApiError("getStoryForum", 403, 50001),
		);
		await storyNew("City budget", undefined, services).followUp?.();

		expect(library.createStoryBundle).not.toHaveBeenCalled();
		expect(discord.createStoryPost).not.toHaveBeenCalled();
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringContaining("Nothing was created"),
		);
	});

	it("stores no record when Discord does not confirm the forum post, and says what may have been left", async () => {
		const { services, discord, store } = testServices();
		const link = vi.spyOn(store, "link");

		// No answer in time: Discord may have opened the post all the same.
		discord.createStoryPost.mockRejectedValue(
			new DOMException("The operation timed out.", "TimeoutError"),
		);
		await storyNew("City budget", undefined, services).followUp?.();

		expect(link).not.toHaveBeenCalled();
		expect(discord.editReply).toHaveBeenCalledWith(
			INTERACTION_TOKEN,
			expect.stringMatching(
				/empty bundle was left in Ryzome.*post may have been opened/,
			),
		);
	});

	it.each([
		{
			change: "Ryzome is disconnected",
			make: (fixture: SignInFixture) => fixture.connection.disconnect(GUILD_ID),
		},
		{
			change: "a new sign-in is stored",
			make: (fixture: SignInFixture) => fixture.signIn(),
		},
	])(
		"records nothing for a story whose post is confirmed after $change, and says so",
		async ({ make }) => {
			const { services, discord } = testServices();
			const fixture = signInFixture();

			await fixture.signIn();

			let confirmPost = (_threadId: string) => {};

			discord.createStoryPost.mockReturnValue(
				new Promise((resolve) => {
					confirmPost = resolve;
				}),
			);

			const opened = storyNew("City budget", undefined, {
				...services,
				store: fixture.stories,
				connection: fixture.connection,
			}).followUp?.();

			await vi.waitFor(() =>
				expect(discord.createStoryPost).toHaveBeenCalled(),
			);
			await make(fixture);
			confirmPost(NEW_THREAD_ID);
			await opened;

			// The story belongs to the sign-in that is gone. Recorded, it would
			// decide which account may sign in for this server from now on.
			expect(fixture.stories.newestBundleId(GUILD_ID)).toBeUndefined();
			expect(discord.editReply).toHaveBeenCalledWith(
				INTERACTION_TOKEN,
				expect.stringMatching(
					/disconnected or connected again.*are not linked.*Run \/story new again/,
				),
			);
		},
	);
});
