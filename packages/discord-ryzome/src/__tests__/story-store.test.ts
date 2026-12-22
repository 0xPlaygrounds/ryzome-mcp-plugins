import { describe, expect, it } from "vitest";
import { openRecords } from "../records.js";
import { createStoryStore } from "../story-store.js";
import {
	BUNDLE_ID,
	GUILD_ID,
	OTHER_GUILD_ID,
	OTHER_THREAD_ID,
	STORY_THREAD_ID,
	temporaryStorePath,
} from "./support.js";

describe("createStoryStore", () => {
	it("finds a story's bundle only under its own server and post", () => {
		const store = createStoryStore(openRecords(temporaryStorePath()));

		store.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		expect(store.findBundleId(GUILD_ID, STORY_THREAD_ID)).toBe(BUNDLE_ID);
		expect(store.findBundleId(OTHER_GUILD_ID, STORY_THREAD_ID)).toBeUndefined();
		expect(store.findBundleId(GUILD_ID, OTHER_THREAD_ID)).toBeUndefined();
	});

	it("keeps its records when the file is opened again", () => {
		const path = temporaryStorePath();
		const first = openRecords(path);

		createStoryStore(first).link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
		first.close();

		const reopened = createStoryStore(openRecords(path));

		expect(reopened.findBundleId(GUILD_ID, STORY_THREAD_ID)).toBe(BUNDLE_ID);
	});
});
