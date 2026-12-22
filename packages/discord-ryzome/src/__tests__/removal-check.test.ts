import { describe, expect, it, vi } from "vitest";
import { createAbsenceStore } from "../absence-store.js";
import type { RyzomeConnection } from "../connection.js";
import { DiscordApiError, ForeignTokenError } from "../discord-api.js";
import { createLogger } from "../log.js";
import { openRecords } from "../records.js";
import {
	createRemovalCheck,
	DELETE_AFTER_MISSING_MS,
	REMOVAL_CHECK_INTERVAL_MS,
} from "../removal-check.js";
import { createStoryStore } from "../story-store.js";
import { START_TIME } from "./sign-in-support.js";
import {
	BUNDLE_ID,
	GUILD_ID,
	OTHER_GUILD_ID,
	STORY_THREAD_ID,
	temporaryStorePath,
} from "./support.js";

type Answer = "present" | "absent" | "unknown";

function checkFixture(mode: "signIn" | "apiKey" = "signIn", path?: string) {
	const file = path ?? temporaryStorePath();
	const records = openRecords(file);
	const stories = createStoryStore(records);
	const absences = createAbsenceStore(records);
	const clock = { now: START_TIME };
	const logLines: string[] = [];
	const listGuildIds = vi.fn<() => Promise<string[]>>();
	const confirmOwnToken = vi.fn<() => Promise<void>>().mockResolvedValue();

	const connection = {
		endGrant: vi
			.fn<RyzomeConnection["endGrant"]>()
			.mockResolvedValue("revoked"),
		disconnect: vi
			.fn<RyzomeConnection["disconnect"]>()
			.mockImplementation(async (guildId) => {
				stories.forgetGuild(guildId);
				absences.clear(guildId);

				return "nothing-to-revoke";
			}),
	};

	const check = createRemovalCheck({
		guildId: GUILD_ID,
		confirmOwnToken,
		listGuildIds,
		absences,
		stories,
		connection: mode === "signIn" ? connection : undefined,
		logger: createLogger((line) => logLines.push(line)),
		now: () => clock.now,
	});

	// A fixture over an existing file finds the story already there.
	if (path === undefined) {
		stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
	}

	/** One hourly run, with Discord answering as told. */
	const runWith = async (answer: Answer) => {
		if (answer === "unknown") {
			listGuildIds.mockRejectedValueOnce(
				new DiscordApiError("listGuilds", 429),
			);
		} else {
			listGuildIds.mockResolvedValueOnce(
				answer === "present" ? [OTHER_GUILD_ID, GUILD_ID] : [OTHER_GUILD_ID],
			);
		}

		const sighting = await check.run();

		clock.now += REMOVAL_CHECK_INTERVAL_MS;

		return sighting;
	};

	const hasStory = () =>
		stories.findBundleId(GUILD_ID, STORY_THREAD_ID) === BUNDLE_ID;

	const linkStory = () =>
		stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

	return {
		file,
		absences,
		clock,
		logLines,
		connection,
		confirmOwnToken,
		listGuildIds,
		runWith,
		hasStory,
		linkStory,
	};
}

describe("createRemovalCheck", () => {
	it("does nothing while Discord lists the server or gives no clear answer", async () => {
		const fixture = checkFixture();

		for (const answer of [
			"present",
			"unknown",
			"unknown",
			"present",
		] as const) {
			await fixture.runWith(answer);
		}

		expect(fixture.connection.endGrant).not.toHaveBeenCalled();
		expect(fixture.connection.disconnect).not.toHaveBeenCalled();
		expect(fixture.absences.missingSince(GUILD_ID)).toBeUndefined();
		expect(fixture.hasStory()).toBe(true);
	});

	it("cancels the sign-in only after two clear misses in a row", async () => {
		const fixture = checkFixture();

		// One miss, then no answer, then one miss: never two in a row.
		for (const answer of ["absent", "unknown", "absent"] as const) {
			await fixture.runWith(answer);
		}

		expect(fixture.connection.endGrant).not.toHaveBeenCalled();
		expect(fixture.absences.missingSince(GUILD_ID)).toBe(START_TIME);

		await fixture.runWith("absent");

		expect(fixture.connection.endGrant).toHaveBeenCalledExactlyOnceWith(
			GUILD_ID,
		);
		expect(fixture.connection.disconnect).not.toHaveBeenCalled();
		expect(fixture.hasStory()).toBe(true);
	});

	it("forgets the absence when the server is seen again", async () => {
		const fixture = checkFixture();

		for (const answer of ["absent", "present", "absent"] as const) {
			await fixture.runWith(answer);
		}

		expect(fixture.connection.endGrant).not.toHaveBeenCalled();
		expect(fixture.absences.missingSince(GUILD_ID)).toBe(
			START_TIME + 2 * REMOVAL_CHECK_INTERVAL_MS,
		);
	});

	it("deletes the server's records once it has been missing for 24 hours, and not before", async () => {
		const fixture = checkFixture();

		await fixture.runWith("absent");
		await fixture.runWith("absent");
		fixture.clock.now = START_TIME + DELETE_AFTER_MISSING_MS - 1;
		await fixture.runWith("absent");

		expect(fixture.connection.disconnect).not.toHaveBeenCalled();
		expect(fixture.hasStory()).toBe(true);

		fixture.clock.now = START_TIME + DELETE_AFTER_MISSING_MS;
		await fixture.runWith("absent");

		expect(fixture.connection.disconnect).toHaveBeenCalledExactlyOnceWith(
			GUILD_ID,
		);
		expect(fixture.hasStory()).toBe(false);
		expect(fixture.absences.missingSince(GUILD_ID)).toBeUndefined();

		const cancelAttempts = fixture.connection.endGrant.mock.calls.length;

		// With the records gone there is nothing left to track or to delete.
		await fixture.runWith("absent");
		await fixture.runWith("absent");

		expect(fixture.absences.missingSince(GUILD_ID)).toBeUndefined();
		expect(fixture.connection.disconnect).toHaveBeenCalledOnce();
		expect(fixture.connection.endGrant).toHaveBeenCalledTimes(cancelAttempts);
	});

	it("cleans up again when the server comes back after a clean-up and is removed once more", async () => {
		const fixture = checkFixture();

		await fixture.runWith("absent");
		await fixture.runWith("absent");
		fixture.clock.now = START_TIME + DELETE_AFTER_MISSING_MS;
		await fixture.runWith("absent");

		expect(fixture.connection.disconnect).toHaveBeenCalledOnce();

		// The bot is added again, someone connects and opens a story.
		await fixture.runWith("present");
		fixture.linkStory();

		const removedAgainAt = fixture.clock.now;

		await fixture.runWith("absent");
		await fixture.runWith("absent");

		expect(fixture.absences.missingSince(GUILD_ID)).toBe(removedAgainAt);
		expect(fixture.connection.endGrant).toHaveBeenLastCalledWith(GUILD_ID);

		const cancelAttempts = fixture.connection.endGrant.mock.calls.length;

		fixture.clock.now = removedAgainAt + DELETE_AFTER_MISSING_MS;
		await fixture.runWith("absent");

		expect(fixture.connection.endGrant).toHaveBeenCalledTimes(cancelAttempts);
		expect(fixture.connection.disconnect).toHaveBeenCalledTimes(2);
		expect(fixture.hasStory()).toBe(false);
	});

	it("learns nothing from another application's token, however often its list lacks the server", async () => {
		const fixture = checkFixture();
		const learned: string[] = [];

		fixture.confirmOwnToken.mockRejectedValue(new ForeignTokenError());

		for (let run = 0; run < 3; run += 1) {
			learned.push(await fixture.runWith("absent"));
		}

		fixture.clock.now = START_TIME + DELETE_AFTER_MISSING_MS;
		learned.push(await fixture.runWith("absent"));

		expect(learned).toEqual(["unknown", "unknown", "unknown", "unknown"]);
		expect(fixture.connection.endGrant).not.toHaveBeenCalled();
		expect(fixture.connection.disconnect).not.toHaveBeenCalled();
		expect(fixture.absences.missingSince(GUILD_ID)).toBeUndefined();
		expect(fixture.hasStory()).toBe(true);

		// With the right token back, it still takes two misses in a row.
		fixture.confirmOwnToken.mockResolvedValue();
		fixture.listGuildIds.mockReset();
		await fixture.runWith("absent");

		expect(fixture.connection.endGrant).not.toHaveBeenCalled();
	});

	it("says what each run learned", async () => {
		const fixture = checkFixture();
		const learned: string[] = [];

		for (const answer of ["present", "absent", "unknown"] as const) {
			learned.push(await fixture.runWith(answer));
		}

		expect(learned).toEqual(["present", "absent", "unknown"]);
	});

	it("keeps the time of the first miss across a restart, and still needs two fresh misses", async () => {
		const first = checkFixture();

		await first.runWith("absent");

		const restarted = checkFixture("signIn", first.file);

		restarted.clock.now = START_TIME + DELETE_AFTER_MISSING_MS;
		await restarted.runWith("absent");

		expect(restarted.connection.disconnect).not.toHaveBeenCalled();

		await restarted.runWith("absent");

		expect(restarted.connection.disconnect).toHaveBeenCalledExactlyOnceWith(
			GUILD_ID,
		);
	});

	it("with an API key, deletes the story records after 24 hours and cancels nothing", async () => {
		const fixture = checkFixture("apiKey");

		await fixture.runWith("absent");
		await fixture.runWith("absent");

		expect(fixture.hasStory()).toBe(true);

		fixture.clock.now = START_TIME + DELETE_AFTER_MISSING_MS;
		await fixture.runWith("absent");

		expect(fixture.hasStory()).toBe(false);
		expect(fixture.absences.missingSince(GUILD_ID)).toBeUndefined();
	});

	it("survives a failure of its own, and logs only the server's ID and the outcome", async () => {
		const fixture = checkFixture();

		fixture.connection.endGrant.mockRejectedValueOnce(new Error("made-up"));
		await fixture.runWith("absent");
		await fixture.runWith("absent");
		await fixture.runWith("absent");

		const lines = fixture.logLines.map((line) => JSON.parse(line));

		expect(lines.map((line) => line.outcome)).toEqual([
			"missing",
			"failed",
			"missing:revoked",
		]);
		expect(fixture.logLines.join("\n")).not.toContain(OTHER_GUILD_ID);
	});
});
