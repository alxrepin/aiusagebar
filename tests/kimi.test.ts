import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KimiProvider, parseKimiCredentialFile, parseKimiUsage, readKimiCliLogin, scopedCredentialFile } from "../src/bun/providers/kimi";
import { ReauthRequiredError, type ProviderContext } from "../src/bun/providers/types";

describe("Kimi usage parsing", () => {
	test("ratio quotas (current API): 5h, weekly, monthly", () => {
		const w = parseKimiUsage({
			goods_version: 2,
			usages: {
				limit_5h: { used_ratio: 0.3, reset_time: "2026-09-11T18:00:00Z" },
				limit_7d: { used_ratio: "0.2", reset_time: "2026-09-15T00:00:00Z" },
				limit_month_total: { used_ratio: 0.4 },
				limit_month_code: { used_ratio: 0.25 },
			},
		});
		expect(w.map((x) => [x.id, x.shortLabel, x.kind, Math.round(x.usedPercent)])).toEqual([
			["session", "5h", "short", 30],
			["weekly", "7d", "long", 20],
			["monthly", "30d", "other", 40],
		]);
		expect(w[0]?.resetsAt).toBe("2026-09-11T18:00:00.000Z");
	});

	test("new plans without a weekly limit use the monthly one as the long window", () => {
		const w = parseKimiUsage({ usages: { limit_5h: { used_ratio: 0.1 }, limit_month_total: { used_ratio: 0.5 } } });
		expect(w.map((x) => [x.id, x.kind])).toEqual([
			["session", "short"],
			["monthly", "long"],
		]);
	});

	test("count quotas (older API): weekly summary plus windowed limits", () => {
		const w = parseKimiUsage({
			usage: { used: "40", limit: "1000", remaining: "960", resetTime: "2026-08-03T05:20:51Z" },
			limits: [
				{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "75", resetTime: "2026-01-06T13:33:02.717479433Z" } },
			],
		});
		expect(w.map((x) => [x.id, x.shortLabel, x.kind, x.usedPercent])).toEqual([
			["session", "5h", "short", 25],
			["weekly", "7d", "long", 4],
		]);
		expect(w[0]?.resetsAt).toBe("2026-01-06T13:33:02.717Z");
	});

	test("ignores junk", () => {
		expect(parseKimiUsage(null)).toEqual([]);
		expect(parseKimiUsage({ usages: { limit_5h: { used_ratio: "n/a" } }, limits: [{}], usage: { limit: 0 } })).toEqual([]);
	});
});

describe("Kimi Code CLI login", () => {
	const home = () => mkdtempSync(join(tmpdir(), "aiub-kimi-"));
	const write = (path: string, data: unknown) => {
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, JSON.stringify(data));
	};
	const soon = () => Math.floor(Date.now() / 1000) + 600;

	test("reads ~/.kimi-code, with expires_at in seconds", async () => {
		const dir = home();
		write(join(dir, ".kimi-code/credentials/kimi-code.json"), { access_token: "at", refresh_token: "rt", expires_at: 1_900_000_000 });
		expect(await readKimiCliLogin({ homeDir: dir })).toEqual({ accessToken: "at", expiresAt: 1_900_000_000_000, region: "cn" });
	});

	test("kimi.ai logins live in a scoped file chosen by the region marker", async () => {
		const dir = home();
		mkdirSync(join(dir, ".kimi-code"), { recursive: true });
		writeFileSync(join(dir, ".kimi-code/region"), "global\n");
		expect(scopedCredentialFile("global")).toBe("kimi-code-env-0e4f99c69cc27850.json");
		write(join(dir, ".kimi-code/credentials", scopedCredentialFile("global")), { access_token: "g", expires_at: soon() });
		expect(await readKimiCliLogin({ homeDir: dir })).toMatchObject({ accessToken: "g", region: "global" });
	});

	test("falls back to the archived Python CLI (~/.kimi) and prefers a valid token", async () => {
		const dir = home();
		write(join(dir, ".kimi-code/credentials/kimi-code.json"), { access_token: "old", expires_at: 1000.5 });
		write(join(dir, ".kimi/credentials/kimi-code.json"), { access_token: "py", expires_at: soon() + 0.25 });
		expect(await readKimiCliLogin({ homeDir: dir })).toMatchObject({ accessToken: "py", region: "cn" });
	});

	test("an empty token means the CLI was signed out", () => {
		expect(parseKimiCredentialFile(JSON.stringify({ access_token: "", refresh_token: "" }))).toBeNull();
		expect(parseKimiCredentialFile("{}")).toBeNull();
	});

	test("nothing there", async () => {
		expect(await readKimiCliLogin({ homeDir: home() })).toBeNull();
	});
});

/** Scripted fetch: each call takes the next response whose matcher fits the URL. */
function scriptedFetch(script: Array<[RegExp, number, unknown]>) {
	const calls: Array<{ url: string; body?: string; auth?: string }> = [];
	const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		const headers = new Headers(init?.headers);
		calls.push({ url, body: init?.body ? String(init.body) : undefined, auth: headers.get("authorization") ?? undefined });
		const i = script.findIndex(([re]) => re.test(url));
		if (i < 0) throw new Error(`unexpected request ${url}`);
		const [, status, body] = script.splice(i, 1)[0]!;
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	return { fn, calls };
}

const ctxWith = (f: typeof fetch, extra: Partial<ProviderContext> = {}): ProviderContext => ({
	openUrl() {},
	fetch: f,
	homeDir: mkdtempSync(join(tmpdir(), "aiub-kimi-")),
	platform: "linux",
	...extra,
});

describe("Kimi provider", () => {
	test("device sign-in: opens the verification page, polls until approved, reads the profile", async () => {
		const opened: string[] = [];
		const { fn, calls } = scriptedFetch([
			[/device_authorization$/, 200, { device_code: "dc", user_code: "ABCD", verification_uri_complete: "https://www.kimi.com/code/authorize_device?user_code=ABCD", interval: 0, expires_in: 60 }],
			[/oauth\/token$/, 400, { error: "authorization_pending" }],
			[/oauth\/token$/, 200, { access_token: "at", refresh_token: "rt", expires_in: 900 }],
			[/coding\/v1\/me$/, 200, { user_id: "u-1", email: "me@example.com", user_level_name: "Allegretto" }],
		]);
		const result = await new KimiProvider().authenticate("oauth", ctxWith(fn, { openUrl: (u) => opened.push(u) }));
		expect(opened).toEqual(["https://www.kimi.com/code/authorize_device?user_code=ABCD"]);
		expect(result).toMatchObject({ label: "me@example.com", identity: "cn:u-1", credentials: { source: "oauth", region: "cn", accessToken: "at", refreshToken: "rt", plan: "Allegretto" } });
		expect(calls.filter((c) => c.url.endsWith("/oauth/token")).every((c) => c.body?.includes("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"))).toBe(true);
	});

	test("kimi.ai sign-in uses the international hosts", async () => {
		const { fn, calls } = scriptedFetch([
			[/auth\.kimi\.ai\/api\/oauth\/device_authorization$/, 200, { device_code: "dc", verification_uri_complete: "https://www.kimi.ai/x", interval: 0 }],
			[/auth\.kimi\.ai\/api\/oauth\/token$/, 200, { access_token: "at", expires_in: 900 }],
			[/api\.kimi\.ai\/coding\/v1\/me$/, 200, { user_id: "u-2" }],
		]);
		const result = await new KimiProvider().authenticate("oauth-global", ctxWith(fn));
		expect(result.identity).toBe("global:u-2");
		expect(calls).toHaveLength(3);
	});

	test("a declined sign-in fails with a clear message", async () => {
		const { fn } = scriptedFetch([
			[/device_authorization$/, 200, { device_code: "dc", verification_uri_complete: "https://www.kimi.com/x", interval: 0 }],
			[/oauth\/token$/, 400, { error: "access_denied" }],
		]);
		await expect(new KimiProvider().authenticate("oauth", ctxWith(fn))).rejects.toThrow(/declined/);
	});

	test("refreshes an expiring token, keeps the rotated refresh token and returns it", async () => {
		const { fn, calls } = scriptedFetch([
			[/oauth\/token$/, 200, { access_token: "at2", refresh_token: "rt2", expires_in: 900 }],
			[/usages$/, 200, { usages: { limit_5h: { used_ratio: 0.5 } } }],
		]);
		const creds = { source: "oauth", region: "cn", accessToken: "at1", refreshToken: "rt1", expiresAt: Date.now() + 60_000, deviceId: "d" };
		const r = await new KimiProvider().fetchUsage(creds, ctxWith(fn));
		expect(r.usage.windows[0]?.usedPercent).toBe(50);
		expect(r.credentials).toMatchObject({ accessToken: "at2", refreshToken: "rt2" });
		expect(calls[0]?.body).toContain("refresh_token=rt1");
		expect(calls[1]?.auth).toBe("Bearer at2");
	});

	test("a rejected refresh asks to sign in again", async () => {
		const { fn } = scriptedFetch([[/oauth\/token$/, 400, { error: "invalid_grant" }]]);
		const creds = { source: "oauth", region: "cn", accessToken: "at1", refreshToken: "rt1", expiresAt: Date.now() - 1, deviceId: "d" };
		await expect(new KimiProvider().fetchUsage(creds, ctxWith(fn))).rejects.toBeInstanceOf(ReauthRequiredError);
	});

	test("CLI-linked: uses the CLI token as is and never refreshes it", async () => {
		const ctx = ctxWith(scriptedFetch([[/usages$/, 200, { usages: { limit_7d: { used_ratio: 0.1 } } }]]).fn);
		const file = join(ctx.homeDir, ".kimi-code/credentials/kimi-code.json");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify({ access_token: "cli", refresh_token: "cli-rt", expires_at: Date.now() / 1000 + 600 }));
		const r = await new KimiProvider().fetchUsage({ source: "kimi-cli" }, ctx);
		expect(r.usage.windows[0]?.id).toBe("weekly");
		expect(r.credentials).toBeUndefined();

		writeFileSync(file, JSON.stringify({ access_token: "cli", refresh_token: "cli-rt", expires_at: Date.now() / 1000 - 10 }));
		const err = await new KimiProvider().fetchUsage({ source: "kimi-cli" }, ctx).catch((e) => e);
		expect(err).toBeInstanceOf(ReauthRequiredError);
		expect((err as ReauthRequiredError).selfHealing).toBe(true);
	});

	test("linking the CLI login needs a fresh token", async () => {
		const ctx = ctxWith(scriptedFetch([]).fn);
		const file = join(ctx.homeDir, ".kimi-code/credentials/kimi-code.json");
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, JSON.stringify({ access_token: "cli", expires_at: Date.now() / 1000 - 10 }));
		await expect(new KimiProvider().authenticate("kimi-cli", ctx)).rejects.toThrow(/expired/);
	});
});
