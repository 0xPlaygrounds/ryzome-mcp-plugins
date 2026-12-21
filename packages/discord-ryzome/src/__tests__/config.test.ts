import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../config.js";

// Made-up values: no real server, role, application or credential.
const validEnvironment = {
	DISCORD_APPLICATION_ID: "100000000000000001",
	DISCORD_PUBLIC_KEY: "ab".repeat(32),
	DISCORD_BOT_TOKEN: "made-up-bot-token",
	DISCORD_GUILD_ID: "100000000000000002",
	DISCORD_STORY_FORUM_CHANNEL_ID: "100000000000000003",
	DISCORD_EDITORS_ROLE_ID: "100000000000000004",
	RYZOME_API_KEY: "made-up-ryzome-key",
	DISCORD_RYZOME_DB_PATH: "/tmp/stories.sqlite",
};

function configErrorFor(env: NodeJS.ProcessEnv): ConfigError {
	try {
		loadConfig(env);
	} catch (error) {
		if (error instanceof ConfigError) return error;
	}

	throw new Error("Expected loadConfig to refuse this environment");
}

describe("loadConfig", () => {
	it("reads the settings and defaults to production Ryzome", () => {
		const config = loadConfig({ ...validEnvironment, PORT: "8080" });

		expect(config.guildId).toBe("100000000000000002");
		expect(config.port).toBe(8080);
		expect(config.ryzomeApiUrl).toBe("https://api.ryzome.ai");
		expect(config.ryzomeAppUrl).toBe("https://ryzome.ai");
	});

	it("names a missing variable without printing any value", () => {
		const error = configErrorFor({
			...validEnvironment,
			DISCORD_BOT_TOKEN: "  ",
			DISCORD_GUILD_ID: "not-a-snowflake",
		});

		expect(error.variables).toEqual(["DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID"]);
		expect(error.message).not.toContain("not-a-snowflake");
		expect(error.message).not.toContain("made-up-ryzome-key");
	});

	it("accepts Ryzome URL overrides only over https", () => {
		expect(
			loadConfig({
				...validEnvironment,
				RYZOME_API_URL: "https://api.staging.example",
			}).ryzomeApiUrl,
		).toBe("https://api.staging.example");
		expect(
			configErrorFor({
				...validEnvironment,
				RYZOME_API_URL: "http://api.staging.example",
			}).variables,
		).toEqual(["RYZOME_API_URL"]);
		expect(
			loadConfig({
				...validEnvironment,
				RYZOME_APP_URL: "https://app.staging.example",
			}).ryzomeAppUrl,
		).toBe("https://app.staging.example");
		expect(
			configErrorFor({
				...validEnvironment,
				RYZOME_APP_URL: "http://app.staging.example",
			}).variables,
		).toEqual(["RYZOME_APP_URL"]);
	});
});
