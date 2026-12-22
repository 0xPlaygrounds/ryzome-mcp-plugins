import type { AskFailure } from "./ask-library.js";

/** The most characters Discord takes in one message. */
export const MESSAGE_MAX_LENGTH = 2000;

/** An answer is posted over this many messages at most. What is left is cut. */
export const MAX_ANSWER_MESSAGES = 4;

const CUT_NOTE =
	"\n\n(The answer was longer than I can post here, so it stops early.)";

/**
 * Stops Discord from hiding where a link leads. It shows `[text](address)`
 * as the text alone, and the text is written by Ryzome's AI. With a space
 * after the bracket it shows both parts as they are.
 */
function showLinkTargets(text: string): string {
	return text.replaceAll("](", "] (");
}

/**
 * Where to end a message of at most `limit` characters: at the last
 * paragraph, line or word that ends in its second half, and otherwise at the
 * limit.
 */
function breakPoint(text: string, limit: number): number {
	if (text.length <= limit) return text.length;

	const head = text.slice(0, limit);

	for (const separator of ["\n\n", "\n", " "]) {
		const at = head.lastIndexOf(separator);

		if (at >= limit / 2) return at;
	}

	// Never between the two halves of one character.
	const last = head.charCodeAt(limit - 1);

	return last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit;
}

/**
 * Turns an answer into the messages to post: at most four, each within
 * Discord's limit. A longer answer is cut and says so. The footer, when there
 * is one, always ends the last message.
 */
export function answerMessages(answer: string, footer = ""): string[] {
	const ending = footer ? `\n\n${footer}` : "";
	const messages: string[] = [];
	let rest = showLinkTargets(answer).trim();

	while (
		messages.length < MAX_ANSWER_MESSAGES - 1 &&
		rest.length + ending.length > MESSAGE_MAX_LENGTH
	) {
		const at = breakPoint(rest, MESSAGE_MAX_LENGTH);

		messages.push(rest.slice(0, at).trimEnd());
		rest = rest.slice(at).trimStart();
	}

	if (rest.length + ending.length <= MESSAGE_MAX_LENGTH) {
		return [...messages, `${rest}${ending}`.trimStart()];
	}

	const room = MESSAGE_MAX_LENGTH - CUT_NOTE.length - ending.length;
	const kept = rest.slice(0, breakPoint(rest, room)).trimEnd();

	return [...messages, `${kept}${CUT_NOTE}${ending}`];
}

/** What the person is told when a question got no answer. */
export function failureMessage(failure: AskFailure): string {
	switch (failure) {
		case "bundle-not-attached":
			return "Ryzome didn't attach this story's bundle to the question, so I didn't ask it.";
		case "credits":
			return "The Ryzome account has no AI credits left, so the question wasn't answered.";
		case "bundle-too-large":
			return "This story's bundle is too large for Ryzome's AI to read in one go, so the question wasn't answered.";
		case "unreadable-file":
			return "Ryzome's AI couldn't read one of the files it was given, so the question wasn't answered.";
		case "declined":
			return "Ryzome's AI declined to answer that question.";
		case "busy":
			return "Ryzome's AI is busy right now. Try again in a few minutes.";
		case "run-timeout":
			return "Ryzome's AI ran out of time on that question. Try again, or ask something narrower.";
		case "run-failed":
			return "Ryzome's AI failed on that question. Try again.";
		case "run-cancelled":
			return "The run was cancelled in Ryzome before it had an answer.";
		case "no-answer":
			return "Ryzome's AI finished without a written answer. Try again.";
		case "gave-up":
			return "Ryzome's AI hadn't finished after 10 minutes, so I stopped waiting. I can't cancel its run from here. It may still finish in Ryzome and use credits.";
		case "not-started":
			return "The bot is restarting, so I didn't put the question to Ryzome's AI. Ask again in a minute.";
		case "stopping":
			return "The bot is restarting, so I stopped waiting for the answer. I can't cancel the run from here. It may still finish in Ryzome and use credits. Ask again in a minute.";
	}
}
