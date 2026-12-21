import { createPublicKey, verify } from "node:crypto";

/** DER header that wraps a raw 32-byte Ed25519 public key as SubjectPublicKeyInfo. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/i;

const SIGNATURE_PATTERN = /^[0-9a-f]{128}$/i;

const TIMESTAMP_PATTERN = /^\d{1,12}$/;

/**
 * A correctly signed request is still refused when its timestamp is further
 * than this from the service's clock, so a captured request cannot be replayed
 * later. Discord's docs do not require this check; the security review does.
 */
export const MAX_SIGNATURE_AGE_SECONDS = 300;

export type SignatureVerdict = "valid" | "invalid" | "stale";

export interface SignedRequest {
	/** `X-Signature-Ed25519`, hex. */
	signature: string | undefined;
	/** `X-Signature-Timestamp`, Unix seconds. */
	timestamp: string | undefined;
	/** The request body exactly as received, before any parsing. */
	rawBody: Uint8Array;
}

export type SignatureVerifier = (request: SignedRequest) => SignatureVerdict;

/**
 * The check used while the application's public key is not set. Nothing can
 * be verified without the key, so nothing passes.
 */
export const refuseEverySignature: SignatureVerifier = () => "invalid";

/**
 * Builds the check Discord requires on every interaction: an Ed25519 signature
 * over the timestamp followed by the raw body, made with the application's key.
 */
export function createSignatureVerifier(
	publicKeyHex: string,
	now: () => number = Date.now,
): SignatureVerifier {
	if (!PUBLIC_KEY_PATTERN.test(publicKeyHex)) {
		throw new Error("The Discord public key must be 64 hex characters");
	}

	const publicKey = createPublicKey({
		key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, "hex")]),
		format: "der",
		type: "spki",
	});

	return ({ signature, timestamp, rawBody }) => {
		if (!signature || !timestamp) return "invalid";

		if (
			!SIGNATURE_PATTERN.test(signature) ||
			!TIMESTAMP_PATTERN.test(timestamp)
		) {
			return "invalid";
		}

		const message = Buffer.concat([Buffer.from(timestamp, "utf8"), rawBody]);

		if (!verify(null, message, publicKey, Buffer.from(signature, "hex"))) {
			return "invalid";
		}

		const ageSeconds = Math.abs(now() / 1000 - Number(timestamp));

		return ageSeconds > MAX_SIGNATURE_AGE_SECONDS ? "stale" : "valid";
	};
}
