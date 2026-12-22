import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { vi } from "vitest";
import { createAbsenceStore } from "../absence-store.js";
import { type AccountCheck, createRyzomeConnection } from "../connection.js";
import { createGrantStore } from "../grant-store.js";
import { createLogger } from "../log.js";
import { openRecords } from "../records.js";
import {
	createRyzomeOAuth,
	REQUESTED_SCOPES,
	SCOPES_WITH_ASK,
} from "../ryzome-oauth.js";
import { openStoryStore } from "../story-store.js";
import { createTokenSeal } from "../token-seal.js";
import { GUILD_ID, MEMBER_ID, temporaryStorePath } from "./support.js";

// Every address, ID, key and token in this file is made up for the tests.
export const ISSUER = "https://auth.example/v1";

export const CLIENT_ID = "made-up-client-id";

export const CALLBACK_URL = "https://bot.example/oauth/callback";

export const FULL_SCOPE = REQUESTED_SCOPES.join(" ");

/** What Ryzome grants a copy that has `/ask` on. */
export const ASK_SCOPE = SCOPES_WITH_ASK.join(" ");

export const TOKEN_KEY = Buffer.alloc(32, 7);

export const OTHER_TOKEN_KEY = Buffer.alloc(32, 9);

export const START_TIME = Date.parse("2026-12-21T12:00:00.000Z");

export const ACCESS_TOKEN_SECONDS = 900;

/**
 * - `lost`: the request is handled and its answer never arrives.
 * - `unreachable`: the connection is refused, so nothing is handled.
 * - `unresolved`: the host's name does not resolve, so nothing is handled.
 * - a number: the request is answered with that status.
 */
type Failure = "lost" | "unreachable" | "unresolved" | 400 | 500;

interface SeenRequest {
	endpoint: string;
	fields: Record<string, string>;
}

interface Approval {
	code: string;
	state: string;
}

/** How the fake treats its next request. */
interface NextRequest {
	failure?: Failure;
	/** The request is handled at once. Its answer waits for this. */
	answerHeld?: Promise<void>;
}

/** What the fake grants at the next sign-in. A test changes it to grant less. */
interface NextGrant {
	scope: string | undefined;
	withRefreshToken: boolean;
}

/** A `fetch` failure the way Node reports one, with the system error as its cause. */
function fetchFailure(code: string, syscall: string): TypeError {
	return new TypeError("fetch failed", {
		cause: Object.assign(new Error(`${syscall} ${code}`), { code, syscall }),
	});
}

/**
 * Stands in for Ryzome's sign-in service, with its rules: a code works once
 * and only with its PKCE secret, a refresh token is replaced on every use,
 * and a spent refresh token that is sent again ends every token of the
 * sign-in.
 */
export function fakeSignInServer() {
	const requests: SeenRequest[] = [];
	const revoked: string[] = [];
	const codes = new Map<string, string>();
	const liveRefreshTokens = new Set<string>();
	const spentRefreshTokens = new Set<string>();
	let issued = 0;
	let approvals = 0;

	const next: NextRequest = {};

	/** While true, every request is refused before it is handled. */
	const outage = { on: false };

	const grant: NextGrant = { scope: FULL_SCOPE, withRefreshToken: true };

	const issue = () => {
		issued += 1;

		const refreshToken = `made-up-refresh-token-${issued}`;

		if (grant.withRefreshToken) liveRefreshTokens.add(refreshToken);

		return Response.json({
			access_token: `made-up-access-token-${issued}`,
			refresh_token: grant.withRefreshToken ? refreshToken : undefined,
			token_type: "Bearer",
			expires_in: ACCESS_TOKEN_SECONDS,
			scope: grant.scope,
		});
	};

	const refused = () =>
		Response.json({ error: "invalid_grant" }, { status: 400 });

	const answerToken = (fields: Record<string, string>): Response => {
		if (fields.grant_type === "authorization_code") {
			const challenge = codes.get(fields.code ?? "");

			const proof = createHash("sha256")
				.update(fields.code_verifier ?? "")
				.digest("base64url");

			codes.delete(fields.code ?? "");

			return challenge === proof ? issue() : refused();
		}

		const presented = fields.refresh_token ?? "";

		if (spentRefreshTokens.has(presented)) {
			liveRefreshTokens.clear();

			return refused();
		}

		if (!liveRefreshTokens.delete(presented)) return refused();

		spentRefreshTokens.add(presented);

		return issue();
	};

	const answer = (request: SeenRequest): Response => {
		if (request.endpoint === "revoke") {
			revoked.push(request.fields.token ?? "");
			liveRefreshTokens.delete(request.fields.token ?? "");

			return new Response(null, { status: 200 });
		}

		return answerToken(request.fields);
	};

	const send: typeof fetch = async (input, init) => {
		const failure = outage.on ? "unreachable" : next.failure;
		const { answerHeld } = next;

		next.failure = undefined;
		next.answerHeld = undefined;

		if (failure === "unreachable") {
			throw fetchFailure("ECONNREFUSED", "connect");
		}

		if (failure === "unresolved") {
			throw fetchFailure("ENOTFOUND", "getaddrinfo");
		}

		const request = {
			endpoint: String(input).slice(`${ISSUER}/oauth2/`.length),
			fields: Object.fromEntries(new URLSearchParams(String(init?.body))),
		};

		requests.push(request);

		if (failure === 400 || failure === 500) {
			return Response.json({ error: "refused" }, { status: failure });
		}

		const response = answer(request);

		if (failure === "lost") throw fetchFailure("UND_ERR_SOCKET", "read");

		await answerHeld;

		return response;
	};

	return {
		fetch: send,
		requests,
		revoked,
		grant,
		outage,
		/** Makes the next request fail in the given way. */
		failNext(failure: Failure) {
			next.failure = failure;
		},
		/**
		 * Handles the next request at once and keeps its answer back until the
		 * returned function is called: a call that is under way.
		 */
		holdNextAnswer(): () => void {
			let send = () => {};

			next.answerHeld = new Promise<void>((resolve) => {
				send = resolve;
			});

			return () => send();
		},
		/** What a person's approval of a sign-in link sends back to the callback. */
		approve(link: string): Approval {
			const query = new URL(link).searchParams;

			approvals += 1;

			const code = `made-up-code-${approvals}`;

			codes.set(code, query.get("code_challenge") ?? "");

			return { code, state: query.get("state") ?? "" };
		},
		requestsTo(endpoint: "token" | "revoke", grantType?: string) {
			return requests.filter(
				(request) =>
					request.endpoint === endpoint &&
					(grantType === undefined || request.fields.grant_type === grantType),
			);
		},
		isLive: (refreshToken: string) => liveRefreshTokens.has(refreshToken),
	};
}

export type FakeSignInServer = ReturnType<typeof fakeSignInServer>;

export interface FixtureOptions {
	path?: string;
	key?: Buffer;
	server?: FakeSignInServer;
	/** The scopes the copy asks for. The ones without `/ask` when left out. */
	scopes?: readonly string[];
}

/**
 * A connection wired the way the bot wires it: real stores in a temporary
 * file, a real seal, the fake sign-in service, and a clock the test moves.
 */
export function signInFixture(options: FixtureOptions = {}) {
	const path = options.path ?? temporaryStorePath();
	const server = options.server ?? fakeSignInServer();
	const logLines: string[] = [];
	const clock = { now: START_TIME };
	const stories = openStoryStore(path);
	const records = openRecords(path);
	const grants = createGrantStore(records);
	const absences = createAbsenceStore(records);
	const checkAccount = vi.fn<AccountCheck>().mockResolvedValue("same");

	const connection = createRyzomeConnection({
		grants,
		seal: createTokenSeal(options.key ?? TOKEN_KEY),
		oauth: createRyzomeOAuth({
			issuer: ISSUER,
			clientId: CLIENT_ID,
			callbackUrl: CALLBACK_URL,
			scopes: options.scopes,
			fetch: server.fetch,
		}),
		stories,
		absences,
		checkAccount,
		logger: createLogger((line) => logLines.push(line)),
		now: () => clock.now,
	});

	/** Runs connect, approves in the browser, and lands on the callback. */
	const signIn = async (guildId = GUILD_ID) => {
		const link = connection.startSignIn(guildId, MEMBER_ID);

		if (!link) throw new Error("Expected a sign-in link");

		const approval = server.approve(link);

		const outcome = await connection.completeSignIn(
			new URLSearchParams({ ...approval, iss: ISSUER }),
		);

		return { link, ...approval, outcome };
	};

	return {
		path,
		server,
		logLines,
		clock,
		stories,
		records,
		grants,
		absences,
		checkAccount,
		connection,
		signIn,
	};
}

/**
 * Lets everything that can run now run to its next wait. The stand-ins answer
 * without a timer, so one turn of the event loop is enough.
 */
export function quiet(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

/** Starts a sign-in and returns what the callback would receive, unsent. */
export function approvedSignIn(
	fixture: ReturnType<typeof signInFixture>,
	guildId = GUILD_ID,
) {
	const link = fixture.connection.startSignIn(guildId, MEMBER_ID);

	if (!link) throw new Error("Expected a sign-in link");

	return { link, ...fixture.server.approve(link) };
}

export function callbackQuery(fields: Record<string, string>): URLSearchParams {
	return new URLSearchParams({ iss: ISSUER, ...fields });
}

/** A made-up Discord application key, and the headers Discord would sign a body with. */
export function discordSigner() {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");

	const publicKeyHex = Buffer.from(
		publicKey.export({ format: "jwk" }).x ?? "",
		"base64url",
	).toString("hex");

	const headersFor = (body: string) => {
		const timestamp = String(Math.floor(Date.now() / 1000));

		return {
			"X-Signature-Ed25519": sign(
				null,
				Buffer.from(timestamp + body),
				privateKey,
			).toString("hex"),
			"X-Signature-Timestamp": timestamp,
		};
	};

	return { publicKeyHex, headersFor };
}
