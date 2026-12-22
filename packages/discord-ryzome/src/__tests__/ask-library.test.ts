import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AskGateway,
	type AskSettings,
	CONVERSATION_TITLE,
	createAskLibrary,
	RUN_POLL_INTERVAL_MS,
	RUN_WAIT_LIMIT_MS,
	RYZOME_CALL_LIMIT_MS,
	RyzomeSlowError,
} from "../ask-library.js";
import { NotConnectedError } from "../connection.js";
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
	it("asks the question with the bundle attached, in Chat mode, and returns the written answer", async () => {
		const report = await ask();

		expect(report).toEqual({
			result: { outcome: "answered", answer: "A made-up answer." },
			notRemoved: undefined,
		});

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
	});

	it("deletes the conversation it made, by the ID it chose itself", async () => {
		await ask();

		const [created] = ryzome.requestsTo("createConversation");
		const [removed] = ryzome.requestsTo("deleteConversations");

		expect(removed?.body).toEqual({
			conversation_ids: ryzome.everyConversationId(),
		});
		expect(created?.body).toMatchObject({
			id: ryzome.everyConversationId()[0],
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

	it("looks at the run every two seconds until it has ended", async () => {
		const { clock, sleep, now } = steppedClock();

		ryzome.behaviour.looksUntilEnd = 5;

		await ask({ sleep, now });

		expect(ryzome.requestsTo("getRun")).toHaveLength(5);
		expect(clock.now).toBe(5 * RUN_POLL_INTERVAL_MS);
	});

	it("stops waiting after ten minutes, cancels nothing and deletes the conversation", async () => {
		const { clock, sleep, now } = steppedClock();

		ryzome.behaviour.looksUntilEnd = Number.POSITIVE_INFINITY;

		const report = await ask({ sleep, now });

		expect(report.result).toEqual({ outcome: "failed", failure: "gave-up" });
		expect(clock.now).toBe(RUN_WAIT_LIMIT_MS);
		expect(ryzome.requestsTo("getRun")).toHaveLength(
			RUN_WAIT_LIMIT_MS / RUN_POLL_INTERVAL_MS,
		);
		expect(ryzome.liveConversations()).toEqual([]);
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

	it("reports a run that was cancelled in Ryzome", async () => {
		ryzome.behaviour.ending = { status: "Cancelled" };

		expect((await ask()).result).toEqual({
			outcome: "failed",
			failure: "run-cancelled",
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

	it("keeps waiting when one look at the run fails", async () => {
		ryzome.behaviour.looksUntilEnd = 1;
		ryzome.failNext("getRun", 502);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "answered" });
		expect(ryzome.requestsTo("getRun")).toHaveLength(2);
	});

	it("ends the wait when Ryzome refuses a look at the run", async () => {
		ryzome.failNext("getRun", 403);

		const { result } = await ask();

		expect(result.outcome === "error" && result.cause).toBeInstanceOf(
			RyzomeRunError,
		);
		expect(ryzome.requestsTo("getRun")).toHaveLength(1);
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("stops waiting at once when the bot shuts down, and still deletes the conversation", async () => {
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

		expect((await report).result).toEqual({
			outcome: "failed",
			failure: "stopping",
		});
		expect(ryzome.requestsTo("getRun")).toEqual([]);
		expect(ryzome.liveConversations()).toEqual([]);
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
		expect(report.notRemoved).toBeUndefined();
	});

	it("deletes the conversation when a later call fails", async () => {
		ryzome.failNext("listMessages", 500);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "error" });
		expect(ryzome.liveConversations()).toEqual([]);
	});

	it("says so when the conversation could not be deleted", async () => {
		ryzome.failNext("deleteConversations", 500);

		const report = await ask();

		expect(report.result).toMatchObject({ outcome: "answered" });
		expect(report.notRemoved?.cause).toBeInstanceOf(RyzomeApiError);
		expect(ryzome.liveConversations()).toEqual([
			{ id: ryzome.everyConversationId()[0], title: CONVERSATION_TITLE },
		]);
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
		expect(report.notRemoved).toBeUndefined();
		expect(gateway.deleteConversations).not.toHaveBeenCalled();
		expect(gateway.addConversationMessage).not.toHaveBeenCalled();
	});

	it("gives up on a call that Ryzome does not answer in 15 seconds, and still tries to delete", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

		const gateway = handGateway();

		gateway.createConversation.mockReturnValue(new Promise(() => {}));

		const report = createAskLibrary(gateway, {
			stopped: new AbortController().signal,
		}).ask({ bundleId: BUNDLE_ID, question: QUESTION });

		await vi.advanceTimersByTimeAsync(RYZOME_CALL_LIMIT_MS - 1);
		expect(gateway.deleteConversations).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);

		const { result } = await report;

		expect(result.outcome === "error" && result.cause).toBeInstanceOf(
			RyzomeSlowError,
		);
		expect(gateway.deleteConversations).toHaveBeenCalledOnce();
		expect(gateway.addConversationMessage).not.toHaveBeenCalled();
	});
});
