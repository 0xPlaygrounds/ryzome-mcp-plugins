import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createReplayGuard } from "../replay-guard.js";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("createReplayGuard", () => {
	it("knows an ID again until its time is up, and then forgets it", () => {
		const guard = createReplayGuard(600_000);

		expect(guard.firstSight("500000000000000001")).toBe(true);
		expect(guard.firstSight("500000000000000002")).toBe(true);
		expect(guard.firstSight("500000000000000001")).toBe(false);

		vi.advanceTimersByTime(599_999);
		expect(guard.firstSight("500000000000000001")).toBe(false);

		vi.advanceTimersByTime(1);
		expect(guard.firstSight("500000000000000001")).toBe(true);
	});

	it("drops an ID when its time is up, with no later request to prompt it", () => {
		const guard = createReplayGuard(600_000);

		guard.firstSight("500000000000000001");
		vi.advanceTimersByTime(300_000);
		guard.firstSight("500000000000000002");

		// A repeat is refused, and does not keep the ID any longer.
		guard.firstSight("500000000000000001");

		vi.advanceTimersByTime(299_999);
		expect(guard.size).toBe(2);

		vi.advanceTimersByTime(1);
		expect(guard.size).toBe(1);

		vi.advanceTimersByTime(300_000);
		expect(guard.size).toBe(0);
	});
});
