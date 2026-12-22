import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RyzomeConnection } from "../connection.js";
import {
	ACCOUNT_CHECK_TIMEOUT_MS,
	type AskClients,
	createAccountCheck,
	createSignedInAskGateway,
	createSignedInGateway,
} from "../ryzome-gateway.js";
import { RyzomeRunError } from "../ryzome-runs.js";
import type { RyzomeGateway } from "../story-library.js";
import { BUNDLE_ID, GUILD_ID } from "./support.js";

function apiError(status: number): RyzomeApiError {
	return new RyzomeApiError({
		stage: "createDocument",
		method: "POST",
		path: "/made-up-path",
		status,
		body: "",
		retryable: false,
	});
}

function gatewayWith(createDocument: RyzomeGateway["createDocument"]) {
	const connection = {
		accessToken: vi
			.fn<RyzomeConnection["accessToken"]>()
			.mockResolvedValue("made-up-access-token"),
		forgetAccessToken: vi.fn<RyzomeConnection["forgetAccessToken"]>(),
	};

	const clientFor = vi.fn((_accessToken: string) => ({
		createBundle: vi.fn<RyzomeGateway["createBundle"]>(),
		createDocument,
		patchBundle: vi.fn<RyzomeGateway["patchBundle"]>(),
		requestUploadUrl: vi.fn<RyzomeGateway["requestUploadUrl"]>(),
		uploadFile: vi.fn<RyzomeGateway["uploadFile"]>(),
	}));

	return {
		connection,
		clientFor,
		gateway: createSignedInGateway(GUILD_ID, connection, clientFor),
	};
}

const document = {
	title: "made-up title",
	content: { _type: "Website", _content: { url: "https://example.com" } },
} as const;

describe("createSignedInGateway", () => {
	it("asks for the server's current access token before every call", async () => {
		const { gateway, connection, clientFor } = gatewayWith(
			vi.fn().mockResolvedValue({ _id: { $oid: BUNDLE_ID } }),
		);

		await gateway.createDocument(document);
		await gateway.createDocument(document);

		expect(connection.accessToken).toHaveBeenCalledTimes(2);
		expect(connection.accessToken).toHaveBeenCalledWith(GUILD_ID);
		expect(clientFor).toHaveBeenCalledWith("made-up-access-token");
		expect(connection.forgetAccessToken).not.toHaveBeenCalled();
	});

	it("drops the access token when Ryzome answers 401, and only then", async () => {
		const failing = vi
			.fn<RyzomeGateway["createDocument"]>()
			.mockRejectedValueOnce(apiError(500))
			.mockRejectedValueOnce(apiError(401));

		const { gateway, connection } = gatewayWith(failing);

		await expect(gateway.createDocument(document)).rejects.toMatchObject({
			status: 500,
		});
		expect(connection.forgetAccessToken).not.toHaveBeenCalled();

		await expect(gateway.createDocument(document)).rejects.toMatchObject({
			status: 401,
		});
		expect(connection.forgetAccessToken).toHaveBeenCalledWith(GUILD_ID);
	});
});

function askGatewayWith(getRun: AskClients["runs"]["getRun"]) {
	const connection = {
		accessToken: vi
			.fn<RyzomeConnection["accessToken"]>()
			.mockResolvedValue("made-up-access-token"),
		forgetAccessToken: vi.fn<RyzomeConnection["forgetAccessToken"]>(),
	};

	const deleteConversations = vi
		.fn<AskClients["conversations"]["deleteConversations"]>()
		.mockResolvedValue(true);

	const clientFor = vi.fn((_accessToken: string) => ({
		conversations: {
			createConversation: vi.fn(),
			addConversationMessage: vi.fn(),
			listConversationMessages: vi.fn(),
			deleteConversations,
		},
		runs: { startRun: vi.fn(), getRun },
	}));

	return {
		connection,
		clientFor,
		deleteConversations,
		gateway: createSignedInAskGateway(GUILD_ID, connection, clientFor),
	};
}

describe("createSignedInAskGateway", () => {
	it("asks for the server's current access token before every call, to a conversation or to a run", async () => {
		const getRun = vi.fn<AskClients["runs"]["getRun"]>().mockResolvedValue({
			id: "c".repeat(24),
			status: "running",
			failureKind: undefined,
			resultMessageId: undefined,
		});

		const { gateway, connection, clientFor, deleteConversations } =
			askGatewayWith(getRun);

		await gateway.getRun("c".repeat(24));
		await gateway.deleteConversations(["d".repeat(24)]);

		expect(connection.accessToken).toHaveBeenCalledTimes(2);
		expect(connection.accessToken).toHaveBeenCalledWith(GUILD_ID);
		expect(clientFor).toHaveBeenCalledTimes(2);
		expect(clientFor).toHaveBeenCalledWith("made-up-access-token");
		expect(getRun).toHaveBeenCalledWith("c".repeat(24));
		expect(deleteConversations).toHaveBeenCalledWith(["d".repeat(24)]);
	});

	it("drops the access token when Ryzome answers a run call with 401, and only then", async () => {
		const failing = vi
			.fn<AskClients["runs"]["getRun"]>()
			.mockRejectedValueOnce(new RyzomeRunError("getRun", 403))
			.mockRejectedValueOnce(new RyzomeRunError("getRun", 401));

		const { gateway, connection } = askGatewayWith(failing);

		await expect(gateway.getRun("c".repeat(24))).rejects.toMatchObject({
			status: 403,
		});
		expect(connection.forgetAccessToken).not.toHaveBeenCalled();

		await expect(gateway.getRun("c".repeat(24))).rejects.toMatchObject({
			status: 401,
		});
		expect(connection.forgetAccessToken).toHaveBeenCalledWith(GUILD_ID);
	});
});

describe("createAccountCheck", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("counts only the bundle's owner as the stories' own account", async () => {
		const getDocument = vi
			.fn()
			.mockResolvedValueOnce({ permissions: "owner" })
			// Shared with the account, by invite or by link: it can read the
			// bundle, and with "edit" even change its contents.
			.mockResolvedValueOnce({ permissions: "read" })
			.mockResolvedValueOnce({ permissions: "comment" })
			.mockResolvedValueOnce({ permissions: "edit" })
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(apiError(404))
			.mockRejectedValueOnce(apiError(403))
			.mockRejectedValueOnce(apiError(500))
			.mockRejectedValueOnce(new TypeError("fetch failed"));

		const clientFor = vi.fn((_accessToken: string) => ({ getDocument }));
		const check = createAccountCheck(clientFor);
		const answers: string[] = [];

		for (let call = 0; call < 9; call += 1) {
			answers.push(await check("made-up-access-token", BUNDLE_ID));
		}

		expect(answers).toEqual([
			"same",
			"different",
			"different",
			"different",
			"unknown",
			"different",
			"different",
			"unknown",
			"unknown",
		]);
		expect(clientFor).toHaveBeenCalledWith("made-up-access-token");
		expect(getDocument).toHaveBeenCalledWith(BUNDLE_ID);
	});

	it("stops waiting for Ryzome at the time limit, and then does not know", async () => {
		vi.useFakeTimers();

		const getDocument = vi.fn().mockReturnValue(new Promise(() => {}));
		const check = createAccountCheck(() => ({ getDocument }));
		const answers: string[] = [];

		const asked = check("made-up-access-token", BUNDLE_ID).then((answer) =>
			answers.push(answer),
		);

		await vi.advanceTimersByTimeAsync(ACCOUNT_CHECK_TIMEOUT_MS - 1);

		expect(answers).toEqual([]);

		await vi.advanceTimersByTimeAsync(1);
		await asked;

		expect(answers).toEqual(["unknown"]);
	});
});
