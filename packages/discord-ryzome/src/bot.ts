import { RyzomeClient } from "@ryzome-ai/ryzome-core";
import { createAbsenceStore } from "./absence-store.js";
import { createAskLibrary } from "./ask-library.js";
import { askGuildCommands, signInGuildCommands } from "./commands.js";
import type { BotConfig, Startup } from "./config.js";
import { createRyzomeConnection, type RyzomeConnection } from "./connection.js";
import { createDiscordApi, DiscordApiError } from "./discord-api.js";
import { createGrantStore } from "./grant-store.js";
import { describeFailure, type Logger } from "./log.js";
import { createCallbackHandler } from "./oauth-callback.js";
import { openRecords } from "./records.js";
import {
	createRemovalCheck,
	REMOVAL_CHECK_INTERVAL_MS,
} from "./removal-check.js";
import {
	createInteractionRouter,
	createSetupRouter,
	type InteractionRouter,
} from "./router.js";
import {
	createAccountCheck,
	createSignedInAskGateway,
	createSignedInGateway,
} from "./ryzome-gateway.js";
import { createRyzomeOAuth, SCOPES_WITH_ASK } from "./ryzome-oauth.js";
import { createRunCalls } from "./ryzome-runs.js";
import { createFileDownloader } from "./save-file.js";
import { createBotServer } from "./server.js";
import type { AskAccess } from "./services.js";
import { createSignatureVerifier, refuseEverySignature } from "./signature.js";
import { createStoryLibrary, type RyzomeGateway } from "./story-library.js";
import { openStoryStore } from "./story-store.js";
import { createTokenSeal } from "./token-seal.js";
import { createUsageLimits } from "./usage-limits.js";

export interface BotSettings {
	logger: Logger;
	/** Told the name of each startup step as it begins, for the failure log. */
	onStep?: (step: string) => void;
	/** Used for Discord and for Ryzome's sign-in service. */
	fetch?: typeof fetch;
	/**
	 * The wait between attempts to register the commands, and between two
	 * looks at a run that `/ask` started.
	 */
	sleep?: (milliseconds: number) => Promise<void>;
}

export interface RunningBot {
	port: number;
	/** Stops taking requests, waits for work under way, and closes the files. */
	stop(waitMs: number): Promise<void>;
}

/**
 * Runs a copy that is not set up yet. It answers the health check and, once
 * the public key is set, Discord's PING. It registers no commands, serves
 * none, opens no file, calls no one and starts no timer. Without the public
 * key no request can be verified, so every interaction is refused.
 */
async function waitForSetup(
	startup: Extract<Startup, { mode: "setup" }>,
	settings: BotSettings,
): Promise<RunningBot> {
	const { logger } = settings;

	// Names only. A variable's value never reaches a log line.
	logger.error("setup_needed", { missing: startup.missing });

	const server = createBotServer({
		verifySignature: startup.publicKey
			? createSignatureVerifier(startup.publicKey)
			: refuseEverySignature,
		route: createSetupRouter(),
		logger,
	});

	settings.onStep?.("listen");

	const port = await server.listen(startup.port);

	logger.info("listening", { port, outcome: "setup" });

	return { port, stop: (waitMs) => server.close(waitMs) };
}

async function serve(
	config: BotConfig,
	settings: BotSettings,
): Promise<RunningBot> {
	const { logger } = settings;
	const { credential, guildId } = config;

	// `/ask` needs the sign-in: a run is refused to an API key. With a key the
	// setting changes nothing but this one line.
	const askRoleId = credential.mode === "signIn" ? config.askRoleId : undefined;
	const askOn = askRoleId !== undefined;

	if (config.askRoleId !== undefined && !askOn) {
		logger.info("ask_off", { outcome: "needs-sign-in" });
	}

	/** Aborted when the bot stops, so no question keeps waiting for its run. */
	const stopping = new AbortController();

	settings.onStep?.("open-store");

	const store = openStoryStore(config.databasePath);
	const records = openRecords(config.databasePath);
	const absences = createAbsenceStore(records);

	const discord = createDiscordApi({
		applicationId: config.applicationId,
		botToken: config.botToken,
		guildId,
		storyForumChannelId: config.storyForumChannelId,
		commands:
			credential.mode === "signIn"
				? askOn
					? askGuildCommands
					: signInGuildCommands
				: undefined,
		fetch: settings.fetch,
		sleep: settings.sleep,
	});

	let ryzome: RyzomeGateway;
	let connection: RyzomeConnection | undefined;
	let ask: AskAccess | undefined;

	if (credential.mode === "apiKey") {
		// Only this key is used. It is passed in API-key mode explicitly, so no
		// other credential variable in the environment can take its place.
		ryzome = new RyzomeClient({
			apiKey: credential.apiKey,
			authMode: "apiKey",
			apiUrl: config.ryzomeApiUrl,
			appUrl: config.ryzomeAppUrl,
		});
	} else {
		const clientSettings = (accessToken: string) =>
			({
				accessToken,
				authMode: "bearer",
				apiUrl: config.ryzomeApiUrl,
				appUrl: config.ryzomeAppUrl,
			}) as const;

		const clientFor = (accessToken: string) =>
			new RyzomeClient(clientSettings(accessToken));

		connection = createRyzomeConnection({
			grants: createGrantStore(records),
			seal: createTokenSeal(credential.tokenKey),
			oauth: createRyzomeOAuth({
				issuer: credential.issuer,
				clientId: credential.clientId,
				callbackUrl: credential.callbackUrl,
				// With `/ask` on the bot asks for more, and a sign-in approved
				// without it ends at the first hourly check.
				scopes: askOn ? SCOPES_WITH_ASK : undefined,
				fetch: settings.fetch,
			}),
			stories: store,
			absences,
			checkAccount: createAccountCheck(clientFor),
			logger,
		});

		ryzome = createSignedInGateway(guildId, connection, clientFor);

		if (askRoleId !== undefined) {
			ask = {
				roleId: askRoleId,
				library: createAskLibrary(
					createSignedInAskGateway(guildId, connection, (accessToken) => ({
						conversations: clientFor(accessToken),
						runs: createRunCalls(clientSettings(accessToken)),
					})),
					{ stopped: stopping.signal, sleep: settings.sleep },
				),
			};
		}
	}

	const serveCommands = createInteractionRouter({
		guildId,
		editorsRoleId: config.editorsRoleId,
		discord,
		library: createStoryLibrary(ryzome, config.ryzomeAppUrl),
		store,
		downloadFile: createFileDownloader(),
		limits: createUsageLimits(),
		logger,
		connection,
		ask,
	});

	const refuseCommands = createSetupRouter();
	let registered = false;

	// Until Discord has taken the commands, the bot answers like a copy that
	// is not set up: PING, and a refusal for everything else.
	const route: InteractionRouter = (received) =>
		registered ? serveCommands(received) : refuseCommands(received);

	const server = createBotServer({
		verifySignature: createSignatureVerifier(config.publicKey),
		route,
		logger,
		callback: connection ? createCallbackHandler(connection) : undefined,
	});

	/**
	 * Whether the bot holds a sign-in, story records or the note of an absence
	 * for its server. The note counts too: it holds the server's ID and a time,
	 * and only the hourly check removes it.
	 */
	const holdsRecords = () =>
		store.newestBundleId(guildId) !== undefined ||
		absences.missingSince(guildId) !== undefined ||
		(connection !== undefined &&
			connection.status(guildId).state !== "not-connected");

	/**
	 * Registers the commands. Discord refuses that with 403 or 404 once the bot
	 * is no longer in its server. If the bot then still holds that server's
	 * sign-in or records, it stays up without commands, so the hourly check can
	 * cancel the sign-in and delete the records. The refusal itself decides
	 * nothing: only the hourly check says whether the server is gone.
	 */
	const registerCommands = async (): Promise<boolean> => {
		try {
			await discord.registerGuildCommands();
		} catch (cause) {
			const notInServer =
				cause instanceof DiscordApiError &&
				(cause.status === 403 || cause.status === 404);

			if (!notInServer || !holdsRecords()) throw cause;

			logger.error("commands_not_registered", {
				outcome: "kept-running-for-removal-check",
				...describeFailure(cause),
				guildId,
			});

			return false;
		}

		logger.info("commands_registered", { outcome: credential.mode });

		return true;
	};

	// The token must be this application's own. With another application's
	// token Discord would list that application's servers, and the hourly
	// check would take this server's absence from them for a removal.
	settings.onStep?.("check-token");
	await discord.confirmOwnToken();

	// A wrong token fails here, before the service reports healthy, so it
	// shows up as a failed deploy and not as silent commands. So does a server
	// the bot is not in, unless there is something of that server's to clean up.
	settings.onStep?.("register-commands");
	registered = await registerCommands();

	settings.onStep?.("listen");

	const port = await server.listen(config.port);

	logger.info("listening", { port });

	const removalCheck = createRemovalCheck({
		guildId,
		confirmOwnToken: () => discord.confirmOwnToken(),
		listGuildIds: () => discord.listGuildIds(),
		absences,
		stories: store,
		connection,
		logger,
	});

	// Once an hour: is the bot still in its server, and is the sign-in due
	// for its weekly refresh. No step throws.
	const hourly = async () => {
		const sighting = await removalCheck.run();

		// The bot is back in its server: the commands can be registered now.
		if (!registered && sighting === "present") {
			registered = await registerCommands().catch((cause: unknown) => {
				logger.error("commands_not_registered", {
					outcome: "failed",
					...describeFailure(cause),
					guildId,
				});

				return false;
			});
		}

		await connection?.keepAlive(guildId).catch((cause: unknown) => {
			logger.error("grant_refresh", {
				outcome: "failed",
				...describeFailure(cause),
				guildId,
			});
		});
	};

	let lastRun = hourly();

	const timer = setInterval(() => {
		lastRun = hourly();
	}, REMOVAL_CHECK_INTERVAL_MS);

	return {
		port,
		async stop(waitMs) {
			clearInterval(timer);
			// A question that waits on its run answers "restarting", inside the
			// time the server gives work under way, and starts no run from now on.
			stopping.abort();
			await server.close(waitMs);
			// A refresh under way is left to finish, so its new token is stored.
			await lastRun;
			store.close();
			records.close();
		},
	};
}

/**
 * Starts the service the environment allows: the bot itself, or a copy that
 * only waits to be set up.
 */
export function startBot(
	startup: Startup,
	settings: BotSettings,
): Promise<RunningBot> {
	return startup.mode === "setup"
		? waitForSetup(startup, settings)
		: serve(startup.config, settings);
}
