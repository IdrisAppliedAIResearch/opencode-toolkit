// live.mjs - one conversation's browser as a live picture that people use together with the agent.
//
// The agent works through engine.mjs, people work through here, and both work in the same page at the same time. Nobody
// takes control: what a person does is carried out at once, and the agent hears about it with its next look at the page.
//
// The messages are described in protocol.ts of DSH's package shared-browser. A view is anything with
//   send(message)            one message as an object
//   picture(head, jpeg)      one picture
// What a person types is passed on and forgotten: it is not journaled and not told to the agent.
import { Buffer } from "node:buffer";
import { cleanFields, collectFields, focusedField, inPage, lookAt, markSecrets, selectedText } from "./page.mjs";

export const HOME_VIEW = { width: 1280, height: 800 };
const LIMITS = { width: [320, 1920], height: [240, 1400] };
const FASTEST_MS = 55;          // about 18 pictures a second, enough to follow a finger
const STILL_AFTER_MS = 170;     // the page has stopped moving: one good picture
const HOME_AFTER_MS = 60_000;   // nobody looks any more: back to the usual size
const COURTESY_MS = 700, COURTESY_MAX_MS = 4000;
const NOTES = 12, TABS = 20;
const DESK_MS = 180_000;
const TYPING_MS = 1200;         // whoever has typed within this time is still in the middle of it
const STEP_MS = 6000;           // no single step of a person may hold up the ones after it for longer

const clamp = (value, [low, high]) => Math.min(high, Math.max(low, Math.round(Number(value) || 0)));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const within = (promise, ms, otherwise) => Promise.race([promise.catch(() => otherwise), sleep(ms).then(() => otherwise)]);

/** What a person writes into the address line, as an address. */
export function addressOf(text) {
	const typed = String(text ?? "").trim();
	if (!typed || typed.length > 2000) return null;
	if (/^https?:\/\//i.test(typed)) return typed;
	if (/^[a-z][a-z0-9+.-]*:/i.test(typed) && !/^[^/\s]+:\d+(\/|$)/.test(typed)) return null;        // no javascript:, file: or mailto:
	if (!/\s/.test(typed) && (/^[^/?#]+\.[^/?#.]{2,}(:\d+)?([/?#]|$)/.test(typed) || /^(localhost|\[?[\da-f:.]+\]?)(:\d+)?([/?#]|$)/i.test(typed) && /[.:]|localhost/i.test(typed))) return "https://" + typed;
	return SEARCH + encodeURIComponent(typed);
}

/** Words are answered by a page of our own, made from the same sources that the agents search: the large search engines turn this browser away. */
export const SEARCH = "https://search.dsh.invalid/?q=";
/** The page that stands where another one did not open. `u`: its address, `w`: why. */
export const PROBLEM = "https://search.dsh.invalid/problem?";
export const problemOf = (url) => { try { return String(url).startsWith(PROBLEM) ? Object.fromEntries(new URL(url).searchParams) : null; } catch { return null; } };
export const wordsOf = (url) => { try { return String(url).startsWith(SEARCH) ? new URL(url).searchParams.get("q") : null; } catch { return null; } };

const safe = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const STYLE = `:root{color-scheme:light dark}body{font:16px/1.45 system-ui,sans-serif;margin:0 auto;max-width:680px;padding:20px 18px 48px}a{color:light-dark(#1a49b8,#8ab4ff);text-decoration:none}`;

/** @param problem { u, w } @returns a page that says what is wrong, and lets a person try again. */
export function problemPage({ u = "", w = "" }) {
	const again = /^https?:\/\//i.test(u) ? `<p><a href="${safe(u)}">Try again</a></p>` : "";
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Not opened</title><style>${STYLE}h1{font-size:20px;margin:36px 0 8px}p{margin:0 0 14px;overflow-wrap:anywhere}</style><h1>${safe(w || "The page did not open.")}</h1><p>${safe(u.slice(0, 300))}</p>${again}</html>`;
}

/**
 * @param words   what was searched for
 * @param answer  { status, results: [{ title, url, text, publishedDate }], detail }
 * @returns a page of results that is easy to read on a phone. Everything in it comes from the web, so all of it is only text.
 */
export function resultsPage(words, answer) {
	const plain = (text) => String(text ?? "").replace(/[#*_`>|\[\]]+/g, " ").replace(/\s+/g, " ").trim();
	const results = (answer?.results ?? []).filter((one) => /^https?:\/\//i.test(one.url)).map((one) => { const at = new URL(one.url); return `<li><a href="${safe(one.url)}"><small>${safe(at.hostname.replace(/^www\./, "") + (at.pathname.length > 1 ? at.pathname : "")).slice(0, 90)}</small><b>${safe(plain(one.title).slice(0, 140))}</b></a><p>${safe(plain(one.text).slice(0, 220))}</p></li>`; });
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${safe(words)}</title><style>${STYLE}form{margin:0 0 22px}input{box-sizing:border-box;width:100%;font:inherit;padding:11px 16px;border:1px solid #8886;border-radius:22px;background:#8881;color:inherit}ul{list-style:none;margin:0;padding:0}li{margin:0 0 24px}a{display:block}small{display:block;color:light-dark(#555,#aaa);font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}b{font-size:18px;font-weight:600}p{margin:4px 0 0;color:light-dark(#333,#ccc);font-size:14.5px}</style><form action="${SEARCH.split("?")[0]}"><input name="q" type="search" aria-label="Search" value="${safe(words)}"></form>${results.length ? `<ul>${results.join("")}</ul>` : `<p>${answer?.status === "no_results" ? "Nothing found. Try other words." : "The search does not answer right now. You can still open any address."}</p>`}</html>`;
}

/** Words that a page has chosen, inside of a line of ours: short, on one line, and unable to end the quotation. */
const quoted = (text, length = 80) => `“${String(text ?? "").replace(/[“”"«»„]/g, "'").replace(/\s+/g, " ").trim().slice(0, length)}”`;

// -- the browser of one conversation -----------------------------------------------------------------------------------

export class Live {
	/**
	 * @param sess     the engine's session: its page, context and tabs
	 * @param engine   { open(sess, address), blank(sess), end(sess), record(sess, event), touch(sess) }
	 */
	constructor(sess, engine) {
		this.sess = sess; this.engine = engine;
		this.views = new Set(); this.phase = "none"; this.error = undefined;
		this.tabs = []; this.next = 0;
		this.history = { back: false, forward: false }; this.size = { ...HOME_VIEW };
		this.busy = 0; this.waiting = undefined; this.asked = new Map(); this.notes = []; this.said = []; this.unheard = 0;
		this.personActs = 0; this.personAt = 0; this.typedAt = 0; this.wantsOn = false; this.trips = 0;
		this.sequence = 0; this.latest = null; this.cast = null; this.fields = [];
		this.line = Promise.resolve(); this.round = 0;
	}

	/** Of the tab in front: one behind it may go on loading. */
	get loading() { return this.tabs.find((tab) => tab.page === this.sess.page)?.loading === true; }

	// ---- pages ----

	/** A page of this conversation has opened: its first one, or a window that a page has opened. */
	adopt(page) {
		if (this.tabs.length >= TABS) { void page.close().catch(() => {}); return; }
		const tab = { id: "t" + ++this.next, page, cdp: page.context().newCDPSession(page).then((cdp) => this.listen(tab, cdp)) };
		tab.cdp.catch(() => {});
		this.tabs.push(tab); this.paint(tab);
		page.on("close", () => this.gone(tab));
		page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) { if (frame.url().startsWith("chrome-error:")) void this.engine.failed(this.sess, page); if (page === this.sess.page) { this.trips++; this.moved(); } this.publish(); } });
		page.on("response", (answer) => {
			// Some sites let no automated browser in, whoever sits in front of it. Then people are offered their own one.
			try { if (!answer.request().isNavigationRequest() || answer.frame() !== page.mainFrame()) return; } catch { return; }      // a service worker has no frame
			const refused = [403, 429].includes(answer.status()) || answer.headers()["cf-mitigated"] === "challenge";
			if (refused !== (tab.refused === true)) { tab.refused = refused; this.publish(); }
		});
		page.on("domcontentloaded", () => this.settle());
		page.on("load", () => this.settle());
		page.on("dialog", (dialog) => { void this.question(dialog, page).catch(() => {}); });
		page.on("filechooser", (chooser) => this.wantsFile(chooser));
		page.on("download", (file) => { void file.cancel().catch(() => {}); this.notice(`“${file.suggestedFilename().slice(0, 80)}” was not downloaded: this browser keeps no files.`); });
		page.on("crash", () => { tab.crashed = true; tab.loading = false; this.crashedAt = Date.now(); void this.engine.crashed(this.sess, page).catch(() => {}); });
		if (!this.sess.page || this.sess.page.isClosed() || this.sess.opening) return this.show(tab);
		// A window comes to the front when the page in front has opened it, but never under somebody's fingers: the rest of
		// their password would go into it.
		const front = this.sess.page;
		void page.opener().catch(() => null).then((opener) => { if (this.tabs.includes(tab) && this.sess.page === front && (!opener || opener === front) && Date.now() - this.typedAt > TYPING_MS) this.show(tab); else this.publish(); });
	}

	gone(tab) {
		const at = this.tabs.indexOf(tab);
		if (at < 0) return;
		this.tabs.splice(at, 1);
		if (this.sess.page === tab.page) { const next = this.tabs[Math.max(0, at - 1)]; if (next) this.show(next); else { this.sess.page = null; void this.stopCast(); this.phase = this.phase === "starting" ? "starting" : "none"; } }
		this.publish();
	}

	show(tab) {
		this.phase = "open"; this.error = undefined; this.sess.page = tab.page; this.fields = []; this.held = undefined;
		void tab.page.bringToFront().catch(() => {});
		this.moved(); this.publish();
		void this.fit().then(() => this.restartCast());
	}

	/** Everything belongs to one browser; when that ends, nothing is left. */
	closed(error) {
		this.round++; this.line = Promise.resolve(); this.held = undefined; this.said = [];
		void this.stopCast();
		for (const id of [...this.asked.keys()]) this.drop(id);
		this.tabs = []; this.sess.page = null; this.phase = error ? "failed" : "none"; this.error = error; this.notes = []; this.latest = null; this.fields = [];
		this.publish();
	}

	moved() { this.fields = []; this.tell({ type: "fields", fields: [] }); for (const [id, ask] of [...this.asked]) if (!ask.dialog) this.drop(id); }

	// ---- to the views ----

	get watched() { return [...this.views].some((view) => view.visible); }
	/** Whether somebody is really there. A phone in use is, but a window on a desk may stand open with nobody in front of it. */
	get attended() { return [...this.views].some((view) => view.visible && (view.touch || Date.now() - (view.usedAt ?? 0) < DESK_MS)); }
	tell(message) { for (const view of this.views) try { view.send(message); } catch { /* a view that is just leaving */ } }
	/** The page asks something, and stands still until it has an answer. */
	get asking() { return [...this.asked.values()].find((ask) => ask.dialog); }
	notice(text) { this.tell({ type: "notice", text }); }

	state() {
		const active = this.tabs.find((tab) => tab.page === this.sess.page), address = (page) => { try { const url = page.url(); return url === "about:blank" || url.startsWith("chrome-error:") ? "" : (problemOf(url)?.u ?? wordsOf(url) ?? url).slice(0, 2000); } catch { return ""; } };
		return {
			phase: this.phase, ...(this.error ? { error: this.error } : {}), ...(active ? { tab: active.id } : {}),
			tabs: this.tabs.map((tab) => ({ id: tab.id, title: tab.title ?? "", url: address(tab.page), ...(tab.refused ? { refused: true } : {}) })),
			loading: this.loading, canGoBack: this.history.back, canGoForward: this.history.forward,
			width: this.size.width, height: this.size.height, agent: this.busy > 0, ...(this.waiting ? { waiting: this.waiting } : {}),
		};
	}

	/** Several changes in one moment are one message. */
	publish() {
		if (this.publishing) return;
		this.publishing = setImmediate(async () => {
			this.publishing = undefined;
			for (const tab of this.tabs) { const title = tab.crashed || this.asking ? tab.title : await within(tab.page.evaluate(() => document.title.slice(0, 200)), 300, tab.title); tab.title = typeof title === "string" ? title.slice(0, 200) : ""; }
			this.tell({ type: "state", state: this.state() });
		});
	}

	async settle() {
		if (this.settling) { this.again = true; return; }
		this.settling = true;
		try { do { this.again = false; await sleep(120); await this.refresh(); } while (this.again); } catch { /* the page is changing just now; the next look will do */ } finally { this.settling = false; }
	}

	async refresh() {
		const page = this.sess.page, cdp = await this.tabs.find((tab) => tab.page === page)?.cdp.catch(() => null);
		if (!page || page.isClosed()) return;
		if (cdp) { const at = await within(cdp.send("Page.getNavigationHistory"), 500, null); if (at) this.history = { back: at.currentIndex > 0 && at.entries[at.currentIndex - 1]?.url !== "about:blank", forward: at.currentIndex < at.entries.length - 1 }; }
		if (this.watched && !this.asking) await Promise.all(page.frames().slice(0, 12).map((frame) => within(frame.evaluate(inPage(markSecrets)), 400, null)));
		if ([...this.views].some((view) => view.visible && view.touch)) await this.findFields();
		this.publish();
	}

	async findFields() {
		const page = this.sess.page;
		if (!page || page.isClosed() || this.asking) return;
		const all = [];
		await Promise.all(page.frames().slice(0, 12).map(async (frame) => {
			const at = frame === page.mainFrame() ? { x: 0, y: 0 } : await within((async () => (await (await frame.frameElement()).boundingBox()))(), 400, null);
			if (!at) return;
			all.push(...cleanFields(await within(frame.evaluate(inPage(collectFields)), 500, []), at));
		}));
		if (page !== this.sess.page || JSON.stringify(all) === JSON.stringify(this.fields)) return;
		this.fields = all; this.tell({ type: "fields", fields: all });
	}

	// ---- pictures ----

	async fit() {
		const page = this.sess.page;
		if (!page || page.isClosed()) return;
		const now = page.viewportSize();
		if (now?.width === this.size.width && now.height === this.size.height) return;
		this.sizedAt = Date.now();
		await page.setViewportSize(this.size).catch(() => {});
		void this.settle();
	}

	/** Websites that have a dark look show it when DSH is dark where somebody looks. */
	colours(view) {
		if (view.dark === this.dark) return;
		this.dark = view.dark;
		for (const tab of this.tabs) this.paint(tab);
	}
	paint(tab) { if (this.dark !== undefined) void tab.page.emulateMedia({ colorScheme: this.dark ? "dark" : "light" }).catch(() => {}); }

	/** The page takes the size of the view that somebody uses, and its usual one when nobody has looked for a while. */
	async resize(view) {
		clearTimeout(this.homeward);
		this.size = view ? { width: clamp(view.width, LIMITS.width), height: clamp(view.height, LIMITS.height) } : { ...HOME_VIEW };
		await this.fit(); this.publish();
	}

	pixels() { let width = 0, height = 0; for (const view of this.views) if (view.visible) { const scale = Math.min(2, Math.max(1, view.scale || 1)); width = Math.max(width, this.size.width * scale); height = Math.max(height, this.size.height * scale); } return { maxWidth: Math.ceil(width), maxHeight: Math.ceil(height) }; }

	/** What Chromium tells about one tab. This session lasts as long as the tab, so nothing that a person does is lost while the picture starts anew. */
	async listen(tab, cdp) {
		await cdp.send("Page.enable"); const main = (await cdp.send("Page.getFrameTree")).frameTree.frame.id, here = () => tab.page === this.sess.page;
		cdp.on("Page.frameStartedLoading", ({ frameId }) => { if (frameId === main) { tab.loading = true; if (here()) this.publish(); } });
		cdp.on("Page.frameStoppedLoading", ({ frameId }) => { if (frameId === main) { tab.loading = false; if (here()) void this.settle(); } });
		cdp.on("Page.screencastFrame", ({ data, sessionId }) => { const cast = this.cast; if (cast?.cdp === cdp) void this.frame(cast, data, sessionId); else cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {}); });
		return cdp;
	}

	restartCast() { return this.casting = (this.casting ?? Promise.resolve()).then(() => this.startCast()).catch(() => {}); }
	stopCast() { return this.casting = (this.casting ?? Promise.resolve()).then(() => this.endCast()).catch(() => {}); }

	async endCast() {
		const cast = this.cast; this.cast = null; clearTimeout(this.stillLater);
		if (cast) { cast.over = true; await within(cast.cdp.send("Page.stopScreencast"), 500); }
	}

	async startCast() {
		const page = this.sess.page;
		await this.endCast();
		if (!page || page.isClosed()) return;
		const cdp = await this.tabs.find((tab) => tab.page === page)?.cdp;
		if (!cdp || page !== this.sess.page) return;
		this.cast = { cdp, page, over: false, last: null };
		if (this.watched) await cdp.send("Page.startScreencast", { format: "jpeg", quality: 62, everyNthFrame: 1, ...this.pixels() });
		void this.settle();
	}

	async frame(cast, data, id) {
		if (cast.over) return;
		const same = data === cast.last; cast.last = data;
		// The next one is asked for only after a moment, so that an animation does not keep the computer busy.
		cast.due = Math.max(Date.now(), (cast.due ?? 0) + FASTEST_MS);
		setTimeout(() => { if (!cast.over) cast.cdp.send("Page.screencastFrameAck", { sessionId: id }).catch(() => {}); }, cast.due - Date.now());
		if (same) return;
		this.take(Buffer.from(data, "base64"), false);
		clearTimeout(this.stillLater); this.stillLater = setTimeout(() => { void this.still(cast).catch(() => {}); }, STILL_AFTER_MS);
	}

	async still(cast) {
		if (cast.over || !this.watched || this.asking) return;
		const number = this.sequence, shot = await within(cast.cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 84, optimizeForSpeed: true }), 3000, null);
		if (shot && !cast.over && this.sequence === number) this.take(Buffer.from(shot.data, "base64"), true);
		if ([...this.views].some((view) => view.visible && view.touch)) await this.findFields();
	}

	take(jpeg, sharp) { this.latest = { head: { sequence: ++this.sequence, width: this.size.width, height: this.size.height, sharp }, jpeg }; for (const view of this.views) this.hand(view); }
	hand(view) { const latest = this.latest; if (!latest || !view.visible || view.owes || latest.head.sequence <= (view.seen ?? 0)) return; view.owes = true; view.seen = latest.head.sequence; view.sent = latest.head; view.picture(latest.head, latest.jpeg); }

	// ---- views come and go ----

	/** @returns what ends the view. */
	attach(view) {
		Object.assign(view, { visible: false, touch: false, scale: 1, seen: 0, owes: false });
		this.views.add(view); view.send({ type: "state", state: this.state() }); view.send({ type: "fields", fields: this.fields });
		for (const ask of this.asked.values()) view.send(ask.message);
		return () => { this.views.delete(view); this.looked(); };
	}

	looked() {
		if (this.watched) return;
		if (this.cast) void this.cast.cdp.send("Page.stopScreencast").catch(() => {});
		clearTimeout(this.homeward); this.homeward = setTimeout(() => { if (!this.watched) void this.resize(null); }, HOME_AFTER_MS); this.homeward.unref?.();
		for (const ask of [...this.asked.values()]) if (ask.dialog) setTimeout(() => { if (!this.watched) this.answer({ id: ask.message.id, accept: false, values: [] }); }, 15_000).unref?.();
	}

	/** One message from a view. Everything a person does is carried out in the order in which it was done. */
	receive(view, message) {
		if (message?.type !== "shown") view.usedAt = Date.now();
		switch (message?.type) {
			case "shown": if (message.sequence === view.seen) { view.owes = false; view.shown = view.sent; this.hand(view); } return;
			case "view": return this.seen(view, message);
			case "answer": return this.answer(message);
			case "continue": this.wantsOn = true; return;
			case "end": this.round++; void this.engine.end(this.sess).catch(() => {}); return;
			case "go": case "back": case "forward": case "reload": case "stop": case "tab": void this.steer(view, message); return;
		}
		if (message?.type === "pointer" && message.action === "move") { this.move = message; if (this.moving) return; this.moving = true; this.queue(() => { this.moving = false; return this.perform(view, this.move); }); return; }
		this.queue(() => this.perform(view, message));
	}

	/** In the order in which it was done. A step that does not come back, because the page hangs, does not hold up the next ones for good. */
	queue(step, ms = STEP_MS) {
		const round = this.round;
		this.line = this.line.then(() => { if (round === this.round) return within(Promise.resolve().then(step), ms); }).catch(() => {});
	}

	/** Another address, another tab or a stop: what has been typed goes first, but nothing that hangs may be in the way. */
	async steer(view, message) {
		if (message.type !== "stop") await within(this.line, 500);
		this.round++; this.line = Promise.resolve(); this.moving = false; this.held = undefined;
		await this.perform(view, message).catch(() => {});
	}

	seen(view, { width, height, scale, touch, visible, dark }) {
		const before = JSON.stringify([this.watched, this.pixels()]), sized = visible && (view.width !== width || view.height !== height || !view.visible);
		Object.assign(view, { width, height, scale, touch: touch === true, visible: visible === true, dark: dark === true });
		if (!view.visible) { view.owes = false; this.looked(); return; }
		clearTimeout(this.homeward); view.seen = 0; view.owes = false;
		if (sized) this.user = view;
		if (sized || view === this.user) this.colours(view);
		void (async () => { if (sized) await this.resize(view); if (JSON.stringify([this.watched, this.pixels()]) !== before) await this.restartCast(); this.hand(view); if (this.cast) await this.still(this.cast); })().catch(() => {});
	}

	// ---- what a person does ----

	did(what, view) {
		this.personActs++; this.personAt = Date.now(); this.sess.actor = "person"; this.unheard = 0; this.engine.touch(this.sess);
		// The page takes this device's size, but only after this step: it was aimed at the page as it is now.
		if (view?.visible && view !== this.user) { this.user = view; this.colours(view); if (view.width && (view.width !== this.size.width || view.height !== this.size.height)) this.wants = view; }
		if (!what || this.notes.at(-1) === what) return;
		this.notes.push(what.slice(0, 160)); if (this.notes.length > NOTES) this.notes.splice(1, 1);
	}

	/** A person presses or opens something: what follows from it right now is their doing, also where an agent may not go by itself. */
	means() { this.sess.openedAt = Date.now(); }

	/** What people have done since the agent looked last. */
	takeNotes() { return this.notes.splice(0); }
	/** What the page has said meanwhile, with nobody there to read it. */
	takeSaid() { return this.said.splice(0); }

	async perform(view, message) { try { await this.carryOut(view, message); } finally { if (this.wants && !this.held) { const wants = this.wants; this.wants = undefined; if (wants.visible) await this.resize(wants); } } }

	async carryOut(view, message) {
		if (message.type === "go") return this.go(view, message.address);
		const page = this.sess.page, here = this.tabs.find((tab) => tab.page === page), cdp = await within(here?.cdp ?? Promise.resolve(null), 1000, null);
		if (message.type === "tab") return this.turnTo(view, message);
		if (!page || page.isClosed()) return;
		if (here?.crashed) return;      // a page of our own is about to take its place
		if (message.type === "reload" && problemOf(page.url())?.u) return this.go(view, problemOf(page.url()).u);      // try the page again, not the one that says it did not open
		if (!cdp) return;
		// Aimed at a picture of another layout, because the page has just taken another device's size: better nothing than the wrong button.
		if ((message.type === "tap" || message.type === "pointer" && message.action === "down") && view.shown && Date.now() - (this.sizedAt ?? 0) < 1500 && (view.shown.width !== this.size.width || view.shown.height !== this.size.height)) return;
		const at = { x: Number(message.x) || 0, y: Number(message.y) || 0 }, modifiers = (Number(message.modifiers) || 0) & 15;
		switch (message.type) {
			case "pointer": {
				if (message.action === "move") { await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at, modifiers, button: this.held ?? "none", buttons: this.held ? 1 : 0 }); if (!view.touch) await this.cursor(page, at, view); return; }
				if (message.action === "down") { const there = await this.hit(page, at); if (this.needs(there, view)) return; this.held = message.button; this.means(); this.describe(there, message.button, view); }
				else this.did(undefined, view);
				if (message.action === "up" && !this.held) return;
				await cdp.send("Input.dispatchMouseEvent", { type: message.action === "down" ? "mousePressed" : "mouseReleased", ...at, modifiers, button: message.button, buttons: message.action === "down" ? 1 : 0, clickCount: Math.min(3, Math.max(1, message.count | 0)) });
				if (message.action === "up") this.held = undefined;
				return void this.settle();
			}
			case "tap": {
				const there = await this.hit(page, at); this.point(there?.cursor, view); if (this.needs(there, view)) return; this.means(); this.describe(there, "left", view);
				await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
				for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, ...at, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: Math.min(3, Math.max(1, message.count | 0)) });
				return void this.settle();
			}
			case "scroll": this.did(undefined, view); await cdp.send("Input.dispatchMouseEvent", { type: "mouseWheel", ...at, deltaX: Number(message.dx) || 0, deltaY: Number(message.dy) || 0 }); return void this.settle();
			case "text": {
				const text = String(message.text ?? "").slice(0, 20_000); if (!text) return;
				await this.typing(page, view);
				// Key by key, as pages expect it; long texts and other scripts in one piece.
				if (text.length <= 40 && /^[\x20-\x7e]+$/.test(text)) await page.keyboard.type(text); else await cdp.send("Input.insertText", { text });
				return void this.settle();
			}
			case "key": return this.key(page, message, view);
			case "back": this.means(); this.did("went back", view); await page.goBack({ waitUntil: "commit", timeout: 15_000 }).catch(() => {}); return void this.settle();
			case "forward": this.means(); this.did("went forward", view); await page.goForward({ waitUntil: "commit", timeout: 15_000 }).catch(() => {}); return void this.settle();
			case "reload": this.means(); this.did("reloaded the page", view); await page.reload({ waitUntil: "commit", timeout: 15_000 }).catch(() => {}); return void this.settle();
			case "stop": await cdp.send("Page.stopLoading"); return;
			case "copy": view.send({ type: "copied", text: String((await Promise.all(page.frames().slice(0, 12).map((frame) => within(frame.evaluate(inPage(selectedText)), 400, "")))).find(Boolean) ?? "").slice(0, 1_000_000) }); return;
		}
	}

	async turnTo(view, { tab: id, action }) {
		const tab = this.tabs.find((one) => one.id === id);
		if (!tab) return;
		if (action !== "close") { this.did("switched to another tab", view); return this.show(tab); }
		this.did("closed a tab", view); await within(tab.page.close(), 3000);
	}

	async go(view, text) {
		const address = addressOf(text);
		if (!address) return this.notice("Only web addresses can be opened here.");
		this.did(undefined, view); this.phase = this.sess.page ? this.phase : "starting"; this.publish();
		const problem = await this.engine.open(this.sess, address);
		if (problem) { if (!this.sess.page) this.phase = "none"; this.publish(); return this.notice(problem); }
		const words = wordsOf(this.sess.page?.url()); this.did(words ? `searched for ${quoted(words)}` : `opened ${this.sess.page?.url().slice(0, 200)}`, view); void this.settle();
	}

	async key(page, { action, key, code, modifiers, repeat }, view) {
		if (["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "Dead", "Process", "Unidentified"].includes(key)) return;
		const name = key === " " ? "Space" : /^(Key|Digit|Numpad|Bracket|Minus|Equal|Backquote|Backslash|Semicolon|Quote|Comma|Period|Slash|Intl)/.test(code || "") && (modifiers & 7 || key.length === 1) ? code : key;
		const held = [[1, "Alt"], [2, "Control"], [4, "Meta"], [8, "Shift"]].filter(([bit]) => modifiers & bit).map(([, one]) => one);
		if (action === "up") { await page.keyboard.up(name).catch(() => {}); return; }
		await this.typing(page, view, key.length > 1 && !["Backspace", "Delete"].includes(key) ? key : undefined);
		for (const one of held) await page.keyboard.down(one);
		try { await page.keyboard.down(name); if (!repeat) await page.keyboard.up(name); } catch { /* a key that this keyboard does not have */ }
		for (const one of held.reverse()) await page.keyboard.up(one);
		void this.settle();
	}

	/** Remember that a person writes, and where, but never what. */
	async typing(page, view, key) {
		this.typedAt = Date.now();
		if (key) { if (key === "Enter") { this.inField = false; this.means(); } return this.did(["Enter", "Escape", "Tab"].includes(key) ? `pressed ${key}` : undefined, view); }
		const field = (await Promise.all(page.frames().slice(0, 12).map((frame) => within(frame.evaluate(inPage(focusedField)), 300, null)))).find(Boolean);
		this.inField = field != null;
		this.did(field?.secret ? "typed something secret" : `typed into ${field?.name ? quoted(field.name, 60) : "the page"}`, view);
	}

	describe(there, button, view) { this.did(there ? `${button === "right" ? "right-clicked" : "clicked"} ${there.name ? quoted(there.name) : `a place on the page (${String(there.tag).slice(0, 30)})`}` : "clicked on the page", view); }

	async cursor(page, at, view) {
		if (Date.now() - (this.cursorAt ?? 0) < 120) return;
		this.cursorAt = Date.now();
		const cursor = await within(page.evaluate(([x, y]) => { const el = document.elementFromPoint(x, y); return el ? getComputedStyle(el).cursor : "default"; }, [at.x, at.y]), 250, null);
		this.point(cursor, view);
	}

	point(cursor, view) { if (cursor && /^[a-z-]{1,20}$/.test(cursor) && cursor !== view.cursor) { view.cursor = cursor; view.send({ type: "cursor", cursor }); } }

	/** What is at this place, also inside of frames. */
	async hit(page, at) {
		let frame = page.mainFrame(), { x, y } = at, left = 0, top = 0;
		for (let depth = 0; depth < 5; depth++) {
			const handle = await within(frame.evaluateHandle(lookAt, [x, y]), 600, null);
			if (!handle) return null;
			const seen = await within(handle.evaluate((what) => { if (!what) return null; const { target: _target, ...rest } = what; return rest; }), 400, null);
			if (!seen?.frame) return seen && typeof seen === "object" && { ...seen, x: Math.round(seen.x + left), y: Math.round(seen.y + top), target: seen.select || seen.value ? (await handle.getProperty("target")).asElement() : null };
			const element = (await handle.getProperty("target")).asElement(), inner = await element?.contentFrame(), box = await element?.boundingBox();
			if (!inner || !box) return { tag: "iframe", type: "", name: "", x: 0, y: 0, width: 0, height: 0 };
			frame = inner; x = at.x - box.x; y = at.y - box.y; left = box.x; top = box.y;
		}
		return null;
	}

	// ---- what the picture cannot show: lists, calendars, files and the page's own questions ----

	ask(message, more = {}) { const id = "q" + ++this.next, full = { type: "ask", id, ...message }; this.asked.set(id, { message: full, ...more }); this.tell(full); return id; }
	drop(id) { if (this.asked.delete(id)) this.tell({ type: "closed", id }); }

	/** @returns whether the device has to help here, instead of a click. */
	needs(there, view) {
		if (!there?.target || !this.watched) return false;
		const field = { x: there.x, y: there.y, width: Math.round(there.width), height: Math.round(there.height), kind: there.select ? "select" : there.type };
		if (there.select) { if (there.select.inline) return false; this.describe(there, "left", view); this.ask({ kind: "select", field, multiple: false, options: there.select.options }, { target: there.target }); return true; }
		this.describe(there, "left", view); this.ask({ kind: "value", field, value: there.value.value, ...(there.value.min ? { min: there.value.min } : {}), ...(there.value.max ? { max: there.value.max } : {}) }, { target: there.target });
		return true;
	}

	async question(dialog, page) {
		const kind = dialog.type() === "beforeunload" ? "leave" : dialog.type(), text = dialog.message().slice(0, 1000);
		// The agent opens another page: this one does not hold it back.
		if (kind === "leave" && (!this.watched || this.sess.actor === "agent")) return dialog.accept();
		// With nobody there it is answered as a browser without people does: no. A page behind another one has nothing to ask:
		// its question would look as if the page in front had asked it.
		if (!this.watched || page !== this.sess.page) {
			await dialog.dismiss().catch(() => {});
			if (this.said.length < 3) this.said.push(kind === "alert" ? `the page showed a message: ${quoted(text, 160)}` : `the page asked ${quoted(text, 160)}, and as nobody was there it was answered with no`);
			if (++this.unheard > 30) { this.unheard = 0; await within(page.close(), 3000); }      // one that never stops asking
			return;
		}
		this.ask({ kind, message: text, value: dialog.defaultValue().slice(0, 1000), site: page.url().slice(0, 2000) }, { dialog });
	}

	wantsFile(chooser) {
		if (!this.watched) return;
		void (async () => { const accept = await within(chooser.element().getAttribute("accept"), 400, ""); this.ask({ kind: "file", multiple: chooser.isMultiple(), accept: accept ?? "" }, { chooser, files: [] }); })();
	}

	answer({ id, accept, values = [] }) {
		const ask = this.asked.get(id); if (!ask) return;
		this.drop(id);
		// A question stops the page, and with it the click that has led to it. Its answer must not wait in line behind that click.
		if (ask.dialog) { this.did(ask.message.kind === "alert" ? undefined : `answered the page's question ${quoted(ask.message.message)} with ${accept ? "yes" : "no"}`); void (accept ? ask.dialog.accept(ask.message.kind === "prompt" ? String(values[0] ?? "") : undefined) : ask.dialog.dismiss()).catch(() => {}).then(() => this.settle()); return; }
		this.queue(async () => {
			this.did(undefined);
			if (!accept) return;
			else if (ask.message.kind === "select") { await ask.target.selectOption(values.map((index) => ({ index: Number(index) }))); this.did(`chose ${quoted(ask.message.options[Number(values[0])]?.label)}`); }
			else if (ask.message.kind === "value") { await ask.target.fill(String(values[0] ?? "")); this.did("set a date, time or color"); }
			void this.settle();
		});
	}

	/** One file for a page that has asked for one. */
	file({ id, name, mime, last }, content) {
		const ask = this.asked.get(id); if (!ask?.chooser) return;
		if (ask.files.reduce((sum, one) => sum + one.buffer.length, content.length) > 48 * 1024 * 1024) { this.drop(id); return this.notice("These files are too large. 48 MB is the limit."); }
		ask.files.push({ name: String(name).replace(/[\\/:*?"<>|\0]/g, "_").slice(0, 200) || "file", mimeType: String(mime || "application/octet-stream"), buffer: content });
		if (!last) return;
		this.drop(id);
		this.queue(async () => { try { await ask.chooser.setFiles(ask.files); } catch { return this.notice("The page did not take the file."); } this.did(`chose ${ask.files.length === 1 ? "a file" : ask.files.length + " files"} to upload`); void this.settle(); }, 60_000);
	}

	// ---- the agent ----

	/** While the agent does something. */
	async working(task) { this.busy++; this.publish(); try { return await task(); } finally { this.busy--; this.publish(); void this.settle(); } }

	/** Lets a person finish the word that they are writing. */
	async courtesy() { for (const end = Date.now() + COURTESY_MAX_MS; Date.now() < end && Date.now() - this.typedAt < COURTESY_MS;) await sleep(80); }

	/** Does a step of the agent. When the page answers it with a question of its own, the page stands still until that has an answer, so the step ends here. */
	async unlessAsked(step) {
		step.catch(() => {});
		let over = false;
		try { return await Promise.race([step, (async () => { while (!over) { if (this.asking) return undefined; await sleep(60); } })()]); } finally { over = true; }
	}

	/** Shows where the agent does something. */
	async mark(locator, action, label) {
		await this.courtesy();
		if (!this.watched) return;
		const box = await within(locator.boundingBox({ timeout: 500 }), 600, null);
		if (box) this.tell({ type: "agent", action, x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height), label: String(label ?? "").slice(0, 80) });
	}

	/**
	 * The agent cannot get any further. It goes on after somebody has done something and has been quiet for a moment, or says so.
	 * @returns "helped", "continued", "time", "closed" or "aborted"
	 */
	async wait(reason, ms, signal) {
		const start = Date.now(), acts = this.personActs, trips = this.trips, tab = this.sess.page; this.wantsOn = false; this.waiting = { reason }; this.publish();
		try {
			while (true) {
				if (signal?.aborted) return "aborted";
				if (this.wantsOn) return "continued";
				if (!this.sess.context) return "closed";
				if (Date.now() - start > ms) return "time";
				// Somebody who is in the middle of a form gets longer than somebody whose click has led to another page.
				const quiet = Date.now() - Math.max(this.personAt, this.typedAt), moved = this.trips > trips || this.sess.page !== tab;      // not by its address: a page behind a sign-in often has the same one
				if (this.personActs > acts && (!this.loading || quiet > 8000) && this.asked.size === 0 && quiet > (this.inField && !moved ? 20_000 : moved ? 2500 : 5000)) return "helped";
				await sleep(200);
			}
		} finally { this.waiting = undefined; this.wantsOn = false; this.publish(); }
	}
}
