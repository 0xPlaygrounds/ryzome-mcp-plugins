import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { OAUTH_CALLBACK_PATH } from "./config.js";
import { parseInteraction } from "./interaction.js";
import { describeFailure, type Logger } from "./log.js";
import { createReplayGuard } from "./replay-guard.js";
import type { InteractionRouter } from "./router.js";
import {
	MAX_SIGNATURE_AGE_SECONDS,
	type SignatureVerifier,
} from "./signature.js";

/**
 * Discord's interaction payloads are a few kilobytes. Anything larger is not
 * one. The body is read before its signature can be checked, so this is also
 * the memory an unsigned request can hold.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Discord and the host's health check open a handful of connections. The cap
 * bounds what requests that never finish can hold until they are closed:
 * 500 bodies of 64 KiB are about 32 MB.
 */
const MAX_CONNECTIONS = 500;

/** When a request that does not finish is closed, so it cannot hold a connection. */
export interface RequestTimeouts {
	/** For the request's headers to arrive, counted from the connection. */
	headersMs: number;
	/** For the whole request, body included. */
	requestMs: number;
	/** How often unfinished requests are checked against the two limits. */
	checkEveryMs: number;
}

/**
 * Discord sends a whole request at once. Node checks unfinished requests only
 * every 30 seconds unless told otherwise, so the check runs every second here.
 */
const REQUEST_TIMEOUTS: RequestTimeouts = {
	headersMs: 5_000,
	requestMs: 10_000,
	checkEveryMs: 1_000,
};

/**
 * A signature is accepted while its timestamp is within the window on either
 * side of the service's clock, so one signed request can pass for up to twice
 * the window. Its ID is remembered that long.
 */
const REMEMBER_INTERACTION_MS = 2 * MAX_SIGNATURE_AGE_SECONDS * 1000;

/** A whole answer to the browser: a status and a page of fixed text. */
export interface CallbackPage {
	status: number;
	html: string;
}

/** Answers the sign-in callback from the query of the request. */
export type CallbackHandler = (query: URLSearchParams) => Promise<CallbackPage>;

export interface BotServerSettings {
	verifySignature: SignatureVerifier;
	route: InteractionRouter;
	logger: Logger;
	/** Serves `GET /oauth/callback`. Without it that path does not exist. */
	callback?: CallbackHandler;
	/** Connections served at once. Further ones are closed as they arrive. */
	maxConnections?: number;
	timeouts?: RequestTimeouts;
}

export interface BotServer {
	/** Starts listening and returns the port in use. */
	listen(port: number): Promise<number>;
	/** Stops taking requests and waits for work already started, up to the limit. */
	close(waitMs: number): Promise<void>;
}

function header(request: IncomingMessage, name: string): string | undefined {
	const value = request.headers[name];

	return Array.isArray(value) ? value[0] : value;
}

/** Reads the body, or returns nothing once it passes the size limit. */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
	const chunks: Buffer[] = [];
	let received = 0;

	// The request is left open on an early return, so a 413 can still be sent.
	for await (const chunk of request.iterator({ destroyOnReturn: false })) {
		const bytes = Buffer.from(chunk);

		received += bytes.byteLength;

		if (received > MAX_BODY_BYTES) return undefined;

		chunks.push(bytes);
	}

	return Buffer.concat(chunks);
}

/**
 * The request's path without its query. It is cut, not parsed as a URL: a
 * path such as "//" makes the URL parser throw, and a throw here would stop
 * the whole service before any signature was checked.
 */
function pathOf(request: IncomingMessage): string {
	const [path] = (request.url ?? "/").split("?", 1);

	return path ?? "/";
}

/** The request's query, or an empty one. Reading it cannot throw. */
function queryOf(request: IncomingMessage): URLSearchParams {
	const url = request.url ?? "";
	const start = url.indexOf("?");

	return new URLSearchParams(start < 0 ? "" : url.slice(start + 1));
}

/**
 * The callback page's headers. The address of this page holds a one-time
 * code, so the page is never stored, never sent on as a referrer, loads
 * nothing and cannot be framed.
 */
const CALLBACK_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
	"Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function sendStatus(response: ServerResponse, status: number): void {
	response.writeHead(status, { "Content-Type": "text/plain" }).end();
}

/** Answers 413 and closes the connection, so the rest of the body is never read. */
function refuseBody(request: IncomingMessage, response: ServerResponse): void {
	response
		.writeHead(413, { "Content-Type": "text/plain", Connection: "close" })
		.end(() => request.destroy());
}

/**
 * The service's routes. `GET /healthz` answers without calling anything.
 * `POST /interactions` checks Discord's signature on the raw body before the
 * body is parsed, answers inside Discord's three-second limit, and only then
 * starts the slower work. `GET /oauth/callback` exists only when the bot
 * signs in to Ryzome, and answers with one of a few fixed pages.
 */
export function createBotServer(settings: BotServerSettings): BotServer {
	const { verifySignature, route, logger, callback } = settings;
	const timeouts = settings.timeouts ?? REQUEST_TIMEOUTS;
	const working = new Set<Promise<void>>();
	const interactions = createReplayGuard(REMEMBER_INTERACTION_MS);

	/** Counts work as under way until it ends, so a shutdown waits for it. */
	const track = (work: Promise<void>) => {
		const tracked = work.finally(() => {
			working.delete(tracked);
		});

		working.add(tracked);
	};

	const answerCallback = (
		handle: CallbackHandler,
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		track(
			handle(queryOf(request))
				.then((page) => {
					response.writeHead(page.status, CALLBACK_HEADERS).end(page.html);
				})
				.catch((cause: unknown) => {
					logger.error("request_failed", describeFailure(cause));

					if (!response.headersSent) sendStatus(response, 500);
				}),
		);
	};

	const startFollowUp = (followUp: () => Promise<void>) => {
		track(
			followUp().catch((cause: unknown) => {
				logger.error("follow_up_failed", describeFailure(cause));
			}),
		);
	};

	const handleInteraction = async (
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		// A body that declares itself too large is refused before any of it is
		// read. One that declares nothing, or lies, is cut off as it arrives.
		if (Number(header(request, "content-length")) > MAX_BODY_BYTES) {
			refuseBody(request, response);

			return;
		}

		const rawBody = await readBody(request);

		if (!rawBody) {
			refuseBody(request, response);

			return;
		}

		const verdict = verifySignature({
			signature: header(request, "x-signature-ed25519"),
			timestamp: header(request, "x-signature-timestamp"),
			rawBody,
		});

		if (verdict !== "valid") {
			logger.info("signature_refused", { outcome: verdict });
			sendStatus(response, 401);

			return;
		}

		const received = parseInteraction(rawBody);

		if (!received) {
			sendStatus(response, 400);

			return;
		}

		// Discord's docs describe no second delivery of an interaction. The
		// same ID again is taken to be a captured request, sent again while its
		// signature is still accepted.
		if (
			received.kind === "command" &&
			!interactions.firstSight(received.interaction.id)
		) {
			logger.info("interaction_refused", {
				outcome: "repeat",
				interactionId: received.interaction.id,
			});
			sendStatus(response, 409);

			return;
		}

		const outcome = route(received);
		const { followUp } = outcome;

		response
			.writeHead(200, { "Content-Type": "application/json" })
			.end(JSON.stringify(outcome.reply), () => {
				if (followUp) startFollowUp(followUp);
			});
	};

	const handleRequest = (
		request: IncomingMessage,
		response: ServerResponse,
	) => {
		const pathname = pathOf(request);

		if (request.method === "GET" && pathname === "/healthz") {
			response.writeHead(200, { "Content-Type": "text/plain" }).end("ok");

			return;
		}

		if (
			callback &&
			request.method === "GET" &&
			pathname === OAUTH_CALLBACK_PATH
		) {
			answerCallback(callback, request, response);

			return;
		}

		if (request.method !== "POST" || pathname !== "/interactions") {
			sendStatus(response, 404);

			return;
		}

		handleInteraction(request, response).catch((cause: unknown) => {
			logger.error("request_failed", describeFailure(cause));

			if (!response.headersSent) sendStatus(response, 500);
		});
	};

	// Passed as options, the one documented way to set how often the check
	// runs. A request limit set by itself would leave the header limit at
	// Node's 60 seconds.
	const server: Server = createServer(
		{
			headersTimeout: timeouts.headersMs,
			requestTimeout: timeouts.requestMs,
			connectionsCheckingInterval: timeouts.checkEveryMs,
		},
		handleRequest,
	);

	server.maxConnections = settings.maxConnections ?? MAX_CONNECTIONS;

	return {
		listen(port) {
			return new Promise((resolve, reject) => {
				server.once("error", reject);
				server.listen(port, () => {
					server.off("error", reject);

					// SAFETY: a server listening on a TCP port always reports an AddressInfo.
					resolve((server.address() as AddressInfo).port);
				});
			});
		},

		async close(waitMs) {
			const closed = new Promise<void>((resolve) => {
				server.close(() => resolve());
			});

			server.closeIdleConnections();

			let timer: NodeJS.Timeout | undefined;

			const limit = new Promise<void>((resolve) => {
				timer = setTimeout(resolve, waitMs);
			});

			await Promise.race([Promise.allSettled(working), limit]);
			clearTimeout(timer);
			server.closeAllConnections();
			await closed;
		},
	};
}
