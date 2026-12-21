import { randomBytes } from "node:crypto";

/** How long a sign-in link works. */
export const SIGN_IN_LIFETIME_MS = 10 * 60_000;

/** How many sign-in links one server may start in an hour. */
export const SIGN_INS_PER_HOUR = 5;

const HOUR_MS = 60 * 60_000;

/** A sign-in someone started with `/ryzome connect` and has not finished yet. */
export interface PendingSignIn {
	guildId: string;
	/** The Discord ID of the member who ran connect. */
	memberId: string;
	/** The PKCE secret that proves the code exchange comes from this bot. */
	verifier: string;
}

export interface StartedSignIn {
	/** The random value Ryzome hands back on the callback. */
	state: string;
	verifier: string;
}

export interface PendingSignIns {
	/**
	 * Opens a sign-in for a server. Any earlier link for that server stops
	 * working. Returns nothing when the server has started too many in the
	 * last hour.
	 */
	start(guildId: string, memberId: string): StartedSignIn | undefined;
	/**
	 * Hands a sign-in back once. A second use, an unknown value and an expired
	 * one all find nothing.
	 */
	take(state: string): PendingSignIn | undefined;
	/** Drops every open sign-in of a server. */
	cancel(guildId: string): void;
}

/**
 * Open sign-ins, kept in memory only. A restart drops them, and the person
 * runs connect again.
 */
export function createPendingSignIns(
	now: () => number = Date.now,
): PendingSignIns {
	const open = new Map<string, PendingSignIn & { expiresAt: number }>();
	const startTimes = new Map<string, number[]>();

	const cancel = (guildId: string) => {
		for (const [state, signIn] of open) {
			if (signIn.guildId === guildId) open.delete(state);
		}
	};

	return {
		start(guildId, memberId) {
			const recent = (startTimes.get(guildId) ?? []).filter(
				(startedAt) => now() - startedAt < HOUR_MS,
			);

			if (recent.length >= SIGN_INS_PER_HOUR) return undefined;

			startTimes.set(guildId, [...recent, now()]);
			cancel(guildId);

			const state = randomBytes(32).toString("base64url");
			const verifier = randomBytes(32).toString("base64url");

			open.set(state, {
				guildId,
				memberId,
				verifier,
				expiresAt: now() + SIGN_IN_LIFETIME_MS,
			});

			return { state, verifier };
		},

		take(state) {
			const signIn = open.get(state);

			if (!signIn) return undefined;

			open.delete(state);

			if (now() >= signIn.expiresAt) return undefined;

			return {
				guildId: signIn.guildId,
				memberId: signIn.memberId,
				verifier: signIn.verifier,
			};
		},

		cancel,
	};
}
