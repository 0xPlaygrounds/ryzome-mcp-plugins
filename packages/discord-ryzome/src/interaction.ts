import { z } from "zod";
import { CommandOptionType } from "./commands.js";

const snowflake = z.string().regex(/^\d{17,20}$/);

const InteractionType = { Ping: 1, ApplicationCommand: 2 } as const;

/** Message flag for a reply only the person who ran the command can see. */
const EPHEMERAL = 1 << 6;

const attachmentSchema = z.object({
	filename: z.string(),
	size: z.number().int().nonnegative(),
	url: z.string(),
	content_type: z.string().optional(),
});

const textOptionSchema = z.object({
	name: z.string(),
	type: z.literal(CommandOptionType.String),
	value: z.string(),
});

/** An attachment option's value is the key of the file under `resolved.attachments`. */
const attachmentOptionSchema = z.object({
	name: z.string(),
	type: z.literal(CommandOptionType.Attachment),
	value: z.string(),
});

const subcommandSchema = z.object({
	name: z.string(),
	type: z.literal(CommandOptionType.Subcommand),
	options: z
		.array(
			z.discriminatedUnion("type", [textOptionSchema, attachmentOptionSchema]),
		)
		.optional(),
});

/**
 * The member who ran the command. `permissions` is the member's total in the
 * channel, as a decimal string of bit flags. Discord puts it in the signed
 * payload.
 */
const memberSchema = z.object({
	roles: z.array(snowflake),
	permissions: z
		.string()
		.regex(/^\d{1,30}$/)
		.optional(),
	// Read to count the member's uses against the limits, which stay in
	// memory, and by `/ryzome connect`. It is never logged.
	user: z.object({ id: snowflake }),
});

const optionSchema = z.discriminatedUnion("type", [
	textOptionSchema,
	attachmentOptionSchema,
	subcommandSchema,
]);

/**
 * The parts of a command interaction the bot reads. Everything else Discord
 * sends (the member's name, avatar, locale and so on) is dropped here. The
 * member's ID is read for the usage limits and by `/ryzome connect`, which
 * records who connected.
 */
const commandInteractionSchema = z.object({
	id: snowflake,
	token: z.string().min(1),
	guild_id: snowflake.optional(),
	channel_id: snowflake.optional(),
	member: memberSchema.optional(),
	data: z.object({
		name: z.string(),
		options: z.array(optionSchema).optional(),
		resolved: z
			.object({
				attachments: z.record(z.string(), attachmentSchema).optional(),
			})
			.optional(),
	}),
});

const interactionKindSchema = z.object({ type: z.number().int() });

export type Attachment = z.infer<typeof attachmentSchema>;

export type CommandOption = z.infer<typeof optionSchema>;

export type CommandInteraction = z.infer<typeof commandInteractionSchema>;

export type ReceivedInteraction =
	| { kind: "ping" }
	| { kind: "command"; interaction: CommandInteraction }
	| { kind: "unsupported" };

/**
 * Decodes a verified request body. Returns nothing when the body is not an
 * interaction the bot can read, which the server answers with a 400.
 */
export function parseInteraction(
	rawBody: Uint8Array,
): ReceivedInteraction | undefined {
	let json: unknown;

	try {
		json = JSON.parse(Buffer.from(rawBody).toString("utf8"));
	} catch {
		return undefined;
	}

	const kind = interactionKindSchema.safeParse(json);

	if (!kind.success) return undefined;

	if (kind.data.type === InteractionType.Ping) return { kind: "ping" };

	if (kind.data.type !== InteractionType.ApplicationCommand) {
		return { kind: "unsupported" };
	}

	const command = commandInteractionSchema.safeParse(json);

	return command.success
		? { kind: "command", interaction: command.data }
		: undefined;
}

export type InteractionReply =
	| { type: 1 }
	| {
			type: 4;
			data: { content: string; flags: number; allowed_mentions: { parse: [] } };
	  }
	| { type: 5; data: { flags: number } };

export interface CommandOutcome {
	/** Sent to Discord at once, inside its three-second limit. */
	reply: InteractionReply;
	/** The slower work, started after the reply has been sent. */
	followUp?: () => Promise<void>;
}

/**
 * The text or attachment key given for one option of a command, if any.
 */
export function optionValue(
	options: readonly CommandOption[] | undefined,
	name: string,
	type: typeof CommandOptionType.String | typeof CommandOptionType.Attachment,
): string | undefined {
	for (const option of options ?? []) {
		if (option.name === name && option.type === type) return option.value;
	}

	return undefined;
}

export const pong: InteractionReply = { type: 1 };

/** A final answer only the person who ran the command sees. */
export function privateMessage(content: string): CommandOutcome {
	return {
		reply: {
			type: 4,
			data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } },
		},
	};
}

/** A private "working" state, to be replaced by `followUp` within 15 minutes. */
export function workPrivately(followUp: () => Promise<void>): CommandOutcome {
	return { reply: { type: 5, data: { flags: EPHEMERAL } }, followUp };
}
