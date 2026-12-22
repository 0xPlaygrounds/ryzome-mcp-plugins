import { generateKeyPairSync, sign } from "node:crypto";
import { connect, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type CommandOutcome,
	privateMessage,
	workPrivately,
} from "../interaction.js";
import { createLogger } from "../log.js";
import type { InteractionRouter } from "../router.js";
import {
	type BotServer,
	type BotServerSettings,
	createBotServer,
	MAX_BODY_BYTES,
} from "../server.js";
import { createSignatureVerifier } from "../signature.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");

const publicKeyHex = Buffer.from(
	publicKey.export({ format: "jwk" }).x ?? "",
	"base64url",
).toString("hex");

function signedHeaders(
	body: string,
	timestamp = String(Math.floor(Date.now() / 1000)),
) {
	return {
		"X-Signature-Ed25519": sign(
			null,
			Buffer.from(timestamp + body),
			privateKey,
		).toString("hex"),
		"X-Signature-Timestamp": timestamp,
	};
}

const COMMAND_BODY = JSON.stringify({
	id: "300000000000000001",
	type: 2,
	token: "made-up-interaction-token",
	guild_id: "300000000000000002",
	data: { name: "save" },
});

let running: BotServer | undefined;

const sockets: Socket[] = [];

async function startServer(
	route: () => CommandOutcome,
	limits: Pick<BotServerSettings, "maxConnections" | "timeouts"> = {},
) {
	const router = vi.fn<InteractionRouter>(() => route());

	running = createBotServer({
		verifySignature: createSignatureVerifier(publicKeyHex),
		route: router,
		logger: createLogger(() => {}),
		...limits,
	});

	const port = await running.listen(0);

	return { router, port, url: `http://127.0.0.1:${port}` };
}

/**
 * Opens a plain connection and sends exactly the given bytes. Resolves with
 * everything the server sent back once the server closes the connection.
 */
function sendRaw(port: number, ...parts: string[]): Promise<string> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1");
		let connected = false;
		let received = "";

		sockets.push(socket);
		socket.setEncoding("utf8");
		socket.on("connect", () => {
			connected = true;
		});
		socket.on("data", (text: string) => {
			received += text;
		});
		socket.on("close", () => resolve(received));
		// A reset after the connection was made is the server closing it.
		socket.on("error", (cause) => {
			if (!connected) reject(cause);
		});

		for (const part of parts) socket.write(part);
	});
}

/** Opens a connection that sends nothing and stays open. */
function holdConnection(port: number): Promise<void> {
	return new Promise((resolve, reject) => {
		const socket = connect(port, "127.0.0.1", resolve);

		sockets.push(socket);
		socket.on("error", reject);
	});
}

afterEach(async () => {
	vi.useRealTimers();

	for (const socket of sockets.splice(0)) socket.destroy();

	await running?.close(1000);
	running = undefined;
});

describe("createBotServer", () => {
	it("answers the health check without touching the router", async () => {
		const { router, url } = await startServer(() => privateMessage("unused"));
		const response = await fetch(`${url}/healthz`);

		expect(response.status).toBe(200);
		expect(router).not.toHaveBeenCalled();
		expect((await fetch(`${url}/anything-else`)).status).toBe(404);
	});

	it("answers 404 to a path that is not a valid address, and keeps serving", async () => {
		const { url } = await startServer(() => privateMessage("unused"));

		for (const path of ["//", "///", "/%5C%5C"]) {
			expect((await fetch(`${url}${path}`)).status).toBe(404);
		}

		expect((await fetch(`${url}/healthz`)).status).toBe(200);
	});

	it("passes a correctly signed interaction to the router and returns its reply", async () => {
		const { router, url } = await startServer(() => privateMessage("done"));

		const response = await fetch(`${url}/interactions`, {
			method: "POST",
			headers: signedHeaders(COMMAND_BODY),
			body: COMMAND_BODY,
		});

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			type: 4,
			data: { content: "done", flags: 64 },
		});
		expect(router).toHaveBeenCalledOnce();
	});

	it("answers 401 and reaches no handler when the signature does not hold", async () => {
		const { router, url } = await startServer(() => privateMessage("unused"));
		const old = String(Math.floor(Date.now() / 1000) - 3600);

		const attempts = [
			{ headers: signedHeaders(COMMAND_BODY), body: `${COMMAND_BODY} ` },
			{ headers: signedHeaders(COMMAND_BODY, old), body: COMMAND_BODY },
			{ headers: {}, body: COMMAND_BODY },
			{
				headers: {
					...signedHeaders(COMMAND_BODY),
					"X-Signature-Ed25519": "00",
				},
				body: COMMAND_BODY,
			},
		];

		for (const attempt of attempts) {
			const response = await fetch(`${url}/interactions`, {
				method: "POST",
				...attempt,
			});

			expect(response.status).toBe(401);
		}

		expect(router).not.toHaveBeenCalled();
	});

	it("answers 400 to a signed body that is not an interaction", async () => {
		const { router, url } = await startServer(() => privateMessage("unused"));
		const body = "not json";

		const response = await fetch(`${url}/interactions`, {
			method: "POST",
			headers: signedHeaders(body),
			body,
		});

		expect(response.status).toBe(400);
		expect(router).not.toHaveBeenCalled();
	});

	it("refuses a body that declares more than 64 KiB before reading any of it", async () => {
		const { router, port } = await startServer(() => privateMessage("unused"));

		expect(MAX_BODY_BYTES).toBe(64 * 1024);

		// Only the headers are sent. A server that waited for the body before
		// it answered would say nothing and this request would time out.
		const answer = await sendRaw(
			port,
			`POST /interactions HTTP/1.1\r\nHost: bot.example\r\nContent-Length: ${MAX_BODY_BYTES + 1}\r\n\r\n`,
		);

		expect(answer).toMatch(/^HTTP\/1\.1 413 /);
		expect(router).not.toHaveBeenCalled();
	});

	it("cuts off a body that grows past 64 KiB without declaring a length", async () => {
		const { router, port } = await startServer(() => privateMessage("unused"));
		const chunk = "x".repeat(MAX_BODY_BYTES + 1);

		// One chunk just over the limit, and the body is never finished.
		const answer = await sendRaw(
			port,
			"POST /interactions HTTP/1.1\r\nHost: bot.example\r\nTransfer-Encoding: chunked\r\n\r\n",
			`${chunk.length.toString(16)}\r\n${chunk}\r\n`,
		);

		expect(answer).toMatch(/^HTTP\/1\.1 413 /);
		expect(router).not.toHaveBeenCalled();
	});

	it("still takes a body of exactly 64 KiB", async () => {
		const { url } = await startServer(() => privateMessage("unused"));
		const body = "x".repeat(MAX_BODY_BYTES);

		const response = await fetch(`${url}/interactions`, {
			method: "POST",
			headers: signedHeaders(body),
			body,
		});

		// Read, signature checked, and only then refused as not an interaction.
		expect(response.status).toBe(400);
	});

	it("runs a signed interaction once, and answers 409 when the same one arrives again", async () => {
		const { router, url } = await startServer(() => privateMessage("done"));
		const headers = signedHeaders(COMMAND_BODY);

		const send = () =>
			fetch(`${url}/interactions`, {
				method: "POST",
				headers,
				body: COMMAND_BODY,
			});

		expect((await send()).status).toBe(200);
		expect((await send()).status).toBe(409);
		expect(router).toHaveBeenCalledOnce();

		// Discord's own PING carries no command and may repeat.
		const ping = '{"type":1}';

		for (const attempt of [1, 2]) {
			const response = await fetch(`${url}/interactions`, {
				method: "POST",
				headers: signedHeaders(ping),
				body: ping,
			});

			expect(response.status, `ping ${attempt}`).toBe(200);
		}
	});

	it("still knows a request ten minutes on, while its signature can still pass", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });

		const { router, url } = await startServer(() => privateMessage("done"));

		// Signed five minutes ahead of the bot's clock, the furthest the check
		// allows. The same signature then passes for almost ten minutes.
		const signedAt = Math.floor(Date.now() / 1000) + 300;
		const headers = signedHeaders(COMMAND_BODY, String(signedAt));

		const send = () =>
			fetch(`${url}/interactions`, {
				method: "POST",
				headers,
				body: COMMAND_BODY,
			});

		expect((await send()).status).toBe(200);

		vi.advanceTimersByTime(599_000);

		expect((await send()).status).toBe(409);
		expect(router).toHaveBeenCalledOnce();
	});

	it("closes a connection that arrives once the connection limit is reached", async () => {
		const { port } = await startServer(() => privateMessage("unused"), {
			maxConnections: 2,
		});

		await holdConnection(port);
		await holdConnection(port);

		// Without the limit this request would be answered with a 200.
		const answer = await sendRaw(
			port,
			"GET /healthz HTTP/1.1\r\nHost: bot.example\r\n\r\n",
		);

		expect(answer).toBe("");
	});

	it("closes a request that does not finish, wherever it stops, and keeps serving", async () => {
		const { port, url } = await startServer(() => privateMessage("unused"), {
			timeouts: { headersMs: 100, requestMs: 200, checkEveryMs: 20 },
		});

		// Without the limits each of these would hold its connection for a
		// minute or more, and this test would run out of time.
		const answers = await Promise.all([
			// Connected, and nothing sent.
			sendRaw(port),
			// Headers that never end.
			sendRaw(port, "POST /interactions HTTP/1.1\r\nHost: bot.example\r\n"),
			// One byte of a body that declares ten.
			sendRaw(
				port,
				"POST /interactions HTTP/1.1\r\nHost: bot.example\r\nContent-Length: 10\r\n\r\n{",
			),
		]);

		for (const answer of answers) {
			expect(answer).toMatch(/^HTTP\/1\.1 408 /);
		}

		expect((await fetch(`${url}/healthz`)).status).toBe(200);
	});

	it("replies while the slower work is still running, and waits for that work before it stops", async () => {
		let finishWork = () => {};

		let workDone = false;

		const workCanFinish = new Promise<void>((resolve) => {
			finishWork = resolve;
		});

		const { url } = await startServer(() =>
			workPrivately(async () => {
				await workCanFinish;
				workDone = true;
			}),
		);

		// The work cannot finish yet, so a server that did the work before it
		// replied would never answer this request.
		const response = await fetch(`${url}/interactions`, {
			method: "POST",
			headers: signedHeaders(COMMAND_BODY),
			body: COMMAND_BODY,
			signal: AbortSignal.timeout(2000),
		});

		expect((await response.json()).type).toBe(5);
		expect(workDone).toBe(false);

		const stopped = running?.close(1000);

		running = undefined;
		setTimeout(finishWork, 50);
		await stopped;

		expect(workDone).toBe(true);
	});
});
