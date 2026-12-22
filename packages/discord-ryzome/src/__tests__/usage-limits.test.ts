import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createUsageLimits, type UseVerdict } from "../usage-limits.js";
import {
	GUILD_ID,
	MEMBER_ID,
	OTHER_GUILD_ID,
	OTHER_MEMBER_ID,
} from "./support.js";

const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

/** A different made-up member for every index, so only the server's count fills up. */
function memberNumber(index: number): string {
	return String(300_000_000_000_000_000n + BigInt(index));
}

function refusalOf(verdict: UseVerdict) {
	if (verdict.allowed) throw new Error("Expected the use to be refused");

	return verdict;
}

function countedUseOf(verdict: UseVerdict) {
	if (!verdict.allowed) throw new Error("Expected the use to be counted");

	return verdict;
}

describe("createUsageLimits", () => {
	it.each([
		["save", 20, 10 * MINUTE],
		["story new", 5, HOUR],
		["ask", 5, 10 * MINUTE],
	] as const)(
		"lets one member use /%s %i times in its window, and again once the oldest use has left it",
		(command, uses, windowMs) => {
			const limits = createUsageLimits();

			for (let use = 0; use < uses; use += 1) {
				expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(true);
				vi.advanceTimersByTime(1000);
			}

			const refusal = refusalOf(limits.takeUse(command, GUILD_ID, MEMBER_ID));

			expect(refusal.scope).toBe("member");
			expect(refusal.retryAfterMs).toBe(windowMs - uses * 1000);

			// Another member, and the same member in another server, are not held back.
			expect(limits.takeUse(command, GUILD_ID, memberNumber(1)).allowed).toBe(
				true,
			);
			expect(limits.takeUse(command, OTHER_GUILD_ID, MEMBER_ID).allowed).toBe(
				true,
			);

			vi.advanceTimersByTime(refusal.retryAfterMs - 1);
			expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(false);

			vi.advanceTimersByTime(1);
			expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(true);
		},
	);

	it.each([
		["save", 200],
		["story new", 30],
		["ask", 60],
	] as const)(
		"lets one server use /%s %i times in 24 hours, whoever asks",
		(command, uses) => {
			const limits = createUsageLimits();

			for (let use = 0; use < uses; use += 1) {
				expect(
					limits.takeUse(command, GUILD_ID, memberNumber(use)).allowed,
				).toBe(true);
				vi.advanceTimersByTime(MINUTE);
			}

			const refusal = refusalOf(
				limits.takeUse(command, GUILD_ID, memberNumber(uses)),
			);

			expect(refusal.scope).toBe("server");
			expect(refusal.retryAfterMs).toBe(24 * HOUR - uses * MINUTE);
			expect(
				limits.takeUse(command, OTHER_GUILD_ID, memberNumber(uses)).allowed,
			).toBe(true);

			vi.advanceTimersByTime(refusal.retryAfterMs);
			expect(
				limits.takeUse(command, GUILD_ID, memberNumber(uses)).allowed,
			).toBe(true);
		},
	);

	it("counts each command apart, and does not count a refused use", () => {
		const limits = createUsageLimits();

		// A member at the limit for /save has used none of their /story new.
		for (let use = 0; use < 20; use += 1) {
			limits.takeUse("save", GUILD_ID, MEMBER_ID);
		}

		for (let use = 0; use < 5; use += 1) {
			expect(limits.takeUse("story new", GUILD_ID, MEMBER_ID).allowed).toBe(
				true,
			);
		}

		// Refused at the member's limit 30 times: none of these may fill the
		// server's 30 a day.
		for (let use = 0; use < 30; use += 1) {
			expect(limits.takeUse("story new", GUILD_ID, MEMBER_ID).allowed).toBe(
				false,
			);
		}

		expect(limits.takeUse("story new", GUILD_ID, memberNumber(1)).allowed).toBe(
			true,
		);
	});

	it("takes a use that is given back off the count, once", () => {
		const limits = createUsageLimits();

		const first = countedUseOf(
			limits.takeUse("story new", GUILD_ID, MEMBER_ID),
		);

		for (let use = 1; use < 5; use += 1) {
			limits.takeUse("story new", GUILD_ID, MEMBER_ID);
		}

		expect(limits.takeUse("story new", GUILD_ID, MEMBER_ID).allowed).toBe(
			false,
		);

		// Giving the same use back twice frees one use, not two.
		first.giveBack();
		first.giveBack();

		expect(limits.takeUse("story new", GUILD_ID, MEMBER_ID).allowed).toBe(true);
		expect(limits.takeUse("story new", GUILD_ID, MEMBER_ID).allowed).toBe(
			false,
		);
	});

	it("holds a member's count no longer for a use that was given back", () => {
		const limits = createUsageLimits();

		// The only use: the member's and the server's count go with it.
		countedUseOf(limits.takeUse("story new", GUILD_ID, MEMBER_ID)).giveBack();
		expect(limits.size).toBe(0);

		limits.takeUse("story new", GUILD_ID, MEMBER_ID);
		vi.advanceTimersByTime(30 * MINUTE);
		countedUseOf(limits.takeUse("story new", GUILD_ID, MEMBER_ID)).giveBack();

		// An hour after the use that still counts, not after the one given back.
		vi.advanceTimersByTime(30 * MINUTE - 1);
		expect(limits.size).toBe(2);

		vi.advanceTimersByTime(1);
		expect(limits.size).toBe(1);
	});

	it("drops a member's count an hour after their last use at most, with no later command to prompt it", () => {
		const limits = createUsageLimits();

		limits.takeUse("story new", GUILD_ID, MEMBER_ID);
		vi.advanceTimersByTime(30 * MINUTE);
		limits.takeUse("story new", GUILD_ID, OTHER_MEMBER_ID);

		// Two members' counts and the server's.
		expect(limits.size).toBe(3);

		vi.advanceTimersByTime(30 * MINUTE - 1);
		expect(limits.size).toBe(3);

		// An hour after the first member's use: their ID is no longer held.
		vi.advanceTimersByTime(1);
		expect(limits.size).toBe(2);

		vi.advanceTimersByTime(30 * MINUTE);
		expect(limits.size).toBe(1);

		// The server's count, which holds no member's ID, ends a day after its
		// last use.
		vi.advanceTimersByTime(23 * HOUR);
		expect(limits.size).toBe(0);
	});

	it("keeps a count while the member is still using the command, and ten minutes past their last /save", () => {
		const limits = createUsageLimits();

		limits.takeUse("save", GUILD_ID, MEMBER_ID);
		vi.advanceTimersByTime(9 * MINUTE);
		limits.takeUse("save", GUILD_ID, MEMBER_ID);

		// Ten minutes after the first use the count is still needed for the second.
		vi.advanceTimersByTime(MINUTE);
		expect(limits.size).toBe(2);

		vi.advanceTimersByTime(9 * MINUTE);
		expect(limits.size).toBe(1);
	});

	it("gives out three places for file saves, and a fourth only when one is given back", () => {
		const limits = createUsageLimits();
		const first = limits.startFileSave();

		expect(first).toBeDefined();
		expect(limits.startFileSave()).toBeDefined();
		expect(limits.startFileSave()).toBeDefined();
		expect(limits.startFileSave()).toBeUndefined();

		// Giving the same place back twice frees one place, not two.
		first?.();
		first?.();

		expect(limits.startFileSave()).toBeDefined();
		expect(limits.startFileSave()).toBeUndefined();
	});

	it("gives a member one place for a question and a server three, and a place back when its question ends", () => {
		const limits = createUsageLimits();
		const first = limits.startAsk(GUILD_ID, MEMBER_ID);

		expect(first.started).toBe(true);
		expect(limits.startAsk(GUILD_ID, MEMBER_ID)).toEqual({
			started: false,
			busy: "member",
		});
		// The same member in another server is not held back.
		expect(limits.startAsk(OTHER_GUILD_ID, MEMBER_ID).started).toBe(true);

		expect(limits.startAsk(GUILD_ID, memberNumber(1)).started).toBe(true);
		expect(limits.startAsk(GUILD_ID, memberNumber(2)).started).toBe(true);
		expect(limits.startAsk(GUILD_ID, memberNumber(3))).toEqual({
			started: false,
			busy: "server",
		});

		if (first.started) first.finished();

		// The member's own place is free again, and so is one of the server's.
		const again = limits.startAsk(GUILD_ID, MEMBER_ID);

		expect(again.started).toBe(true);

		// Giving the first place back once more does not end the new question.
		if (first.started) first.finished();

		expect(limits.startAsk(GUILD_ID, MEMBER_ID)).toEqual({
			started: false,
			busy: "member",
		});
		expect(limits.startAsk(GUILD_ID, memberNumber(3))).toEqual({
			started: false,
			busy: "server",
		});
	});
});
