import {
	createAuthenticatedApiClient,
	type RyzomeClientConfig,
} from "@ryzome-ai/ryzome-core";
import { z } from "zod";

export type RunOperation = "startRun" | "getRun";

/**
 * Ryzome's own word for why it refused to start a run. Anything else it says
 * is dropped, so no text of Ryzome's reaches a log line or a reply.
 */
const refusalSchema = z.object({
	kind: z.enum([
		"credits_exhausted",
		"permission_required",
		"not_found",
		"invalid_request",
	]),
});

export type RunRefusal = z.infer<typeof refusalSchema>["kind"];

/**
 * Carries the failing call, its status and Ryzome's word for a refusal.
 * Ryzome's response body is not kept.
 */
export class RyzomeRunError extends Error {
	readonly operation: RunOperation;
	/** HTTP status, or 0 when the request got no response. */
	readonly status: number;
	readonly refusal?: RunRefusal;

	constructor(operation: RunOperation, status: number, refusal?: RunRefusal) {
		super(`Ryzome ${operation} failed with status ${status}`);
		this.name = "RyzomeRunError";
		this.operation = operation;
		this.status = status;
		this.refusal = refusal;
	}
}

const objectIdSchema = z.object({ $oid: z.string().min(1) });

/**
 * The parts of a run the bot reads. A reason this list does not know reads
 * as no reason, and the person is told that the run failed.
 */
const runSchema = z.object({
	_id: objectIdSchema,
	status: z.string(),
	errorKind: z
		.enum([
			"unsupported_file",
			"unreadable_file",
			"context_too_large",
			"rate_limited",
			"provider_unavailable",
			"safety_blocked",
			"timeout",
			"credits_exhausted",
			"internal",
		])
		.optional()
		.catch(undefined),
	resultMessageId: objectIdSchema.nullish(),
});

export type RunFailureKind = NonNullable<
	z.infer<typeof runSchema>["errorKind"]
>;

export interface RunView {
	id: string;
	/** A state the bot does not know counts as still running. */
	status: "running" | "completed" | "failed" | "cancelled";
	failureKind: RunFailureKind | undefined;
	/** The message Ryzome wrote the answer into. */
	resultMessageId: string | undefined;
}

/** The two calls around a run of Ryzome's AI. Neither is retried here. */
export interface RunCalls {
	/** Starts a run in Chat mode on one message of a conversation. */
	startRun(conversationId: string, messageId: string): Promise<RunView>;
	getRun(runId: string): Promise<RunView>;
}

/** What the typed client hands back: the response, and its body once read. */
interface Answered {
	response: Response;
	data?: unknown;
	error?: unknown;
}

function statusOf(status: string): RunView["status"] {
	switch (status) {
		case "Completed":
			return "completed";
		case "Error":
			return "failed";
		case "Cancelled":
			return "cancelled";
		default:
			return "running";
	}
}

/**
 * The run calls, made through ryzome-core's typed client. Its `RyzomeClient`
 * has no method for them.
 */
export function createRunCalls(config: RyzomeClientConfig): RunCalls {
	const api = createAuthenticatedApiClient(config);

	const read = (operation: RunOperation, answered: Answered): RunView => {
		const { response } = answered;

		if (!response.ok) {
			const refusal = refusalSchema.safeParse(answered.error);

			throw new RyzomeRunError(
				operation,
				response.status,
				refusal.success ? refusal.data.kind : undefined,
			);
		}

		const run = runSchema.safeParse(answered.data);

		// An answer that cannot be read is a lost answer.
		if (!run.success) throw new RyzomeRunError(operation, response.status);

		return {
			id: run.data._id.$oid,
			status: statusOf(run.data.status),
			failureKind: run.data.errorKind,
			resultMessageId: run.data.resultMessageId?.$oid,
		};
	};

	return {
		async startRun(conversationId, messageId) {
			const answered = await api
				.POST("/generations", {
					body: {
						conversation_id: conversationId,
						message_id: messageId,
						mode: "chat",
					},
				})
				.catch(() => {
					throw new RyzomeRunError("startRun", 0);
				});

			return read("startRun", answered);
		},

		async getRun(runId) {
			const answered = await api
				.GET("/generations/{generation_id}", {
					params: { path: { generation_id: runId } },
				})
				.catch(() => {
					throw new RyzomeRunError("getRun", 0);
				});

			return read("getRun", answered);
		},
	};
}
