import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AskGateway,
	type AskSettings,
	CONVERSATION_TITLE,
	createAskLibrary,
	RyzomeSlowError,
} from "../ask-library.js";
import { NotConnectedError, RyzomeUnreachableError } from "../connection.js";
import { RyzomeRunError } from "../ryzome-runs.js";
import {
	ACCESS_TOKEN,
	askGateway,
	type FakeRyzome,
	fakeRyzome,
} from "./fake-ryzome.js";
import { BUNDLE_ID } from "./support.js";

const QUESTION = "What does the made-up report say about the budget?";

const OTHER_BUNDLE_ID = "b".repeat(24);

let ryzome: FakeRyzome;

/** A clock that only the bot's own waits move. */
function steppedClock() {
	const clock = { now: 0, waits: 0 };

	const sleep = async (milliseconds: number) => {
		clock.now += milliseconds;
		clock.waits += 1;
	};

	return { clock, sleep, now: () => clock.now };
}

function library(settings: Partial<AskSettings> = {}) {
	const { sleep, now } = steppedClock();

	return createAskLibrary(askGateway(), {
		stopped: new AbortController().signal,
		sleep,
		now,
		...settings,
	});
}

function ask(settings: Partial<AskSettings> = {}) {
	return library(settings).ask({ bundleId: BUNDLE_ID, question: QUESTION });
}

beforeEach(() => {
	ryzome = fakeRyzome();
	vi.stubGlobal("fetch", ryzome.fetch);
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe("createAskLibrary", () => {
	it("asks the question with the bundle attached, in Chat mode, and returns the written answer with the run's ID", async () => {
		const report = await ask();

		expect(report).toEqual({
			result: { outcome: "answered", answer: "A made-up answer." },
			runId: ryzome.runIds()[0],
			conversation: { state: "removed" },
		});
		expect(report.runId).toMatch(/^[0-9a-f]{24}$/);

		const [created] = ryzome.requestsTo("createConversation");
		const [asked] = ryzome.requestsTo("addMessage");
		const [started] = ryzome.requestsTo("startRun");

		expect(created?.body).toEqual({
			id: expect.stringMatching(/^[0-9a-f]{24}$/),
			title: CONVERSATION_TITLE,
		});
		expect(asked?.body).toEqual({
			content: { _type: "user", content: [{ _type: "text", text: QUESTION }] },
			context: [{ $oid: BUNDLE_ID }],
		});
		expect(started?.body).toMatchObject({ mode: "chat" });
		expect(ryzome.requests.map((request) => request.authorization)).toEqual(
			ryzome.requests.map(() => `Bearer ${ACCESS_TOKEN}`),
		);

		// The delete names the one conversation, by the ID the bot chose.
		const [removed] = ryzome.requestsTo("deleteConversations");

		expect(ryzome.everyConversationId()).toHaveLength(1);
		expect(removed?.body).toEqual({
			conversation_ids: ryzome.everyConversationId(),
		});
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("makes a new conversation ID for every question", async () => {
		const asking = library();

		await asking.ask({ bundleId: BUNDLE_ID, question: QUESTION });
		await asking.ask({ bundleId: BUNDLE_ID, question: QUESTION });

		expect(new Set(ryzome.everyConversationId()).size).toBe(2);
	});

	it("starts no run when Ryzome did not attach the bundle, and deletes the conversation", async () => {
		const report = await library().ask({
			bundleId: OTHER_BUNDLE_ID,
			question: QUESTION,
		});

		expect(report.result).toEqual({
			outcome: "failed",
			failure: "bundle-not-attached",
		});
		expect(ryzome.requestsTo("startRun")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("leaves the reasoning out of the answer and joins its written parts", async () => {
		ryzome.behaviour.answerParts = [
			{ _type: "reasoning", text: "made-up reasoning" },
			{ _type: "text", text: "First part." },
			{ _type: "cortexEvent", event: "made-up tool step" },
			{ _type: "text", text: "Second part." },
		];

		const { result } = await ask();

		expect(result).toEqual({
			outcome: "answered",
			answer: "First part.\n\nSecond part.",
		});
	});

	it("reports a run that wrote nothing as no answer", async () => {
		ryzome.behaviour.answerParts = [{ _type: "reasoning", text: "thinking" }];

		expect((await ask()).result).toEqual({
			outcome: "failed",
			failure: "no-answer",
		});
	});

	it("looks every two seconds, stops waiting after ten minutes, cancels nothing and keeps the conversation of the run that goes on", async () => {
		const { clock, sleep, now } = steppedClock();

		ryzome.behaviour.looksUntilEnd = Number.POSITIVE_INFINITY;

		const report = await ask({ sleep, now });

		expect(report).toEqual({
			result: { outcome: "failed", failure: "gave-up" },
			runId: ryzome.runIds()[0],
			conversation: { state: "kept" },
		});
		expect(clock.now).toBe(10 * 60_000);
		expect(ryzome.requestsTo("getRun")).toHaveLength(300);
		expect(ryzome.requestsTo("deleteConversations")).toEqual([]);
		expect(ryzome.liveConversations()).toHaveLength(1);
		// The run is left alone: nothing was sent to a route the fake does not
		// have, such as the one that cancels a run.
		expect(ryzome.strays).toEqual([]);
	});

	it.each([
		["credits_exhausted", "credits"],
		["context_too_large", "bundle-too-large"],
		["unsupported_file", "unreadable-file"],
		["unreadable_file", "unreadable-file"],
		["safety_blocked", "declined"],
		["rate_limited", "busy"],
		["provider_unavailable", "busy"],
		["timeout", "run-timeout"],
		["internal", "run-failed"],
		["a-word-the-bot-does-not-know", "run-failed"],
		[undefined, "run-failed"],
	])("turns a run that failed with %s into %s", async (errorKind, failure) => {
		ryzome.behaviour.ending = { status: "Error", errorKind };

		const report = await ask();

		expect(report.result).toEqual({ outcome: "failed", failure });
		expect(ryzome.requestsTo("listMessages")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("reports a run that was cancelled in Ryzome, and deletes its conversation", async () => {
		ryzome.behaviour.ending = { status: "Cancelled" };

		expect(await ask()).toMatchObject({
			result: { outcome: "failed", failure: "run-cancelled" },
			conversation: { state: "removed" },
		});
	});

	it("reports an account without credits when Ryzome refuses to start the run", async () => {
		ryzome.refuseNext("startRun", 403, "credits_exhausted");

		const report = await ask();

		expect(report.result).toEqual({ outcome: "failed", failure: "credits" });
		expect(ryzome.requestsTo("getRun")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("reports any other refusal to start the run as an error, with its status", async () => {
		ryzome.refuseNext("startRun", 403, "permission_required");

		const { result } = await ask();

		expect(result).toMatchObject({ outcome: "error" });
		expect(result.outcome === "error" && result.cause).toMatchObject({
			operation: "startRun",
			status: 403,
			refusal: "permission_required",
		});
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it.each([502, 429, 408, "lost"] as const)(
		"keeps waiting when one look at the run fails (%s)",
		async (failure) => {
			ryzome.behaviour.looksUntilEnd = 1;
			ryzome.failNext("getRun", failure);

			const report = await ask();

			expect(report.result).toMatchObject({ outcome: "answered" });
			expect(ryzome.requestsTo("getRun")).toHaveLength(2);
		},
	);

	it("keeps waiting when a look finds Ryzome's sign-in service unreachable", async () => {
		ryzome.behaviour.looksUntilEnd = 1;

		const real = askGateway();

		const getRun = vi
			.fn<AskGateway["getRun"]>()
			.mockRejectedValueOnce(new RyzomeUnreachableError())
			.mockImplementation((...input) => real.getRun(...input));

		const { sleep, now } = steppedClock();

		const report = await createAskLibrary(
			{ ...real, getRun },
			{ stopped: new AbortController().signal, sleep, now },
		).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		expect(report).toMatchObject({
			result: { outcome: "answered", answer: "A made-up answer." },
			conversation: { state: "removed" },
		});
		expect(getRun).toHaveBeenCalledTimes(2);
	});

	it("keeps waiting when a look at the run gets no answer in 15 seconds", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		ryzome.behaviour.looksUntilEnd = 1;

		const real = askGateway();

		const getRun = vi
			.fn<AskGateway["getRun"]>()
			.mockReturnValueOnce(new Promise(() => {}))
			.mockImplementation((...input) => real.getRun(...input));

		const { sleep, now } = steppedClock();

		const report = createAskLibrary(
			{ ...real, getRun },
			{ stopped: new AbortController().signal, sleep, now },
		).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		await vi.waitFor(() => expect(getRun).toHaveBeenCalledTimes(1));
		await vi.advanceTimersByTimeAsync(15_000);

		expect((await report).result).toMatchObject({ outcome: "answered" });
		expect(getRun).toHaveBeenCalledTimes(2);
	});

	it("ends the wait when Ryzome refuses a look at the run, and keeps the conversation", async () => {
		ryzome.failNext("getRun", 403);

		const { result, conversation } = await ask();

		expect(result.outcome === "error" && result.cause).toBeInstanceOf(
			RyzomeRunError,
		);
		expect(conversation).toEqual({ state: "kept" });
		expect(ryzome.requestsTo("getRun")).toHaveLength(1);
		expect(ryzome.requestsTo("deleteConversations")).toEqual([]);
		expect(ryzome.liveConversations()).toHaveLength(1);
	});

	it.each(["lost", 500, 408] as const)(
		"keeps the conversation when it cannot tell whether the run was started (%s)",
		async (failure) => {
			ryzome.failNext("startRun", failure);

			const { result, conversation } = await ask();

			expect(result.outcome === "error" && result.cause).toBeInstanceOf(
				RyzomeRunError,
			);
			expect(conversation).toEqual({ state: "kept" });
			expect(ryzome.requestsTo("getRun")).toEqual([]);
			expect(ryzome.requestsTo("deleteConversations")).toEqual([]);
		},
	);

	it("starts no run when it is told to stop while the question is being added, and deletes the conversation", async () => {
		const stopping = new AbortController();

		// The stop arrives while Ryzome answers the question's own call.
		vi.stubGlobal("fetch", (async (input, init) => {
			const response = await ryzome.fetch(input, init);

			if (ryzome.requestsTo("addMessage").length === 1) stopping.abort();

			return response;
		}) satisfies typeof fetch);

		const report = await ask({ stopped: stopping.signal });

		expect(report).toEqual({
			result: { outcome: "failed", failure: "not-started" },
			conversation: { state: "removed" },
		});
		expect(ryzome.requestsTo("startRun")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("stops waiting at once when the bot shuts down, and keeps the conversation of the run that goes on", async () => {
		const stopping = new AbortController();
		const { now } = steppedClock();

		ryzome.behaviour.looksUntilEnd = Number.POSITIVE_INFINITY;

		// The wait between two looks never ends by itself.
		const report = ask({
			stopped: stopping.signal,
			now,
			sleep: () => new Promise(() => {}),
		});

		await vi.waitFor(() =>
			expect(ryzome.requestsTo("startRun")).toHaveLength(1),
		);
		stopping.abort();

		expect(await report).toMatchObject({
			result: { outcome: "failed", failure: "stopping" },
			conversation: { state: "kept" },
		});
		expect(ryzome.requestsTo("getRun")).toEqual([]);
		expect(ryzome.requestsTo("deleteConversations")).toEqual([]);
		expect(ryzome.liveConversations()).toHaveLength(1);
	});

	it("deletes the conversation when the answer to its creation was lost", async () => {
		ryzome.failNext("createConversation", "lost");

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "error" });
		expect(
			report.result.outcome === "error" && report.result.cause,
		).toBeInstanceOf(RyzomeApiError);
		expect(ryzome.requestsTo("addMessage")).toEqual([]);
		expect(ryzome.everyConversationId()).toHaveLength(1);
		expect(ryzome.liveConversations()).toEqual([]);
		expect(report.conversation).toEqual({ state: "removed" });
	});

	it("deletes the conversation when the question could not be added", async () => {
		ryzome.failNext("addMessage", 500);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "error" });
		expect(report.conversation).toEqual({ state: "removed" });
		expect(ryzome.requestsTo("startRun")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("deletes the conversation when the run has ended and the answer cannot be read", async () => {
		ryzome.failNext("listMessages", 500);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "error" });
		expect(report.conversation).toEqual({ state: "removed" });
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("says so when the conversation could not be deleted", async () => {
		ryzome.failNext("deleteConversations", 500);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "answered" });
		expect(report.conversation).toEqual({
			state: "not-removed",
			cause: expect.any(RyzomeApiError),
		});
		expect(ryzome.liveConversations()).toEqual([
			{ id: ryzome.everyConversationId()[0], title: CONVERSATION_TITLE },
		]);
	});

	it("says so when Ryzome answers that it deleted nothing", async () => {
		const { sleep, now } = steppedClock();

		const report = await createAskLibrary(
			{ ...askGateway(), deleteConversations: async () => false },
			{ stopped: new AbortController().signal, sleep, now },
		).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		expect(report).toMatchObject({
			result: { outcome: "answered", answer: "A made-up answer." },
			conversation: { state: "not-removed", cause: undefined },
		});
	});
});

/** A Ryzome that the test answers for by hand, one call at a time. */
function handGateway() {
	return {
		createConversation: vi.fn<AskGateway["createConversation"]>(),
		addConversationMessage: vi.fn<AskGateway["addConversationMessage"]>(),
		listConversationMessages: vi.fn<AskGateway["listConversationMessages"]>(),
		deleteConversations: vi
			.fn<AskGateway["deleteConversations"]>()
			.mockResolvedValue(true),
		startRun: vi.fn<AskGateway["startRun"]>(),
		getRun: vi.fn<AskGateway["getRun"]>(),
	};
}

describe("createAskLibrary, when Ryzome cannot be asked", () => {
	it("sends nothing more and deletes nothing when the sign-in gave no access token", async () => {
		const gateway = handGateway();

		gateway.createConversation.mockRejectedValue(new NotConnectedError());

		const report = await createAskLibrary(gateway, {
			stopped: new AbortController().signal,
		}).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		expect(
			report.result.outcome === "error" && report.result.cause,
		).toBeInstanceOf(NotConnectedError);
		expect(report.conversation).toEqual({ state: "removed" });
		expect(gateway.deleteConversations).not.toHaveBeenCalled();
		expect(gateway.addConversationMessage).not.toHaveBeenCalled();
	});

	it("deletes the conversation when the sign-in ended before the run could be started", async () => {
		const real = askGateway();

		const report = await createAskLibrary(
			{
				...real,
				startRun: vi
					.fn<AskGateway["startRun"]>()
					.mockRejectedValue(new NotConnectedError()),
			},
			{ stopped: new AbortController().signal },
		).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		// Nothing was sent to start a run, so none can be going.
		expect(
			report.result.outcome === "error" && report.result.cause,
		).toBeInstanceOf(NotConnectedError);
		expect(report.conversation).toEqual({ state: "removed" });
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it.each([
		{ call: "createConversation", conversation: "removed" },
		{ call: "addConversationMessage", conversation: "removed" },
		// A run may have been started, so its conversation is not deleted.
		{ call: "startRun", conversation: "kept" },
		{ call: "listConversationMessages", conversation: "removed" },
		{ call: "deleteConversations", conversation: "not-removed" },
	] as const)(
		"gives up on $call when Ryzome does not answer it in 15 seconds (conversation $conversation)",
		async ({ call, conversation: fate }) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

			let reached = () => {};

			const called = new Promise<void>((resolve) => {
				reached = resolve;
			});

			const unanswered = () => {
				reached();

				return new Promise<never>(() => {});
			};

			const { sleep, now } = steppedClock();

			const report = createAskLibrary(
				{ ...askGateway(), [call]: unanswered },
				{ stopped: new AbortController().signal, sleep, now },
			).ask({ bundleId: BUNDLE_ID, question: QUESTION });

			await called;
			await vi.advanceTimersByTimeAsync(15_000 - 1);
			await expect(Promise.race([report, "waiting"])).resolves.toBe("waiting");

			await vi.advanceTimersByTimeAsync(1);

			const { result, conversation } = await report;

			// The failure is the question's, or the delete's when the delete was slow.
			const failure =
				conversation.state === "not-removed"
					? conversation.cause
					: result.outcome === "error" && result.cause;

			expect(failure).toBeInstanceOf(RyzomeSlowError);
			expect(conversation.state).toBe(fate);
		},
	);
});
