import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import type { MissingSetting } from "./config.js";
import { DiscordApiError } from "./discord-api.js";
import { OAuthError } from "./ryzome-oauth.js";
import { RyzomeRunError } from "./ryzome-runs.js";

/**
 * Everything a log line may carry. The set is closed on purpose: there is no
 * field for a slug, a link, a file name, a user ID, a token or an error
 * message, so none of them can reach the logs by accident. `missing` holds
 * the names of unset variables and never a value.
 */
export interface LogFields {
	command?: string;
	outcome?: string;
	stage?: string;
	status?: number;
	code?: number;
	errorName?: string;
	bytes?: number;
	durationMs?: number;
	attempt?: number;
	port?: number;
	/** The operating-system user the service runs as. Not a person's ID. */
	uid?: number;
	interactionId?: string;
	guildId?: string;
	threadId?: string;
	/** Ryzome's ID for a run of its AI. Not a person's ID, and not content. */
	runId?: string;
	missing?: readonly MissingSetting[];
}

export interface Logger {
	info(event: string, fields?: LogFields): void;
	error(event: string, fields?: LogFields): void;
}

function writeToStdout(line: string): void {
	process.stdout.write(`${line}\n`);
}

export function createLogger(
	write: (line: string) => void = writeToStdout,
): Logger {
	const emit = (level: "info" | "error", event: string, fields?: LogFields) =>
		write(
			JSON.stringify({
				time: new Date().toISOString(),
				level,
				event,
				...fields,
			}),
		);

	return {
		info: (event, fields) => emit("info", event, fields),
		error: (event, fields) => emit("error", event, fields),
	};
}

/**
 * Reduces a failure to what is safe to log. A Ryzome error's message can hold
 * the API's response body and the presigned upload URL, and other errors can
 * quote a link, so only the failing step, the status and the error's name are
 * kept.
 */
export function describeFailure(cause: unknown): LogFields {
	if (cause instanceof RyzomeApiError) {
		return { stage: `ryzome:${cause.stage}`, status: cause.status };
	}

	if (cause instanceof RyzomeRunError) {
		return { stage: `ryzome:${cause.operation}`, status: cause.status };
	}

	if (cause instanceof DiscordApiError) {
		return {
			stage: `discord:${cause.operation}`,
			status: cause.status,
			code: cause.code,
		};
	}

	if (cause instanceof OAuthError) {
		return { stage: `oauth:${cause.operation}`, status: cause.status };
	}

	return cause instanceof Error ? { errorName: cause.name } : {};
}
