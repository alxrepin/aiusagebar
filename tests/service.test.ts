import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerProvider } from "../src/bun/providers/registry";
import { RateLimitedError, ReauthRequiredError, type UsageProvider } from "../src/bun/providers/types";
import { ConfigStore } from "../src/bun/store/config";
import { MemoryStore } from "../src/bun/store/secrets";
import { UsageService } from "../src/bun/usage/service";

let used = 10;
let fail: Error | null = null;
let calls = 0;

const fake: UsageProvider = {
	id: "fake",
	displayName: "Fake",
	iconPath: "",
	authMethods: [{ id: "token", label: "Token", description: "", kind: "instant" }],
	async authenticate() {
		return { credentials: { token: "t1" }, label: "me@example.com", identity: "user-1" };
	},
	async fetchUsage(creds) {
		calls++;
		if (fail) throw fail;
		return {
			usage: {
				plan: "Test",
				windows: [
					{ id: "session", label: "Session", shortLabel: "5h", kind: "short", usedPercent: used },
					{ id: "weekly", label: "Weekly", shortLabel: "7d", kind: "long", usedPercent: used / 2 },
				],
			},
			credentials: { ...creds, token: "t2" },
		};
	},
};
registerProvider(fake);

function makeService() {
	const dir = mkdtempSync(join(tmpdir(), "aiub-"));
	const config = new ConfigStore(join(dir, "config.json"));
	const secrets = new MemoryStore();
	const service = new UsageService({
		config,
		secrets,
		platform: "mac",
		baseContext: { openUrl() {}, fetch, homeDir: dir, platform: "darwin" },
	});
	return { service, config, secrets };
}

beforeEach(() => {
	used = 10;
	fail = null;
	calls = 0;
});

describe("UsageService", () => {
	test("adding an account stores secrets separately and fetches usage", async () => {
		const { service, config, secrets } = makeService();
		const account = await service.startAuth("fake", "token");
		const state = service.getState();

		expect(state.accounts).toHaveLength(1);
		expect(state.usage[account.id]?.windows[0]?.usedPercent).toBe(10);
		expect(state.rings.map((r) => r.progress)).toEqual([0.1, 0.05]);
		// Rotated credentials were persisted to the secret store, not the config file.
		expect(JSON.parse((await secrets.get(`account-${account.id}`))!)).toEqual({ token: "t2" });
		const file = await Bun.file(config.path).text();
		expect(file).not.toContain("t1");
		expect(file).not.toContain("t2");
	});

	test("re-connecting the same identity does not duplicate the account", async () => {
		const { service } = makeService();
		await service.startAuth("fake", "token");
		await service.startAuth("fake", "token");
		expect(service.getState().accounts).toHaveLength(1);
	});

	test("removing an account clears usage, secrets and ring slots", async () => {
		const { service, secrets } = makeService();
		const a = await service.startAuth("fake", "token");
		await service.setRing(2, { accountId: a.id, windowId: "weekly" });
		await service.removeAccount(a.id);
		const s = service.getState();
		expect(s.accounts).toEqual([]);
		expect(s.usage[a.id]).toBeUndefined();
		expect(s.settings.rings.every((r) => r === null)).toBe(true);
		expect(await secrets.get(`account-${a.id}`)).toBeNull();
	});

	test("setRing switches to custom mode seeded with the auto layout", async () => {
		const { service } = makeService();
		const a = await service.startAuth("fake", "token");
		await service.setRing(0, { accountId: a.id, windowId: "weekly" });
		const s = service.getState();
		expect(s.settings.ringMode).toBe("custom");
		expect(s.settings.rings).toEqual([
			{ accountId: a.id, windowId: "weekly" },
			{ accountId: a.id, windowId: "weekly" },
			null,
		]);
	});

	test("errors are reported and backed off; reauth errors are flagged", async () => {
		const { service } = makeService();
		const a = await service.startAuth("fake", "token");

		fail = new Error("boom");
		await service.refreshAll({ force: true });
		expect(service.getState().status[a.id]).toMatchObject({ state: "error", message: "boom", needsReauth: false });

		const before = calls;
		await service.refreshAll(); // within backoff → skipped
		expect(calls).toBe(before);

		fail = new ReauthRequiredError("sign in again");
		await service.refreshAll({ force: true });
		expect(service.getState().status[a.id]).toMatchObject({ state: "error", needsReauth: true });

		// Last good data is kept while erroring.
		expect(service.getState().usage[a.id]?.windows[0]?.usedPercent).toBe(10);
	});

	test("state survives a restart via the config file", async () => {
		const { service, config } = makeService();
		await service.startAuth("fake", "token");
		const reloaded = new ConfigStore(config.path);
		await reloaded.load();
		expect(reloaded.data.accounts).toHaveLength(1);
		expect(Object.values(reloaded.data.usage)[0]?.windows).toHaveLength(2);
	});
});

describe("UsageService alerts", () => {
	test("notifies once when a limit drops below the threshold and persists that", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aiub-"));
		const config = new ConfigStore(join(dir, "config.json"));
		const notes: string[] = [];
		const service = new UsageService({
			config,
			secrets: new MemoryStore(),
			platform: "mac",
			notify: (title) => notes.push(title),
			baseContext: { openUrl() {}, fetch, homeDir: dir, platform: "darwin" },
		});
		used = 50;
		await service.startAuth("fake", "token");
		expect(notes).toEqual([]);

		used = 90; // 10% left on the session window
		await service.refreshAll({ force: true });
		await service.refreshAll({ force: true });
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatch(/Fake/);
		expect(config.data.alerted).toEqual([expect.stringMatching(/\|session$/)]);

		// Raising the threshold re-checks the data we already have: weekly is at 45% used → 55% left.
		await service.updateSettings({ alertThreshold: 60 });
		expect(notes).toHaveLength(2);
	});
});

describe("UsageService reconnect", () => {
	test("tells the user once when an account needs to sign in again, and again after it recovered", async () => {
		const dir = mkdtempSync(join(tmpdir(), "aiub-"));
		const notes: string[] = [];
		const service = new UsageService({
			config: new ConfigStore(join(dir, "config.json")),
			secrets: new MemoryStore(),
			platform: "mac",
			notify: (title) => notes.push(title),
			baseContext: { openUrl() {}, fetch, homeDir: dir, platform: "darwin" },
		});
		await service.startAuth("fake", "token");
		fail = new ReauthRequiredError("expired");
		await service.refreshAll({ force: true });
		await service.refreshAll({ force: true });
		expect(notes.filter((n) => /sign in again|войти заново/.test(n))).toHaveLength(1);

		fail = null;
		await service.refreshAll({ force: true });
		fail = new ReauthRequiredError("expired");
		await service.refreshAll({ force: true });
		expect(notes.filter((n) => /sign in again|войти заново/.test(n))).toHaveLength(2);
	});
});

describe("settings migration", () => {
	test("default refresh is 1 minute; old default 5 migrates, manual choices stay", async () => {
		const { normalizeSettings, migrateSettings } = await import("../src/bun/store/config");
		expect(normalizeSettings(undefined).refreshMinutes).toBe(1);
		expect(migrateSettings(1, { refreshMinutes: 5 })?.refreshMinutes).toBe(1);
		expect(migrateSettings(undefined, { refreshMinutes: 5 })?.refreshMinutes).toBe(1);
		expect(migrateSettings(1, { refreshMinutes: 10 })?.refreshMinutes).toBe(10);
		expect(migrateSettings(2, { refreshMinutes: 5 })?.refreshMinutes).toBe(5);

		const dir = mkdtempSync(join(tmpdir(), "aiub-"));
		const path = join(dir, "config.json");
		await Bun.write(path, JSON.stringify({ version: 1, settings: { refreshMinutes: 5 }, accounts: [], usage: {} }));
		const store = new ConfigStore(path);
		await store.load();
		expect(store.data.settings.refreshMinutes).toBe(1);
		expect(store.data.version).toBe(2);
	});
});

describe("UsageService rate limits", () => {
	let limitedCalls = 0;
	let limitedFail: Error | null = null;
	const limited: UsageProvider = {
		id: "limited",
		displayName: "Limited",
		iconPath: "",
		authMethods: [{ id: "token", label: "Token", description: "", kind: "instant" }],
		minRefreshSeconds: 180,
		async authenticate() {
			return { credentials: {}, label: "me@example.com", identity: "limited-1" };
		},
		async fetchUsage() {
			limitedCalls++;
			if (limitedFail) throw limitedFail;
			return { usage: { windows: [{ id: "weekly", label: "Weekly", shortLabel: "7d", kind: "long", usedPercent: 13 }] } };
		},
	};
	registerProvider(limited);

	function clockedService() {
		const dir = mkdtempSync(join(tmpdir(), "aiub-"));
		const clock = { now: Date.parse("2026-12-09T12:00:00Z") };
		const service = new UsageService({
			config: new ConfigStore(join(dir, "config.json")),
			secrets: new MemoryStore(),
			platform: "mac",
			now: () => clock.now,
			baseContext: { openUrl() {}, fetch, homeDir: dir, platform: "linux" },
		});
		return { service, clock };
	}

	beforeEach(() => {
		limitedCalls = 0;
		limitedFail = null;
	});

	test("a provider's minimum interval holds even for manual refreshes", async () => {
		const { service, clock } = clockedService();
		const a = await service.startAuth("limited", "token");
		expect(limitedCalls).toBe(1);

		clock.now += 60_000;
		await service.refreshAll();
		await service.refreshAll({ force: true });
		expect(limitedCalls).toBe(1);

		clock.now += 120_000;
		await service.refreshAll();
		expect(limitedCalls).toBe(2);
		expect(service.getState().status[a.id]).toEqual({ state: "ok" });
	});

	test("a 429 keeps the data, backs off from 5 minutes and is not skipped by a manual refresh", async () => {
		const { service, clock } = clockedService();
		const a = await service.startAuth("limited", "token");

		clock.now += 180_000;
		limitedFail = new RateLimitedError("Limited usage API is rate limiting");
		await service.refreshAll();
		expect(limitedCalls).toBe(2);
		const status = service.getState().status[a.id];
		expect(status).toMatchObject({ state: "error", rateLimited: true, needsReauth: false });
		expect(status?.state === "error" && Date.parse(status.retryAt!)).toBe(clock.now + 5 * 60_000);
		expect(service.getState().usage[a.id]?.windows[0]?.usedPercent).toBe(13);

		clock.now += 4 * 60_000;
		await service.refreshAll({ force: true });
		expect(limitedCalls).toBe(2);

		// The second 429 in a row doubles the pause.
		clock.now += 60_000;
		await service.refreshAll();
		expect(limitedCalls).toBe(3);
		const again = service.getState().status[a.id];
		expect(again?.state === "error" && Date.parse(again.retryAt!)).toBe(clock.now + 10 * 60_000);

		limitedFail = null;
		clock.now += 10 * 60_000;
		await service.refreshAll();
		expect(service.getState().status[a.id]).toEqual({ state: "ok" });
	});

	test("Retry-After longer than the backoff wins", async () => {
		const { service, clock } = clockedService();
		const a = await service.startAuth("limited", "token");
		clock.now += 180_000;
		limitedFail = new RateLimitedError("slow down", 3600);
		await service.refreshAll();
		const status = service.getState().status[a.id];
		expect(status?.state === "error" && Date.parse(status.retryAt!)).toBe(clock.now + 3600_000);
	});
});

describe("UsageService local CLI logins", () => {
	let cliLogin: { identity?: string } | null = null;
	let notes: string[] = [];
	const local: UsageProvider = {
		id: "localcli",
		displayName: "LocalCli",
		iconPath: "",
		localAuthMethod: "cli",
		authMethods: [
			{ id: "oauth", label: "Browser", description: "", kind: "browser" },
			{ id: "cli", label: "CLI", description: "", kind: "instant" },
		],
		async authenticate(methodId) {
			if (methodId === "cli") {
				if (!cliLogin) throw new Error("No CLI login found");
				return { credentials: { source: "cli" }, label: "cli@example.com", identity: cliLogin.identity };
			}
			return { credentials: { source: "oauth" }, label: "web@example.com", identity: "web-user" };
		},
		async fetchUsage() {
			return { usage: { windows: [{ id: "session", label: "Session", shortLabel: "5h", kind: "short", usedPercent: 5 }] } };
		},
	};
	registerProvider(local);

	// "linux" + an empty home: the real Claude / Codex / Kimi providers find no CLI login here.
	function localService(dir = mkdtempSync(join(tmpdir(), "aiub-"))) {
		const config = new ConfigStore(join(dir, "config.json"));
		const service = new UsageService({
			config,
			secrets: new MemoryStore(),
			platform: "linux",
			notify: (title, body) => notes.push(`${title}: ${body}`),
			baseContext: { openUrl() {}, fetch, homeDir: dir, platform: "linux" },
		});
		return { service, config, dir };
	}

	beforeEach(() => {
		cliLogin = { identity: "cli-user" };
		notes = [];
	});

	test("a signed-in CLI is connected without any clicks, once", async () => {
		const { service } = localService();
		const connected = await service.connectLocalLogins();
		expect(connected.map((a) => [a.providerId, a.authMethod, a.label])).toEqual([["localcli", "cli", "cli@example.com"]]);
		expect(service.getState().usage[connected[0]!.id]?.windows[0]?.usedPercent).toBe(5);
		expect(notes).toEqual([expect.stringContaining("cli@example.com")]);

		expect(await service.connectLocalLogins()).toEqual([]);
		expect(service.getState().accounts).toHaveLength(1);
	});

	test("nothing happens without a CLI login or a stable identity", async () => {
		const { service } = localService();
		cliLogin = null;
		expect(await service.connectLocalLogins()).toEqual([]);
		cliLogin = {};
		expect(await service.connectLocalLogins()).toEqual([]);
		expect(service.getState().accounts).toEqual([]);
	});

	test("a CLI login the API rejects is not connected", async () => {
		const { service } = localService();
		const original = local.fetchUsage;
		local.fetchUsage = async () => {
			throw new ReauthRequiredError("CLI token expired", true);
		};
		try {
			expect(await service.connectLocalLogins()).toEqual([]);
		} finally {
			local.fetchUsage = original;
		}
		expect(service.getState().accounts).toEqual([]);
		expect(notes).toEqual([]);
		// It works again later (e.g. the CLI renewed its token): connected then.
		expect(await service.connectLocalLogins()).toHaveLength(1);
	});

	test("a provider that already has an account is left alone", async () => {
		const { service } = localService();
		await service.startAuth("localcli", "oauth");
		expect(await service.connectLocalLogins()).toEqual([]);
		expect(service.getState().accounts.map((a) => a.authMethod)).toEqual(["oauth"]);
	});

	test("removing the provider's last account stops auto-connecting it, even after a restart", async () => {
		const { service, dir } = localService();
		const [a] = await service.connectLocalLogins();
		await service.removeAccount(a!.id);
		expect(await service.connectLocalLogins()).toEqual([]);

		const restarted = localService(dir);
		await restarted.config.load();
		expect(await restarted.service.connectLocalLogins()).toEqual([]);

		// Signing in by hand undoes that.
		await restarted.service.startAuth("localcli", "cli");
		expect(restarted.config.data.localDismissed).toEqual([]);
	});

	test("checks are throttled when asked to", async () => {
		const { service } = localService();
		cliLogin = null;
		await service.connectLocalLogins();
		cliLogin = { identity: "cli-user" };
		expect(await service.connectLocalLogins({ minIntervalMs: 60_000 })).toEqual([]);
		expect(await service.connectLocalLogins()).toHaveLength(1);
	});

	test("an expired CLI token shows on the card but sends no notification", async () => {
		const { service } = localService();
		const [a] = await service.connectLocalLogins();
		notes = [];
		const original = local.fetchUsage;
		local.fetchUsage = async () => {
			throw new ReauthRequiredError("CLI token expired. Run the CLI once.", true);
		};
		try {
			await service.refreshAll({ force: true });
		} finally {
			local.fetchUsage = original;
		}
		expect(service.getState().status[a!.id]).toMatchObject({ state: "error", needsReauth: true });
		expect(notes).toEqual([]);
	});
});
