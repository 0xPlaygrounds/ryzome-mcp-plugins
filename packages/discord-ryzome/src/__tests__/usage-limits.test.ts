import { describe, expect, it } from "vitest";
import { createUsageLimits, type UseVerdict } from "../usage-limits.js";
import { GUILD_ID, MEMBER_ID, OTHER_GUILD_ID } from "./support.js";

const MINUTE = 60_000;

const HOUR = 60 * MINUTE;

function limitsOnClock() {
	const clock = { time: 1_800_000_000_000 };

	return { clock, limits: createUsageLimits(() => clock.time) };
}

/** A different made-up member for every index, so only the server's count fills up. */
function memberNumber(index: number): string {
	return String(300_000_000_000_000_000n + BigInt(index));
}

function refusalOf(verdict: UseVerdict) {
	if (verdict.allowed) throw new Error("Expected the use to be refused");

	return verdict;
}

describe("createUsageLimits", () => {
	it.each([
		["save", 20, 10 * MINUTE],
		["story new", 5, HOUR],
	] as const)(
		"lets one member use /%s %i times in its window, and again once the oldest use has left it",
		(command, uses, windowMs) => {
			const { clock, limits } = limitsOnClock();

			for (let use = 0; use < uses; use += 1) {
				expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(true);
				clock.time += 1000;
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

			clock.time += refusal.retryAfterMs - 1;
			expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(false);

			clock.time += 1;
			expect(limits.takeUse(command, GUILD_ID, MEMBER_ID).allowed).toBe(true);
		},
	);

	it.each([
		["save", 200],
		["story new", 30],
	] as const)(
		"lets one server use /%s %i times in 24 hours, whoever asks",
		(command, uses) => {
			const { clock, limits } = limitsOnClock();

			for (let use = 0; use < uses; use += 1) {
				expect(
					limits.takeUse(command, GUILD_ID, memberNumber(use)).allowed,
				).toBe(true);
				clock.time += MINUTE;
			}

			const refusal = refusalOf(
				limits.takeUse(command, GUILD_ID, memberNumber(uses)),
			);

			expect(refusal.scope).toBe("server");
			expect(refusal.retryAfterMs).toBe(24 * HOUR - uses * MINUTE);
			expect(
				limits.takeUse(command, OTHER_GUILD_ID, memberNumber(uses)).allowed,
			).toBe(true);

			clock.time += refusal.retryAfterMs;
			expect(
				limits.takeUse(command, GUILD_ID, memberNumber(uses)).allowed,
			).toBe(true);
		},
	);

	it("counts each command apart, and does not count a refused use", () => {
		const { limits } = limitsOnClock();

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

	it("gives out three places for file saves, and a fourth only when one is given back", () => {
		const { limits } = limitsOnClock();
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
});
