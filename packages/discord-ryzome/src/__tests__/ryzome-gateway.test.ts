import { RyzomeApiError } from "@ryzome-ai/ryzome-core";
import { describe, expect, it, vi } from "vitest";
import type { RyzomeConnection } from "../connection.js";
import {
	createAccountCheck,
	createSignedInGateway,
} from "../ryzome-gateway.js";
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

describe("createAccountCheck", () => {
	it("tells the stories' own account from another one and from no answer", async () => {
		const getDocument = vi
			.fn()
			.mockResolvedValueOnce({})
			.mockRejectedValueOnce(apiError(404))
			.mockRejectedValueOnce(apiError(403))
			.mockRejectedValueOnce(apiError(500))
			.mockRejectedValueOnce(new TypeError("fetch failed"));

		const clientFor = vi.fn((_accessToken: string) => ({ getDocument }));
		const check = createAccountCheck(clientFor);
		const answers: string[] = [];

		for (let call = 0; call < 5; call += 1) {
			answers.push(await check("made-up-access-token", BUNDLE_ID));
		}

		expect(answers).toEqual([
			"same",
			"different",
			"different",
			"unknown",
			"unknown",
		]);
		expect(clientFor).toHaveBeenCalledWith("made-up-access-token");
		expect(getDocument).toHaveBeenCalledWith(BUNDLE_ID);
	});
});
