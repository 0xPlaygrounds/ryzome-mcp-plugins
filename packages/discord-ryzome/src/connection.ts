import type { AbsenceStore } from "./absence-store.js";
import type { GrantStore } from "./grant-store.js";
import type { Logger } from "./log.js";
import {
	createPendingSignIns,
	type PendingSignIn,
	type PendingSignIns,
} from "./pending-sign-ins.js";
import {
	type IssuedTokens,
	OAuthError,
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
	/** Ryzome granted more than the bot asked for. */
	| "excess"
	/** The account that signed in does not own this server's stories. */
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

/**
 * Whether the account behind a fresh access token owns one of the server's
 * story bundles. Being able to read it is not enough.
 */
export type AccountCheck = (
	accessToken: string,
	bundleId: string,
) => Promise<"same" | "different" | "unknown">;

export interface RyzomeConnection {
	status(guildId: string): ConnectionStatus;
	/**
	 * A current access token for the server, refreshed first when needed. While
	 * the server's sign-in is being stored or cancelled it waits, and answers
	 * for the sign-in that is in place afterwards. Throws `NotConnectedError`
	 * or `RyzomeUnreachableError`.
	 */
	accessToken(guildId: string): Promise<string>;
	/**
	 * A number that changes whenever a sign-in is stored for the server or the
	 * server's records are deleted. Work that began under one sign-in compares
	 * it before it records anything, so nothing is recorded for a sign-in that
	 * has ended since.
	 */
	generation(guildId: string): number;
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
	 * A sign-in link that is open stops working at once.
	 */
	disconnect(guildId: string): Promise<RevokeOutcome>;
	/**
	 * Cancels the sign-in at Ryzome and deletes the grant, keeping the story
	 * records. The grant is kept when Ryzome did not confirm, so it can be
	 * tried again.
	 */
	endGrant(guildId: string): Promise<RevokeOutcome>;
	/**
	 * Refreshes a grant that has not been refreshed for a week. A grant that
	 * was approved under other permissions than this copy asks for is ended
	 * instead.
	 */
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
 * How the scopes Ryzome granted compare with the ones the bot asks for. Only
 * exactly those are kept: fewer cannot do the work, and more is access nobody
 * was asked to approve.
 */
function grantedScopes(
	scope: string,
	wanted: readonly string[],
): "exact" | "partial" | "excess" {
	const granted = new Set(scope.split(" "));

	if (!wanted.every((name) => granted.has(name))) return "partial";

	return granted.size === wanted.length ? "exact" : "excess";
}

/**
 * The parts of a grant the bot keeps, or why it keeps nothing. A grant is
 * partial when a scope is missing, none is named, or there is no refresh
 * token.
 */
function completeGrant(
	issued: IssuedTokens,
	wanted: readonly string[],
): CompleteGrant | "partial" | "excess" {
	const { refreshToken, scope } = issued;

	if (refreshToken === undefined || scope === undefined) return "partial";

	const granted = grantedScopes(scope, wanted);

	return granted === "exact" ? { refreshToken, scope } : granted;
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
 *
 * Finishing a sign-in, disconnecting and ending a grant take turns for each
 * server, in the order they were asked for. So none of them sees a grant that
 * another is halfway through storing or removing. A turn waits for the
 * refresh that was running when it began, and no refresh starts until the
 * turns have ended: a token refreshed while it is being cancelled would leave
 * its replacement alive at Ryzome with nobody holding it.
 *
 * The scopes the bot asks for depend on its settings. A stored grant that was
 * approved under another set is never used: its first refresh cancels it at
 * Ryzome instead, and someone signs in again.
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
	const generations = new Map<string, number>();

	/** From here on, work that began under the earlier sign-in records nothing. */
	const startGeneration = (guildId: string) => {
		generations.set(guildId, (generations.get(guildId) ?? 0) + 1);
	};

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

		// The grant was approved under other permissions than this copy asks
		// for, because a setting changed since. Its token is unspent, so it can
		// be cancelled, and nobody gets access they were not asked to approve.
		if (grantedScopes(grant.scope, oauth.scopes) !== "exact") {
			const notCancelled = await oauth
				.revoke(refreshToken, "refresh_token")
				.then(
					() => undefined,
					(cause: unknown) => failureFields(cause),
				);

			grants.markBroken(guildId);

			// Without Ryzome's confirmation the earlier sign-in may still work
			// there, with the permissions it was approved under. The line has to
			// say so, because nothing else will.
			logger.error("grant_refresh", {
				outcome: "broken",
				...notCancelled,
				stage: notCancelled
					? "other-permissions:cancel-not-confirmed"
					: "other-permissions",
				guildId,
			});

			throw new NotConnectedError();
		}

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

		// A refresh brings back the permissions the grant had. Fewer means the
		// approval was narrowed at Ryzome, and more was never asked for. Either
		// way the new tokens are cancelled and someone signs in again.
		if (
			issued.scope !== undefined &&
			grantedScopes(issued.scope, oauth.scopes) !== "exact"
		) {
			await discard(issued);
			grants.markBroken(guildId);
			logger.error("grant_refresh", {
				outcome: "broken",
				stage: "scope",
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

	const turns = new Map<string, Promise<void>>();

	/** Runs a change to one server's sign-in once every earlier one has ended. */
	const inTurn = <Result>(
		guildId: string,
		change: () => Promise<Result>,
	): Promise<Result> => {
		const result = (turns.get(guildId) ?? Promise.resolve()).then(change);

		// What the next change waits on. It never fails, whatever this one did.
		const ended = result
			.then(
				() => {},
				() => {},
			)
			.then(() => {
				if (turns.get(guildId) === ended) turns.delete(guildId);
			});

		turns.set(guildId, ended);

		return result;
	};

	/**
	 * Runs `next` once no change to the server's sign-in is under way or
	 * waiting. The last look and `next` happen in one step, so a change cannot
	 * begin between them, and a refresh that `next` starts is one the following
	 * change will wait for.
	 */
	const afterTurns = async <Result>(
		guildId: string,
		next: () => Result,
	): Promise<Awaited<Result>> => {
		for (
			let turn = turns.get(guildId);
			turn !== undefined;
			turn = turns.get(guildId)
		) {
			await turn;
		}

		return await next();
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

	/** Trades the code for tokens and stores the grant, when everything holds. */
	const finishSignIn = async (
		signIn: PendingSignIn,
		code: string,
	): Promise<SignInOutcome> => {
		const { guildId } = signIn;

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

		const complete = completeGrant(issued, oauth.scopes);

		if (complete === "partial" || complete === "excess") {
			await discard(issued);

			return report(complete, guildId);
		}

		// With stories on record, the new sign-in must come from the account
		// that owns them. Another account's sign-in would leave every older
		// post unusable. Nothing of the earlier sign-in is touched until this
		// has passed.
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

		// A story that was recorded while the account was being checked has not
		// been checked itself. The person signs in again, and then it is.
		if (stories.newestBundleId(guildId) !== bundleId) {
			await discard(issued);

			return report("unverified", guildId);
		}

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

		startGeneration(guildId);
		hold(guildId, issued);

		if (earlierToken !== undefined) {
			await oauth.revoke(earlierToken, "refresh_token").catch(() => {});
		}

		return report("connected", guildId);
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

		accessToken(guildId) {
			return afterTurns(guildId, () => {
				const held = accessTokens.get(guildId);

				if (held && held.expiresAt - now() > ACCESS_TOKEN_MARGIN_MS) {
					return held.token;
				}

				return refresh(guildId);
			});
		},

		generation(guildId) {
			return generations.get(guildId) ?? 0;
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

			// Nothing is logged for a link the bot does not know. Anyone can send
			// such a request, as often as they like.
			if (!signIn) return "expired";

			const { guildId } = signIn;
			const [issuer, ...otherIssuers] = query.getAll("iss");

			if (issuer !== oauth.issuer || otherIssuers.length > 0) {
				return report("wrong-issuer", guildId);
			}

			const [code, ...otherCodes] = query.getAll("code");

			if (query.has("error") || !code || otherCodes.length > 0) {
				return report("declined", guildId);
			}

			// From here on the sign-in has its turn. A disconnect asked for later
			// waits for it, and then removes what it stored.
			return inTurn(guildId, () => finishSignIn(signIn, code));
		},

		disconnect(guildId) {
			// A link that is open now stops working now, not when the turn comes.
			pending.cancel(guildId);

			return inTurn(guildId, async () => {
				await settleRefresh(guildId);

				const outcome = await revokeAtRyzome(guildId);

				grants.remove(guildId);
				stories.forgetGuild(guildId);
				startGeneration(guildId);
				absences.clear(guildId);
				accessTokens.delete(guildId);
				logger.info("disconnect", { outcome, guildId });

				return outcome;
			});
		},

		endGrant(guildId) {
			return inTurn(guildId, async () => {
				await settleRefresh(guildId);

				const outcome = await revokeAtRyzome(guildId);

				if (outcome === "revoked") {
					grants.remove(guildId);
					accessTokens.delete(guildId);
				}

				return outcome;
			});
		},

		async keepAlive(guildId) {
			await afterTurns(guildId, async () => {
				const grant = grants.find(guildId);

				if (grant?.state !== "connected") return;

				const due =
					now() - Date.parse(grant.refreshedAt) >= KEEP_ALIVE_AFTER_MS;

				// A grant approved under other permissions is not left waiting for
				// its first use. The refresh ends it.
				if (!due && grantedScopes(grant.scope, oauth.scopes) === "exact") {
					return;
				}

				// The refresh logs its own outcome.
				await refresh(guildId).catch(() => {});
			});
		},
	};
}
