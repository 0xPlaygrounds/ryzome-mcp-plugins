#!/usr/bin/env node
import { RyzomeClient } from "@ryzome-ai/ryzome-core";
import { ConfigError, loadConfig } from "./config.js";
import { createDiscordApi } from "./discord-api.js";
import { createLogger, describeFailure } from "./log.js";
import { RootUserError, refuseRootUser } from "./process-user.js";
import { createInteractionRouter } from "./router.js";
import { createFileDownloader } from "./save-file.js";
import { createBotServer } from "./server.js";
import { createSignatureVerifier } from "./signature.js";
import { createStoryLibrary } from "./story-library.js";
import { openStoryStore } from "./story-store.js";
import { createUsageLimits } from "./usage-limits.js";

/** How long a shutdown waits for saves that are already under way. */
const SHUTDOWN_WAIT_MS = 25_000;

const logger = createLogger();

/** The startup step under way, so a failure can be logged by name alone. */
let step = "config";

async function main(): Promise<void> {
	// Before anything else: as root the service reads no secret and opens no file.
	const uid = process.getuid?.();

	refuseRootUser(uid);
	// The first line of every start. The user ID shows on the host that the
	// service did not start as root, also when a later step fails.
	logger.info("starting", { uid });

	const config = loadConfig(process.env);

	step = "open-store";

	const store = openStoryStore(config.databasePath);

	const discord = createDiscordApi({
		applicationId: config.applicationId,
		botToken: config.botToken,
		guildId: config.guildId,
		storyForumChannelId: config.storyForumChannelId,
	});

	// Only this key is used. It is passed in API-key mode explicitly, so no
	// other credential variable in the environment can take its place.
	const ryzome = new RyzomeClient({
		apiKey: config.ryzomeApiKey,
		authMode: "apiKey",
		apiUrl: config.ryzomeApiUrl,
		appUrl: config.ryzomeAppUrl,
	});

	const server = createBotServer({
		verifySignature: createSignatureVerifier(config.publicKey),
		route: createInteractionRouter({
			guildId: config.guildId,
			editorsRoleId: config.editorsRoleId,
			discord,
			library: createStoryLibrary(ryzome, config.ryzomeAppUrl),
			store,
			downloadFile: createFileDownloader(),
			limits: createUsageLimits(),
			logger,
		}),
		logger,
	});

	// A wrong token fails here, before the service reports healthy, so it
	// shows up as a failed deploy and not as silent commands.
	step = "register-commands";
	await discord.registerGuildCommands();
	logger.info("commands_registered");

	step = "listen";

	const port = await server.listen(config.port);

	logger.info("listening", { port });

	const shutDown = () => {
		logger.info("shutting_down");
		server
			.close(SHUTDOWN_WAIT_MS)
			.then(() => store.close())
			.finally(() => process.exit(0));
	};

	process.once("SIGTERM", shutDown);
	process.once("SIGINT", shutDown);
}

main().catch((cause: unknown) => {
	if (cause instanceof ConfigError || cause instanceof RootUserError) {
		// A config message names the variables and holds none of their values.
		process.stderr.write(`${cause.message}\n`);
	} else {
		const failure = describeFailure(cause);

		logger.error("startup_failed", {
			...failure,
			stage: failure.stage ?? step,
		});
	}

	process.exit(1);
});
