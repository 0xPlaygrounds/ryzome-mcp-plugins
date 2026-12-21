import { describe, expect, it } from "vitest";
import { createTokenSeal } from "../token-seal.js";
import { OTHER_TOKEN_KEY, TOKEN_KEY } from "./sign-in-support.js";
import { GUILD_ID, OTHER_GUILD_ID } from "./support.js";

const TOKEN = "made-up-refresh-token";

describe("createTokenSeal", () => {
	it("opens what it sealed, and seals the same token differently each time", () => {
		const seal = createTokenSeal(TOKEN_KEY);
		const first = seal.seal(GUILD_ID, TOKEN);
		const second = seal.seal(GUILD_ID, TOKEN);

		expect(seal.open(GUILD_ID, first)).toBe(TOKEN);
		expect(Buffer.from(first).equals(Buffer.from(second))).toBe(false);
		expect(Buffer.from(first).includes(TOKEN)).toBe(false);
	});

	it("opens nothing when any byte changed, under another key, or for another server", () => {
		const seal = createTokenSeal(TOKEN_KEY);
		const sealed = seal.seal(GUILD_ID, TOKEN);

		for (let index = 0; index < sealed.byteLength; index += 1) {
			const changed = Buffer.from(sealed);

			changed[index] ^= 1;

			expect(seal.open(GUILD_ID, changed)).toBeUndefined();
		}

		expect(seal.open(GUILD_ID, sealed.subarray(0, 20))).toBeUndefined();
		expect(seal.open(OTHER_GUILD_ID, sealed)).toBeUndefined();
		expect(
			createTokenSeal(OTHER_TOKEN_KEY).open(GUILD_ID, sealed),
		).toBeUndefined();
	});

	it("refuses a key that is not 32 bytes", () => {
		expect(() => createTokenSeal(Buffer.alloc(16, 7))).toThrow();
	});
});
