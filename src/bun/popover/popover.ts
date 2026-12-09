import { BrowserView, BrowserWindow, Screen, Utils } from "electrobun/bun";
import type { PopoverRPC } from "../../shared/rpc";
import type { AppState } from "../../shared/types";
import { isRu } from "../i18n";
import { openUrl } from "../system/openUrl";
import type { UpdateController } from "../update/updateController";
import { makeToolWindow, roundCorners, watchOutsideClicks } from "./winWindow";
import type { UsageService } from "../usage/service";
import { popoverPosition, type Rect } from "./position";

const WIDTH = 344;
const MIN_HEIGHT = 180;
const MAX_HEIGHT = 640;

/**
 * The window that drops down from the tray icon. Created once, kept hidden,
 * and shown/positioned on click. Hides itself when it loses focus, like a
 * native NSPopover / Windows flyout.
 */
export class Popover {
	private win: BrowserWindow;
	private visible = false;
	private hiddenAt = 0;
	private height = 420;
	private anchorTray: Rect = { x: 0, y: 0, width: 0, height: 0 };
	/** Cursor at the moment the popover opened (the tray click). */
	private anchorCursor = { x: 0, y: 0 };
	/** Windows: physical pixels per CSS pixel on the popover's display. */
	private scale = 1;
	private rpc;
	private shownAt = 0;
	/** Windows: stops the outside-click watcher that dismisses the popover. */
	private stopWatch: (() => void) | null = null;

	constructor(
		private platform: AppState["platform"],
		private service: UsageService,
		updates: UpdateController,
		private getTrayBounds: () => Rect,
		onQuit: () => void,
	) {
		const svc = service;
		this.rpc = BrowserView.defineRPC<PopoverRPC>({
			// Browser sign-in can take a while; don't time the request out.
			maxRequestTime: 10 * 60_000,
			handlers: {
				requests: {
					getState: () => svc.getState(),
					refresh: async ({ accountId }) => {
						if (accountId) await svc.refreshAccount(accountId, { force: true });
						else await svc.refreshAll({ force: true });
						return svc.getState();
					},
					startAuth: async ({ providerId, methodId }) => {
						try {
							const account = await svc.startAuth(providerId, methodId);
							Utils.showNotification({ title: "AIUsageBar", body: `${isRu() ? "Подключено" : "Connected"}: ${account.label}` });
							return { ok: true as const };
						} catch (err) {
							return { ok: false as const, error: err instanceof Error ? err.message : String(err) };
						}
					},
					cancelAuth: ({ providerId }) => svc.cancelAuth(providerId),
					removeAccount: async ({ accountId }) => {
						await svc.removeAccount(accountId);
						return svc.getState();
					},
					renameAccount: async ({ accountId, label }) => {
						await svc.renameAccount(accountId, label);
						return svc.getState();
					},
					updateSettings: async (patch) => {
						await svc.updateSettings(patch);
						return svc.getState();
					},
					setRing: async ({ slot, ref }) => {
						await svc.setRing(slot, ref);
						return svc.getState();
					},
					openUrl: ({ url }) => {
						if (/^https:\/\//.test(url)) openUrl(url);
					},
					checkForUpdates: async () => {
						await updates.check();
						return svc.getState();
					},
					installUpdate: async () => {
						await updates.install();
						return svc.getState();
					},
					quit: () => {
						this.hide();
						onQuit();
					},
				},
				messages: {
					resize: ({ height }) => this.setHeight(height),
					hide: () => this.hide(),
				},
			},
		});

		this.win = new BrowserWindow({
			title: "AIUsageBar",
			url: "views://popover/index.html",
			frame: { x: 0, y: 0, width: WIDTH, height: this.height },
			titleBarStyle: "hidden",
			// Windows: Electrobun makes transparent windows WS_EX_LAYERED without ever
			// setting layered attributes, and then clicks/scrolling only reach part
			// of the window after it's resized. Use a plain opaque window there.
			transparent: platform !== "win",
			hidden: true,
			styleMask: {
				Borderless: true,
				Titled: false,
				Resizable: false,
				Miniaturizable: false,
				Closable: false,
			},
			rpc: this.rpc,
		});

		if (platform === "win") {
			// Electrobun ignores `hidden` on Windows and shows new windows right
			// away (it appeared in a screen corner on first launch). Hide it now,
			// and make it a tool window so it has no taskbar button.
			this.win.hide();
			makeToolWindow(this.win.ptr);
			roundCorners(this.win.ptr);
		} else {
			this.win.on("blur", () => {
				if (this.visible) this.hide();
			});
		}

		// Push every state change to the page while it's open.
		service.onChange((state) => {
			if (this.visible) this.rpc.send.state(state);
		});
	}

	toggle() {
		const now = Date.now();
		// A repeated event for the same click must not close it right away.
		if (this.visible) {
			if (now - this.shownAt >= 400) this.hide();
			return;
		}
		// Clicking the tray icon while open first dismisses the window (as a
		// click outside it); don't immediately reopen on the same click.
		if (now - this.hiddenAt < 600) return;
		this.show();
	}

	show() {
		this.anchorTray = this.getTrayBounds();
		// Freeze the anchor: re-reading the cursor on later resizes (it's inside
		// the popover by then) made the window jump when switching views.
		this.anchorCursor = Screen.getCursorScreenPoint();
		this.place();
		this.visible = true;
		this.shownAt = Date.now();
		this.win.setAlwaysOnTop(true);
		this.win.show();
		this.win.focus();
		this.rpc.send.shown({});
		this.rpc.send.state(this.service.getState());
		void this.service.refreshIfStale();
		// A CLI may have been signed in since launch.
		void this.service.connectLocalLogins({ minIntervalMs: 5 * 60_000 });
		// Windows: close on a click outside the popover (see winWindow.ts).
		if (this.platform === "win") {
			this.stopWatch?.();
			this.stopWatch = watchOutsideClicks(this.win.ptr, () => this.hide());
		}
	}

	hide() {
		if (!this.visible) return;
		this.visible = false;
		this.hiddenAt = Date.now();
		this.stopWatch?.();
		this.stopWatch = null;
		this.win.hide();
	}

	private setHeight(h: number) {
		const height = Math.round(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, h)));
		if (height === this.height) return;
		this.height = height;
		if (this.visible) this.place();
		else this.win.setSize(Math.round(WIDTH * this.scale), Math.round(height * this.scale));
	}

	private place() {
		const cursor = this.anchorCursor;
		const displays = Screen.getAllDisplays();
		const probe = this.anchorTray.width ? this.anchorTray : { ...cursor, width: 1, height: 1 };
		const display =
			displays.find(
				(d) =>
					probe.x >= d.bounds.x &&
					probe.x < d.bounds.x + d.bounds.width &&
					probe.y >= d.bounds.y &&
					probe.y < d.bounds.y + d.bounds.height,
			) ?? Screen.getPrimaryDisplay();

		// Windows (per-monitor DPI aware, see system/dpi.ts): frames are physical
		// pixels, while WebView2 lays the page out in scaled CSS pixels.
		this.scale = this.platform === "win" ? display.scaleFactor || 1 : 1;
		const width = Math.round(WIDTH * this.scale);
		const height = Math.round(this.height * this.scale);
		const { x, y } = popoverPosition({
			platform: this.platform,
			tray: this.anchorTray,
			cursor,
			display: display.bounds,
			workArea: display.workArea.width ? display.workArea : display.bounds,
			size: { width, height },
			gap: Math.round(6 * this.scale),
		});
		this.win.setFrame(x, y, width, height);
	}
}
