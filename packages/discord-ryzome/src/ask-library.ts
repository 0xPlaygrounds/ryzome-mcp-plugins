import { randomBytes } from "node:crypto";
import { setTimeout as sleepFor } from "node:timers/promises";
import type { RyzomeClient } from "@ryzome-ai/ryzome-core";
import { NotConnectedError, RyzomeUnreachableError } from "./connection.js";
import {
	type RunCalls,
	type RunFailureKind,
	type RunView,
	RyzomeRunError,
} from "./ryzome-runs.js";

/** How long the bot waits between two looks at a run. */
export const RUN_POLL_INTERVAL_MS = 2_000;

/**
 * How long the bot waits for a run. Discord takes the answer for 15 minutes
 * after the command, and the steps around the run need part of that.
 */
export const RUN_WAIT_LIMIT_MS = 10 * 60_000;

/**
 * How long one Ryzome call may take. Without a limit, a stalled call would
 * hold the member's place, and one of the server's, until a restart.
 */
export const RYZOME_CALL_LIMIT_MS = 15_000;

/** The title of the conversation a question is asked in, until it is deleted. */
export const CONVERSATION_TITLE = "Asked from Discord";

type Message = Awaited<ReturnType<RyzomeClient["addConversationMessage"]>>;

/** The fields the bot reads from a message of a conversation. */
export type MessageRead = Pick<Message, "_id" | "content" | "richContext">;

/** The four conversation calls `/ask` makes, all public methods of ryzome-core's client. */
export interface ConversationCalls {
	createConversation(
		...input: Parameters<RyzomeClient["createConversation"]>
	): Promise<string>;
	addConversationMessage(
		...input: Parameters<RyzomeClient["addConversationMessage"]>
	): Promise<MessageRead>;
	listConversationMessages(
		...input: Parameters<RyzomeClient["listConversationMessages"]>
	): Promise<MessageRead[]>;
	deleteConversations(
		...input: Parameters<RyzomeClient["deleteConversations"]>
	): Promise<boolean>;
}

/** Everything `/ask` asks of Ryzome. */
export interface AskGateway extends ConversationCalls, RunCalls {}

/** A Ryzome call that gave no answer inside its time limit. It may still have gone through. */
export class RyzomeSlowError extends Error {
	constructor() {
		super("Ryzome did not answer in time");
		this.name = "RyzomeSlowError";
	}
}

/**
 * Why a question got no answer although every call went through.
 *
 * - `bundle-not-attached`: Ryzome did not attach the story's bundle, so no run was started.
 * - `gave-up`: the run was still going when the bot's wait ended.
 * - `not-started`: the bot was told to stop before it had started a run, so it started none.
 * - `stopping`: the bot was told to stop while the run was going.
 */
export type AskFailure =
	| "bundle-not-attached"
	| "credits"
	| "bundle-too-large"
	| "unreadable-file"
	| "declined"
	| "busy"
	| "run-timeout"
	| "run-failed"
	| "run-cancelled"
	| "no-answer"
	| "gave-up"
	| "not-started"
	| "stopping";

export type AskResult =
	| { outcome: "answered"; answer: string }
	| { outcome: "failed"; failure: AskFailure }
	| { outcome: "error"; cause: unknown };

export interface AskRequest {
	/** The bundle of the story post the command was used in. */
	bundleId: string;
	question: string;
}

/**
 * What became of the conversation a question was asked in.
 *
 * - `removed`: Ryzome accepted the delete, or nothing was ever sent.
 * - `kept`: a run may still be going in it, so the bot left it where whoever
 *   holds the account can see that run.
 * - `not-removed`: the delete failed. `cause` is why, when Ryzome gave a reason.
 */
export type ConversationFate =
	| { state: "removed" }
	| { state: "kept" }
	| { state: "not-removed"; cause: unknown };

export interface AskReport {
	result: AskResult;
	/** Ryzome's ID for the run, when one was started. It goes to the log. */
	runId?: string;
	conversation: ConversationFate;
}

/** A question's result, and whether a run it started may still be going. */
interface Asked {
	result: AskResult;
	runId?: string;
	runMayBeGoing: boolean;
}

export interface AskLibrary {
	/**
	 * Asks one question with the bundle attached and waits for the answer.
	 * Never throws: what went wrong is in the report.
	 */
	ask(request: AskRequest): Promise<AskReport>;
}

export interface AskSettings {
	/** Aborted when the bot shuts down. A wait for a run then ends at once. */
	stopped: AbortSignal;
	sleep?: (milliseconds: number) => Promise<void>;
	now?: () => number;
}

function withinLimit<Result>(work: Promise<Result>): Promise<Result> {
	let timer: NodeJS.Timeout | undefined;

	const tooLate = new Promise<never>((_, reject) => {
		timer = setTimeout(
			() => reject(new RyzomeSlowError()),
			RYZOME_CALL_LIMIT_MS,
		);
	});

	return Promise.race([work, tooLate]).finally(() => {
		clearTimeout(timer);
	});
}

/**
 * Whether a failed look at a run says nothing about the run itself: Ryzome
 * was slow, unreachable or in trouble. A refusal is not such a failure.
 */
function mayPass(cause: unknown): boolean {
	if (
		cause instanceof RyzomeSlowError ||
		cause instanceof RyzomeUnreachableError
	) {
		return true;
	}

	if (!(cause instanceof RyzomeRunError)) return false;

	const { status } = cause;

	return status === 0 || status === 408 || status === 429 || status >= 500;
}

/**
 * Whether a failed start certainly started no run: the bot had no access
 * token to send, or Ryzome refused the request. A lost or slow answer, and
 * trouble on Ryzome's side, can follow a run that did start.
 */
function startedNoRun(cause: unknown): boolean {
	if (
		cause instanceof NotConnectedError ||
		cause instanceof RyzomeUnreachableError
	) {
		return true;
	}

	if (!(cause instanceof RyzomeRunError)) return false;

	const { status } = cause;

	return status >= 400 && status < 500 && status !== 408;
}

function failureOf(kind: RunFailureKind | undefined): AskFailure {
	switch (kind) {
		case "credits_exhausted":
			return "credits";
		case "context_too_large":
			return "bundle-too-large";
		case "unsupported_file":
		case "unreadable_file":
			return "unreadable-file";
		case "safety_blocked":
			return "declined";
		case "rate_limited":
		case "provider_unavailable":
			return "busy";
		case "timeout":
			return "run-timeout";
		default:
			return "run-failed";
	}
}

/**
 * The written answer of a run: the text of the message the run names, or of
 * the newest message of Ryzome's AI when it names none. The AI's reasoning and
 * its tool steps are left out.
 */
function answerText(
	messages: readonly MessageRead[],
	resultMessageId: string | undefined,
): string {
	const answers = messages.filter(
		(message) =>
			message.content._type === "assistant" &&
			(resultMessageId === undefined || message._id.$oid === resultMessageId),
	);

	const answer = answers.at(-1);

	if (answer?.content._type !== "assistant") return "";

	return answer.content.content
		.flatMap((part) => (part._type === "text" ? [part.text] : []))
		.join("\n\n")
		.trim();
}

/**
 * `/ask` on Ryzome's side. The bot makes a conversation, adds the question
 * with the story's bundle attached, starts a run of Ryzome's AI in Chat mode,
 * waits for it, reads the answer and deletes the conversation again.
 *
 * The bundle is attached as context. That does not hold the run to it: a run
 * acts with every permission of the sign-in.
 *
 * A run cannot be cancelled from here: one the bot stops waiting for goes on
 * at Ryzome. So the conversation is deleted only when no run can be going in
 * it: none was started, or the bot saw it end. In every other case the
 * conversation stays, because it is where the account's holder can see what
 * the run does.
 *
 * No call is retried, apart from the looks at a run. The bot makes the
 * conversation's ID itself, so it can delete the conversation also when the
 * answer to the create call was lost.
 */
export function createAskLibrary(
	ryzome: AskGateway,
	settings: AskSettings,
): AskLibrary {
	const sleep = settings.sleep ?? sleepFor;
	const now = settings.now ?? Date.now;
	const { stopped } = settings;

	const stopping = new Promise<void>((resolve) => {
		if (stopped.aborted) resolve();

		stopped.addEventListener("abort", () => resolve(), { once: true });
	});

	const waitForRun = async (
		started: RunView,
	): Promise<RunView | "gave-up" | "stopping"> => {
		const deadline = now() + RUN_WAIT_LIMIT_MS;
		let run = started;

		while (run.status === "running") {
			if (stopped.aborted) return "stopping";

			if (now() >= deadline) return "gave-up";

			await Promise.race([sleep(RUN_POLL_INTERVAL_MS), stopping]);

			if (stopped.aborted) return "stopping";

			try {
				run = await withinLimit(ryzome.getRun(run.id));
			} catch (cause) {
				// One failed look says nothing about the run. The next one, or the
				// end of the wait, settles it.
				if (!mayPass(cause)) throw cause;
			}
		}

		return run;
	};

	/** Waits for a started run and reads its answer. */
	const followRun = async (
		conversationId: string,
		started: RunView,
	): Promise<Asked> => {
		let ended: RunView | "gave-up" | "stopping";

		// A run is going from here on, until the bot sees it end.
		try {
			ended = await waitForRun(started);
		} catch (cause) {
			return { result: { outcome: "error", cause }, runMayBeGoing: true };
		}

		if (ended === "gave-up" || ended === "stopping") {
			return {
				result: { outcome: "failed", failure: ended },
				runMayBeGoing: true,
			};
		}

		if (ended.status === "cancelled") {
			return {
				result: { outcome: "failed", failure: "run-cancelled" },
				runMayBeGoing: false,
			};
		}

		if (ended.status === "failed") {
			return {
				result: { outcome: "failed", failure: failureOf(ended.failureKind) },
				runMayBeGoing: false,
			};
		}

		try {
			const answer = answerText(
				await withinLimit(ryzome.listConversationMessages(conversationId)),
				ended.resultMessageId,
			);

			return {
				result: answer
					? { outcome: "answered", answer }
					: { outcome: "failed", failure: "no-answer" },
				runMayBeGoing: false,
			};
		} catch (cause) {
			return { result: { outcome: "error", cause }, runMayBeGoing: false };
		}
	};

	const askIn = async (
		conversationId: string,
		request: AskRequest,
	): Promise<Asked> => {
		let messageId: string;

		// Until the run is started, nothing here can leave one going.
		try {
			const asked = await withinLimit(
				ryzome.addConversationMessage(conversationId, {
					content: {
						_type: "user",
						content: [{ _type: "text", text: request.question }],
					},
					context: [request.bundleId],
				}),
			);

			// Ryzome leaves out an attachment the account cannot read, and says
			// nothing. Only its own answer shows whether the bundle is attached.
			const attached = asked.richContext.some(
				(item) => item._type === "document" && item.id === request.bundleId,
			);

			if (!attached) {
				return {
					result: { outcome: "failed", failure: "bundle-not-attached" },
					runMayBeGoing: false,
				};
			}

			messageId = asked._id.$oid;
		} catch (cause) {
			return { result: { outcome: "error", cause }, runMayBeGoing: false };
		}

		// Told to stop while the question was being added: nobody would wait
		// for a run started now, and it would spend credits all the same.
		if (stopped.aborted) {
			return {
				result: { outcome: "failed", failure: "not-started" },
				runMayBeGoing: false,
			};
		}

		let started: RunView;

		try {
			started = await withinLimit(ryzome.startRun(conversationId, messageId));
		} catch (cause) {
			if (
				cause instanceof RyzomeRunError &&
				cause.refusal === "credits_exhausted"
			) {
				return {
					result: { outcome: "failed", failure: "credits" },
					runMayBeGoing: false,
				};
			}

			return {
				result: { outcome: "error", cause },
				runMayBeGoing: !startedNoRun(cause),
			};
		}

		return { ...(await followRun(conversationId, started)), runId: started.id };
	};

	const remove = async (conversationId: string): Promise<ConversationFate> => {
		try {
			const removed = await withinLimit(
				ryzome.deleteConversations([conversationId]),
			);

			return removed
				? { state: "removed" }
				: { state: "not-removed", cause: undefined };
		} catch (cause) {
			return { state: "not-removed", cause };
		}
	};

	return {
		async ask(request) {
			// Twelve random bytes in hex, the form of Ryzome's own IDs.
			const conversationId = randomBytes(12).toString("hex");

			try {
				await withinLimit(
					ryzome.createConversation({
						id: conversationId,
						title: CONVERSATION_TITLE,
					}),
				);
			} catch (cause) {
				// The sign-in gave no access token, so nothing was sent.
				if (
					cause instanceof NotConnectedError ||
					cause instanceof RyzomeUnreachableError
				) {
					return {
						result: { outcome: "error", cause },
						conversation: { state: "removed" },
					};
				}

				return {
					result: { outcome: "error", cause },
					conversation: await remove(conversationId),
				};
			}

			const { runMayBeGoing, ...asked } = await askIn(conversationId, request);

			return {
				...asked,
				conversation: runMayBeGoing
					? { state: "kept" }
					: await remove(conversationId),
			};
		},
	};
}
