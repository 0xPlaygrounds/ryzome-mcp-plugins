import { afterEach, describe, expect, it, vi } from "vitest";
import type { RyzomeConnection, SignInOutcome } from "../connection.js";
import { privateMessage } from "../interaction.js";
import { createLogger } from "../log.js";
import { callbackPage, createCallbackHandler } from "../oauth-callback.js";
import { type BotServer, createBotServer } from "../server.js";
import { refuseEverySignature } from "../signature.js";

let running: BotServer | undefined;

async function startServer(outcome?: SignInOutcome) {
	const completeSignIn = vi
		.fn<RyzomeConnection["completeSignIn"]>()
		.mockResolvedValue(outcome ?? "expired");

	running = createBotServer({
		verifySignature: refuseEverySignature,
		route: () => privateMessage("unused"),
		logger: createLogger(() => {}),
		callback: outcome ? createCallbackHandler({ completeSignIn }) : undefined,
	});

	const port = await running.listen(0);

	return { completeSignIn, url: `http://127.0.0.1:${port}` };
}

afterEach(async () => {
	await running?.close(1000);
	running = undefined;
});

describe("GET /oauth/callback", () => {
	it("answers with a fixed page that is never stored, framed or sent on, and repeats nothing from the request", async () => {
		const { completeSignIn, url } = await startServer("expired");

		const response = await fetch(
			`${url}/oauth/callback?code=made-up-code&state=%3Cscript%3Emade-up-state%3C%2Fscript%3E`,
		);

		const page = await response.text();

		expect(response.status).toBe(400);
		expect(Object.fromEntries(response.headers)).toMatchObject({
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"content-security-policy": "default-src 'none'; frame-ancestors 'none'",
		});
		expect(response.headers.has("set-cookie")).toBe(false);
		expect(page).not.toContain("made-up");
		expect(page).not.toContain("<script");
		expect(completeSignIn.mock.calls[0]?.[0].get("state")).toBe(
			"<script>made-up-state</script>",
		);
	});

	it("exists only for GET, and only when the bot signs in to Ryzome", async () => {
		const withSignIn = await startServer("connected");

		expect((await fetch(`${withSignIn.url}/oauth/callback`)).status).toBe(200);
		expect(
			(await fetch(`${withSignIn.url}/oauth/callback`, { method: "POST" }))
				.status,
		).toBe(404);
		expect(withSignIn.completeSignIn).toHaveBeenCalledOnce();

		await running?.close(1000);

		const withKey = await startServer();

		expect((await fetch(`${withKey.url}/oauth/callback`)).status).toBe(404);
	});

	it("answers 500, and keeps serving, when the sign-in fails unexpectedly", async () => {
		const { completeSignIn, url } = await startServer("connected");

		completeSignIn.mockRejectedValueOnce(new Error("made-up failure"));

		const failed = await fetch(`${url}/oauth/callback?state=made-up-state`);

		expect(failed.status).toBe(500);
		expect(await failed.text()).toBe("");
		expect((await fetch(`${url}/oauth/callback`)).status).toBe(200);
	});

	it("is answered before the server stops, when a sign-in is under way", async () => {
		let finish = (_outcome: SignInOutcome) => {};

		const { completeSignIn, url } = await startServer("connected");

		completeSignIn.mockReturnValueOnce(
			new Promise((resolve) => {
				finish = resolve;
			}),
		);

		const answered = fetch(`${url}/oauth/callback?state=made-up-state`);

		await vi.waitFor(() => expect(completeSignIn).toHaveBeenCalledOnce());

		let stopped = false;

		const stopping = running?.close(5000).then(() => {
			stopped = true;
		});

		running = undefined;
		await new Promise((resolve) => setTimeout(resolve, 50));

		expect(stopped).toBe(false);

		finish("connected");

		expect((await answered).status).toBe(200);
		await stopping;
	});

	it("answers 200 only for a finished sign-in", () => {
		const outcomes: SignInOutcome[] = [
			"expired",
			"wrong-issuer",
			"declined",
			"exchange-failed",
			"partial",
			"excess",
			"different-account",
			"unverified",
			"storage-failed",
		];

		expect(callbackPage("connected").status).toBe(200);

		for (const outcome of outcomes) {
			expect(callbackPage(outcome).status).toBeGreaterThanOrEqual(400);
		}
	});
});
