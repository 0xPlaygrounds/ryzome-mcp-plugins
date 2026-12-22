import { RyzomeApiError, type RyzomeClient } from "@ryzome-ai/ryzome-core";
import type {
	AskGateway,
	ConversationCalls,
	MessageRead,
} from "./ask-library.js";
import type { AccountCheck, RyzomeConnection } from "./connection.js";
import { type RunCalls, RyzomeRunError } from "./ryzome-runs.js";
import type { RyzomeGateway } from "./story-library.js";

/** Builds a Ryzome client that acts with one access token. */
export type RyzomeClientFactory<Client> = (accessToken: string) => Client;

type SignedInConnection = Pick<
	RyzomeConnection,
	"accessToken" | "forgetAccessToken"
>;

/**
 * Makes one Ryzome call in sign-in mode. Every call gets a current access
 * token from the server's grant first, so a token is never used past its end
 * and no call can reach Ryzome while the server is disconnected.
 */
function createSignedInCaller<Client>(
	guildId: string,
	connection: SignedInConnection,
	clientFor: RyzomeClientFactory<Client>,
) {
	return async <Result>(
		use: (client: Client) => Promise<Result>,
	): Promise<Result> => {
		const client = clientFor(await connection.accessToken(guildId));

		try {
			return await use(client);
		} catch (cause) {
			const refused =
				cause instanceof RyzomeApiError || cause instanceof RyzomeRunError;

			// Ryzome no longer accepts this token, for example because the sign-in
			// was cancelled on Ryzome's side. Dropping it makes the next command
			// refresh, which settles whether the sign-in still stands.
			if (refused && cause.status === 401) {
				connection.forgetAccessToken(guildId);
			}

			throw cause;
		}
	};
}

/** The bot's Ryzome calls for `/story new` and `/save` in sign-in mode. */
export function createSignedInGateway(
	guildId: string,
	connection: SignedInConnection,
	clientFor: RyzomeClientFactory<RyzomeGateway>,
): RyzomeGateway {
	const call = createSignedInCaller(guildId, connection, clientFor);

	return {
		createBundle: (...input) => call((client) => client.createBundle(...input)),
		createDocument: (...input) =>
			call((client) => client.createDocument(...input)),
		patchBundle: (...input) => call((client) => client.patchBundle(...input)),
		requestUploadUrl: (...input) =>
			call((client) => client.requestUploadUrl(...input)),
		uploadFile: (...input) => call((client) => client.uploadFile(...input)),
	};
}

/** The two clients `/ask` calls through, both acting with one access token. */
export interface AskClients {
	conversations: ConversationCalls;
	runs: RunCalls;
}

/** The bot's Ryzome calls for `/ask`. It exists in sign-in mode only. */
export function createSignedInAskGateway(
	guildId: string,
	connection: SignedInConnection,
	clientFor: RyzomeClientFactory<AskClients>,
): AskGateway {
	const call = createSignedInCaller(guildId, connection, clientFor);

	return {
		createConversation: (...input) =>
			call(({ conversations }) => conversations.createConversation(...input)),
		addConversationMessage: (...input) =>
			call<MessageRead>(({ conversations }) =>
				conversations.addConversationMessage(...input),
			),
		listConversationMessages: (...input) =>
			call(({ conversations }) =>
				conversations.listConversationMessages(...input),
			),
		deleteConversations: (...input) =>
			call(({ conversations }) => conversations.deleteConversations(...input)),
		startRun: (...input) => call(({ runs }) => runs.startRun(...input)),
		getRun: (...input) => call(({ runs }) => runs.getRun(...input)),
	};
}

/** How long Ryzome may take to say who owns a bundle. */
export const ACCOUNT_CHECK_TIMEOUT_MS = 10_000;

type AccountAnswer = Awaited<ReturnType<AccountCheck>>;

/**
 * Tells whether the account behind a fresh access token owns the server's
 * stories, by asking Ryzome for one of their bundles. It needs no name and no
 * email, and nothing is stored.
 *
 * Being able to read the bundle proves nothing: Ryzome lets everyone a bundle
 * is shared with read it, by invite or by link. Only the account that owns it
 * is told "owner", and only that answer counts as the same account. No clear
 * answer inside the time limit counts as not knowing.
 */
export function createAccountCheck(
	clientFor: RyzomeClientFactory<Pick<RyzomeClient, "getDocument">>,
): AccountCheck {
	const ask = async (
		accessToken: string,
		bundleId: string,
	): Promise<AccountAnswer> => {
		try {
			const bundle = await clientFor(accessToken).getDocument(bundleId);

			switch (bundle.permissions) {
				case "owner":
					return "same";
				case "read":
				case "comment":
				case "edit":
					return "different";
				default:
					return "unknown";
			}
		} catch (cause) {
			const status = cause instanceof RyzomeApiError ? cause.status : 0;

			return status === 403 || status === 404 ? "different" : "unknown";
		}
	};

	return (accessToken, bundleId) => {
		let timer: NodeJS.Timeout | undefined;

		const tooLate = new Promise<AccountAnswer>((resolve) => {
			timer = setTimeout(() => resolve("unknown"), ACCOUNT_CHECK_TIMEOUT_MS);
		});

		return Promise.race([ask(accessToken, bundleId), tooLate]).finally(() => {
			clearTimeout(timer);
		});
	};
}
