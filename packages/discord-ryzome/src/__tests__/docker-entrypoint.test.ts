import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ENTRYPOINT = fileURLToPath(
	new URL("../../docker-entrypoint.sh", import.meta.url),
);

/**
 * Runs the image's start script with stand-ins first on the PATH: `id` says
 * which user the script runs as, and `mkdir`, `chown` and `setpriv` only write
 * down what they were asked to do. Nothing here needs root, makes a directory
 * or changes an owner, also when the tests themselves run as root.
 */
function start(options: { uid: number; databasePath?: string }) {
	const standIns = mkdtempSync(join(tmpdir(), "discord-ryzome-entrypoint-"));
	const record = join(standIns, "record");

	const standIn = (name: string, script: string) => {
		writeFileSync(join(standIns, name), `#!/bin/sh\n${script}\n`);
		chmodSync(join(standIns, name), 0o755);
	};

	standIn("id", `echo ${options.uid}`);
	standIn("mkdir", `echo "mkdir $*" >> "${record}"`);
	standIn("chown", `echo "chown $*" >> "${record}"`);
	standIn("setpriv", `echo "setpriv $*" >> "${record}"`);

	// Only what is set here reaches the script: nothing from the machine's own
	// environment decides where the store is.
	const env: NodeJS.ProcessEnv = {
		PATH: `${standIns}:${process.env.PATH ?? ""}`,
	};

	if (options.databasePath !== undefined) {
		env.DISCORD_RYZOME_DB_PATH = options.databasePath;
	}

	const run = spawnSync("sh", [ENTRYPOINT, "echo", "started"], {
		encoding: "utf8",
		env,
	});

	return {
		status: run.status,
		stdout: run.stdout,
		stderr: run.stderr,
		asRoot: existsSync(record)
			? readFileSync(record, "utf8").trim().split("\n")
			: [],
	};
}

// The script is written for the image, which is Debian: it needs GNU realpath.
describe.skipIf(process.platform !== "linux")("docker-entrypoint.sh", () => {
	it.each([
		[undefined, "/data"],
		["/data/stories.sqlite", "/data"],
		["/data/newsroom/stories.sqlite", "/data/newsroom"],
		["/data/./stories.sqlite", "/data"],
		["/data/newsroom/../stories.sqlite", "/data"],
	])(
		"started as root with the store at %s, makes %s, gives it to the node user and drops to it",
		(databasePath, dataDirectory) => {
			const run = start({ uid: 0, databasePath });

			// A new volume has no directory under /data yet, so it is made first.
			expect(run.asRoot).toEqual([
				`mkdir -p -- ${dataDirectory}`,
				`chown -R node:node ${dataDirectory}`,
				"setpriv --reuid=node --regid=node --init-groups echo started",
			]);
			expect(run.status).toBe(0);
		},
	);

	it.each([
		// Other spellings of the root directory and of the bot's own directory.
		"/data/../stories.sqlite",
		"/data/../repo/stories.sqlite",
		"/data/newsroom/../../etc/stories.sqlite",
		"//repo/stories.sqlite",
		"/./stories.sqlite",
		// Plain paths outside the data directory.
		"/stories.sqlite",
		"/data",
		"/repo/stories.sqlite",
		"/repo/packages/discord-ryzome/data/stories.sqlite",
		"/etc/stories.sqlite",
		"/usr/local/bin/stories.sqlite",
		// A name that only begins like the data directory.
		"/database/stories.sqlite",
		// Relative paths.
		"stories.sqlite",
		"./data/stories.sqlite",
		"data/stories.sqlite",
		"-R/stories.sqlite",
	])(
		"started as root with the store at %s, makes no directory, changes no owner and does not start",
		(databasePath) => {
			const run = start({ uid: 0, databasePath });

			expect(run.asRoot).toEqual([]);
			expect(run.stdout).toBe("");
			expect(run.stderr).toContain("DISCORD_RYZOME_DB_PATH");
			expect(run.status).toBe(1);
		},
	);

	it("started as any other user, makes no directory, changes no owner and starts the command directly", () => {
		const run = start({ uid: 1000, databasePath: "/etc/stories.sqlite" });

		expect(run.asRoot).toEqual([]);
		expect(run.stdout).toBe("started\n");
		expect(run.status).toBe(0);
	});
});
