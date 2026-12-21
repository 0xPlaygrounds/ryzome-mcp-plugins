import type { RyzomeConnection, SignInOutcome } from "./connection.js";
import type { CallbackHandler, CallbackPage } from "./server.js";

interface PageText {
	status: number;
	heading: string;
	body: string;
}

const RUN_CONNECT_AGAIN = "Run /ryzome connect in Discord for a new link.";

/** Every page is fixed text. Nothing from the request is ever put into one. */
const PAGES: Record<SignInOutcome, PageText> = {
	connected: {
		status: 200,
		heading: "Ryzome is connected",
		body: "You can close this page and go back to Discord.",
	},
	expired: {
		status: 400,
		heading: "This sign-in link no longer works",
		body: `A link works once, for 10 minutes. ${RUN_CONNECT_AGAIN}`,
	},
	"wrong-issuer": {
		status: 400,
		heading: "This sign-in didn't come from Ryzome",
		body: `Nothing was connected. ${RUN_CONNECT_AGAIN}`,
	},
	declined: {
		status: 400,
		heading: "The sign-in was not approved",
		body: `Nothing was connected. ${RUN_CONNECT_AGAIN}`,
	},
	"exchange-failed": {
		status: 502,
		heading: "Ryzome didn't finish the sign-in",
		body: `Nothing was connected. ${RUN_CONNECT_AGAIN}`,
	},
	partial: {
		status: 400,
		heading: "The bot needs every permission it asked for",
		body: `Some were switched off, so nothing was connected. ${RUN_CONNECT_AGAIN} Leave every permission on.`,
	},
	"different-account": {
		status: 409,
		heading: "This account can't open this server's stories",
		body: "Nothing was changed. Sign in with the Ryzome account that holds the stories. If their newest bundle was deleted in Ryzome, or you want to move to another account, run /ryzome disconnect first: the bot then forgets the older posts.",
	},
	unverified: {
		status: 502,
		heading: "Ryzome couldn't be checked",
		body: `The bot couldn't confirm that this account holds this server's stories, so nothing was changed. ${RUN_CONNECT_AGAIN}`,
	},
	"storage-failed": {
		status: 500,
		heading: "The bot couldn't store the sign-in",
		body: `Nothing was connected. ${RUN_CONNECT_AGAIN}`,
	},
};

function render(text: PageText): CallbackPage {
	return {
		status: text.status,
		html: `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Ryzome for Discord</title>
</head>
<body>
<h1>${text.heading}</h1>
<p>${text.body}</p>
</body>
</html>
`,
	};
}

/** The page for one outcome of a sign-in. */
export function callbackPage(outcome: SignInOutcome): CallbackPage {
	return render(PAGES[outcome]);
}

/**
 * `GET /oauth/callback`: where Ryzome sends the browser after a sign-in. The
 * answer is one of a few fixed pages.
 */
export function createCallbackHandler(
	connection: Pick<RyzomeConnection, "completeSignIn">,
): CallbackHandler {
	return async (query) => callbackPage(await connection.completeSignIn(query));
}
