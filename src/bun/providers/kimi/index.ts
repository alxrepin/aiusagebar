import { join } from "node:path";
import pkg from "../../../../package.json";
import type { LimitWindow } from "../../../shared/types";
import { decodeJwt } from "../../auth/oauth";
import {
	RateLimitedError,
	ReauthRequiredError,
	type AuthResult,
	type Credentials,
	type FetchResult,
	type ProviderContext,
	type UsageProvider,
} from "../types";

export type KimiRegion = "cn" | "global";

// Public OAuth client of the Kimi Code CLI (device authorization grant).
// Kimi runs two separate account systems: kimi.com and kimi.ai.
export const KIMI_OAUTH = {
	clientId: "17e5f671-d194-4dfb-9706-5516cb48c098",
	regions: {
		cn: { oauthHost: "https://auth.kimi.com", baseUrl: "https://api.kimi.com/coding/v1" },
		global: { oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" },
	} satisfies Record<KimiRegion, { oauthHost: string; baseUrl: string }>,
	/** The CLI gives up on a device login after 15 minutes. */
	maxLoginMs: 15 * 60_000,
};

interface OAuthCreds {
	source: "oauth";
	region: KimiRegion;
	accessToken: string;
	refreshToken?: string;
	/** epoch ms */
	expiresAt?: number;
	/** Random id sent as X-Msh-Device-Id; the token is bound to the device that signed in. */
	deviceId: string;
	plan?: string;
}

/** Linked to the Kimi Code CLI login; re-read every time, never refreshed by us. */
interface CliCreds {
	source: "kimi-cli";
	plan?: string;
}

type KimiCreds = OAuthCreds | CliCreds;

interface TokenResponse {
	access_token?: string;
	refresh_token?: string;
	expires_in?: number;
	error?: string;
	error_description?: string;
}

// ---- usage parsing -----------------------------------------------------------

/** Numbers arrive as numbers or decimal strings. */
function num(v: unknown): number | undefined {
	const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : Number.NaN;
	return Number.isFinite(n) ? n : undefined;
}

const record = (v: unknown): Record<string, unknown> | undefined =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const clampPercent = (n: number) => Math.max(0, Math.min(100, n));

function isoTime(v: unknown): string | undefined {
	if (typeof v !== "string" || !v) return undefined;
	const ms = Date.parse(v);
	return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function describeSeconds(seconds: number | undefined): Pick<LimitWindow, "id" | "label" | "shortLabel" | "kind"> | undefined {
	if (!seconds || seconds <= 0) return undefined;
	if (seconds <= 24 * 3600) {
		const hours = Math.round(seconds / 3600);
		return hours >= 1
			? { id: "session", label: `${hours}-hour limit`, shortLabel: `${hours}h`, kind: "short" }
			: { id: "session", label: `${Math.round(seconds / 60)}-minute limit`, shortLabel: `${Math.round(seconds / 60)}m`, kind: "short" };
	}
	const days = Math.round(seconds / 86400);
	if (days === 7) return { id: "weekly", label: "Weekly", shortLabel: "7d", kind: "long" };
	if (days >= 28 && days <= 31) return { id: "monthly", label: "Monthly", shortLabel: "30d", kind: "long" };
	return { id: `${days}d`, label: `${days}-day limit`, shortLabel: `${days}d`, kind: "long" };
}

/** Old quota rows: `{ used, limit, remaining, resetTime }`, counts as decimal strings. */
function countRow(raw: unknown): { usedPercent: number; resetsAt?: string } | undefined {
	const r = record(raw);
	if (!r) return undefined;
	const limit = num(r.limit);
	if (!limit || limit <= 0) return undefined;
	const remaining = num(r.remaining);
	const used = num(r.used) ?? (remaining !== undefined ? limit - remaining : undefined);
	if (used === undefined) return undefined;
	const resetsAt =
		isoTime(r.resetTime ?? r.reset_time ?? r.resetAt ?? r.reset_at) ??
		(num(r.resetIn ?? r.reset_in ?? r.ttl) !== undefined ? new Date(Date.now() + num(r.resetIn ?? r.reset_in ?? r.ttl)! * 1000).toISOString() : undefined);
	return { usedPercent: clampPercent((used / limit) * 100), resetsAt };
}

function windowSeconds(window: Record<string, unknown> | undefined): number | undefined {
	const duration = num(window?.duration);
	if (!duration) return undefined;
	const unit = String(window?.timeUnit ?? window?.time_unit ?? "").toUpperCase();
	if (unit.includes("MINUTE")) return duration * 60;
	if (unit.includes("HOUR")) return duration * 3600;
	if (unit.includes("DAY")) return duration * 86400;
	return duration;
}

/**
 * Parses `GET /coding/v1/usages`. Since September 2026 the API reports ratios
 * per window (`usages.limit_5h`, `limit_7d`, `limit_month_total`); older plans
 * reported counts (`usage` = the weekly quota, `limits[]` = shorter windows).
 * Both are read; the newer form wins when a window appears in both.
 */
export function parseKimiUsage(json: unknown): LimitWindow[] {
	const root = record(json) ?? {};
	const out: LimitWindow[] = [];
	const push = (w: LimitWindow) => {
		if (!out.some((o) => o.id === w.id)) out.push(w);
	};

	const quota = record(root.usages);
	if (quota) {
		const hasWeekly = !!record(quota.limit_7d);
		const rows: Array<[string, Omit<LimitWindow, "usedPercent" | "resetsAt">]> = [
			["limit_5h", { id: "session", label: "5-hour limit", shortLabel: "5h", kind: "short", windowSeconds: 5 * 3600 }],
			["limit_7d", { id: "weekly", label: "Weekly", shortLabel: "7d", kind: "long", windowSeconds: 7 * 86400 }],
			// limit_month_code is the Kimi Code share of the monthly total, not a separate cap.
			["limit_month_total", { id: "monthly", label: "Monthly", shortLabel: "30d", kind: hasWeekly ? "other" : "long", windowSeconds: 30 * 86400 }],
		];
		for (const [key, meta] of rows) {
			const entry = record(quota[key]);
			const ratio = num(entry?.used_ratio);
			if (ratio === undefined) continue;
			push({ ...meta, usedPercent: clampPercent(ratio * 100), resetsAt: isoTime(entry?.reset_time) });
		}
	}

	const limits = Array.isArray(root.limits) ? root.limits : [];
	for (const item of limits) {
		const it = record(item);
		if (!it) continue;
		const detail = record(it.detail) ?? it;
		const seconds = windowSeconds(record(it.window) ?? it);
		const desc = describeSeconds(seconds);
		const row = countRow(detail);
		if (!desc || !row) continue;
		push({ ...desc, ...row, windowSeconds: seconds });
	}

	const summary = countRow(root.usage);
	if (summary) push({ id: "weekly", label: "Weekly", shortLabel: "7d", kind: "long", windowSeconds: 7 * 86400, ...summary });

	return out;
}

// ---- Kimi Code CLI login ------------------------------------------------------

export interface KimiCliLogin {
	accessToken: string;
	/** epoch ms */
	expiresAt?: number;
	region: KimiRegion;
}

/** Credential file name the CLI uses for a non-default endpoint pair (e.g. the kimi.ai region). */
export function scopedCredentialFile(region: KimiRegion): string {
	const { oauthHost, baseUrl } = KIMI_OAUTH.regions[region];
	const digest = new Bun.CryptoHasher("sha256").update(JSON.stringify({ oauthHost, baseUrl })).digest("hex").slice(0, 16);
	return `kimi-code-env-${digest}.json`;
}

export function parseKimiCredentialFile(text: string): { accessToken: string; expiresAt?: number } | null {
	const json = record(JSON.parse(text));
	const token = json?.access_token;
	// An empty token is the CLI's "this login was revoked" marker.
	if (typeof token !== "string" || !token) return null;
	const exp = num(json?.expires_at);
	return { accessToken: token, expiresAt: exp !== undefined ? Math.round(exp * 1000) : undefined };
}

/**
 * Reads the Kimi Code CLI login: ~/.kimi-code (current CLI, $KIMI_CODE_HOME)
 * or ~/.kimi (the archived Python kimi-cli, $KIMI_SHARE_DIR). Read-only: Kimi
 * rotates refresh tokens, so refreshing here would sign the CLI out.
 */
export async function readKimiCliLogin(ctx: Pick<ProviderContext, "homeDir">): Promise<KimiCliLogin | null> {
	const home = process.env.KIMI_CODE_HOME ?? join(ctx.homeDir, ".kimi-code");
	const legacy = process.env.KIMI_SHARE_DIR ?? join(ctx.homeDir, ".kimi");
	const marker = await Bun.file(join(home, "region"))
		.text()
		.then((t) => t.trim())
		.catch(() => "");
	const preferred: KimiRegion = marker === "global" ? "global" : "cn";
	const other: KimiRegion = preferred === "global" ? "cn" : "global";
	const fileFor = (region: KimiRegion) => (region === "cn" ? "kimi-code.json" : scopedCredentialFile(region));

	const candidates: Array<{ path: string; region: KimiRegion }> = [
		{ path: join(home, "credentials", fileFor(preferred)), region: preferred },
		{ path: join(home, "credentials", fileFor(other)), region: other },
		{ path: join(legacy, "credentials", "kimi-code.json"), region: "cn" },
	];
	const found: KimiCliLogin[] = [];
	for (const c of candidates) {
		try {
			const file = Bun.file(c.path);
			if (!(await file.exists())) continue;
			const parsed = parseKimiCredentialFile(await file.text());
			if (parsed) found.push({ ...parsed, region: c.region });
		} catch {
			// unreadable or not JSON: try the next one
		}
	}
	// The first one that is still valid, else the first one at all (to report it as expired).
	return found.find((f) => !isExpired(f)) ?? found[0] ?? null;
}

const isExpired = (t: { expiresAt?: number }, marginMs = 0) => t.expiresAt !== undefined && t.expiresAt - marginMs < Date.now();

// ---- provider -------------------------------------------------------------------

const sleep = (ms: number, signal?: AbortSignal) =>
	new Promise<void>((resolve, reject) => {
		if (signal?.aborted) return reject(new Error("Sign-in cancelled"));
		const timer = setTimeout(resolve, ms);
		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer);
				reject(new Error("Sign-in cancelled"));
			},
			{ once: true },
		);
	});

function planName(raw: unknown): string | undefined {
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

export class KimiProvider implements UsageProvider {
	readonly id = "kimi";
	readonly displayName = "Kimi";
	// A "K" in a rounded square, monochrome.
	readonly iconPath =
		"M8 3h8a5 5 0 0 1 5 5v8a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V8a5 5 0 0 1 5-5zm0 2a3 3 0 0 0-3 3v8a3 3 0 0 0 3 3h8a3 3 0 0 0 3-3V8a3 3 0 0 0-3-3H8zm.5 2.5h2v9h-2v-9zm2 3.1 2.9-3.1h2.5L12.3 12l3.6 4.5h-2.5l-2.9-3.1v-2.8z";
	readonly localAuthMethod = "kimi-cli";
	readonly authMethods = [
		{
			id: "oauth",
			label: "Sign in on kimi.com",
			description: "Opens kimi.com in your browser to confirm the sign-in. Tokens stay on this computer.",
			kind: "browser" as const,
		},
		{
			id: "oauth-global",
			label: "Sign in on kimi.ai",
			description: "For accounts on the international site kimi.ai.",
			kind: "browser" as const,
		},
		{
			id: "kimi-cli",
			label: "Use Kimi Code CLI login",
			description: "Reuses the existing `kimi` CLI sign-in on this computer (~/.kimi-code).",
			kind: "instant" as const,
		},
	];

	async authenticate(methodId: string, ctx: ProviderContext): Promise<AuthResult> {
		if (methodId === "kimi-cli") return this.linkCli(ctx);
		if (methodId === "oauth") return this.deviceLogin("cn", ctx);
		if (methodId === "oauth-global") return this.deviceLogin("global", ctx);
		throw new Error(`Unknown auth method ${methodId}`);
	}

	private async linkCli(ctx: ProviderContext): Promise<AuthResult> {
		const cli = await readKimiCliLogin(ctx);
		if (!cli) throw new Error("No Kimi Code CLI login found. Run `kimi` and sign in first, or use browser sign-in.");
		if (isExpired(cli)) {
			throw new Error("The Kimi Code CLI login has expired. Run `kimi` once to renew it, or use browser sign-in.");
		}
		const me = await this.fetchMe(cli.region, cli.accessToken, ctx).catch(() => undefined);
		return {
			credentials: { source: "kimi-cli", plan: me?.plan } satisfies CliCreds,
			label: me?.label ?? "Kimi Code CLI",
			identity: identityOf(cli.region, cli.accessToken, me?.userId),
		};
	}

	private headers(deviceId?: string): Record<string, string> {
		return {
			accept: "application/json",
			"user-agent": `AIUsageBar/${pkg.version}`,
			"x-msh-platform": "aiusagebar",
			"x-msh-version": pkg.version,
			...(deviceId ? { "x-msh-device-id": deviceId } : {}),
		};
	}

	private async postForm(ctx: ProviderContext, url: string, body: Record<string, string>, deviceId: string) {
		const res = await ctx.fetch(url, {
			method: "POST",
			headers: { ...this.headers(deviceId), "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(body).toString(),
			signal: ctx.signal,
		});
		const text = await res.text();
		let data: TokenResponse & Record<string, unknown> = {};
		try {
			data = JSON.parse(text);
		} catch {
			// not JSON (e.g. an HTML error page)
		}
		return { status: res.status, data, text };
	}

	/** OAuth 2.0 device authorization grant, the same flow `kimi login` uses. */
	private async deviceLogin(region: KimiRegion, ctx: ProviderContext): Promise<AuthResult> {
		const { oauthHost } = KIMI_OAUTH.regions[region];
		const deviceId = crypto.randomUUID();
		const start = await this.postForm(ctx, `${oauthHost}/api/oauth/device_authorization`, { client_id: KIMI_OAUTH.clientId }, deviceId);
		const deviceCode = start.data.device_code;
		const verifyUrl = start.data.verification_uri_complete;
		if (start.status !== 200 || typeof deviceCode !== "string" || typeof verifyUrl !== "string") {
			throw new Error(`Kimi sign-in could not start (HTTP ${start.status}): ${start.text.slice(0, 200)}`);
		}
		ctx.openUrl(verifyUrl);

		let interval = Math.max(1, num(start.data.interval) ?? 5) * 1000;
		const expiresIn = (num(start.data.expires_in) ?? 1800) * 1000;
		const deadline = Date.now() + Math.min(expiresIn, KIMI_OAUTH.maxLoginMs);
		while (Date.now() < deadline) {
			await sleep(interval, ctx.signal);
			const poll = await this.postForm(
				ctx,
				`${oauthHost}/api/oauth/token`,
				{ client_id: KIMI_OAUTH.clientId, device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
				deviceId,
			);
			if (poll.status === 200 && poll.data.access_token) {
				const creds: OAuthCreds = { source: "oauth", region, deviceId, ...tokenFields(poll.data) };
				const me = await this.fetchMe(region, creds.accessToken, ctx, deviceId).catch(() => undefined);
				creds.plan = me?.plan;
				return {
					credentials: creds as unknown as Credentials,
					label: me?.label ?? "Kimi",
					identity: identityOf(region, creds.accessToken, me?.userId),
				};
			}
			if (poll.status >= 500) continue;
			switch (poll.data.error) {
				case "authorization_pending":
					continue;
				case "slow_down":
					interval += 5000;
					continue;
				case "expired_token":
					throw new Error("The Kimi sign-in code expired. Please try again.");
				case "access_denied":
					throw new Error("The sign-in was declined on Kimi.");
				default:
					throw new Error(`Kimi sign-in failed (HTTP ${poll.status}): ${poll.data.error_description ?? poll.text.slice(0, 200)}`);
			}
		}
		throw new Error("Sign-in timed out");
	}

	private async fetchMe(region: KimiRegion, accessToken: string, ctx: ProviderContext, deviceId?: string) {
		const res = await ctx.fetch(`${KIMI_OAUTH.regions[region].baseUrl}/me`, {
			headers: { ...this.headers(deviceId), authorization: `Bearer ${accessToken}` },
			signal: ctx.signal,
		});
		if (!res.ok) return undefined;
		const me = record(await res.json()) ?? {};
		const str = (k: string) => (typeof me[k] === "string" && me[k] ? (me[k] as string) : undefined);
		return {
			userId: str("user_id"),
			label: str("email") ?? str("username") ?? str("nickname"),
			plan: planName(me.user_level_name),
		};
	}

	async fetchUsage(raw: Credentials, ctx: ProviderContext): Promise<FetchResult> {
		const creds = raw as unknown as KimiCreds;
		let region: KimiRegion;
		let accessToken: string;
		let deviceId: string | undefined;
		let updated: OAuthCreds | undefined;

		if (creds.source === "kimi-cli") {
			const cli = await readKimiCliLogin(ctx);
			if (!cli) throw new ReauthRequiredError("Kimi Code CLI login not found. Run `kimi` to sign in again.");
			if (isExpired(cli, 30_000)) {
				// Its tokens live minutes; the CLI renews them while it runs. We must not, or it would be signed out.
				throw new ReauthRequiredError("Kimi Code CLI token expired. Run `kimi` to renew it, or sign in with the browser.", true);
			}
			region = cli.region;
			accessToken = cli.accessToken;
		} else {
			region = creds.region;
			deviceId = creds.deviceId;
			updated = isExpired(creds, 5 * 60_000) ? await this.refresh(creds, ctx) : undefined;
			accessToken = (updated ?? creds).accessToken;
		}

		const request = (token: string) =>
			ctx.fetch(`${KIMI_OAUTH.regions[region].baseUrl}/usages`, {
				headers: { ...this.headers(deviceId), authorization: `Bearer ${token}` },
				signal: ctx.signal,
			});

		let res = await request(accessToken);
		if (res.status === 401 && creds.source === "oauth" && !updated) {
			updated = await this.refresh(creds, ctx);
			res = await request(updated.accessToken);
		}
		if (res.status === 401) {
			throw creds.source === "kimi-cli"
				? new ReauthRequiredError("Kimi Code CLI token was rejected. Run `kimi` to renew it, or sign in with the browser.", true)
				: new ReauthRequiredError("Kimi session expired. Please sign in again.");
		}
		if (res.status === 429) {
			throw new RateLimitedError("Kimi usage API is rate limiting", Number(res.headers.get("retry-after")) || undefined);
		}
		if (!res.ok) throw new Error(`Kimi usage API responded ${res.status}`);

		const windows = parseKimiUsage(await res.json());
		return {
			usage: { plan: creds.plan, windows },
			credentials: updated as unknown as Credentials | undefined,
		};
	}

	private async refresh(creds: OAuthCreds, ctx: ProviderContext): Promise<OAuthCreds> {
		if (!creds.refreshToken) throw new ReauthRequiredError("Kimi session expired. Please sign in again.");
		const res = await this.postForm(
			ctx,
			`${KIMI_OAUTH.regions[creds.region].oauthHost}/api/oauth/token`,
			{ client_id: KIMI_OAUTH.clientId, grant_type: "refresh_token", refresh_token: creds.refreshToken },
			creds.deviceId,
		);
		if (res.status === 200 && res.data.access_token) return { ...creds, ...tokenFields(res.data, creds.refreshToken) };
		if (res.status === 400 || res.status === 401 || res.status === 403) {
			throw new ReauthRequiredError("Kimi session expired. Please sign in again.");
		}
		if (res.status === 429) throw new RateLimitedError("Kimi sign-in server is rate limiting");
		throw new Error(`Kimi token refresh failed (HTTP ${res.status})`);
	}
}

/** Kimi rotates refresh tokens: always keep the newest one. */
function tokenFields(token: TokenResponse, previousRefresh?: string) {
	const expiresIn = num(token.expires_in);
	return {
		accessToken: token.access_token!,
		refreshToken: token.refresh_token ?? previousRefresh,
		expiresAt: expiresIn !== undefined ? Date.now() + expiresIn * 1000 : undefined,
	};
}

/** Kimi accounts are per region; fall back to the token's subject if /me is unavailable. */
function identityOf(region: KimiRegion, accessToken: string, userId?: string): string | undefined {
	const claims = decodeJwt(accessToken);
	const id = userId ?? (typeof claims.sub === "string" ? claims.sub : typeof claims.user_id === "string" ? claims.user_id : undefined);
	return id ? `${region}:${id}` : undefined;
}
