import type { AbsenceStore } from "./absence-store.js";
import type { GrantStore } from "./grant-store.js";
import type { Logger } from "./log.js";
import {
	createPendingSignIns,
	type PendingSignIns,
} from "./pending-sign-ins.js";
import {
	type IssuedTokens,
	OAuthError,
	REQUESTED_SCOPES,
	type RyzomeOAuth,
} from "./ryzome-oauth.js";
import type { StoryStore } from "./story-store.js";
import { TOKEN_KEY_VERSION, type TokenSeal } from "./token-seal.js";

/** An access token this close to its end is replaced before it is used. */
const ACCESS_TOKEN_MARGIN_MS = 60_000;

/**
 * Ryzome's refresh tokens end 30 days after their last use. A grant that has
 * not been refreshed for this long is refreshed by the hourly check, so a
 * newsroom's break does not end its sign-in.
 */
export const KEEP_ALIVE_AFTER_MS = 7 * 24 * 60 * 60_000;

/** The server has no usable sign-in. Someone has to run `/ryzome connect`. */
export class NotConnectedError extends Error {
	constructor() {
		super("Ryzome is not connected");
		this.name = "NotConnectedError";
	}
}

/** Ryzome's sign-in service could not be reached. The sign-in itself is intact. */
export class RyzomeUnreachableError extends Error {
	constructor() {
		super("Ryzome's sign-in service could not be reached");
		this.name = "RyzomeUnreachableError";
	}
}

export type ConnectionStatus =
	| { state: "not-connected" }
	| { state: "broken" }
	| { state: "connected"; connectedAt: string; scope: string };

/** How a sign-in ended, for the page the person sees. */
export type SignInOutcome =
	| "connected"
	/** The link was unknown, already used, replaced or older than ten minutes. */
	| "expired"
	| "wrong-issuer"
	| "declined"
	| "exchange-failed"
	/** Ryzome granted less than the bot needs. */
	| "partial"
	/** The account that signed in cannot open this server's stories. */
	| "different-account"
	/** Ryzome could not be asked whether the account owns the stories. */
	| "unverified"
	| "storage-failed";

/**
 * - `revoked`: Ryzome confirmed that the sign-in is cancelled.
 * - `not-confirmed`: a sign-in was stored, and Ryzome did not confirm.
 * - `nothing-to-revoke`: no sign-in was stored.
 */
export type RevokeOutcome = "revoked" | "not-confirmed" | "nothing-to-revoke";

/** Whether a fresh access token can read one of the server's story bundles. */
export type AccountCheck = (
	accessToken: string,
	bundleId: string,
) => Promise<"same" | "different" | "unknown">;

export interface RyzomeConnection {
	status(guildId: string): ConnectionStatus;
	/**
	 * A current access token for the server, refreshed first when needed.
	 * Throws `NotConnectedError` or `RyzomeUnreachableError`.
	 */
	accessToken(guildId: string): Promise<string>;
	/** Drops the access token held in memory, after Ryzome refused it. */
	forgetAccessToken(guildId: string): void;
	/**
	 * Opens a sign-in and returns the link to it, or nothing when the server
	 * has started too many in the last hour.
	 */
	startSignIn(guildId: string, memberId: string): string | undefined;
	/** Finishes a sign-in from the query of the callback request. */
	completeSignIn(query: URLSearchParams): Promise<SignInOutcome>;
	/**
	 * Cancels the sign-in at Ryzome, then deletes the grant and the server's
	 * story records. The bot's own records go even when Ryzome does not answer.
	 */
	disconnect(guildId: string): Promise<RevokeOutcome>;
	/**
	 * Cancels the sign-in at Ryzome and deletes the grant, keeping the story
	 * records. The grant is kept when Ryzome did not confirm, so it can be
	 * tried again.
	 */
	endGrant(guildId: string): Promise<RevokeOutcome>;
	/** Refreshes a grant that has not been refreshed for a week. */
	keepAlive(guildId: string): Promise<void>;
}

export interface ConnectionSettings {
	grants: GrantStore;
	seal: TokenSeal;
	oauth: RyzomeOAuth;
	stories: Pick<StoryStore, "newestBundleId" | "forgetGuild">;
	absences: Pick<AbsenceStore, "clear">;
	checkAccount: AccountCheck;
	logger: Logger;
	now?: () => number;
	pending?: PendingSignIns;
}

interface HeldAccessToken {
	token: string;
	expiresAt: number;
}

interface CompleteGrant {
	refreshToken: string;
	scope: string;
}

/**
 * The parts of a grant the bot keeps, or nothing when Ryzome granted less
 * than the bot asked for: a scope is missing, none is named, or there is no
 * refresh token.
 */
function completeGrant(issued: IssuedTokens): CompleteGrant | undefined {
	const { refreshToken, scope } = issued;

	if (refreshToken === undefined || scope === undefined) return undefined;

	const granted = new Set(scope.split(" "));

	return REQUESTED_SCOPES.every((wanted) => granted.has(wanted))
		? { refreshToken, scope }
		: undefined;
}

function failureFields(cause: unknown) {
	return cause instanceof OAuthError
		? { stage: `oauth:${cause.operation}`, status: cause.status }
		: { errorName: cause instanceof Error ? cause.name : undefined };
}

/**
 * One server's sign-in to Ryzome, from the link to the last refresh. The
 * refresh token is stored sealed. Access tokens are held in memory only.
 *
 * Ryzome rotates the refresh token on every use, and a spent one that is sent
 * again ends the whole sign-in. So one refresh runs at a time, the grant is
 * marked in the file before the token leaves, and a refresh whose answer was
 * lost is never tried again: the grant is marked broken and someone signs in
 * once more. The one exception is a request that provably never left.
 */
export function createRyzomeConnection(
	settings: ConnectionSettings,
): RyzomeConnection {
	const { grants, seal, oauth, stories, absences, checkAccount, logger } =
		settings;

	const now = settings.now ?? Date.now;
	const pending = settings.pending ?? createPendingSignIns(now);
	const accessTokens = new Map<string, HeldAccessToken>();
	const refreshes = new Map<string, Promise<string>>();

	const hold = (guildId: string, issued: IssuedTokens) => {
		accessTokens.set(guildId, {
			token: issued.accessToken,
			expiresAt: now() + issued.expiresInSeconds * 1000,
		});
	};

	/** Cancels tokens Ryzome has just issued and the bot will not keep. */
	const discard = async (issued: IssuedTokens) => {
		await oauth.revoke(issued.accessToken, "access_token").catch(() => {});

		if (issued.refreshToken !== undefined) {
			await oauth.revoke(issued.refreshToken, "refresh_token").catch(() => {});
		}
	};

	const refreshOnce = async (guildId: string): Promise<string> => {
		const grant = grants.find(guildId);

		if (grant?.state !== "connected") throw new NotConnectedError();

		const refreshToken = seal.open(guildId, grant.sealedRefreshToken);

		if (refreshToken === undefined) {
			grants.markBroken(guildId);
			logger.error("grant_refresh", {
				outcome: "broken",
				stage: "unseal",
				guildId,
			});

			throw new NotConnectedError();
		}

		// Marked in the file before the token leaves. A stop or a crash from here
		// on leaves the mark, and the next start will not send this token again.
		if (!grants.claimForRefresh(guildId)) throw new NotConnectedError();

		let issued: IssuedTokens;

		try {
			issued = await oauth.refresh(refreshToken);
		} catch (cause) {
			if (cause instanceof OAuthError && cause.neverSent) {
				grants.releaseClaim(guildId);
				logger.info("grant_refresh", { outcome: "not-sent", guildId });

				throw new RyzomeUnreachableError();
			}

			grants.markBroken(guildId);
			logger.error("grant_refresh", {
				outcome: "broken",
				...failureFields(cause),
				guildId,
			});

			throw new NotConnectedError();
		}

		// The new refresh token is in the file before anything uses the new
		// access token. Without a new one, the old one is still good.
		let stored = false;

		try {
			stored = grants.completeRefresh(guildId, {
				sealedRefreshToken: seal.seal(
					guildId,
					issued.refreshToken ?? refreshToken,
				),
				keyVersion: TOKEN_KEY_VERSION,
				scope: issued.scope ?? grant.scope,
				refreshedAt: new Date(now()).toISOString(),
			});
		} catch {
			stored = false;
		}

		if (!stored) {
			await discard(issued);
			grants.markBroken(guildId);
			logger.error("grant_refresh", {
				outcome: "broken",
				stage: "store",
				guildId,
			});

			throw new NotConnectedError();
		}

		hold(guildId, issued);
		logger.info("grant_refresh", { outcome: "refreshed", guildId });

		return issued.accessToken;
	};

	/** At most one refresh per server at a time. Later callers share its result. */
	const refresh = (guildId: string): Promise<string> => {
		const running = refreshes.get(guildId);

		if (running) return running;

		const started = refreshOnce(guildId).finally(() => {
			refreshes.delete(guildId);
		});

		refreshes.set(guildId, started);

		return started;
	};

	const settleRefresh = async (guildId: string) => {
		await refreshes.get(guildId)?.catch(() => {});
	};

	const revokeAtRyzome = async (guildId: string): Promise<RevokeOutcome> => {
		const grant = grants.find(guildId);

		if (!grant) return "nothing-to-revoke";

		const held = accessTokens.get(guildId);

		// The access token goes first: cancelling the refresh token also removes
		// the access tokens made from it, and Ryzome then no longer knows them.
		if (held) await oauth.revoke(held.token, "access_token").catch(() => {});

		const refreshToken = seal.open(guildId, grant.sealedRefreshToken);

		if (refreshToken === undefined) return "not-confirmed";

		try {
			await oauth.revoke(refreshToken, "refresh_token");

			return "revoked";
		} catch {
			return "not-confirmed";
		}
	};

	const report = (outcome: SignInOutcome, guildId?: string): SignInOutcome => {
		logger.info("sign_in", { outcome, guildId });

		return outcome;
	};

	return {
		status(guildId) {
			const grant = grants.find(guildId);

			if (!grant) return { state: "not-connected" };

			if (grant.state === "broken") return { state: "broken" };

			return {
				state: "connected",
				connectedAt: grant.connectedAt,
				scope: grant.scope,
			};
		},

		async accessToken(guildId) {
			const held = accessTokens.get(guildId);

			if (held && held.expiresAt - now() > ACCESS_TOKEN_MARGIN_MS) {
				return held.token;
			}

			return refresh(guildId);
		},

		forgetAccessToken(guildId) {
			accessTokens.delete(guildId);
		},

		startSignIn(guildId, memberId) {
			const started = pending.start(guildId, memberId);

			if (!started) {
				logger.info("sign_in", { outcome: "limited", guildId });

				return undefined;
			}

			logger.info("sign_in", { outcome: "started", guildId });

			return oauth.authorizeUrl(started.state, started.verifier);
		},

		async completeSignIn(query) {
			const [state, ...otherStates] = query.getAll("state");

			// Taken before anything else is looked at, so a link works once
			// whatever the rest of the request holds.
			const signIn =
				state !== undefined && otherStates.length === 0
					? pending.take(state)
					: undefined;

			if (!signIn) return report("expired");

			const { guildId } = signIn;
			const [issuer, ...otherIssuers] = query.getAll("iss");

			if (issuer !== oauth.issuer || otherIssuers.length > 0) {
				return report("wrong-issuer", guildId);
			}

			const [code, ...otherCodes] = query.getAll("code");

			if (query.has("error") || !code || otherCodes.length > 0) {
				return report("declined", guildId);
			}

			let issued: IssuedTokens;

			try {
				issued = await oauth.exchangeCode(code, signIn.verifier);
			} catch (cause) {
				logger.error("sign_in", {
					outcome: "exchange-failed",
					...failureFields(cause),
					guildId,
				});

				return "exchange-failed";
			}

			const complete = completeGrant(issued);

			if (!complete) {
				await discard(issued);

				return report("partial", guildId);
			}

			// With stories on record, the new sign-in must be able to open them.
			// Another account's sign-in would leave every older post unusable.
			const bundleId = stories.newestBundleId(guildId);

			if (bundleId !== undefined) {
				const account = await checkAccount(issued.accessToken, bundleId);

				if (account !== "same") {
					await discard(issued);

					return report(
						account === "different" ? "different-account" : "unverified",
						guildId,
					);
				}
			}

			await settleRefresh(guildId);

			const earlier = grants.find(guildId);

			// Only a token that is certainly unspent is sent for cancelling. A
			// spent one would take the new sign-in down with it.
			const earlierToken =
				earlier?.state === "connected"
					? seal.open(guildId, earlier.sealedRefreshToken)
					: undefined;

			try {
				grants.save({
					guildId,
					sealedRefreshToken: seal.seal(guildId, complete.refreshToken),
					keyVersion: TOKEN_KEY_VERSION,
					scope: complete.scope,
					connectedBy: signIn.memberId,
					connectedAt: new Date(now()).toISOString(),
				});
			} catch {
				await discard(issued);

				return report("storage-failed", guildId);
			}

			hold(guildId, issued);

			if (earlierToken !== undefined) {
				await oauth.revoke(earlierToken, "refresh_token").catch(() => {});
			}

			return report("connected", guildId);
		},

		async disconnect(guildId) {
			await settleRefresh(guildId);

			const outcome = await revokeAtRyzome(guildId);

			grants.remove(guildId);
			stories.forgetGuild(guildId);
			absences.clear(guildId);
			accessTokens.delete(guildId);
			pending.cancel(guildId);
			logger.info("disconnect", { outcome, guildId });

			return outcome;
		},

		async endGrant(guildId) {
			await settleRefresh(guildId);

			const outcome = await revokeAtRyzome(guildId);

			if (outcome === "revoked") {
				grants.remove(guildId);
				accessTokens.delete(guildId);
			}

			return outcome;
		},

		async keepAlive(guildId) {
			const grant = grants.find(guildId);

			if (grant?.state !== "connected") return;

			if (now() - Date.parse(grant.refreshedAt) < KEEP_ALIVE_AFTER_MS) return;

			// The refresh logs its own outcome.
			await refresh(guildId).catch(() => {});
		},
	};
}
