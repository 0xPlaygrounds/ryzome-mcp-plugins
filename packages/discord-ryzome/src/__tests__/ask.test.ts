import { describe, expect, it, vi } from "vitest";
import { handleAsk } from "../ask.js";
import type { AskLibrary, AskReport } from "../ask-library.js";
import { NotConnectedError, RyzomeUnreachableError } from "../connection.js";
import { DiscordApiError } from "../discord-api.js";
import { DISCONNECTED_MESSAGE } from "../ryzome-command.js";
import { RyzomeRunError } from "../ryzome-runs.js";
import {
	BUNDLE_ID,
	type CommandPayload,
	commandInteraction,
	GUILD_ID,
	INTERACTION_TOKEN,
	MEMBER_ID,
	OTHER_GUILD_ID,
	OTHER_THREAD_ID,
	type PayloadOverrides,
	STORY_THREAD_ID,
	testServices,
} from "./support.js";

const QUESTION = "What does the made-up report say about the budget?";

/** Discord's own limit for one message. */
const MESSAGE_MAX_LENGTH = 2000;

const NOT_REMOVED =
	"I couldn't delete the conversation this question left in Ryzome. It is in the account's conversations as \"Asked from Discord\".";

const KEPT =
	"I left this question's conversation in Ryzome, because its run may still be going there. It is in the account's conversations as \"Asked from Discord\".";

const REMOVED = { state: "removed" } as const;

function askCommand(question: string): CommandPayload {
	return {
		name: "ask",
		options: [{ type: 3, name: "question", value: question }],
	};
}

function answered(answer: string): AskReport {
	return { result: { outcome: "answered", answer }, conversation: REMOVED };
}

/** The bot's services with one story post on record, and a Ryzome side the test answers for. */
function askServices(report: AskReport = answered("A made-up answer.")) {
	const context = testServices();

	context.store.link({
		guildId: GUILD_ID,
		threadId: STORY_THREAD_ID,
		bundleId: BUNDLE_ID,
	});

	const asking = { ask: vi.fn<AskLibrary["ask"]>().mockResolvedValue(report) };

	const run = (question = QUESTION, overrides: PayloadOverrides = {}) =>
		handleAsk(
			commandInteraction(askCommand(question), overrides),
			{
				guildId: overrides.guildId ?? GUILD_ID,
				memberId: overrides.memberId ?? MEMBER_ID,
			},
			asking,
			context.services,
		);

	return { ...context, asking, run };
}

/** A question whose answer the test holds back until it lets it go. */
function heldAnswer() {
	let release = () => {};

	const report = new Promise<AskReport>((resolve) => {
		release = () => resolve(answered("A made-up answer."));
	});

	return { report, release: () => release() };
}

function contentOf(outcome: ReturnType<typeof handleAsk>) {
	return outcome.reply.type === 4 ? outcome.reply.data.content : "";
}

/** A made-up member for every index. */
function memberNumber(index: number): string {
	return String(500_000_000_000_000_000n + BigInt(index));
}

describe("/ask", () => {
	it("is refused outside a story post, and asks nothing", () => {
		const { run, asking } = askServices();
		const outcome = run(QUESTION, { channelId: OTHER_THREAD_ID });

		expect(contentOf(outcome)).toBe(
			"Use /ask inside a story post that was opened with /story new.",
		);
		expect(outcome.reply).toMatchObject({ type: 4, data: { flags: 64 } });
		expect(outcome.followUp).toBeUndefined();
		expect(asking.ask).not.toHaveBeenCalled();
	});

	it("does not find a story post under another server's ID", () => {
		const { run, asking } = askServices();
		const outcome = run(QUESTION, { guildId: OTHER_GUILD_ID });

		expect(outcome.followUp).toBeUndefined();
		expect(asking.ask).not.toHaveBeenCalled();
	});

	it("is refused without a question, and with one over 1,000 characters", () => {
		const { run, asking } = askServices();

		const empty = run("   ");
		const long = run("a".repeat(1001));

		expect(contentOf(empty)).toBe("Add a question to ask.");
		expect(contentOf(long)).toBe(
			"That question is over 1000 characters. Shorten it and ask again.",
		);
		expect(empty.followUp).toBeUndefined();
		expect(long.followUp).toBeUndefined();
		expect(run("a".repeat(1000)).followUp).toBeDefined();
		expect(asking.ask).not.toHaveBeenCalled();
	});

	it("asks with the bundle recorded for the post, and posts the answer privately without previews", async () => {
		const { run, asking, discord } = askServices();
		const outcome = run(`  ${QUESTION}\n`);

		expect(outcome.reply).toEqual({ type: 5, data: { flags: 64 } });

		await outcome.followUp?.();

		expect(asking.ask).toHaveBeenCalledExactlyOnceWith({
			bundleId: BUNDLE_ID,
			question: QUESTION,
		});
		expect(discord.replyWithoutPreviews).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			"A made-up answer.",
		);
		expect(discord.followUpPrivately).not.toHaveBeenCalled();
		expect(discord.editReply).not.toHaveBeenCalled();
	});

	it("posts a long answer over several private messages, in order, each inside Discord's limit", async () => {
		const answer = ["one", "two", "three"]
			.map((name) => `Part ${name}. ${"made-up words ".repeat(120)}`.trimEnd())
			.join("\n\n");

		const { run, discord } = askServices(answered(answer));

		await run().followUp?.();

		const first = discord.replyWithoutPreviews.mock.calls.map(
			([, content]) => content,
		);

		const later = discord.followUpPrivately.mock.calls.map(
			([, content]) => content,
		);

		expect(first).toHaveLength(1);
		expect(later).toHaveLength(2);
		expect([...first, ...later].join("\n\n")).toBe(answer);

		for (const message of [...first, ...later]) {
			expect(message.length).toBeLessThanOrEqual(MESSAGE_MAX_LENGTH);
		}

		expect(
			discord.replyWithoutPreviews.mock.invocationCallOrder[0],
		).toBeLessThan(discord.followUpPrivately.mock.invocationCallOrder[0] ?? 0);
	});

	it("does not let the answer hide where a link leads", async () => {
		const { run, discord } = askServices(
			answered("Read [the report](https://elsewhere.example/page)."),
		);

		await run().followUp?.();

		expect(discord.replyWithoutPreviews).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			"Read [the report] (https://elsewhere.example/page).",
		);
	});

	it("stops posting when Discord refuses a part, and logs that", async () => {
		const { run, discord, logLines } = askServices(
			answered("made-up words ".repeat(400)),
		);

		discord.followUpPrivately.mockRejectedValue(
			new DiscordApiError("followUp", 500),
		);

		await run().followUp?.();

		expect(discord.followUpPrivately).toHaveBeenCalledOnce();
		expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({
				event: "reply_failed",
				stage: "discord:followUp",
				status: 500,
			}),
		);
	});

	it.each([
		{
			failure: "bundle-not-attached",
			message:
				"Ryzome didn't attach this story's bundle to the question, so I didn't ask it.",
		},
		{
			failure: "credits",
			message:
				"The Ryzome account has no AI credits left, so the question wasn't answered.",
		},
		{
			failure: "not-started",
			message:
				"The bot is restarting, so I didn't put the question to Ryzome's AI. Ask again in a minute.",
		},
	] as const)(
		"says why there is no answer ($failure)",
		async ({ failure, message }) => {
			const { run, discord } = askServices({
				result: { outcome: "failed", failure },
				conversation: REMOVED,
			});

			await run().followUp?.();

			expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
				INTERACTION_TOKEN,
				message,
			);
			expect(discord.replyWithoutPreviews).not.toHaveBeenCalled();
		},
	);

	it.each([
		{
			cause: new RyzomeRunError("startRun", 403, "permission_required"),
			message: "Ryzome didn't answer the question (error 403). Try again.",
		},
		{ cause: new NotConnectedError(), message: DISCONNECTED_MESSAGE },
		{
			cause: new RyzomeUnreachableError(),
			message:
				"I couldn't reach Ryzome's sign-in service, so the question wasn't answered. Try again in a minute.",
		},
		{
			cause: new Error("made-up words that must not be shown"),
			message: "Ryzome didn't answer the question. Try again.",
		},
	])("reports a call that failed ($cause.name)", async ({ cause, message }) => {
		const { run, discord, logLines } = askServices({
			result: { outcome: "error", cause },
			conversation: REMOVED,
		});

		await run().followUp?.();

		expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			message,
		);
		expect(logLines.join("\n")).not.toContain("made-up words");
	});

	it.each([
		{
			result: { outcome: "failed", failure: "gave-up" },
			message:
				"Ryzome's AI hadn't finished after 10 minutes, so I stopped waiting. I can't cancel its run from here. It may still finish in Ryzome and use credits.",
		},
		{
			result: { outcome: "failed", failure: "stopping" },
			message:
				"The bot is restarting, so I stopped waiting for the answer. I can't cancel the run from here. It may still finish in Ryzome and use credits. Ask again in a minute.",
		},
		{
			result: { outcome: "error", cause: new RyzomeRunError("getRun", 403) },
			message: "Ryzome didn't answer the question (error 403). Try again.",
		},
	] as const)(
		"says where the conversation is when a run may still be going ($result.outcome)",
		async ({ result, message }) => {
			const { run, discord, logLines } = askServices({
				result,
				conversation: { state: "kept" },
			});

			await run().followUp?.();

			expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
				INTERACTION_TOKEN,
				`${message}\n${KEPT}`,
			);
			expect(logLines.map((line) => JSON.parse(line))).toContainEqual(
				expect.objectContaining({
					event: "ask",
					level: "info",
					outcome: "conversation-kept",
					guildId: GUILD_ID,
					threadId: STORY_THREAD_ID,
				}),
			);
		},
	);

	it("says nothing about the conversation when it was deleted", async () => {
		const { run, discord, logLines } = askServices({
			result: { outcome: "failed", failure: "run-failed" },
			conversation: REMOVED,
		});

		await run().followUp?.();

		expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			"Ryzome's AI failed on that question. Try again.",
		);
		expect(logLines.join("\n")).not.toContain("conversation-");
	});

	it("tells the person when the conversation could not be deleted, after an answer and after a failure", async () => {
		const conversation = {
			state: "not-removed",
			cause: new RyzomeRunError("getRun", 500),
		} as const;

		const withAnswer = askServices({
			...answered("A made-up answer."),
			conversation,
		});

		const withFailure = askServices({
			result: { outcome: "failed", failure: "run-failed" },
			conversation,
		});

		await withAnswer.run().followUp?.();
		await withFailure.run().followUp?.();

		expect(
			withAnswer.discord.replyWithoutPreviews,
		).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			`A made-up answer.\n\n${NOT_REMOVED}`,
		);
		expect(withFailure.discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			`Ryzome's AI failed on that question. Try again.\n${NOT_REMOVED}`,
		);
		expect(withAnswer.logLines.map((line) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({
				event: "ask",
				level: "error",
				outcome: "conversation-not-removed",
			}),
		);
	});

	it("logs the outcome with the run's ID, and neither the question, the answer nor the member", async () => {
		const runId = "c".repeat(24);

		const { run, logLines } = askServices({
			...answered("A made-up answer."),
			runId,
		});

		await run().followUp?.();

		const [line] = logLines.map((entry) => JSON.parse(entry));

		expect(line).toMatchObject({
			event: "ask",
			command: "ask",
			outcome: "answered",
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			runId,
		});

		const logged = logLines.join("\n");

		expect(logged).not.toContain("budget");
		expect(logged).not.toContain("A made-up answer");
		expect(logged).not.toContain(MEMBER_ID);
		expect(logged).not.toContain(BUNDLE_ID);
	});
});

describe("/ask, one question at a time", () => {
	it("turns a member away while their earlier question waits, and lets them ask again after it", async () => {
		const { run, asking, discord } = askServices();
		const held = heldAnswer();

		asking.ask.mockReturnValueOnce(held.report);

		const first = run().followUp?.();

		await run().followUp?.();

		expect(asking.ask).toHaveBeenCalledOnce();
		expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			"Your earlier question is still waiting for its answer. Ask again once it has arrived.",
		);

		held.release();
		await first;
		await run().followUp?.();

		expect(asking.ask).toHaveBeenCalledTimes(2);
	});

	it("lets three members of a server wait at once, and turns a fourth away", async () => {
		const { run, asking, discord } = askServices();
		const held = heldAnswer();

		asking.ask.mockReturnValue(held.report);

		const waiting = [1, 2, 3].map((index) =>
			run(QUESTION, { memberId: memberNumber(index) }).followUp?.(),
		);

		await run(QUESTION, { memberId: memberNumber(4) }).followUp?.();

		expect(asking.ask).toHaveBeenCalledTimes(3);
		expect(discord.editReply).toHaveBeenCalledExactlyOnceWith(
			INTERACTION_TOKEN,
			"3 questions from this server are already waiting for their answers. Try again in a minute.",
		);

		held.release();
		await Promise.all(waiting);
		await run(QUESTION, { memberId: memberNumber(4) }).followUp?.();

		expect(asking.ask).toHaveBeenCalledTimes(4);
	});

	it("gives the place back when the work fails", async () => {
		const { run, asking } = askServices();

		asking.ask.mockRejectedValueOnce(new Error("made-up failure"));

		await expect(run().followUp?.()).rejects.toThrow("made-up failure");
		await run().followUp?.();

		expect(asking.ask).toHaveBeenCalledTimes(2);
	});
});
