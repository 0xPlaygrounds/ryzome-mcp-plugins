import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * What the bot asks for: documents and files, and nothing else Ryzome offers.
 * Ryzome requires the three identity scopes of every API client, and
 * `offline_access` is what makes it issue a refresh token. The bot never reads
 * or stores the name or email that the identity scopes allow.
 */
export const REQUESTED_SCOPES = [
	"openid",
	"profile",
	"email",
	"offline_access",
	"documents:read",
	"documents:write",
	"files:write",
] as const;

/**
 * What `/ask` needs on top, asked for only while that command is on: a
 * conversation to put the question in, and a run of Ryzome's AI.
 */
export const ASK_SCOPES = [
	"conversations:read",
	"conversations:write",
	"generation:run",
] as const;

export const SCOPES_WITH_ASK = [...REQUESTED_SCOPES, ...ASK_SCOPES] as const;

const REQUEST_TIMEOUT_MS = 10_000;

export type OAuthOperation = "exchangeCode" | "refresh" | "revoke";

export type RevocableToken = "access_token" | "refresh_token";

/** Carries the failing call and its status. Ryzome's response body is not kept. */
export class OAuthError extends Error {
	readonly operation: OAuthOperation;
	/** HTTP status, or 0 when the request got no response. */
	readonly status: number;
	/**
	 * True only when the request provably never left the bot: the host's name
	 * did not resolve, or the connection was refused. A token sent in such a
	 * request has not been used.
	 */
	readonly neverSent: boolean;

	constructor(operation: OAuthOperation, status: number, neverSent = false) {
		super(`Ryzome sign-in ${operation} failed with status ${status}`);
		this.name = "OAuthError";
		this.operation = operation;
		this.status = status;
		this.neverSent = neverSent;
	}
}

export interface IssuedTokens {
	accessToken: string;
	/** Absent when the grant does not include offline access. */
	refreshToken: string | undefined;
	expiresInSeconds: number;
	/** The scopes Ryzome granted, which can be fewer than the bot asked for. */
	scope: string | undefined;
}

export interface RyzomeOAuth {
	readonly issuer: string;
	/** The scopes this copy asks for at every sign-in. */
	readonly scopes: readonly string[];
	/** The address a person opens to sign in and approve the bot. */
	authorizeUrl(state: string, verifier: string): string;
	exchangeCode(code: string, verifier: string): Promise<IssuedTokens>;
	/** Trades a refresh token for new tokens. Ryzome spends the old one. */
	refresh(refreshToken: string): Promise<IssuedTokens>;
	revoke(token: string, kind: RevocableToken): Promise<void>;
}

export interface RyzomeOAuthSettings {
	issuer: string;
	clientId: string;
	callbackUrl: string;
	/** The scopes to ask for. `REQUESTED_SCOPES` when left out. */
	scopes?: readonly string[];
	fetch?: typeof fetch;
}

const tokenResponseSchema = z.object({
	access_token: z.string().min(1),
	refresh_token: z.string().min(1).optional(),
	token_type: z.string().regex(/^bearer$/i),
	expires_in: z.number().positive(),
	scope: z.string().optional(),
});

const systemFailureSchema = z.object({ code: z.string(), syscall: z.string() });

/**
 * How `fetch` reports a request that failed before a response: the reason is
 * one system error, or several when more than one address was tried.
 */
const fetchFailureSchema = z.object({
	cause: z.union([
		z.object({ errors: z.array(systemFailureSchema).min(1) }),
		systemFailureSchema,
	]),
});

function failedBeforeSending(failure: z.infer<typeof systemFailureSchema>) {
	const { code, syscall } = failure;

	if (syscall === "getaddrinfo") {
		return code === "ENOTFOUND" || code === "EAI_AGAIN";
	}

	return syscall === "connect" && code === "ECONNREFUSED";
}

/**
 * Whether a failed request provably never left the bot. Only a name that did
 * not resolve and a refused connection count: both happen before a single byte
 * is written. A timeout, a reset and everything else stay ambiguous.
 */
export function neverLeftTheBot(cause: unknown): boolean {
	const failure = fetchFailureSchema.safeParse(cause);

	if (!failure.success) return false;

	const reason = failure.data.cause;

	return "errors" in reason
		? reason.errors.every(failedBeforeSending)
		: failedBeforeSending(reason);
}

/**
 * The calls to Ryzome's sign-in service: authorization code with PKCE, as a
 * public client with no secret. No call is retried here.
 */
export function createRyzomeOAuth(settings: RyzomeOAuthSettings): RyzomeOAuth {
	const send = settings.fetch ?? fetch;
	const { issuer, clientId, callbackUrl } = settings;
	const scopes = settings.scopes ?? REQUESTED_SCOPES;

	const post = async (
		operation: OAuthOperation,
		endpoint: "token" | "revoke",
		fields: Record<string, string>,
	): Promise<Response> => {
		let response: Response;

		try {
			response = await send(`${issuer}/oauth2/${endpoint}`, {
				method: "POST",
				body: new URLSearchParams(fields),
				redirect: "error",
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (cause) {
			throw new OAuthError(operation, 0, neverLeftTheBot(cause));
		}

		if (!response.ok) {
			await response.body?.cancel().catch(() => undefined);

			throw new OAuthError(operation, response.status);
		}

		return response;
	};

	const issue = async (
		operation: "exchangeCode" | "refresh",
		fields: Record<string, string>,
	): Promise<IssuedTokens> => {
		const response = await post(operation, "token", fields);

		const tokens = tokenResponseSchema.safeParse(
			await response.json().catch(() => undefined),
		);

		// An answer that cannot be read is a lost answer.
		if (!tokens.success) throw new OAuthError(operation, response.status);

		return {
			accessToken: tokens.data.access_token,
			refreshToken: tokens.data.refresh_token,
			expiresInSeconds: tokens.data.expires_in,
			scope: tokens.data.scope,
		};
	};

	return {
		issuer,
		scopes,

		authorizeUrl(state, verifier) {
			const url = new URL(`${issuer}/oauth2/authorize`);

			url.search = new URLSearchParams({
				response_type: "code",
				prompt: "consent",
				client_id: clientId,
				redirect_uri: callbackUrl,
				scope: scopes.join(" "),
				state,
				code_challenge_method: "S256",
				code_challenge: createHash("sha256")
					.update(verifier)
					.digest("base64url"),
			}).toString();

			return url.href;
		},

		exchangeCode: (code, verifier) =>
			issue("exchangeCode", {
				grant_type: "authorization_code",
				client_id: clientId,
				redirect_uri: callbackUrl,
				code,
				code_verifier: verifier,
			}),

		refresh: (refreshToken) =>
			issue("refresh", {
				grant_type: "refresh_token",
				client_id: clientId,
				refresh_token: refreshToken,
			}),

		async revoke(token, kind) {
			const response = await post("revoke", "revoke", {
				client_id: clientId,
				token,
				token_type_hint: kind,
			});

			await response.body?.cancel().catch(() => undefined);
		},
	};
}
