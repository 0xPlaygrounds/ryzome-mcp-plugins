import {
	DEFAULT_RYZOME_API_URL,
	DEFAULT_RYZOME_APP_URL,
} from "@ryzome-ai/ryzome-core";
import { z } from "zod";

/** Ryzome's production sign-in service. Every Ryzome environment has its own. */
export const DEFAULT_RYZOME_OAUTH_ISSUER = "https://auth.ryzome.ai/v1";

/** The path of the sign-in callback, under the bot's public address. */
export const OAUTH_CALLBACK_PATH = "/oauth/callback";

const snowflake = z.string().regex(/^\d{17,20}$/);

function isHttpsUrl(value: string): boolean {
	return URL.canParse(value) && new URL(value).protocol === "https:";
}

const httpsUrl = z.string().refine(isHttpsUrl);

/** The bot's own public address: an https origin and nothing after it. */
const publicOrigin = z.string().refine((value) => {
	if (!isHttpsUrl(value)) return false;

	const url = new URL(value);

	return (
		url.pathname === "/" &&
		!url.search &&
		!url.hash &&
		!url.username &&
		!url.password
	);
});

/** 32 random bytes in base64, the way `openssl rand -base64 32` prints them. */
const tokenKey = z.string().regex(/^[A-Za-z0-9+/]{43}=$/);

/**
 * Only the three variables with a default are always present. Any other may
 * be missing while the service is being set up. A value that is present must
 * be well formed.
 */
const environmentSchema = z.object({
	DISCORD_APPLICATION_ID: snowflake.optional(),
	DISCORD_PUBLIC_KEY: z
		.string()
		.regex(/^[0-9a-fA-F]{64}$/)
		.optional(),
	DISCORD_BOT_TOKEN: z.string().min(1).optional(),
	DISCORD_GUILD_ID: snowflake.optional(),
	DISCORD_STORY_FORUM_CHANNEL_ID: snowflake.optional(),
	DISCORD_EDITORS_ROLE_ID: snowflake.optional(),
	DISCORD_RYZOME_DB_PATH: z.string().min(1).optional(),
	RYZOME_API_KEY: z.string().min(1).optional(),
	RYZOME_OAUTH_CLIENT_ID: z
		.string()
		.regex(/^\S{1,200}$/)
		.optional(),
	DISCORD_RYZOME_PUBLIC_URL: publicOrigin.optional(),
	DISCORD_RYZOME_TOKEN_KEY: tokenKey.optional(),
	DISCORD_ASK_ROLE_ID: snowflake.optional(),
	PORT: z.coerce.number().int().min(1).max(65535).default(3000),
	RYZOME_API_URL: httpsUrl.default(DEFAULT_RYZOME_API_URL),
	RYZOME_APP_URL: httpsUrl.default(DEFAULT_RYZOME_APP_URL),
	RYZOME_OAUTH_ISSUER: httpsUrl.default(DEFAULT_RYZOME_OAUTH_ISSUER),
});

type Environment = z.infer<typeof environmentSchema>;

/** The variables every running copy needs, whichever way it reaches Ryzome. */
const ALWAYS_NEEDED = [
	"DISCORD_APPLICATION_ID",
	"DISCORD_PUBLIC_KEY",
	"DISCORD_BOT_TOKEN",
	"DISCORD_GUILD_ID",
	"DISCORD_STORY_FORUM_CHANNEL_ID",
	"DISCORD_EDITORS_ROLE_ID",
	"DISCORD_RYZOME_DB_PATH",
] as const;

const EITHER_CREDENTIAL = "RYZOME_OAUTH_CLIENT_ID or RYZOME_API_KEY";

/** A name the setup log may carry. Names only: there is no place for a value. */
export type MissingSetting = keyof Environment | typeof EITHER_CREDENTIAL;

/**
 * How the bot reaches Ryzome. With an API key it acts as the key's account.
 * With sign-in it acts through a grant that someone approves in the browser,
 * and the key below seals that grant's refresh token at rest.
 */
export type RyzomeCredential =
	| { mode: "apiKey"; apiKey: string }
	| {
			mode: "signIn";
			clientId: string;
			/** Ryzome's sign-in service, without a trailing slash. */
			issuer: string;
			/** The exact address registered for the sign-in app. */
			callbackUrl: string;
			tokenKey: Buffer;
	  };

export interface BotConfig {
	applicationId: string;
	publicKey: string;
	botToken: string;
	/** The one server this deployment serves. Interactions from any other are refused. */
	guildId: string;
	storyForumChannelId: string;
	editorsRoleId: string;
	credential: RyzomeCredential;
	/**
	 * The role that may use `/ask`, from `DISCORD_ASK_ROLE_ID`. Unset means
	 * `/ask` is off. It also needs the sign-in: with an API key it stays off
	 * whatever this says.
	 */
	askRoleId: string | undefined;
	databasePath: string;
	port: number;
	ryzomeApiUrl: string;
	ryzomeAppUrl: string;
}

/**
 * What the environment lets the service do. With anything missing it only
 * waits to be set up: it registers no commands and serves none.
 */
export type Startup =
	| { mode: "serving"; config: BotConfig }
	| {
			mode: "setup";
			port: number;
			publicKey: string | undefined;
			missing: MissingSetting[];
	  };

/** Raised at startup. Its message names the variables and never their values. */
export class ConfigError extends Error {
	readonly variables: string[];

	constructor(problem: "invalid" | "conflict", variables: string[]) {
		super(
			problem === "conflict"
				? `Set only one of these environment variables: ${variables.join(", ")}`
				: `Invalid environment variables: ${variables.join(", ")}`,
		);
		this.name = "ConfigError";
		this.variables = variables;
	}
}

function credentialFrom(
	values: Environment,
): RyzomeCredential | MissingSetting[] {
	if (values.RYZOME_API_KEY !== undefined) {
		return { mode: "apiKey", apiKey: values.RYZOME_API_KEY };
	}

	const {
		RYZOME_OAUTH_CLIENT_ID: clientId,
		DISCORD_RYZOME_PUBLIC_URL: publicUrl,
		DISCORD_RYZOME_TOKEN_KEY: key,
	} = values;

	if (clientId === undefined) return [EITHER_CREDENTIAL];

	if (publicUrl === undefined || key === undefined) {
		const names = [
			"DISCORD_RYZOME_PUBLIC_URL",
			"DISCORD_RYZOME_TOKEN_KEY",
		] as const;

		return names.filter((name) => values[name] === undefined);
	}

	return {
		mode: "signIn",
		clientId,
		issuer: values.RYZOME_OAUTH_ISSUER.replace(/\/+$/, ""),
		callbackUrl: new URL(OAUTH_CALLBACK_PATH, publicUrl).href,
		tokenKey: Buffer.from(key, "base64"),
	};
}

/**
 * Reads the service's settings from the environment. Values are trimmed, and a
 * blank value counts as unset, because these are typed or pasted by hand.
 *
 * A malformed value, or both Ryzome credentials at once, stops the start. A
 * missing value does not: the service then starts in setup mode, so it can be
 * deployed before every ID and the sign-in app exist.
 */
export function loadConfig(env: NodeJS.ProcessEnv): Startup {
	const provided = Object.fromEntries(
		Object.keys(environmentSchema.shape).flatMap((name) => {
			const value = env[name]?.trim();

			return value ? [[name, value]] : [];
		}),
	);

	const parsed = environmentSchema.safeParse(provided);

	if (!parsed.success) {
		const variables = parsed.error.issues.map((issue) => String(issue.path[0]));

		throw new ConfigError("invalid", [...new Set(variables)]);
	}

	const values = parsed.data;

	if (
		values.RYZOME_API_KEY !== undefined &&
		values.RYZOME_OAUTH_CLIENT_ID !== undefined
	) {
		throw new ConfigError("conflict", [
			"RYZOME_API_KEY",
			"RYZOME_OAUTH_CLIENT_ID",
		]);
	}

	// `/ask` has a role of its own. Under the Editors role every editor could
	// ask, and nothing would show that the limit is gone.
	if (
		values.DISCORD_ASK_ROLE_ID !== undefined &&
		values.DISCORD_ASK_ROLE_ID === values.DISCORD_EDITORS_ROLE_ID
	) {
		throw new ConfigError("invalid", ["DISCORD_ASK_ROLE_ID"]);
	}

	const {
		DISCORD_APPLICATION_ID: applicationId,
		DISCORD_PUBLIC_KEY: publicKey,
		DISCORD_BOT_TOKEN: botToken,
		DISCORD_GUILD_ID: guildId,
		DISCORD_STORY_FORUM_CHANNEL_ID: storyForumChannelId,
		DISCORD_EDITORS_ROLE_ID: editorsRoleId,
		DISCORD_RYZOME_DB_PATH: databasePath,
	} = values;

	const credential = credentialFrom(values);

	if (
		applicationId === undefined ||
		publicKey === undefined ||
		botToken === undefined ||
		guildId === undefined ||
		storyForumChannelId === undefined ||
		editorsRoleId === undefined ||
		databasePath === undefined ||
		Array.isArray(credential)
	) {
		const missing: MissingSetting[] = ALWAYS_NEEDED.filter(
			(name) => values[name] === undefined,
		);

		if (Array.isArray(credential)) missing.push(...credential);

		return { mode: "setup", port: values.PORT, publicKey, missing };
	}

	return {
		mode: "serving",
		config: {
			applicationId,
			publicKey,
			botToken,
			guildId,
			storyForumChannelId,
			editorsRoleId,
			credential,
			askRoleId: values.DISCORD_ASK_ROLE_ID,
			databasePath,
			port: values.PORT,
			ryzomeApiUrl: values.RYZOME_API_URL,
			ryzomeAppUrl: values.RYZOME_APP_URL,
		},
	};
}
