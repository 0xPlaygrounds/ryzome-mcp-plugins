/** Discord's numeric option types for the three kinds this bot uses. */
export const CommandOptionType = {
	Subcommand: 1,
	String: 3,
	Attachment: 11,
} as const;

export const SLUG_MAX_LENGTH = 80;

export const SECTION_MAX_LENGTH = 40;

export const LINK_MAX_LENGTH = 2000;

export const QUESTION_MAX_LENGTH = 1000;

/**
 * The commands registered for the server. They carry no default permission
 * limit: the bot checks the Editors role itself on every use, because a
 * server's admins can re-assign who may run a command.
 */
export const guildCommands = [
	{
		type: 1,
		name: "story",
		description: "Story tools",
		options: [
			{
				type: CommandOptionType.Subcommand,
				name: "new",
				description: "Open a story post with its own Ryzome bundle",
				options: [
					{
						type: CommandOptionType.String,
						name: "slug",
						description: "The story's short working name",
						required: true,
						min_length: 1,
						max_length: SLUG_MAX_LENGTH,
					},
					{
						type: CommandOptionType.String,
						name: "section",
						description: "The section, such as News or Sports",
						required: false,
						max_length: SECTION_MAX_LENGTH,
					},
				],
			},
		],
	},
	{
		type: 1,
		name: "save",
		description: "Save a link or a file to this story's Ryzome bundle",
		options: [
			{
				type: CommandOptionType.String,
				name: "link",
				description: "A web link to save",
				required: false,
				max_length: LINK_MAX_LENGTH,
			},
			{
				type: CommandOptionType.Attachment,
				name: "file",
				description: "A PDF, Office file or image, up to 20 MB",
				required: false,
			},
		],
	},
] as const;

/**
 * `/ryzome`, registered only when the bot signs in to Ryzome. Connect and
 * disconnect are for members who may manage the server, and the bot checks
 * that itself on every use.
 */
const ryzomeCommand = {
	type: 1,
	name: "ryzome",
	description: "This server's connection to Ryzome",
	options: [
		{
			type: CommandOptionType.Subcommand,
			name: "connect",
			description:
				"Sign in to the Ryzome account that holds this server's stories",
		},
		{
			type: CommandOptionType.Subcommand,
			name: "disconnect",
			description:
				"End the sign-in and remove this server's records from the bot",
		},
		{
			type: CommandOptionType.Subcommand,
			name: "status",
			description: "Show whether Ryzome is connected",
		},
	],
} as const;

export const signInGuildCommands = [...guildCommands, ryzomeCommand] as const;

/**
 * `/ask`, registered only when `DISCORD_RYZOME_ASK` is on and the bot signs
 * in to Ryzome. The run it starts is not held to the story's bundle, so the
 * description says where the command belongs for now.
 */
const askCommand = {
	type: 1,
	name: "ask",
	description:
		"Test servers only: ask Ryzome's AI a question with this story's bundle attached",
	options: [
		{
			type: CommandOptionType.String,
			name: "question",
			description: "Your question",
			required: true,
			min_length: 1,
			max_length: QUESTION_MAX_LENGTH,
		},
	],
} as const;

export const askGuildCommands = [...signInGuildCommands, askCommand] as const;

export type GuildCommands =
	| typeof guildCommands
	| typeof signInGuildCommands
	| typeof askGuildCommands;
