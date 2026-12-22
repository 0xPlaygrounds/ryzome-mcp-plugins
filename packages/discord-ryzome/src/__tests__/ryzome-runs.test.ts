import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunCalls, RyzomeRunError } from "../ryzome-runs.js";

// Every address, ID and token in this file is made up for the tests.
const RUN_ID = "c".repeat(24);

const CONVERSATION_ID = "d".repeat(24);

const MESSAGE_ID = "e".repeat(24);

function runsWith(...responses: (Response | Error)[]) {
	const send = vi.fn<typeof fetch>();

	for (const response of responses) {
		if (response instanceof Error) send.mockRejectedValueOnce(response);
		else send.mockResolvedValueOnce(response);
	}

	vi.stubGlobal("fetch", send);

	const runs = createRunCalls({
		accessToken: "made-up-access-token",
		authMode: "bearer",
		apiUrl: "https://api.ryzome.example/",
		appUrl: "https://ryzome.example",
	});

	const sent = async (index: number) => {
		const [input, init] = send.mock.calls[index] ?? [];
		const request = new Request(input ?? "https://nothing.example", init);

		return {
			method: request.method,
			url: request.url,
			authorization: request.headers.get("authorization"),
			body: request.method === "GET" ? undefined : await request.json(),
		};
	};

	return { runs, send, sent };
}

/** The parts of a run that the tests vary, as Ryzome sends them. */
interface RunFields {
	status: string;
	errorKind?: string | null;
	resultMessageId?: { $oid: string };
}

function run(fields: RunFields) {
	return Response.json({ _id: { $oid: RUN_ID }, ...fields });
}

async function failureOf(call: Promise<unknown>): Promise<RyzomeRunError> {
	try {
		await call;
	} catch (cause) {
		if (cause instanceof RyzomeRunError) return cause;
	}

	throw new Error("Expected a RyzomeRunError");
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("createRunCalls", () => {
	it("starts a run in Chat mode on one message, with the access token", async () => {
		const { runs, sent } = runsWith(run({ status: "Scheduled" }));

		const started = await runs.startRun(CONVERSATION_ID, MESSAGE_ID);

		expect(started).toEqual({
			id: RUN_ID,
			status: "running",
			failureKind: undefined,
			resultMessageId: undefined,
		});
		expect(await sent(0)).toEqual({
			method: "POST",
			url: "https://api.ryzome.example/v1/generations",
			authorization: "Bearer made-up-access-token",
			body: {
				conversation_id: CONVERSATION_ID,
				message_id: MESSAGE_ID,
				mode: "chat",
			},
		});
	});

	it("reads a run by its ID", async () => {
		const { runs, sent } = runsWith(
			run({ status: "Completed", resultMessageId: { $oid: MESSAGE_ID } }),
		);

		expect(await runs.getRun(RUN_ID)).toEqual({
			id: RUN_ID,
			status: "completed",
			failureKind: undefined,
			resultMessageId: MESSAGE_ID,
		});
		expect(await sent(0)).toMatchObject({
			method: "GET",
			url: `https://api.ryzome.example/v1/generations/${RUN_ID}`,
			authorization: "Bearer made-up-access-token",
		});
	});

	it.each([
		["Scheduled", "running"],
		["InProgress", "running"],
		["Completed", "completed"],
		["Error", "failed"],
		["Cancelled", "cancelled"],
		["AStateTheBotDoesNotKnow", "running"],
	])("reads Ryzome's %s as %s", async (theirs, ours) => {
		const { runs } = runsWith(run({ status: theirs }));

		expect((await runs.getRun(RUN_ID)).status).toBe(ours);
	});

	it("keeps Ryzome's reason for a failed run only when it is one it knows", async () => {
		const { runs } = runsWith(
			run({ status: "Error", errorKind: "context_too_large" }),
			run({ status: "Error", errorKind: "made-up words of Ryzome's" }),
			run({ status: "Error", errorKind: null }),
		);

		expect((await runs.getRun(RUN_ID)).failureKind).toBe("context_too_large");
		expect((await runs.getRun(RUN_ID)).failureKind).toBeUndefined();
		expect((await runs.getRun(RUN_ID)).failureKind).toBeUndefined();
	});

	it("keeps the status and Ryzome's word for a refusal, and none of its text", async () => {
		const { runs } = runsWith(
			Response.json(
				{ kind: "credits_exhausted", message: "made-up words of Ryzome's" },
				{ status: 403 },
			),
		);

		const failure = await failureOf(runs.startRun(CONVERSATION_ID, MESSAGE_ID));

		expect(failure).toMatchObject({
			operation: "startRun",
			status: 403,
			refusal: "credits_exhausted",
		});
		expect(failure.message).not.toContain("made-up words");
	});

	it("keeps no word for a refusal it does not know, or one that is plain text", async () => {
		const { runs } = runsWith(
			Response.json({ kind: "made-up words" }, { status: 400 }),
			new Response("made-up words", { status: 500 }),
		);

		const unknown = await failureOf(runs.getRun(RUN_ID));
		const text = await failureOf(runs.getRun(RUN_ID));

		expect(unknown).toMatchObject({ operation: "getRun", status: 400 });
		expect(unknown.refusal).toBeUndefined();
		expect(text).toMatchObject({ status: 500 });
		expect(text.refusal).toBeUndefined();
	});

	it("reports a request that got no response with status 0", async () => {
		const { runs } = runsWith(new TypeError("fetch failed"));

		expect(await failureOf(runs.getRun(RUN_ID))).toMatchObject({
			operation: "getRun",
			status: 0,
		});
	});

	it("counts an answer it cannot read as a failed call", async () => {
		const { runs } = runsWith(Response.json({ status: "Completed" }));

		expect(await failureOf(runs.getRun(RUN_ID))).toMatchObject({
			operation: "getRun",
			status: 200,
		});
	});
});
