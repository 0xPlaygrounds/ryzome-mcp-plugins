import { isIP } from "node:net";
import { LINK_MAX_LENGTH } from "./commands.js";

/**
 * A link as it will be stored. The title is made from the link's own text,
 * because the bot never opens a link to read the page's title.
 */
export type SavableLink =
	| { kind: "website"; url: string; title: string }
	| { kind: "youtube"; videoId: string; title: string };

/** Long enough to tell two pages of one site apart in a bundle's list. */
const TITLE_MAX_LENGTH = 100;

const YOUTUBE_HOSTS = new Set([
	"youtube.com",
	"www.youtube.com",
	"m.youtube.com",
	"music.youtube.com",
]);

const VIDEO_ID = /^[\w-]{11}$/;

function youtubeVideoId(url: URL): string | undefined {
	const path = url.pathname.replace(/\/$/, "");
	let candidate: string | undefined;

	if (url.hostname === "youtu.be") {
		candidate = path.slice(1);
	} else if (YOUTUBE_HOSTS.has(url.hostname)) {
		candidate =
			path === "/watch"
				? (url.searchParams.get("v") ?? undefined)
				: /^\/shorts\/([^/]+)$/.exec(path)?.[1];
	}

	return candidate && VIDEO_ID.test(candidate) ? candidate : undefined;
}

/**
 * The site and the path of an address. The query and the fragment are left
 * out, because they can carry tracking codes or access tokens and the title
 * is shown wherever the bundle is listed.
 */
function websiteTitle(url: URL): string {
	const site = url.hostname.replace(/^www\./, "");
	const path = url.pathname.replace(/\/+$/, "");
	const title = `${site}${path}`;

	return title.length > TITLE_MAX_LENGTH
		? `${title.slice(0, TITLE_MAX_LENGTH - 1)}…`
		: title;
}

/**
 * Whether a host is a name on the public web: not an IP address, and not a
 * single-label name such as "localhost" or a machine on someone's own network.
 * The bot never opens a link, but whoever opens it later from the bundle would
 * be sent to their own machine or network.
 */
function isPublicHostName(hostname: string): boolean {
	// A fully qualified name may end in a dot. An IPv6 address is written
	// without dots, so the second check is the one that refuses it.
	const host = hostname.replace(/\.$/, "");

	return isIP(host) === 0 && host.includes(".");
}

/**
 * Decides how a link is stored. The bot never opens the link: it only reads
 * the text. Returns nothing for anything that is not a plain web address.
 */
export function classifyLink(text: string): SavableLink | undefined {
	const trimmed = text.trim();

	if (trimmed.length > LINK_MAX_LENGTH || !URL.canParse(trimmed)) {
		return undefined;
	}

	const url = new URL(trimmed);
	const isWebAddress = url.protocol === "https:" || url.protocol === "http:";

	// An address with a user name or password in it would store a credential.
	if (!isWebAddress || !url.hostname || url.username || url.password) {
		return undefined;
	}

	if (!isPublicHostName(url.hostname)) return undefined;

	const videoId = youtubeVideoId(url);

	return videoId
		? { kind: "youtube", videoId, title: `YouTube video ${videoId}` }
		: { kind: "website", url: url.href, title: websiteTitle(url) };
}
