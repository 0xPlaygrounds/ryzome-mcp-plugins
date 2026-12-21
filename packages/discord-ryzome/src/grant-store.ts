import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

/**
 * - `connected`: the stored refresh token is the current one.
 * - `refreshing`: that token has been sent to Ryzome and the answer is not
 *   stored yet. The token may be spent.
 * - `broken`: the stored token can no longer be trusted or used. Someone has
 *   to sign in again.
 */
export type GrantState = "connected" | "refreshing" | "broken";

/** One server's sign-in to Ryzome. The refresh token is only ever held sealed. */
export interface Grant {
	guildId: string;
	sealedRefreshToken: Uint8Array;
	keyVersion: number;
	scope: string;
	/** The Discord ID of the member who ran connect. Stored, never logged or shown. */
	connectedBy: string;
	connectedAt: string;
	refreshedAt: string;
	state: GrantState;
}

export type NewGrant = Omit<Grant, "refreshedAt" | "state">;

export interface RotatedToken {
	sealedRefreshToken: Uint8Array;
	keyVersion: number;
	scope: string;
	refreshedAt: string;
}

export interface GrantStore {
	find(guildId: string): Grant | undefined;
	/** Stores a new grant as connected, in place of any earlier one for the server. */
	save(grant: NewGrant): void;
	/**
	 * Marks a connected grant as mid-refresh, before its token is sent. Returns
	 * false, and changes nothing, when the grant is not connected.
	 */
	claimForRefresh(guildId: string): boolean;
	/** Returns a claimed grant to connected, after a refresh that was never sent. */
	releaseClaim(guildId: string): void;
	/**
	 * Stores the rotated token and returns a claimed grant to connected. Returns
	 * false when no claimed grant was there to take it.
	 */
	completeRefresh(guildId: string, rotated: RotatedToken): boolean;
	markBroken(guildId: string): void;
	remove(guildId: string): void;
}

const grantRowSchema = z.object({
	guild_id: z.string(),
	sealed_refresh_token: z.instanceof(Uint8Array),
	key_version: z.number().int(),
	scope: z.string(),
	connected_by: z.string(),
	connected_at: z.string(),
	refreshed_at: z.string(),
	state: z.enum(["connected", "refreshing", "broken"]),
});

/**
 * The `grants` table: one row per server. A grant found mid-refresh when the
 * table is opened was interrupted by a stop or a crash. Its answer is lost and
 * its token may be spent, so it is marked broken and never sent again.
 */
export function createGrantStore(database: DatabaseSync): GrantStore {
	database.exec(`
		CREATE TABLE IF NOT EXISTS grants (
			guild_id TEXT PRIMARY KEY,
			sealed_refresh_token BLOB NOT NULL,
			key_version INTEGER NOT NULL,
			scope TEXT NOT NULL,
			connected_by TEXT NOT NULL,
			connected_at TEXT NOT NULL,
			refreshed_at TEXT NOT NULL,
			state TEXT NOT NULL CHECK (state IN ('connected', 'refreshing', 'broken'))
		) STRICT;
		UPDATE grants SET state = 'broken' WHERE state = 'refreshing';
	`);

	const select = database.prepare("SELECT * FROM grants WHERE guild_id = ?");

	const upsert = database.prepare(`
		INSERT OR REPLACE INTO grants (
			guild_id, sealed_refresh_token, key_version, scope,
			connected_by, connected_at, refreshed_at, state
		) VALUES (?, ?, ?, ?, ?, ?, ?, 'connected')
	`);

	const claim = database.prepare(
		"UPDATE grants SET state = 'refreshing' WHERE guild_id = ? AND state = 'connected'",
	);

	const release = database.prepare(
		"UPDATE grants SET state = 'connected' WHERE guild_id = ? AND state = 'refreshing'",
	);

	const rotate = database.prepare(`
		UPDATE grants
		SET sealed_refresh_token = ?, key_version = ?, scope = ?, refreshed_at = ?, state = 'connected'
		WHERE guild_id = ? AND state = 'refreshing'
	`);

	const breakGrant = database.prepare(
		"UPDATE grants SET state = 'broken' WHERE guild_id = ?",
	);

	const remove = database.prepare("DELETE FROM grants WHERE guild_id = ?");

	return {
		find(guildId) {
			const row = select.get(guildId);

			if (row === undefined) return undefined;

			const grant = grantRowSchema.parse({ ...row });

			return {
				guildId: grant.guild_id,
				sealedRefreshToken: grant.sealed_refresh_token,
				keyVersion: grant.key_version,
				scope: grant.scope,
				connectedBy: grant.connected_by,
				connectedAt: grant.connected_at,
				refreshedAt: grant.refreshed_at,
				state: grant.state,
			};
		},

		save(grant) {
			upsert.run(
				grant.guildId,
				grant.sealedRefreshToken,
				grant.keyVersion,
				grant.scope,
				grant.connectedBy,
				grant.connectedAt,
				grant.connectedAt,
			);
		},

		claimForRefresh(guildId) {
			return Number(claim.run(guildId).changes) > 0;
		},

		releaseClaim(guildId) {
			release.run(guildId);
		},

		completeRefresh(guildId, rotated) {
			const { changes } = rotate.run(
				rotated.sealedRefreshToken,
				rotated.keyVersion,
				rotated.scope,
				rotated.refreshedAt,
				guildId,
			);

			return Number(changes) > 0;
		},

		markBroken(guildId) {
			breakGrant.run(guildId);
		},

		remove(guildId) {
			remove.run(guildId);
		},
	};
}
