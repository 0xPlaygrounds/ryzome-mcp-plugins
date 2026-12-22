import { type AddressInfo, createServer } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createRyzomeOAuth,
	neverLeftTheBot,
	OAuthError,
	SCOPES_WITH_ASK,
} from "../ryzome-oauth.js";
import { CALLBACK_URL, CLIENT_ID, ISSUER } from "./sign-in-support.js";

function oauthWith(send: typeof fetch) {
	return createRyzomeOAuth({
		issuer: ISSUER,
		clientId: CLIENT_ID,
		callbackUrl: CALLBACK_URL,
		fetch: send,
	});
}

async function failureOf(call: Promise<unknown>): Promise<OAuthError> {
	try {
		await call;
	} catch (cause) {
		if (cause instanceof OAuthError) return cause;
	}

	throw new Error("Expected an OAuthError");
}

/** A local port that nothing listens on: taken, then given back. */
async function closedPort(): Promise<number> {
	const server = createServer();

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

	// SAFETY: a server listening on a TCP port always reports an AddressInfo.
	const { port } = server.address() as AddressInfo;

	await new Promise((resolve) => server.close(resolve));

	return port;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("createRyzomeOAuth", () => {
	it("asks for documents and files alone, and for conversations and a run only when told to", () => {
		const scopeOf = (scopes?: readonly string[]) => {
			const oauth = createRyzomeOAuth({
				issuer: ISSUER,
				clientId: CLIENT_ID,
				callbackUrl: CALLBACK_URL,
				scopes,
			});

			return new URL(
				oauth.authorizeUrl("made-up-state", "made-up-verifier"),
			).searchParams.get("scope");
		};

		const withoutAsk =
			"openid profile email offline_access documents:read documents:write files:write";

		expect(scopeOf()).toBe(withoutAsk);
		expect(scopeOf(SCOPES_WITH_ASK)).toBe(
			`${withoutAsk} conversations:read conversations:write generation:run`,
		);
	});

	it("keeps Ryzome's answer out of the error when a call is refused", async () => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValue(
				Response.json(
					{ error: "invalid_grant", error_description: "made-up detail" },
					{ status: 400 },
				),
			);

		const error = await failureOf(
			oauthWith(send).refresh("made-up-refresh-token"),
		);

		expect(error).toMatchObject({
			operation: "refresh",
			status: 400,
			neverSent: false,
		});
		expect(error.message).not.toContain("made-up");
		expect(send.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
	});

	it("gives a call ten seconds, and counts no answer by then as a lost one", async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);

		// The limit is asked for in full and served short, so the test is quick.
		const limit = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => realTimeout(20));

		// Never answers, and gives up the way `fetch` does when its signal fires.
		const send: typeof fetch = (_input, init) =>
			new Promise((_resolve, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(init.signal?.reason),
				);
			});

		const oauth = oauthWith(send);

		for (const call of [
			oauth.refresh("made-up-refresh-token"),
			oauth.exchangeCode("made-up-code", "made-up-verifier"),
			oauth.revoke("made-up-refresh-token", "refresh_token"),
		]) {
			expect(await failureOf(call)).toMatchObject({
				status: 0,
				neverSent: false,
			});
		}

		expect(limit.mock.calls).toEqual([[10_000], [10_000], [10_000]]);
	});

	it("counts an answer it cannot read as a failed call", async () => {
		const send = vi
			.fn<typeof fetch>()
			.mockResolvedValue(Response.json({ access_token: "" }));

		const error = await failureOf(
			oauthWith(send).refresh("made-up-refresh-token"),
		);

		expect(error).toMatchObject({ operation: "refresh", neverSent: false });
	});
});

describe("neverLeftTheBot", () => {
	it("is true for a refused connection, as Node's own fetch reports it", async () => {
		const port = await closedPort();

		const cause = await fetch(`http://127.0.0.1:${port}/`).then(
			() => undefined,
			(cause: unknown) => cause,
		);

		expect(neverLeftTheBot(cause)).toBe(true);
	});

	it("is false for a timeout, a reset and anything it does not recognise", () => {
		const withCause = (code: string, syscall: string) =>
			new TypeError("fetch failed", {
				cause: Object.assign(new Error(code), { code, syscall }),
			});

		expect(neverLeftTheBot(withCause("ECONNRESET", "read"))).toBe(false);
		expect(neverLeftTheBot(withCause("ETIMEDOUT", "connect"))).toBe(false);
		expect(neverLeftTheBot(withCause("UND_ERR_SOCKET", "read"))).toBe(false);
		expect(neverLeftTheBot(new DOMException("timed out", "TimeoutError"))).toBe(
			false,
		);
		expect(neverLeftTheBot(new TypeError("fetch failed"))).toBe(false);
		expect(neverLeftTheBot(withCause("ENOTFOUND", "getaddrinfo"))).toBe(true);
	});
});
