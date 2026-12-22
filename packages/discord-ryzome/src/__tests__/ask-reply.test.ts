import { describe, expect, it } from "vitest";
import { answerMessages, failureMessage } from "../ask-reply.js";

/** Discord's own limit for one message. */
const MESSAGE_MAX_LENGTH = 2000;

/** Made-up paragraphs of about 390 characters each, numbered so their order shows. */
function paragraphs(count: number): string[] {
	return Array.from({ length: count }, (_, index) =>
		`Paragraph ${index + 1}. ${"made-up words ".repeat(27)}`.trimEnd(),
	);
}

describe("answerMessages", () => {
	it("posts a short answer as one message, unchanged", () => {
		expect(answerMessages("  A made-up answer.\n")).toEqual([
			"A made-up answer.",
		]);
	});

	it("shows where a link leads instead of letting its text hide the address", () => {
		const [message] = answerMessages(
			"See [the report](https://elsewhere.example/page) and [[1]](https://another.example).",
		);

		expect(message).toBe(
			"See [the report] (https://elsewhere.example/page) and [[1]] (https://another.example).",
		);
		expect(message).not.toContain("](");
	});

	it("splits a long answer between paragraphs, with every message inside Discord's limit", () => {
		const parts = paragraphs(12);
		const messages = answerMessages(parts.join("\n\n"));

		expect(messages).toHaveLength(3);

		for (const message of messages) {
			expect(message.length).toBeLessThanOrEqual(MESSAGE_MAX_LENGTH);
			// No message starts or ends inside a paragraph.
			expect(message.startsWith("Paragraph")).toBe(true);
			expect(parts.some((part) => message.endsWith(part))).toBe(true);
		}

		// Nothing is lost or repeated.
		expect(messages.join("\n\n")).toBe(parts.join("\n\n"));
	});

	it("posts at most four messages, and says so when the answer was cut", () => {
		const messages = answerMessages(paragraphs(30).join("\n\n"));

		expect(messages).toHaveLength(4);

		for (const message of messages) {
			expect(message.length).toBeLessThanOrEqual(MESSAGE_MAX_LENGTH);
		}

		expect(messages.at(-1)).toMatch(/so it stops early\.\)$/);
		expect(messages.slice(0, -1).join("")).not.toContain("stops early");
	});

	it("ends the last message with the footer, whether the answer fits, is split or is cut", () => {
		const footer = "A made-up footer.";

		const fits = answerMessages("A made-up answer.", footer);
		const split = answerMessages(paragraphs(12).join("\n\n"), footer);
		const cut = answerMessages(paragraphs(30).join("\n\n"), footer);

		expect(fits).toEqual(["A made-up answer.\n\nA made-up footer."]);
		expect(split.at(-1)?.endsWith(footer)).toBe(true);
		expect(cut).toHaveLength(4);
		expect(cut.at(-1)).toMatch(/so it stops early\.\)\n\nA made-up footer\.$/);

		for (const message of [...split, ...cut]) {
			expect(message.length).toBeLessThanOrEqual(MESSAGE_MAX_LENGTH);
		}
	});

	it("moves the footer to a message of its own when the answer leaves no room for it", () => {
		const answer = "a".repeat(MESSAGE_MAX_LENGTH - 5);

		expect(answerMessages(answer, "A made-up footer.")).toEqual([
			answer,
			"A made-up footer.",
		]);
	});

	it("cuts a text with nowhere to break at the limit, and never inside one character", () => {
		// Each of these takes two units of a JavaScript string.
		const messages = answerMessages("😀".repeat(1500).replace("😀", "a"));

		expect(messages).toHaveLength(2);

		for (const message of messages) {
			expect(message.length).toBeLessThanOrEqual(MESSAGE_MAX_LENGTH);
			expect(Buffer.from(message, "utf8").toString("utf8")).toBe(message);
		}
	});
});

describe("failureMessage", () => {
	it("says that a run it stopped waiting for was not cancelled", () => {
		for (const failure of ["gave-up", "stopping"] as const) {
			expect(failureMessage(failure)).toMatch(/I can't cancel (its|the) run/);
			expect(failureMessage(failure)).toContain("use credits");
		}
	});

	it("does not speak of a run when it stopped before starting one", () => {
		expect(failureMessage("not-started")).toBe(
			"The bot is restarting, so I didn't put the question to Ryzome's AI. Ask again in a minute.",
		);
	});
});
