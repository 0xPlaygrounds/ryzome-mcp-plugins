import { afterEach, describe, expect, it, vi } from "vitest";
import { RootUserError, refuseRootUser } from "../process-user.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.resetModules();
});

describe("refuseRootUser", () => {
	it("refuses user 0 and lets every other user through", () => {
		expect(() => refuseRootUser(0)).toThrow(RootUserError);
		expect(() => refuseRootUser(1000)).not.toThrow();
		// No user IDs on this platform.
		expect(() => refuseRootUser(undefined)).not.toThrow();
	});

	it("stops the service's start as root before any setting is read", async () => {
		const written: string[] = [];

		vi.spyOn(process, "getuid").mockReturnValue(0);
		vi.spyOn(process.stderr, "write").mockImplementation((text) => {
			written.push(String(text));

			return true;
		});

		// SAFETY: the stand-in returns where the real exit never does. The test
		// only reads the call it recorded.
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation(() => undefined as never);

		await import("../index.js");
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));

		// A start that got as far as the settings would name the missing
		// variables instead.
		expect(written.join("")).toBe(`${new RootUserError().message}\n`);
	});
});
