import { describe, expect, it } from "vitest";
import {
	createSignatureVerifier,
	MAX_SIGNATURE_AGE_SECONDS,
} from "../signature.js";
import { discordSigner } from "./support.js";

const NOW_SECONDS = 1_800_000_000;

describe("createSignatureVerifier", () => {
	const keys = discordSigner();

	const verifySignature = createSignatureVerifier(
		keys.publicKeyHex,
		() => NOW_SECONDS * 1000,
	);

	const timestamp = String(NOW_SECONDS);
	const body = '{"type":1}';

	it("accepts a request signed over the timestamp and the raw body", () => {
		expect(
			verifySignature({
				signature: keys.signatureFor(timestamp, body),
				timestamp,
				rawBody: Buffer.from(body),
			}),
		).toBe("valid");
	});

	it("refuses a body that changed after signing", () => {
		expect(
			verifySignature({
				signature: keys.signatureFor(timestamp, body),
				timestamp,
				rawBody: Buffer.from('{"type":2}'),
			}),
		).toBe("invalid");
	});

	it("refuses a signature made with another key", () => {
		expect(
			verifySignature({
				signature: discordSigner().signatureFor(timestamp, body),
				timestamp,
				rawBody: Buffer.from(body),
			}),
		).toBe("invalid");
	});

	it("refuses a request without its signature headers", () => {
		const rawBody = Buffer.from(body);

		expect(verifySignature({ signature: undefined, timestamp, rawBody })).toBe(
			"invalid",
		);
		expect(
			verifySignature({
				signature: keys.signatureFor(timestamp, body),
				timestamp: undefined,
				rawBody,
			}),
		).toBe("invalid");
		expect(verifySignature({ signature: "not-hex", timestamp, rawBody })).toBe(
			"invalid",
		);
	});

	it("refuses a correctly signed request whose timestamp is too old", () => {
		const old = String(NOW_SECONDS - MAX_SIGNATURE_AGE_SECONDS - 1);
		const recent = String(NOW_SECONDS - MAX_SIGNATURE_AGE_SECONDS + 1);

		expect(
			verifySignature({
				signature: keys.signatureFor(old, body),
				timestamp: old,
				rawBody: Buffer.from(body),
			}),
		).toBe("stale");
		expect(
			verifySignature({
				signature: keys.signatureFor(recent, body),
				timestamp: recent,
				rawBody: Buffer.from(body),
			}),
		).toBe("valid");
	});

	it("rejects a public key that is not 32 bytes of hex", () => {
		expect(() => createSignatureVerifier("abc123")).toThrow();
	});
});
