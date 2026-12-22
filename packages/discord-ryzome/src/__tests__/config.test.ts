import { describe, expect, it } from "vitest";
import { type BotConfig, ConfigError, loadConfig } from "../config.js";

// Made-up values: no real server, role, application or credential.
const discordEnvironment = {
	DISCORD_APPLICATION_ID: "100000000000000001",
	DISCORD_PUBLIC_KEY: "ab".repeat(32),
	DISCORD_BOT_TOKEN: "made-up-bot-token",
	DISCORD_GUILD_ID: "100000000000000002",
	DISCORD_STORY_FORUM_CHANNEL_ID: "100000000000000003",
	DISCORD_EDITORS_ROLE_ID: "100000000000000004",
	DISCORD_RYZOME_DB_PATH: "/tmp/stories.sqlite",
};

const validEnvironment = {
	...discordEnvironment,
	RYZOME_API_KEY: "made-up-ryzome-key",
};

const MADE_UP_TOKEN_KEY = Buffer.alloc(32, 7).toString("base64");

const signInEnvironment = {
	...discordEnvironment,
	RYZOME_OAUTH_CLIENT_ID: "made-up-client-id",
	DISCORD_RYZOME_PUBLIC_URL: "https://bot.example",
	DISCORD_RYZOME_TOKEN_KEY: MADE_UP_TOKEN_KEY,
};

function configErrorFor(env: NodeJS.ProcessEnv): ConfigError {
	try {
		loadConfig(env);
	} catch (error) {
		if (error instanceof ConfigError) return error;
	}

	throw new Error("Expected loadConfig to refuse this environment");
}

function servingConfig(env: NodeJS.ProcessEnv): BotConfig {
	const startup = loadConfig(env);

	if (startup.mode !== "serving") {
		throw new Error("Expected this environment to be complete");
	}

	return startup.config;
}

function missingFrom(env: NodeJS.ProcessEnv): string[] {
	const startup = loadConfig(env);

	if (startup.mode !== "setup") {
		throw new Error("Expected this environment to need setup");
	}

	return startup.missing;
}

describe("loadConfig", () => {
	it("reads the settings and defaults to production Ryzome", () => {
		const config = servingConfig({ ...validEnvironment, PORT: "8080" });

		expect(config.guildId).toBe("100000000000000002");
		expect(config.port).toBe(8080);
		expect(config.ryzomeApiUrl).toBe("https://api.ryzome.ai");
		expect(config.ryzomeAppUrl).toBe("https://ryzome.ai");
		expect(config.credential).toEqual({
			mode: "apiKey",
			apiKey: "made-up-ryzome-key",
		});
	});

	it("names a malformed variable without printing any value", () => {
		const error = configErrorFor({
			...validEnvironment,
			DISCORD_GUILD_ID: "not-a-snowflake",
		});

		expect(error.variables).toEqual(["DISCORD_GUILD_ID"]);
		expect(error.message).not.toContain("not-a-snowflake");
		expect(error.message).not.toContain("made-up-ryzome-key");
	});

	it("accepts Ryzome URL overrides only over https", () => {
		expect(
			servingConfig({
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
			servingConfig({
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

	it("starts in setup mode, naming what is missing, while any variable is unset", () => {
		expect(
			missingFrom({
				...validEnvironment,
				DISCORD_GUILD_ID: undefined,
				DISCORD_BOT_TOKEN: "  ",
			}),
		).toEqual(["DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID"]);

		expect(missingFrom(discordEnvironment)).toEqual([
			"RYZOME_OAUTH_CLIENT_ID or RYZOME_API_KEY",
		]);

		expect(
			missingFrom({ ...signInEnvironment, DISCORD_RYZOME_TOKEN_KEY: "" }),
		).toEqual(["DISCORD_RYZOME_TOKEN_KEY"]);

		const empty = loadConfig({});

		expect(empty).toMatchObject({
			mode: "setup",
			port: 3000,
			publicKey: undefined,
		});
	});

	it("leaves /ask off unless DISCORD_ASK_ROLE_ID names the role that may use it", () => {
		const askRoleId = (value: string | undefined) =>
			servingConfig({ ...signInEnvironment, DISCORD_ASK_ROLE_ID: value })
				.askRoleId;

		expect(askRoleId(undefined)).toBeUndefined();
		expect(askRoleId("")).toBeUndefined();
		expect(askRoleId(" 100000000000000009 ")).toBe("100000000000000009");
	});

	it("refuses to start when DISCORD_ASK_ROLE_ID is no role ID, or is the Editors role", () => {
		const { DISCORD_EDITORS_ROLE_ID: editorsRoleId } = signInEnvironment;

		for (const value of ["on", "everyone", editorsRoleId]) {
			const error = configErrorFor({
				...signInEnvironment,
				DISCORD_ASK_ROLE_ID: value,
			});

			expect(error.variables, value).toEqual(["DISCORD_ASK_ROLE_ID"]);
			expect(error.message).not.toContain(` ${value}`);
		}
	});

	it("refuses to start with both an API key and a sign-in client ID", () => {
		const error = configErrorFor({
			...signInEnvironment,
			RYZOME_API_KEY: "made-up-ryzome-key",
		});

		expect(error.variables).toEqual([
			"RYZOME_API_KEY",
			"RYZOME_OAUTH_CLIENT_ID",
		]);
		expect(error.message).not.toContain("made-up-ryzome-key");
		expect(error.message).not.toContain("made-up-client-id");
	});

	it("reads sign-in mode, with the callback under the public address", () => {
		const { credential } = servingConfig({
			...signInEnvironment,
			RYZOME_OAUTH_ISSUER: "https://auth.sandbox.example/v1/",
		});

		expect(credential).toEqual({
			mode: "signIn",
			clientId: "made-up-client-id",
			issuer: "https://auth.sandbox.example/v1",
			callbackUrl: "https://bot.example/oauth/callback",
			tokenKey: Buffer.alloc(32, 7),
		});

		expect(servingConfig(signInEnvironment).credential).toMatchObject({
			issuer: "https://auth.ryzome.ai/v1",
		});
	});

	it("refuses a public address that is not a bare https origin, and a key that is not 32 bytes", () => {
		for (const address of [
			"http://bot.example",
			"https://bot.example/path",
			"https://bot.example/?next=1",
			"https://user:password@bot.example",
		]) {
			expect(
				configErrorFor({
					...signInEnvironment,
					DISCORD_RYZOME_PUBLIC_URL: address,
				}).variables,
			).toEqual(["DISCORD_RYZOME_PUBLIC_URL"]);
		}

		const shortKey = Buffer.alloc(16, 7).toString("base64");

		const error = configErrorFor({
			...signInEnvironment,
			DISCORD_RYZOME_TOKEN_KEY: shortKey,
		});

		expect(error.variables).toEqual(["DISCORD_RYZOME_TOKEN_KEY"]);
		expect(error.message).not.toContain(shortKey);
	});
});
