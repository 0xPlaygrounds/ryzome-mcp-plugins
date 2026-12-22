import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	KEEP_ALIVE_AFTER_MS,
	NotConnectedError,
	RyzomeUnreachableError,
} from "../connection.js";
import { SIGN_IN_LIFETIME_MS, SIGN_INS_PER_HOUR } from "../pending-sign-ins.js";
import { REQUESTED_SCOPES, SCOPES_WITH_ASK } from "../ryzome-oauth.js";
import {
	ACCESS_TOKEN_SECONDS,
	ASK_SCOPE,
	approvedSignIn,
	CALLBACK_URL,
	CLIENT_ID,
	callbackQuery,
	FULL_SCOPE,
	ISSUER,
	OTHER_TOKEN_KEY,
	quiet,
	START_TIME,
	signInFixture,
} from "./sign-in-support.js";
import {
	BUNDLE_ID,
	GUILD_ID,
	MEMBER_ID,
	OTHER_GUILD_ID,
	OTHER_THREAD_ID,
	STORY_THREAD_ID,
} from "./support.js";

const TOKEN_LIFE_MS = ACCESS_TOKEN_SECONDS * 1000;

/** A second made-up bundle, for a story opened after the first. */
const OTHER_BUNDLE_ID = "b".repeat(24);

/** Everything SQLite keeps for the store, read as raw bytes. */
function storedBytes(path: string): Buffer {
	const folder = dirname(path);

	return Buffer.concat(
		readdirSync(folder).map((name) => readFileSync(join(folder, name))),
	);
}

describe("signing in", () => {
	it("connects the server, without a client secret, and keeps the tokens out of the file", async () => {
		const fixture = signInFixture();
		const { link, outcome } = await fixture.signIn();
		const [exchange] = fixture.server.requestsTo("token", "authorization_code");

		expect(outcome).toBe("connected");
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "connected",
			connectedAt: new Date(START_TIME).toISOString(),
			scope: FULL_SCOPE,
		});
		expect(Object.fromEntries(new URL(link).searchParams)).toMatchObject({
			response_type: "code",
			prompt: "consent",
			client_id: CLIENT_ID,
			redirect_uri: CALLBACK_URL,
			scope: FULL_SCOPE,
			code_challenge_method: "S256",
		});
		expect(exchange?.fields).toMatchObject({
			client_id: CLIENT_ID,
			redirect_uri: CALLBACK_URL,
		});
		expect(exchange?.fields).not.toHaveProperty("client_secret");

		// The access token is held in memory, so this needs no refresh.
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-1",
		);
		expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);

		const bytes = storedBytes(fixture.path);

		expect(bytes.includes("made-up-refresh-token")).toBe(false);
		expect(bytes.includes("made-up-access-token")).toBe(false);
		expect(bytes.includes(GUILD_ID)).toBe(true);
	});

	it("lets a sign-in link finish once", async () => {
		const fixture = signInFixture();
		const first = await fixture.signIn();

		const replay = await fixture.connection.completeSignIn(
			callbackQuery({ code: "made-up-code-replayed", state: first.state }),
		);

		expect(replay).toBe("expired");
		expect(fixture.server.requestsTo("token")).toHaveLength(1);
	});

	it("refuses a link older than ten minutes, and one replaced by a newer link", async () => {
		const fixture = signInFixture();
		const old = approvedSignIn(fixture);

		fixture.clock.now += SIGN_IN_LIFETIME_MS;

		expect(
			await fixture.connection.completeSignIn(
				callbackQuery({ code: old.code, state: old.state }),
			),
		).toBe("expired");

		const replaced = approvedSignIn(fixture);

		approvedSignIn(fixture);

		expect(
			await fixture.connection.completeSignIn(
				callbackQuery({ code: replaced.code, state: replaced.state }),
			),
		).toBe("expired");

		expect(fixture.server.requests).toEqual([]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
	});

	it("refuses a callback that does not name Ryzome's own sign-in service, and spends its link", async () => {
		const fixture = signInFixture();

		const queries = [
			(code: string, state: string) =>
				new URLSearchParams({
					code,
					state,
					iss: "https://auth.other.example/v1",
				}),
			(code: string, state: string) => new URLSearchParams({ code, state }),
			(code: string, state: string) =>
				new URLSearchParams([
					["code", code],
					["state", state],
					["iss", ISSUER],
					["iss", ISSUER],
				]),
		];

		for (const query of queries) {
			const { code, state } = approvedSignIn(fixture);

			expect(await fixture.connection.completeSignIn(query(code, state))).toBe(
				"wrong-issuer",
			);
			expect(
				await fixture.connection.completeSignIn(callbackQuery({ code, state })),
			).toBe("expired");
		}

		expect(fixture.server.requests).toEqual([]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
	});

	it("connects only the server the link was made for, whatever the callback names", async () => {
		const fixture = signInFixture();
		const { code, state } = approvedSignIn(fixture, OTHER_GUILD_ID);

		const outcome = await fixture.connection.completeSignIn(
			callbackQuery({ code, state, guild_id: GUILD_ID }),
		);

		expect(outcome).toBe("connected");
		expect(fixture.connection.status(OTHER_GUILD_ID).state).toBe("connected");
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
		await expect(
			fixture.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
	});

	it.each([
		{
			when: "a scope is missing",
			grant: { scope: FULL_SCOPE.replace(" files:write", "") },
			cancelled: ["made-up-access-token-1", "made-up-refresh-token-1"],
		},
		{
			when: "no scope is named",
			grant: { scope: undefined },
			cancelled: ["made-up-access-token-1", "made-up-refresh-token-1"],
		},
		{
			when: "there is no refresh token",
			grant: { withRefreshToken: false },
			cancelled: ["made-up-access-token-1"],
		},
	])(
		"refuses a partial approval when $when, and cancels what it was given",
		async ({ grant, cancelled }) => {
			const fixture = signInFixture();

			Object.assign(fixture.server.grant, grant);

			const { outcome } = await fixture.signIn();

			expect(outcome).toBe("partial");
			expect(fixture.server.revoked).toEqual(cancelled);
			expect(fixture.connection.status(GUILD_ID)).toEqual({
				state: "not-connected",
			});
		},
	);

	it("refuses a grant with more permissions than it asked for, at sign-in and at a refresh, and cancels it", async () => {
		const fixture = signInFixture();
		const more = `${FULL_SCOPE} made-up:extra`;

		fixture.server.grant.scope = more;

		expect((await fixture.signIn()).outcome).toBe("excess");
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-1",
			"made-up-refresh-token-1",
		]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});

		fixture.server.grant.scope = FULL_SCOPE;
		await fixture.signIn();
		fixture.server.grant.scope = more;
		fixture.clock.now += TOKEN_LIFE_MS;

		await expect(
			fixture.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(fixture.server.revoked.slice(2)).toEqual([
			"made-up-access-token-3",
			"made-up-refresh-token-3",
		]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({ state: "broken" });
	});

	it("stores nothing when the person declines or Ryzome refuses the code", async () => {
		const fixture = signInFixture();
		const declined = approvedSignIn(fixture);

		expect(
			await fixture.connection.completeSignIn(
				callbackQuery({ error: "access_denied", state: declined.state }),
			),
		).toBe("declined");
		expect(fixture.server.requests).toEqual([]);

		const refused = approvedSignIn(fixture);

		fixture.server.failNext(400);

		expect(
			await fixture.connection.completeSignIn(
				callbackQuery({ code: refused.code, state: refused.state }),
			),
		).toBe("exchange-failed");
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
	});

	it("gives a server at most five sign-in links an hour", () => {
		const fixture = signInFixture();

		for (let link = 1; link <= SIGN_INS_PER_HOUR; link += 1) {
			expect(fixture.connection.startSignIn(GUILD_ID, MEMBER_ID)).toBeDefined();
		}

		expect(fixture.connection.startSignIn(GUILD_ID, MEMBER_ID)).toBeUndefined();
		expect(
			fixture.connection.startSignIn(OTHER_GUILD_ID, MEMBER_ID),
		).toBeDefined();

		fixture.clock.now += 60 * 60_000;

		expect(fixture.connection.startSignIn(GUILD_ID, MEMBER_ID)).toBeDefined();
	});

	it("refuses a sign-in by an account that does not own the server's stories, and leaves the working one alone", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		for (const [answer, expected] of [
			["different", "different-account"],
			["unknown", "unverified"],
		] as const) {
			fixture.checkAccount.mockResolvedValueOnce(answer);

			expect((await fixture.signIn()).outcome).toBe(expected);
		}

		expect(fixture.checkAccount).toHaveBeenCalledWith(
			"made-up-access-token-2",
			BUNDLE_ID,
		);
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-2",
			"made-up-refresh-token-2",
			"made-up-access-token-3",
			"made-up-refresh-token-3",
		]);

		// The earlier sign-in still stands.
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-1",
		);
		expect(fixture.server.isLive("made-up-refresh-token-1")).toBe(true);
	});

	it("refuses a sign-in when a story is recorded while its account is being checked, and leaves the working one alone", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});

		let answerCheck = (_answer: "same") => {};

		fixture.checkAccount.mockReturnValueOnce(
			new Promise((resolve) => {
				answerCheck = resolve;
			}),
		);

		const signedIn = fixture.signIn();

		await vi.waitFor(() => expect(fixture.checkAccount).toHaveBeenCalled());

		// A story opened under the working sign-in is recorded now. The check
		// that is under way asked about the story before it.
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: OTHER_THREAD_ID,
			bundleId: OTHER_BUNDLE_ID,
		});
		answerCheck("same");

		expect((await signedIn).outcome).toBe("unverified");
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-2",
			"made-up-refresh-token-2",
		]);
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-1",
		);
		expect(fixture.server.isLive("made-up-refresh-token-1")).toBe(true);
	});

	it("on a new sign-in, cancels the earlier refresh token once the new one is stored", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		await fixture.signIn();

		expect(fixture.server.revoked).toEqual(["made-up-refresh-token-1"]);
		expect(fixture.server.isLive("made-up-refresh-token-2")).toBe(true);
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-2",
		);
	});

	it("cancels the tokens of a sign-in it could not store, and leaves the working one alone", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		vi.spyOn(fixture.grants, "save").mockImplementationOnce(() => {
			throw new Error("made-up disk failure");
		});

		expect((await fixture.signIn()).outcome).toBe("storage-failed");
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-2",
			"made-up-refresh-token-2",
		]);
		expect(fixture.server.isLive("made-up-refresh-token-1")).toBe(true);
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-1",
		);
	});

	it("waits for a refresh under way, then replaces the grant that refresh stored", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.clock.now += TOKEN_LIFE_MS;

		const answerRefresh = fixture.server.holdNextAnswer();
		const refreshed = fixture.connection.accessToken(GUILD_ID);
		const signedIn = fixture.signIn();

		await quiet();
		answerRefresh();

		expect(await refreshed).toBe("made-up-access-token-2");
		expect((await signedIn).outcome).toBe("connected");
		expect(fixture.connection.status(GUILD_ID).state).toBe("connected");
		// The token the refresh brought is cancelled. The spent one is sent nowhere.
		expect(fixture.server.revoked).toEqual(["made-up-refresh-token-2"]);
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-3",
		);
	});
});

describe("refreshing", () => {
	it("refreshes once for callers that arrive together, and stores the new refresh token", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		// Inside the last minute of the access token's life.
		fixture.clock.now += TOKEN_LIFE_MS - 30_000;

		const tokens = await Promise.all([
			fixture.connection.accessToken(GUILD_ID),
			fixture.connection.accessToken(GUILD_ID),
		]);

		const refreshes = () =>
			fixture.server
				.requestsTo("token", "refresh_token")
				.map((request) => request.fields.refresh_token);

		expect(tokens).toEqual([
			"made-up-access-token-2",
			"made-up-access-token-2",
		]);
		expect(refreshes()).toEqual(["made-up-refresh-token-1"]);

		// A fresh start reads the file: it must hold the token Ryzome gave last.
		const restarted = signInFixture({
			path: fixture.path,
			server: fixture.server,
		});

		expect(await restarted.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-3",
		);
		expect(refreshes()).toEqual([
			"made-up-refresh-token-1",
			"made-up-refresh-token-2",
		]);
		expect(storedBytes(fixture.path).includes("made-up-refresh-token")).toBe(
			false,
		);
	});

	it.each(["lost", 500, 400] as const)(
		"ends the sign-in after a refresh that failed (%s), and never sends that token again",
		async (failure) => {
			const fixture = signInFixture();

			await fixture.signIn();
			fixture.clock.now += TOKEN_LIFE_MS;
			fixture.server.failNext(failure);

			await expect(
				fixture.connection.accessToken(GUILD_ID),
			).rejects.toBeInstanceOf(NotConnectedError);
			expect(fixture.connection.status(GUILD_ID)).toEqual({ state: "broken" });

			await expect(
				fixture.connection.accessToken(GUILD_ID),
			).rejects.toBeInstanceOf(NotConnectedError);
			expect(fixture.server.requestsTo("token", "refresh_token")).toHaveLength(
				1,
			);
		},
	);

	it.each(["unreachable", "unresolved"] as const)(
		"keeps the sign-in when a refresh never left the bot (%s)",
		async (failure) => {
			const fixture = signInFixture();

			await fixture.signIn();
			fixture.clock.now += TOKEN_LIFE_MS;
			fixture.server.failNext(failure);

			await expect(
				fixture.connection.accessToken(GUILD_ID),
			).rejects.toBeInstanceOf(RyzomeUnreachableError);
			expect(fixture.connection.status(GUILD_ID).state).toBe("connected");
			expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
				"made-up-access-token-2",
			);
		},
	);

	it("treats a sign-in found mid-refresh at start as ended", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		// A stop between sending the token and storing the answer leaves this mark.
		fixture.grants.claimForRefresh(GUILD_ID);

		const restarted = signInFixture({
			path: fixture.path,
			server: fixture.server,
		});

		expect(restarted.connection.status(GUILD_ID)).toEqual({ state: "broken" });
		await expect(
			restarted.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);
	});

	it("ends the sign-in, sending nothing, when the stored token was changed or moved to another server", async () => {
		const changed = signInFixture();

		await changed.signIn();

		const sealed = Buffer.from(
			changed.grants.find(GUILD_ID)?.sealedRefreshToken ?? [],
		);

		sealed[sealed.length - 1] ^= 1;
		changed.records
			.prepare("UPDATE grants SET sealed_refresh_token = ?")
			.run(sealed);

		const moved = signInFixture();

		await moved.signIn(OTHER_GUILD_ID);
		moved.records.prepare("UPDATE grants SET guild_id = ?").run(GUILD_ID);

		for (const fixture of [changed, moved]) {
			fixture.clock.now += TOKEN_LIFE_MS;

			await expect(
				fixture.connection.accessToken(GUILD_ID),
			).rejects.toBeInstanceOf(NotConnectedError);
			expect(fixture.connection.status(GUILD_ID)).toEqual({ state: "broken" });
			expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);
		}
	});

	it("ends the sign-in, sending nothing, when the key is not the one that sealed the token", async () => {
		const fixture = signInFixture();

		await fixture.signIn();

		const otherKey = signInFixture({
			path: fixture.path,
			server: fixture.server,
			key: OTHER_TOKEN_KEY,
		});

		await expect(
			otherKey.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(otherKey.connection.status(GUILD_ID)).toEqual({ state: "broken" });
		expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);
	});

	it("after an ended sign-in, a new one sends the old token nowhere", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.clock.now += TOKEN_LIFE_MS;
		fixture.server.failNext("lost");
		await fixture.connection.accessToken(GUILD_ID).catch(() => {});

		expect((await fixture.signIn()).outcome).toBe("connected");

		// The old token may be spent. Sent again, it would end the new sign-in.
		expect(fixture.server.revoked).toEqual([]);
		expect(fixture.server.isLive("made-up-refresh-token-3")).toBe(true);
	});

	it("ends the sign-in and cancels the new tokens when a refresh cannot be stored", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.clock.now += TOKEN_LIFE_MS;
		vi.spyOn(fixture.grants, "completeRefresh").mockImplementationOnce(() => {
			throw new Error("made-up disk failure");
		});

		await expect(
			fixture.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-2",
			"made-up-refresh-token-2",
		]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({ state: "broken" });
	});

	it("refreshes an idle sign-in once a week has passed, and not before", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.clock.now += KEEP_ALIVE_AFTER_MS - 1000;
		await fixture.connection.keepAlive(GUILD_ID);

		expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);

		fixture.clock.now += 1000;
		await fixture.connection.keepAlive(GUILD_ID);
		await fixture.connection.keepAlive(GUILD_ID);

		expect(fixture.server.requestsTo("token", "refresh_token")).toHaveLength(1);
	});
});

describe("a copy that asks for other permissions", () => {
	it("with /ask on, asks for the three scopes on top and keeps a grant with exactly all ten", async () => {
		const fixture = signInFixture({ scopes: SCOPES_WITH_ASK });

		fixture.server.grant.scope = ASK_SCOPE;

		const { link, outcome } = await fixture.signIn();

		expect(new URL(link).searchParams.get("scope")).toBe(
			`${FULL_SCOPE} conversations:read conversations:write generation:run`,
		);
		expect(outcome).toBe("connected");
		expect(fixture.connection.status(GUILD_ID)).toMatchObject({
			state: "connected",
			scope: ASK_SCOPE,
		});
	});

	it("with /ask on, refuses a grant without the three scopes and cancels it", async () => {
		const fixture = signInFixture({ scopes: SCOPES_WITH_ASK });

		// What Ryzome grants when the person unticks them, or the app lacks them.
		fixture.server.grant.scope = FULL_SCOPE;

		expect((await fixture.signIn()).outcome).toBe("partial");
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-1",
			"made-up-refresh-token-1",
		]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
	});

	it.each([
		{
			change: "turned on",
			before: REQUESTED_SCOPES,
			after: SCOPES_WITH_ASK,
		},
		{
			change: "turned off",
			before: SCOPES_WITH_ASK,
			after: REQUESTED_SCOPES,
		},
	])(
		"ends a sign-in approved before /ask was $change, at the hourly check, without using it",
		async ({ before, after }) => {
			const earlier = signInFixture({ scopes: before });

			earlier.server.grant.scope = before.join(" ");
			await earlier.signIn();

			const restarted = signInFixture({
				path: earlier.path,
				server: earlier.server,
				scopes: after,
			});

			await restarted.connection.keepAlive(GUILD_ID);

			// Cancelled at Ryzome, and never traded for new tokens.
			expect(earlier.server.requestsTo("token", "refresh_token")).toEqual([]);
			expect(earlier.server.revoked).toEqual(["made-up-refresh-token-1"]);
			expect(earlier.server.isLive("made-up-refresh-token-1")).toBe(false);
			expect(restarted.connection.status(GUILD_ID)).toEqual({
				state: "broken",
			});
			await expect(
				restarted.connection.accessToken(GUILD_ID),
			).rejects.toBeInstanceOf(NotConnectedError);
			expect(restarted.logLines.map((line) => JSON.parse(line))).toContainEqual(
				expect.objectContaining({
					event: "grant_refresh",
					outcome: "broken",
					stage: "other-permissions",
				}),
			);
		},
	);

	it("ends such a sign-in at its first use too, when a command comes before the hourly check", async () => {
		const earlier = signInFixture();

		await earlier.signIn();

		const restarted = signInFixture({
			path: earlier.path,
			server: earlier.server,
			scopes: SCOPES_WITH_ASK,
		});

		await expect(
			restarted.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(earlier.server.requestsTo("token", "refresh_token")).toEqual([]);
		expect(earlier.server.revoked).toEqual(["made-up-refresh-token-1"]);
	});

	it("says in the log when Ryzome did not confirm the cancel of such a sign-in, and stops using it all the same", async () => {
		const earlier = signInFixture();

		await earlier.signIn();

		const restarted = signInFixture({
			path: earlier.path,
			server: earlier.server,
			scopes: SCOPES_WITH_ASK,
		});

		earlier.server.failNext(500);
		await restarted.connection.keepAlive(GUILD_ID);

		// Still valid at Ryzome, and never sent again from here.
		expect(earlier.server.isLive("made-up-refresh-token-1")).toBe(true);
		expect(restarted.connection.status(GUILD_ID)).toEqual({
			state: "broken",
		});
		await expect(
			restarted.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(earlier.server.requestsTo("token", "refresh_token")).toEqual([]);
		expect(earlier.server.requestsTo("revoke")).toHaveLength(1);
		expect(restarted.logLines.map((line) => JSON.parse(line))).toContainEqual(
			expect.objectContaining({
				event: "grant_refresh",
				level: "error",
				outcome: "broken",
				stage: "other-permissions:cancel-not-confirmed",
				status: 500,
			}),
		);
	});

	it("leaves a sign-in with exactly its permissions alone at the hourly check", async () => {
		const earlier = signInFixture({ scopes: SCOPES_WITH_ASK });

		earlier.server.grant.scope = ASK_SCOPE;
		await earlier.signIn();

		const restarted = signInFixture({
			path: earlier.path,
			server: earlier.server,
			scopes: SCOPES_WITH_ASK,
		});

		await restarted.connection.keepAlive(GUILD_ID);

		expect(earlier.server.requestsTo("token", "refresh_token")).toEqual([]);
		expect(earlier.server.revoked).toEqual([]);
		expect(restarted.connection.status(GUILD_ID).state).toBe("connected");
	});
});

describe("disconnecting", () => {
	it("cancels the sign-in at Ryzome and clears the server's rows from both tables", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		await fixture.signIn(OTHER_GUILD_ID);
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
		fixture.stories.link({
			guildId: OTHER_GUILD_ID,
			threadId: OTHER_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
		fixture.absences.markMissing(GUILD_ID, START_TIME);

		expect(await fixture.connection.disconnect(GUILD_ID)).toBe("revoked");

		const rows = (table: string) =>
			fixture.records
				.prepare(`SELECT guild_id FROM ${table}`)
				.all()
				.map((row) => row.guild_id);

		expect(rows("grants")).toEqual([OTHER_GUILD_ID]);
		expect(rows("stories")).toEqual([OTHER_GUILD_ID]);
		expect(rows("absences")).toEqual([]);
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-1",
			"made-up-refresh-token-1",
		]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
		await expect(
			fixture.connection.accessToken(GUILD_ID),
		).rejects.toBeInstanceOf(NotConnectedError);
		expect(await fixture.connection.disconnect(GUILD_ID)).toBe(
			"nothing-to-revoke",
		);
	});

	it("leaves nothing of the sign-in in the file", async () => {
		const fixture = signInFixture();

		await fixture.signIn();

		const sealed = Buffer.from(
			fixture.grants.find(GUILD_ID)?.sealedRefreshToken ?? [],
		);

		expect(sealed.byteLength).toBeGreaterThan(28);
		expect(storedBytes(fixture.path).includes(sealed)).toBe(true);
		expect(storedBytes(fixture.path).includes(MEMBER_ID)).toBe(true);

		await fixture.connection.disconnect(GUILD_ID);

		// A deleted row is overwritten, not only unlinked.
		expect(storedBytes(fixture.path).includes(sealed)).toBe(false);
		expect(storedBytes(fixture.path).includes(MEMBER_ID)).toBe(false);
	});

	it("still clears both tables when Ryzome cannot be reached, and reports that", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
		fixture.server.outage.on = true;

		expect(await fixture.connection.disconnect(GUILD_ID)).toBe("not-confirmed");
		expect(fixture.grants.find(GUILD_ID)).toBeUndefined();
		expect(
			fixture.stories.findBundleId(GUILD_ID, STORY_THREAD_ID),
		).toBeUndefined();
	});

	it("ends only the grant, and keeps it for another try when Ryzome did not confirm", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.stories.link({
			guildId: GUILD_ID,
			threadId: STORY_THREAD_ID,
			bundleId: BUNDLE_ID,
		});
		fixture.server.outage.on = true;

		expect(await fixture.connection.endGrant(GUILD_ID)).toBe("not-confirmed");
		expect(fixture.connection.status(GUILD_ID).state).toBe("connected");

		fixture.server.outage.on = false;

		expect(await fixture.connection.endGrant(GUILD_ID)).toBe("revoked");
		expect(fixture.grants.find(GUILD_ID)).toBeUndefined();
		expect(fixture.stories.findBundleId(GUILD_ID, STORY_THREAD_ID)).toBe(
			BUNDLE_ID,
		);
	});
});

describe("changes that overlap", () => {
	it.each(["disconnect", "endGrant"] as const)(
		"%s waits for a refresh under way, and cancels the token that refresh brought",
		async (ending) => {
			const fixture = signInFixture();

			await fixture.signIn();
			fixture.clock.now += TOKEN_LIFE_MS;

			const answerRefresh = fixture.server.holdNextAnswer();
			const refreshed = fixture.connection.accessToken(GUILD_ID);
			const ended = fixture.connection[ending](GUILD_ID);

			await quiet();

			// The token that is on its way to Ryzome is not sent a second time.
			expect(fixture.server.revoked).toEqual([]);

			answerRefresh();

			expect(await refreshed).toBe("made-up-access-token-2");
			expect(await ended).toBe("revoked");
			expect(fixture.server.revoked).toEqual([
				"made-up-access-token-2",
				"made-up-refresh-token-2",
			]);
			expect(fixture.grants.find(GUILD_ID)).toBeUndefined();
		},
	);

	it.each(["disconnect", "endGrant"] as const)(
		"no refresh starts while %s is cancelling the sign-in, so no new token outlives it",
		async (ending) => {
			const fixture = signInFixture();

			await fixture.signIn();
			// The access token has run out, so the next command would refresh.
			fixture.clock.now += TOKEN_LIFE_MS;

			const answerRevoke = fixture.server.holdNextAnswer();
			const ended = fixture.connection[ending](GUILD_ID);

			await quiet();

			// A command arrives while Ryzome is being asked to cancel.
			const asked = fixture.connection.accessToken(GUILD_ID).then(
				(token) => token,
				(cause: unknown) => cause,
			);

			await quiet();

			expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);

			answerRevoke();

			expect(await ended).toBe("revoked");
			expect(await asked).toBeInstanceOf(NotConnectedError);
			// The stored token was cancelled while it was still unspent, and
			// nothing was issued after it.
			expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);
			expect(fixture.server.revoked).toEqual([
				"made-up-access-token-1",
				"made-up-refresh-token-1",
			]);
		},
	);

	it("the weekly refresh does not start while a disconnect is cancelling the sign-in", async () => {
		const fixture = signInFixture();

		await fixture.signIn();
		fixture.clock.now += KEEP_ALIVE_AFTER_MS;

		const answerRevoke = fixture.server.holdNextAnswer();
		const disconnected = fixture.connection.disconnect(GUILD_ID);

		await quiet();

		const keptAlive = fixture.connection.keepAlive(GUILD_ID);

		await quiet();
		answerRevoke();

		expect(await disconnected).toBe("revoked");
		await keptAlive;
		expect(fixture.server.requestsTo("token", "refresh_token")).toEqual([]);
	});

	it("a command that arrives while a disconnect is cancelling waits, and gets the sign-in that is in place afterwards", async () => {
		const fixture = signInFixture();

		await fixture.signIn();

		const answerRevoke = fixture.server.holdNextAnswer();
		const disconnected = fixture.connection.disconnect(GUILD_ID);

		await quiet();

		// The access token in memory is still good by the clock. It is the one
		// being cancelled, so it is not handed out.
		const asked = fixture.connection.accessToken(GUILD_ID);
		const signedIn = fixture.signIn();

		await quiet();
		answerRevoke();

		expect(await disconnected).toBe("revoked");
		expect((await signedIn).outcome).toBe("connected");
		expect(await asked).toBe("made-up-access-token-2");
	});

	it("a disconnect makes a sign-in link that is still open stop working", async () => {
		const fixture = signInFixture();
		const open = approvedSignIn(fixture);

		await fixture.connection.disconnect(GUILD_ID);

		expect(
			await fixture.connection.completeSignIn(
				callbackQuery({ code: open.code, state: open.state }),
			),
		).toBe("expired");
		expect(fixture.server.requests).toEqual([]);
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
	});

	it("a disconnect asked for while a sign-in is being finished waits, then removes that sign-in too", async () => {
		const fixture = signInFixture();
		const answerExchange = fixture.server.holdNextAnswer();
		const signedIn = fixture.signIn();
		const disconnected = fixture.connection.disconnect(GUILD_ID);

		await quiet();

		expect(fixture.logLines.join("\n")).not.toContain('"event":"disconnect"');

		answerExchange();

		expect((await signedIn).outcome).toBe("connected");
		// The reply says what happened: there was a sign-in, and it is cancelled.
		expect(await disconnected).toBe("revoked");
		expect(fixture.connection.status(GUILD_ID)).toEqual({
			state: "not-connected",
		});
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-1",
			"made-up-refresh-token-1",
		]);
		expect(fixture.server.isLive("made-up-refresh-token-1")).toBe(false);
	});

	it("a sign-in that lands while a disconnect waits for Ryzome is stored after it, and stays", async () => {
		const fixture = signInFixture();

		await fixture.signIn();

		const answerRevoke = fixture.server.holdNextAnswer();
		const disconnected = fixture.connection.disconnect(GUILD_ID);

		await quiet();

		// A link made after the disconnect was asked for.
		const signedIn = fixture.signIn();

		await quiet();

		expect(
			fixture.server.requestsTo("token", "authorization_code"),
		).toHaveLength(1);

		answerRevoke();

		expect(await disconnected).toBe("revoked");
		expect((await signedIn).outcome).toBe("connected");
		expect(fixture.connection.status(GUILD_ID).state).toBe("connected");
		// Every token Ryzome still honours is one the bot has on record.
		expect(fixture.server.revoked).toEqual([
			"made-up-access-token-1",
			"made-up-refresh-token-1",
		]);
		expect(fixture.server.isLive("made-up-refresh-token-2")).toBe(true);
		expect(await fixture.connection.accessToken(GUILD_ID)).toBe(
			"made-up-access-token-2",
		);
	});
});

describe("the log", () => {
	it("gets no line for a callback that names no sign-in link the bot knows", async () => {
		const fixture = signInFixture();

		for (const query of [
			callbackQuery({ code: "made-up-code", state: "made-up-state" }),
			callbackQuery({ code: "made-up-code" }),
			new URLSearchParams(),
		]) {
			expect(await fixture.connection.completeSignIn(query)).toBe("expired");
		}

		expect(fixture.logLines).toEqual([]);
	});

	it("holds no token, code, state, PKCE value or member ID after every kind of sign-in event", async () => {
		const fixture = signInFixture();
		const first = await fixture.signIn();

		await fixture.connection.completeSignIn(
			callbackQuery({ code: first.code, state: first.state }),
		);

		const wrongIssuer = approvedSignIn(fixture);

		await fixture.connection.completeSignIn(
			new URLSearchParams({ code: wrongIssuer.code, state: wrongIssuer.state }),
		);

		fixture.clock.now += TOKEN_LIFE_MS;
		await fixture.connection.accessToken(GUILD_ID);
		fixture.clock.now += TOKEN_LIFE_MS;
		fixture.server.failNext("lost");
		await fixture.connection.accessToken(GUILD_ID).catch(() => {});

		const second = await fixture.signIn();

		fixture.server.grant.scope = "openid";

		const partial = await fixture.signIn();

		await fixture.connection.disconnect(GUILD_ID);

		const [exchange] = fixture.server.requestsTo("token", "authorization_code");
		const challenge = new URL(first.link).searchParams.get("code_challenge");

		const secrets = [
			"made-up-access-token",
			"made-up-refresh-token",
			"made-up-code",
			first.state,
			wrongIssuer.state,
			second.state,
			partial.state,
			exchange?.fields.code_verifier,
			challenge,
			MEMBER_ID,
		];

		const events = fixture.logLines.map((line) => JSON.parse(line).event);

		expect(new Set(events)).toEqual(
			new Set(["sign_in", "grant_refresh", "disconnect"]),
		);
		expect(secrets.every((secret) => secret && secret.length > 8)).toBe(true);

		for (const line of fixture.logLines) {
			for (const secret of secrets) {
				expect(line).not.toContain(secret);
			}
		}
	});
});
