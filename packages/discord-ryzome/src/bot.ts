import { RyzomeClient } from "@ryzome-ai/ryzome-core";
import { createAbsenceStore } from "./absence-store.js";
import { signInGuildCommands } from "./commands.js";
import type { BotConfig, Startup } from "./config.js";
import { createRyzomeConnection, type RyzomeConnection } from "./connection.js";
import { createDiscordApi } from "./discord-api.js";
import { createGrantStore } from "./grant-store.js";
import { describeFailure, type Logger } from "./log.js";
import { createCallbackHandler } from "./oauth-callback.js";
import { openRecords } from "./records.js";
import {
	createRemovalCheck,
	REMOVAL_CHECK_INTERVAL_MS,
} from "./removal-check.js";
import { createInteractionRouter, createSetupRouter } from "./router.js";
import { createAccountCheck, createSignedInGateway } from "./ryzome-gateway.js";
import { createRyzomeOAuth } from "./ryzome-oauth.js";
import { createFileDownloader } from "./save-file.js";
import { createBotServer } from "./server.js";
import { createSignatureVerifier, refuseEverySignature } from "./signature.js";
import { createStoryLibrary, type RyzomeGateway } from "./story-library.js";
import { openStoryStore } from "./story-store.js";
import { createTokenSeal } from "./token-seal.js";

export interface BotSettings {
	logger: Logger;
	/** Told the name of each startup step as it begins, for the failure log. */
	onStep?: (step: string) => void;
	/** Used for Discord and for Ryzome's sign-in service. */
	fetch?: typeof fetch;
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

	settings.onStep?.("open-store");

	const store = openStoryStore(config.databasePath);
	const records = openRecords(config.databasePath);
	const absences = createAbsenceStore(records);

	const discord = createDiscordApi({
		applicationId: config.applicationId,
		botToken: config.botToken,
		guildId,
		storyForumChannelId: config.storyForumChannelId,
		commands: credential.mode === "signIn" ? signInGuildCommands : undefined,
		fetch: settings.fetch,
	});

	let ryzome: RyzomeGateway;
	let connection: RyzomeConnection | undefined;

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
		const clientFor = (accessToken: string) =>
			new RyzomeClient({
				accessToken,
				authMode: "bearer",
				apiUrl: config.ryzomeApiUrl,
				appUrl: config.ryzomeAppUrl,
			});

		connection = createRyzomeConnection({
			grants: createGrantStore(records),
			seal: createTokenSeal(credential.tokenKey),
			oauth: createRyzomeOAuth({
				issuer: credential.issuer,
				clientId: credential.clientId,
				callbackUrl: credential.callbackUrl,
				fetch: settings.fetch,
			}),
			stories: store,
			absences,
			checkAccount: createAccountCheck(clientFor),
			logger,
		});

		ryzome = createSignedInGateway(guildId, connection, clientFor);
	}

	const server = createBotServer({
		verifySignature: createSignatureVerifier(config.publicKey),
		route: createInteractionRouter({
			guildId,
			editorsRoleId: config.editorsRoleId,
			discord,
			library: createStoryLibrary(ryzome, config.ryzomeAppUrl),
			store,
			downloadFile: createFileDownloader(),
			logger,
			connection,
		}),
		logger,
		callback: connection ? createCallbackHandler(connection) : undefined,
	});

	// A wrong token fails here, before the service reports healthy, so it
	// shows up as a failed deploy and not as silent commands.
	settings.onStep?.("register-commands");
	await discord.registerGuildCommands();
	logger.info("commands_registered", { outcome: credential.mode });

	settings.onStep?.("listen");

	const port = await server.listen(config.port);

	logger.info("listening", { port });

	const removalCheck = createRemovalCheck({
		guildId,
		listGuildIds: () => discord.listGuildIds(),
		absences,
		stories: store,
		connection,
		logger,
	});

	// Once an hour: is the bot still in its server, and is the sign-in due
	// for its weekly refresh. Neither step throws.
	const hourly = async () => {
		await removalCheck.run();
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
