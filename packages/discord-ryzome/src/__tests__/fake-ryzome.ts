import { RyzomeClient } from "@ryzome-ai/ryzome-core";
import { z } from "zod";
import type { AskGateway } from "../ask-library.js";
import { createRunCalls } from "../ryzome-runs.js";
import { BUNDLE_ID } from "./support.js";

// Every address, ID and token in this file is made up for the tests.
export const RYZOME_API_URL = "https://api.ryzome.example";

export const RYZOME_APP_URL = "https://ryzome.example";

export const ACCESS_TOKEN = "made-up-access-token";

const MADE_AT = "2026-12-21T12:00:00.000Z";

export type FakeRoute =
	| "createConversation"
	| "addMessage"
	| "listMessages"
	| "deleteConversations"
	| "startRun"
	| "getRun";

/**
 * - a number: the request is answered with that status and nothing happens.
 * - `lost`: the request is handled and its answer never arrives.
 */
type Failure = number | "lost";

/** One part of a message: written text, reasoning, or a step of a tool. */
interface FakePart {
	_type: string;
	text?: string;
	event?: string;
}

/** What a message says: who wrote it, and its parts. */
interface FakeContent {
	_type: "user" | "assistant";
	content: FakePart[];
}

interface FakeAttachment {
	_type: "document";
	id: string;
}

interface FakeMessage {
	_id: { $oid: string };
	conversationId: { $oid: string };
	content: FakeContent;
	richContext: FakeAttachment[];
	createdAt: string;
	updatedAt: string;
}

interface FakeConversation {
	title: string | undefined;
	messages: FakeMessage[];
	deleted: boolean;
}

interface FakeRun {
	conversationId: string;
	messageId: string;
	mode: string | undefined;
	looks: number;
	resultMessageId: string | undefined;
}

interface SeenRequest {
	route: FakeRoute;
	authorization: string | null;
	body: unknown;
}

/** How a run ends, in Ryzome's own words. */
interface RunEnding {
	status: "Completed" | "Error" | "Cancelled";
	errorKind?: string;
}

/** What the fake does. A test changes these before it asks. */
interface Behaviour {
	/** The documents the account can read. */
	readable: Set<string>;
	/** The parts of the message Ryzome's AI writes. */
	answerParts: FakePart[];
	/** How many looks a run takes until it has ended. Infinity: it never ends. */
	looksUntilEnd: number;
	ending: RunEnding;
	/** False once the sign-in has been cancelled at Ryzome. */
	acceptsToken: boolean;
}

const hexId = z.string().regex(/^[0-9a-f]{24}$/);

const createBodySchema = z.object({
	id: hexId.optional(),
	title: z.string().nullish(),
});

/** Ryzome reads a message's attachments as IDs in extended JSON. */
const messageBodySchema = z.object({
	content: z.object({
		_type: z.literal("user"),
		content: z.array(z.object({ _type: z.literal("text"), text: z.string() })),
	}),
	context: z.array(z.object({ $oid: hexId })).optional(),
});

const deleteBodySchema = z.object({ conversation_ids: z.array(hexId) });

const startBodySchema = z.object({
	conversation_id: hexId,
	message_id: hexId,
	mode: z.string().optional(),
});

function routeOf(method: string, path: string): FakeRoute | undefined {
	if (method === "POST" && path === "/v1/conversation") {
		return "createConversation";
	}

	if (/^\/v1\/conversation\/[0-9a-f]{24}\/messages$/.test(path)) {
		return method === "POST" ? "addMessage" : "listMessages";
	}

	if (method === "DELETE" && path === "/v1/conversations") {
		return "deleteConversations";
	}

	if (method === "POST" && path === "/v1/generations") return "startRun";

	return method === "GET" && /^\/v1\/generations\/[0-9a-f]{24}$/.test(path)
		? "getRun"
		: undefined;
}

/**
 * Stands in for Ryzome's API at the network, with the rules `/ask` leans on:
 * a conversation takes the ID its caller chose, a message keeps only the
 * attachments the account can read and says nothing about the others, a run
 * writes its answer into the conversation when it ends, and a delete answers
 * the same for a conversation that never existed.
 *
 * Requests to any other address go to the real `fetch`, so a test can stub
 * the global one and still reach the bot it started.
 */
export function fakeRyzome() {
	const passOn = globalThis.fetch;
	const conversations = new Map<string, FakeConversation>();
	const runs = new Map<string, FakeRun>();
	const requests: SeenRequest[] = [];
	/** Requests to a route the fake does not have, as method and path. */
	const strays: string[] = [];
	const failures = new Map<FakeRoute, Failure>();
	const refusals = new Map<FakeRoute, Response>();
	let made = 0;

	const behaviour: Behaviour = {
		readable: new Set([BUNDLE_ID]),
		answerParts: [
			{ _type: "reasoning", text: "made-up reasoning" },
			{ _type: "text", text: "A made-up answer." },
		],
		looksUntilEnd: 2,
		ending: { status: "Completed" },
		acceptsToken: true,
	};

	const newId = () => {
		made += 1;

		return made.toString(16).padStart(24, "0");
	};

	const conversation = (id: string) => {
		const known = conversations.get(id);

		if (known) return known;

		const added = { title: undefined, messages: [], deleted: false };

		conversations.set(id, added);

		return added;
	};

	const message = (
		conversationId: string,
		content: FakeContent,
		richContext: FakeAttachment[],
	): FakeMessage => ({
		_id: { $oid: newId() },
		conversationId: { $oid: conversationId },
		content,
		richContext,
		createdAt: MADE_AT,
		updatedAt: MADE_AT,
	});

	const runView = (id: string, run: FakeRun) => {
		const ended = run.looks >= behaviour.looksUntilEnd;

		if (ended && behaviour.ending.status === "Completed") {
			const answer = message(
				run.conversationId,
				{ _type: "assistant", content: behaviour.answerParts },
				[],
			);

			if (run.resultMessageId === undefined) {
				conversation(run.conversationId).messages.push(answer);
				run.resultMessageId = answer._id.$oid;
			}
		}

		const resultMessageId = run.resultMessageId;

		return Response.json({
			_id: { $oid: id },
			conversationId: { $oid: run.conversationId },
			messageId: { $oid: run.messageId },
			status: ended ? behaviour.ending.status : "InProgress",
			errorKind: ended ? behaviour.ending.errorKind : undefined,
			resultMessageId: resultMessageId ? { $oid: resultMessageId } : null,
			summary: { creditsUsed: 0 },
			warnings: [],
			createdAt: MADE_AT,
			updatedAt: MADE_AT,
		});
	};

	const invalid = () => new Response("made-up bad request", { status: 400 });

	const answer = (seen: SeenRequest, path: string): Response => {
		const { route, body } = seen;
		const [, , , pathId = ""] = path.split("/");

		switch (route) {
			case "createConversation": {
				const sent = createBodySchema.safeParse(body);

				if (!sent.success) return invalid();

				const id = sent.data.id ?? newId();

				conversation(id).title = sent.data.title ?? undefined;

				return Response.json({ conversation_id: id });
			}

			case "addMessage": {
				const sent = messageBodySchema.safeParse(body);

				if (!sent.success) return invalid();

				const added = message(
					pathId,
					sent.data.content,
					(sent.data.context ?? []).flatMap((item) =>
						behaviour.readable.has(item.$oid)
							? [{ _type: "document", id: item.$oid }]
							: [],
					),
				);

				conversation(pathId).messages.push(added);

				return Response.json({ message: added });
			}

			case "listMessages": {
				const listed = conversations.get(pathId);

				return listed && !listed.deleted
					? Response.json(listed.messages)
					: Response.json({ message: "not found" }, { status: 404 });
			}

			case "deleteConversations": {
				const sent = deleteBodySchema.safeParse(body);

				if (!sent.success) return invalid();

				for (const id of sent.data.conversation_ids) {
					const removed = conversations.get(id);

					if (removed) removed.deleted = true;
				}

				return Response.json({ deleted: true });
			}

			case "startRun": {
				const sent = startBodySchema.safeParse(body);

				if (!sent.success) return invalid();

				const id = newId();

				runs.set(id, {
					conversationId: sent.data.conversation_id,
					messageId: sent.data.message_id,
					mode: sent.data.mode,
					looks: 0,
					resultMessageId: undefined,
				});

				return Response.json({
					_id: { $oid: id },
					status: "Scheduled",
					resultMessageId: null,
				});
			}

			case "getRun": {
				const run = runs.get(pathId);

				if (!run) return Response.json({ message: "gone" }, { status: 404 });

				run.looks += 1;

				return runView(pathId, run);
			}
		}
	};

	const send: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);

		if (url.origin !== RYZOME_API_URL) return passOn(input, init);

		const route = routeOf(request.method, url.pathname);

		if (!route) {
			strays.push(`${request.method} ${url.pathname}`);

			return new Response("no such route", { status: 404 });
		}

		const body: unknown =
			request.method === "GET" ? undefined : await request.json();

		const seen = {
			route,
			authorization: request.headers.get("authorization"),
			body,
		};

		requests.push(seen);

		if (!behaviour.acceptsToken) {
			return new Response("Unauthorized", { status: 401 });
		}

		const failure = failures.get(route);
		const refusal = refusals.get(route);

		failures.delete(route);
		refusals.delete(route);

		if (refusal) return refusal;

		if (failure !== undefined && failure !== "lost") {
			return new Response("made-up failure", { status: failure });
		}

		const response = answer(seen, url.pathname);

		if (failure === "lost") throw new TypeError("fetch failed");

		return response;
	};

	return {
		fetch: send,
		behaviour,
		requests,
		strays,
		/** Makes the next request to a route fail in the given way. */
		failNext(route: FakeRoute, failure: Failure) {
			failures.set(route, failure);
		},
		/** Refuses the next request to a route the way Ryzome words a refusal. */
		refuseNext(route: FakeRoute, status: number, kind: string) {
			refusals.set(
				route,
				Response.json({ kind, message: "made-up words" }, { status }),
			);
		},
		requestsTo: (route: FakeRoute) =>
			requests.filter((request) => request.route === route),
		/** The conversations that exist and are not deleted. */
		liveConversations: () =>
			[...conversations.entries()].flatMap(([id, kept]) =>
				kept.deleted ? [] : [{ id, title: kept.title }],
			),
		/** Every conversation the fake was ever asked to make or add to. */
		everyConversationId: () => [...conversations.keys()],
		/** The ID of every run the fake started. */
		runIds: () => [...runs.keys()],
	};
}

export type FakeRyzome = ReturnType<typeof fakeRyzome>;

/**
 * The calls of `/ask` through ryzome-core's own clients, the way the bot
 * builds them, for one access token. The global `fetch` must be the fake's
 * when this is called.
 */
export function askClients(accessToken = ACCESS_TOKEN) {
	const settings = {
		accessToken,
		authMode: "bearer",
		apiUrl: RYZOME_API_URL,
		appUrl: RYZOME_APP_URL,
	} as const;

	return {
		conversations: new RyzomeClient(settings),
		runs: createRunCalls(settings),
	};
}

/** The same calls as one gateway, with no sign-in in between. */
export function askGateway(accessToken = ACCESS_TOKEN): AskGateway {
	const { conversations, runs } = askClients(accessToken);

	return {
		createConversation: (...input) =>
			conversations.createConversation(...input),
		addConversationMessage: (...input) =>
			conversations.addConversationMessage(...input),
		listConversationMessages: (...input) =>
			conversations.listConversationMessages(...input),
		deleteConversations: (...input) =>
			conversations.deleteConversations(...input),
		startRun: (...input) => runs.startRun(...input),
		getRun: (...input) => runs.getRun(...input),
	};
}
