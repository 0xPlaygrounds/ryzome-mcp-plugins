import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Stored beside every sealed token. There is one key today, so the version is
 * always 1. A later change of key can then tell old rows from new ones.
 */
export const TOKEN_KEY_VERSION = 1;

const KEY_BYTES = 32;

const NONCE_BYTES = 12;

const TAG_BYTES = 16;

export interface TokenSeal {
	/** Encrypts a refresh token for one server. */
	seal(guildId: string, token: string): Uint8Array;
	/**
	 * Decrypts a sealed token, or returns nothing when it cannot be opened: the
	 * key changed, the bytes changed, or it was sealed for another server.
	 */
	open(guildId: string, sealed: Uint8Array): string | undefined;
}

/**
 * The server's ID is bound into every seal as associated data, so a row copied
 * to another server's place does not open.
 */
function associatedData(guildId: string): Buffer {
	return Buffer.from(`discord-ryzome:grant:${guildId}`, "utf8");
}

/**
 * Seals refresh tokens with AES-256-GCM under a key that lives only in the
 * host's variables. A sealed token is the nonce, the ciphertext and the tag,
 * in that order.
 */
export function createTokenSeal(key: Uint8Array): TokenSeal {
	if (key.byteLength !== KEY_BYTES) {
		throw new Error("The token key must be 32 bytes");
	}

	return {
		seal(guildId, token) {
			const nonce = randomBytes(NONCE_BYTES);
			const cipher = createCipheriv("aes-256-gcm", key, nonce);

			cipher.setAAD(associatedData(guildId));

			return Buffer.concat([
				nonce,
				cipher.update(token, "utf8"),
				cipher.final(),
				cipher.getAuthTag(),
			]);
		},

		open(guildId, sealed) {
			if (sealed.byteLength < NONCE_BYTES + TAG_BYTES) return undefined;

			const bytes = Buffer.from(sealed);
			const tagStart = bytes.byteLength - TAG_BYTES;

			const decipher = createDecipheriv(
				"aes-256-gcm",
				key,
				bytes.subarray(0, NONCE_BYTES),
				{ authTagLength: TAG_BYTES },
			);

			decipher.setAAD(associatedData(guildId));
			decipher.setAuthTag(bytes.subarray(tagStart));

			try {
				return Buffer.concat([
					decipher.update(bytes.subarray(NONCE_BYTES, tagStart)),
					decipher.final(),
				]).toString("utf8");
			} catch {
				return undefined;
			}
		},
	};
}
