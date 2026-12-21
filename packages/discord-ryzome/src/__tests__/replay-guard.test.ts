import { describe, expect, it } from "vitest";
import { createReplayGuard } from "../replay-guard.js";

describe("createReplayGuard", () => {
	it("knows an ID again until its time is up, and then forgets it", () => {
		let time = 1_800_000_000_000;
		const guard = createReplayGuard(600_000, () => time);

		expect(guard.firstSight("500000000000000001")).toBe(true);
		expect(guard.firstSight("500000000000000002")).toBe(true);
		expect(guard.firstSight("500000000000000001")).toBe(false);

		time += 599_999;
		expect(guard.firstSight("500000000000000001")).toBe(false);

		time += 1;
		expect(guard.firstSight("500000000000000001")).toBe(true);
	});
});
