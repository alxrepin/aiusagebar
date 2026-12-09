import type { AccountInfo, AccountStatus, AppState, RingRef, Settings, UpdateState, UsageSnapshot } from "../../shared/types";
import { allProviders, getProvider, listProviders } from "../providers/registry";
import {
	RateLimitedError,
	ReauthRequiredError,
	type AuthResult,
	type Credentials,
	type FetchResult,
	type ProviderContext,
	type UsageProvider,
} from "../providers/types";
import { normalizeSettings, type ConfigStore } from "../store/config";
import type { SecretStore } from "../store/secrets";
import { isRu, setLanguage } from "../i18n";
import { checkLowLimits, clearAccountAlerts } from "./alerts";
import { resolveRings } from "./rings";

export interface ServiceDeps {
	config: ConfigStore;
	secrets: SecretStore;
	platform: AppState["platform"];
	baseContext: Omit<ProviderContext, "signal">;
	/** Shows a system notification (low-limit alerts). */
	notify?: (title: string, body: string) => void;
	now?: () => number;
}

type Listener = (state: AppState) => void;

const secretKey = (accountId: string) => `account-${accountId}`;

/**
 * Owns accounts, credentials and the background refresh loop.
 * UI-agnostic: the tray and the popover subscribe via `onChange`.
 */
export class UsageService {
	private status: Record<string, AccountStatus> = {};
	private pendingAuth = new Map<string, { id: string; abort: AbortController }>();
	private inflight = new Map<string, Promise<void>>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	/** Per-account "don't call before" timestamps after 429s / errors. */
	private backoffUntil = new Map<string, number>();
	private failures = new Map<string, number>();
	/** Accounts whose backoff comes from a 429: not even a manual refresh may skip it. */
	private rateLimited = new Set<string>();
	/** When each account's usage was last requested, successful or not. */
	private lastAttemptAt = new Map<string, number>();
	private localCheckAt = 0;
	private listeners = new Set<Listener>();
	private lastRefreshAt?: string;
	private update: UpdateState = { currentVersion: "", status: "idle" };
	/** Accounts we already told the user to sign in again (cleared once they work). */
	private reauthNotified = new Set<string>();
	private wakeTimer: ReturnType<typeof setInterval> | null = null;

	constructor(private deps: ServiceDeps) {
		setLanguage(deps.config.data.settings.language);
	}

	private get now() {
		return this.deps.now?.() ?? Date.now();
	}

	private get data() {
		return this.deps.config.data;
	}

	onChange(fn: Listener): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private emit() {
		const s = this.getState();
		for (const fn of this.listeners) fn(s);
	}

	getState(): AppState {
		const { settings, accounts, usage } = this.data;
		return {
			platform: this.deps.platform,
			providers: listProviders(),
			accounts,
			usage,
			status: Object.fromEntries(accounts.map((a) => [a.id, this.status[a.id] ?? { state: "idle" }])),
			rings: resolveRings(settings, accounts, usage),
			settings,
			pendingAuth: Object.fromEntries([...this.pendingAuth].map(([p, v]) => [p, v.id])),
			lastRefreshAt: this.lastRefreshAt,
			update: this.update,
		};
	}

	/** Called by the updater; the UI shows a banner when an update is available. */
	setUpdateState(update: UpdateState) {
		this.update = update;
		this.emit();
	}

	// ---- background refresh -------------------------------------------------

	start() {
		void this.refreshAll();
		void this.connectLocalLogins();
		this.schedule();
		this.watchForWake();
	}

	/**
	 * Timers don't fire while the computer sleeps. A tick that arrives much later
	 * than expected means we just woke up (often with a new network): drop the
	 * error backoff and refresh right away.
	 */
	private watchForWake() {
		const TICK = 30_000;
		let last = Date.now();
		this.wakeTimer = setInterval(() => {
			const now = Date.now();
			if (now - last > TICK * 4) {
				for (const id of [...this.backoffUntil.keys()]) if (!this.rateLimited.has(id)) this.backoffUntil.delete(id);
				// Give the network a moment to come back.
				setTimeout(() => void this.refreshAll({ force: true }), 5_000);
				this.schedule();
			}
			last = now;
		}, TICK);
	}

	stop() {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (this.wakeTimer) clearInterval(this.wakeTimer);
		this.wakeTimer = null;
		for (const { abort } of this.pendingAuth.values()) abort.abort();
	}

	private schedule() {
		if (this.timer) clearTimeout(this.timer);
		const ms = this.data.settings.refreshMinutes * 60_000;
		this.timer = setTimeout(async () => {
			await this.refreshAll();
			this.schedule();
		}, ms);
	}

	/** Refresh if the data is older than `maxAgeMs` (used when the popover opens). */
	async refreshIfStale(maxAgeMs = 60_000) {
		const last = this.lastRefreshAt ? Date.parse(this.lastRefreshAt) : 0;
		if (this.now - last > maxAgeMs) await this.refreshAll();
	}

	async refreshAll(opts: { force?: boolean } = {}) {
		await Promise.all(this.data.accounts.map((a) => this.refreshAccount(a.id, opts)));
		this.lastRefreshAt = new Date(this.now).toISOString();
		this.emit();
	}

	/**
	 * `force` skips the error backoff (manual refresh, wake from sleep) but not a
	 * 429 backoff or the provider's minimum interval; `newCredentials` (just
	 * signed in) skips everything.
	 */
	refreshAccount(accountId: string, opts: { force?: boolean; newCredentials?: boolean } = {}): Promise<void> {
		const existing = this.inflight.get(accountId);
		if (existing) return existing;
		if (!opts.newCredentials) {
			const backedOff = (this.backoffUntil.get(accountId) ?? 0) > this.now;
			if (backedOff && (!opts.force || this.rateLimited.has(accountId))) return Promise.resolve();
			if (this.tooSoon(accountId)) return Promise.resolve();
		}

		const p = this.doRefresh(accountId).finally(() => this.inflight.delete(accountId));
		this.inflight.set(accountId, p);
		return p;
	}

	/** The provider's endpoint only takes one request per `minRefreshSeconds` per account. */
	private tooSoon(accountId: string): boolean {
		const account = this.data.accounts.find((a) => a.id === accountId);
		const min = account && getProvider(account.providerId)?.minRefreshSeconds;
		if (!min) return false;
		const fetched = Date.parse(this.data.usage[accountId]?.fetchedAt ?? "") || 0;
		const last = Math.max(fetched, this.lastAttemptAt.get(accountId) ?? 0);
		return this.now - last < min * 1000;
	}

	private async doRefresh(accountId: string) {
		const account = this.data.accounts.find((a) => a.id === accountId);
		if (!account) return;
		const provider = getProvider(account.providerId);
		if (!provider) {
			this.status[accountId] = { state: "error", message: `Unknown provider ${account.providerId}` };
			return;
		}

		this.status[accountId] = { state: "loading" };
		this.lastAttemptAt.set(accountId, this.now);
		this.emit();

		try {
			const raw = await this.deps.secrets.get(secretKey(accountId));
			if (!raw) throw new ReauthRequiredError("Credentials are missing. Please sign in again.");
			const creds = JSON.parse(raw) as Credentials;
			const result = await provider.fetchUsage(creds, { ...this.deps.baseContext });

			// The account may have been removed while we were waiting.
			if (!this.data.accounts.some((a) => a.id === accountId)) return;
			await this.applyUsage(account, result);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			const needsReauth = err instanceof ReauthRequiredError;
			const rateLimited = err instanceof RateLimitedError;
			if (needsReauth && !err.selfHealing && !this.reauthNotified.has(accountId)) {
				this.reauthNotified.add(accountId);
				const name = provider.displayName;
				const ru = isRu();
				this.deps.notify?.(
					ru ? `${name}: нужно войти заново` : `${name}: sign in again`,
					ru ? `${account.label} — откройте AIUsageBar и нажмите «Войти заново».` : `${account.label} — open AIUsageBar and click "Sign in again".`,
				);
			}

			// Exponential backoff so a broken account doesn't hammer the API:
			// 1, 2, 4 … 30 min after errors; 5, 10, 20, 30 min after 429s (like
			// Claude Code, which stays away for 5 minutes when it is rate limited).
			const n = (this.failures.get(accountId) ?? 0) + 1;
			this.failures.set(accountId, n);
			const retryAfter = rateLimited && err.retryAfterSeconds ? err.retryAfterSeconds * 1000 : 0;
			const delay = Math.max(retryAfter, Math.min(30, (rateLimited ? 5 : 1) * 2 ** (n - 1)) * 60_000);
			if (!needsReauth) this.backoffUntil.set(accountId, this.now + delay);
			if (rateLimited) this.rateLimited.add(accountId);
			else this.rateLimited.delete(accountId);
			this.status[accountId] = {
				state: "error",
				message,
				needsReauth,
				...(rateLimited ? { rateLimited } : {}),
				...(needsReauth ? {} : { retryAt: new Date(this.now + delay).toISOString() }),
			};
			console.warn(`[usage] ${account.providerId}/${account.label}: ${message}`);
		} finally {
			this.emit();
		}
	}

	private async applyUsage(account: AccountInfo, result: FetchResult) {
		const accountId = account.id;
		if (result.credentials) await this.deps.secrets.set(secretKey(accountId), JSON.stringify(result.credentials));
		const snapshot: UsageSnapshot = { ...result.usage, accountId, fetchedAt: new Date(this.now).toISOString() };
		this.data.usage[accountId] = snapshot;
		this.checkAlerts(account, snapshot);
		this.status[accountId] = { state: "ok" };
		this.lastAttemptAt.set(accountId, this.now);
		this.reauthNotified.delete(accountId);
		this.failures.delete(accountId);
		this.backoffUntil.delete(accountId);
		this.rateLimited.delete(accountId);
		await this.deps.config.save();
	}

	private checkAlerts(account: AccountInfo, snapshot: UsageSnapshot) {
		const alerted = new Set(this.data.alerted);
		const alerts = checkLowLimits({
			settings: this.data.settings,
			account,
			providerName: getProvider(account.providerId)?.displayName ?? account.providerId,
			snapshot,
			alerted,
			multiAccount: this.data.accounts.filter((a) => a.providerId === account.providerId).length > 1,
			now: this.now,
		});
		this.data.alerted = [...alerted];
		for (const a of alerts) {
			try {
				this.deps.notify?.(a.title, a.body);
			} catch (err) {
				console.warn("[alerts] notification failed:", err);
			}
		}
	}

	// ---- accounts -------------------------------------------------------------

	async startAuth(providerId: string, methodId: string): Promise<AccountInfo> {
		const provider = getProvider(providerId);
		if (!provider) throw new Error(`Unknown provider ${providerId}`);

		this.cancelAuth(providerId);
		const abort = new AbortController();
		const flowId = crypto.randomUUID();
		this.pendingAuth.set(providerId, { id: flowId, abort });
		this.emit();

		try {
			const result = await provider.authenticate(methodId, {
				...this.deps.baseContext,
				signal: abort.signal,
				addingAnother: this.data.accounts.some((a) => a.providerId === providerId),
			});
			this.data.localDismissed = this.data.localDismissed.filter((id) => id !== providerId);
			return await this.saveAccount(provider, methodId, result);
		} finally {
			if (this.pendingAuth.get(providerId)?.id === flowId) this.pendingAuth.delete(providerId);
			this.emit();
		}
	}

	/** `firstUsage`: limits already fetched with these credentials, so they aren't requested twice. */
	private async saveAccount(provider: UsageProvider, methodId: string, result: AuthResult, firstUsage?: FetchResult): Promise<AccountInfo> {
		const providerId = provider.id;
		// Re-connecting an account we already have: update it instead of duplicating.
		const duplicate = this.data.accounts.find(
			(a) => a.providerId === providerId && (result.identity ? a.id === accountIdFor(providerId, result.identity) : a.label === result.label),
		);
		const account: AccountInfo = duplicate ?? {
			id: result.identity ? accountIdFor(providerId, result.identity) : `${providerId}-${crypto.randomUUID().slice(0, 8)}`,
			providerId,
			label: result.label,
			authMethod: methodId,
			addedAt: new Date(this.now).toISOString(),
		};
		account.authMethod = methodId;

		await this.deps.secrets.set(secretKey(account.id), JSON.stringify(result.credentials));
		if (!duplicate) this.data.accounts.push(account);
		this.failures.delete(account.id);
		this.backoffUntil.delete(account.id);
		this.rateLimited.delete(account.id);
		await this.deps.config.save();
		if (firstUsage) await this.applyUsage(account, firstUsage);
		else await this.refreshAccount(account.id, { newCredentials: true });
		return account;
	}

	/**
	 * Connects the logins of locally installed CLIs (Claude Code, Codex, Kimi
	 * CLI) for providers that have no account yet, so a signed-in CLI just
	 * works. Providers whose accounts the user removed are left alone. Without
	 * a usable CLI login nothing happens and the popover offers to sign in.
	 */
	async connectLocalLogins(opts: { minIntervalMs?: number } = {}): Promise<AccountInfo[]> {
		if (opts.minIntervalMs && this.now - this.localCheckAt < opts.minIntervalMs) return [];
		this.localCheckAt = this.now;
		const wanted = (p: UsageProvider) =>
			!!p.localAuthMethod &&
			!this.pendingAuth.has(p.id) &&
			!this.data.localDismissed.includes(p.id) &&
			!this.data.accounts.some((a) => a.providerId === p.id);

		const connected = await Promise.all(
			allProviders()
				.filter(wanted)
				.map(async (p) => {
					let result: AuthResult;
					let usage: FetchResult;
					try {
						result = await p.authenticate(p.localAuthMethod!, { ...this.deps.baseContext });
						// Without a stable identity a later browser sign-in would duplicate the account.
						if (!result.identity) return null;
						// Only a login that works right now is connected; a stale one would just be an error card.
						usage = await p.fetchUsage(result.credentials, { ...this.deps.baseContext });
					} catch {
						return null; // no usable CLI login: the popover offers to sign in
					}
					if (!wanted(p)) return null;
					const account = await this.saveAccount(p, p.localAuthMethod!, result, usage);
					const ru = isRu();
					this.deps.notify?.(
						"AIUsageBar",
						ru ? `${p.displayName} подключён через локальный вход: ${account.label}` : `${p.displayName} connected using the local login: ${account.label}`,
					);
					return account;
				}),
		);
		this.emit();
		return connected.filter((a): a is AccountInfo => a !== null);
	}

	cancelAuth(providerId: string) {
		const pending = this.pendingAuth.get(providerId);
		if (!pending) return;
		pending.abort.abort();
		this.pendingAuth.delete(providerId);
		this.emit();
	}

	async removeAccount(accountId: string) {
		const removed = this.data.accounts.find((a) => a.id === accountId);
		this.data.accounts = this.data.accounts.filter((a) => a.id !== accountId);
		// The user doesn't want this provider: don't reconnect its CLI login on the next launch.
		if (removed && !this.data.accounts.some((a) => a.providerId === removed.providerId) && !this.data.localDismissed.includes(removed.providerId)) {
			this.data.localDismissed.push(removed.providerId);
		}
		this.rateLimited.delete(accountId);
		this.lastAttemptAt.delete(accountId);
		delete this.data.usage[accountId];
		delete this.status[accountId];
		const alerted = new Set(this.data.alerted);
		clearAccountAlerts(alerted, accountId);
		this.data.alerted = [...alerted];
		this.failures.delete(accountId);
		this.backoffUntil.delete(accountId);
		// Drop ring slots that pointed at this account.
		this.data.settings.rings = this.data.settings.rings.map((r) => (r?.accountId === accountId ? null : r));
		await this.deps.secrets.delete(secretKey(accountId)).catch(() => {});
		await this.deps.config.save();
		this.emit();
	}

	async renameAccount(accountId: string, label: string) {
		const a = this.data.accounts.find((x) => x.id === accountId);
		if (a && label.trim()) {
			a.label = label.trim().slice(0, 60);
			await this.deps.config.save();
			this.emit();
		}
	}

	// ---- settings ---------------------------------------------------------------

	async updateSettings(patch: Partial<Settings>) {
		const before = this.data.settings.refreshMinutes;
		this.data.settings = normalizeSettings({ ...this.data.settings, ...patch });
		setLanguage(this.data.settings.language);
		await this.deps.config.save();
		if (this.data.settings.refreshMinutes !== before && this.timer) this.schedule();
		// Re-evaluate alerts against the data we already have (e.g. alerts just enabled or threshold raised).
		if ("alertsEnabled" in patch || "alertThreshold" in patch) {
			for (const a of this.data.accounts) {
				const u = this.data.usage[a.id];
				if (u) this.checkAlerts(a, u);
			}
			await this.deps.config.save();
		}
		this.emit();
	}

	async setRing(slot: number, ref: RingRef | null) {
		if (slot < 0 || slot > 2) return;
		const s = this.data.settings;
		// Switching to custom starts from what auto mode currently shows.
		if (s.ringMode === "auto") {
			const current = resolveRings(s, this.data.accounts, this.data.usage).map((r) => r.ref);
			s.rings = [current[0] ?? null, current[1] ?? null, current[2] ?? null];
			s.ringMode = "custom";
		}
		s.rings[slot] = ref;
		await this.updateSettings({ rings: s.rings, ringMode: "custom" });
	}
}

export function accountIdFor(providerId: string, identity: string): string {
	// Short, stable, filesystem/keychain-safe id derived from the provider identity.
	const hash = new Bun.CryptoHasher("sha256").update(`${providerId}:${identity}`).digest("hex").slice(0, 12);
	return `${providerId}-${hash}`;
}
