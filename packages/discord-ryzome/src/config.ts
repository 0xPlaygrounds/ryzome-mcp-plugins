import {
	DEFAULT_RYZOME_API_URL,
	DEFAULT_RYZOME_APP_URL,
} from "@ryzome-ai/ryzome-core";
import { z } from "zod";

const snowflake = z.string().regex(/^\d{17,20}$/);

const httpsUrl = z
	.string()
	.refine(
		(value) => URL.canParse(value) && new URL(value).protocol === "https:",
	);

const environmentSchema = z.object({
	DISCORD_APPLICATION_ID: snowflake,
	DISCORD_PUBLIC_KEY: z.string().regex(/^[0-9a-fA-F]{64}$/),
	DISCORD_BOT_TOKEN: z.string().min(1),
	DISCORD_GUILD_ID: snowflake,
	DISCORD_STORY_FORUM_CHANNEL_ID: snowflake,
	DISCORD_EDITORS_ROLE_ID: snowflake,
	RYZOME_API_KEY: z.string().min(1),
	DISCORD_RYZOME_DB_PATH: z.string().min(1),
	PORT: z.coerce.number().int().min(1).max(65535).default(3000),
	RYZOME_API_URL: httpsUrl.default(DEFAULT_RYZOME_API_URL),
	RYZOME_APP_URL: httpsUrl.default(DEFAULT_RYZOME_APP_URL),
});

export interface BotConfig {
	applicationId: string;
	publicKey: string;
	botToken: string;
	/** The one server this deployment serves. Interactions from any other are refused. */
	guildId: string;
	storyForumChannelId: string;
	editorsRoleId: string;
	ryzomeApiKey: string;
	databasePath: string;
	port: number;
	ryzomeApiUrl: string;
	ryzomeAppUrl: string;
}

/** Raised at startup. Its message names the variables and never their values. */
export class ConfigError extends Error {
	readonly variables: string[];

	constructor(variables: string[]) {
		super(`Missing or invalid environment variables: ${variables.join(", ")}`);
		this.name = "ConfigError";
		this.variables = variables;
	}
}

/**
 * Reads the service's settings from the environment. Values are trimmed, and a
 * blank value counts as unset, because these are typed or pasted by hand.
 */
export function loadConfig(env: NodeJS.ProcessEnv): BotConfig {
	const provided = Object.fromEntries(
		Object.keys(environmentSchema.shape).flatMap((name) => {
			const value = env[name]?.trim();

			return value ? [[name, value]] : [];
		}),
	);

	const parsed = environmentSchema.safeParse(provided);

	if (!parsed.success) {
		const variables = parsed.error.issues.map((issue) => String(issue.path[0]));

		throw new ConfigError([...new Set(variables)]);
	}

	const values = parsed.data;

	return {
		applicationId: values.DISCORD_APPLICATION_ID,
		publicKey: values.DISCORD_PUBLIC_KEY,
		botToken: values.DISCORD_BOT_TOKEN,
		guildId: values.DISCORD_GUILD_ID,
		storyForumChannelId: values.DISCORD_STORY_FORUM_CHANNEL_ID,
		editorsRoleId: values.DISCORD_EDITORS_ROLE_ID,
		ryzomeApiKey: values.RYZOME_API_KEY,
		databasePath: values.DISCORD_RYZOME_DB_PATH,
		port: values.PORT,
		ryzomeApiUrl: values.RYZOME_API_URL,
		ryzomeAppUrl: values.RYZOME_APP_URL,
	};
}
