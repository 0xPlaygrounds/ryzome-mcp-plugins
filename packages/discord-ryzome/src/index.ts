#!/usr/bin/env node
import { startBot } from "./bot.js";
import { ConfigError, loadConfig } from "./config.js";
import { createLogger, describeFailure } from "./log.js";

/** How long a shutdown waits for saves that are already under way. */
const SHUTDOWN_WAIT_MS = 25_000;

const logger = createLogger();

/** The startup step under way, so a failure can be logged by name alone. */
let step = "config";

async function main(): Promise<void> {
	const bot = await startBot(loadConfig(process.env), {
		logger,
		onStep: (name) => {
			step = name;
		},
	});

	const shutDown = () => {
		logger.info("shutting_down");
		bot.stop(SHUTDOWN_WAIT_MS).finally(() => process.exit(0));
	};

	process.once("SIGTERM", shutDown);
	process.once("SIGINT", shutDown);
}

main().catch((cause: unknown) => {
	if (cause instanceof ConfigError) {
		// The message names the variables and holds none of their values.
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
