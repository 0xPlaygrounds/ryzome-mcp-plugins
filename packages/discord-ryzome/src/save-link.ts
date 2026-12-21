import { LINK_MAX_LENGTH } from "./commands.js";

export type SavableLink =
	| { kind: "website"; url: string }
	| { kind: "youtube"; videoId: string };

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

	const videoId = youtubeVideoId(url);

	return videoId
		? { kind: "youtube", videoId }
		: { kind: "website", url: url.href };
}
