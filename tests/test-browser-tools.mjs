/**
 * Test suite: @idris/browser-tools engine + the OpenCode adapter.
 * Pure-logic tests (policy/consent/journal/core), engine gate tests with FAKE
 * pages (no browser launch — Chromium presence is not required), and adapter
 * shape via a fake cordis ctx (the test-dsh-delegate-plugins pattern).
 * Design under test: research\20261212-browser-plugin-security-design.md.
 *
 * Run:  npm test
 * Exit 0 = all checks pass.
 * Scratch: this suite leaves its mkdtemp dir under %TEMP%\dsh-browser-tools-test-*
 * (a judge scratch root) and prints the path.
 */
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HOME = homedir().replaceAll("\\", "/"), AT = pathToFileURL(HOME).href;

const BASE = AT + "/llm-control/browser-tools/lib/";
const OPENCODE_ADAPTER = AT + "/.config/opencode/plugins/browser-tools.js";

let pass = 0, fail = 0;
const check = (label, cond, detail) => {
	if (cond) { pass++; console.log("  ok   " + label); }
	else { fail++; console.log("  FAIL " + label + (detail !== undefined ? "  ::  " + detail : "")); }
};
const checkThrows = async (label, fn, code) => {
	try { await fn(); check(label, false, "did not throw"); }
	catch (e) {
		if (code !== undefined) check(label, e && e.code === code, `code: ${e && e.code} (want ${code}) :: ${String((e && e.message) || e).slice(0, 120)}`);
		else check(label, true);
	}
};

const { loadPolicy, egressCheck, domainDecision, matchHostPattern, ipIsPrivate } = await import(BASE + "policy.mjs");
const { classifyElement, buildSnapshotText, RateBucket, CircuitBreaker, screenshotDecision, digestOf, canonical, destructiveUrlPath, CLASS_RANK } = await import(BASE + "core.mjs");
const { ConsentManager } = await import(BASE + "consent.mjs");
const { Journal } = await import(BASE + "journal.mjs");
const { createEngine } = await import(BASE + "engine.mjs");

const tmp = mkdtempSync(join(tmpdir(), "dsh-browser-tools-test-"));
console.log("scratch: " + tmp);

// ── fixtures ────────────────────────────────────────────────────────────────

const fakeResolve = async (host) => {
	if (host === "rebind.test") return ["192.168.1.5"];       // DNS rebinding attempt
	if (host === "tailscale.test") return ["100.64.0.10"]; // the GUI's own tailnet IP
	return ["93.184.216.34"];                                  // public
};

function writePolicy(name, overrides = {}) {
	const base = {
		version: "test.1",
		rollout: { mode: "enforce" },
		egress: { allowedSchemes: ["http", "https"], blockPrivateRanges: true },
		domains: {
			interactive: { mode: "allow", deny: ["mail.google.com", "*bank*"] },
			unattended: { mode: "deny", allow: ["github.com"], allowlistOnly: true }
		},
		actions: {
			stateChanging: "consent", critical: "consent",
			unattended: { stateChanging: "deny", critical: "deny" },
			criticalAlwaysGatesInLogOnly: true, loginWalls: "refuse"
		},
		identity: { attachToRunningBrowser: false, profileDir: "", ephemeralForUnattended: true },
		workers: { strict: true, read_only: true, allowlist_only: false, consent_path: "deny" },
		escalation: { autoHintAfterFails: 2 },
		screenshot: { contextFraction: 0.8, approxImageTokens: 1000, defaultMaxImages: 200 },
		rateLimits: { navigationsPerMinute: 20, toolCallsPerMinute: 60, circuitBreakerDenials: 5, bucketMaxKeys: 5000 },
		audit: { journalDir: join(tmp, "journal-" + name), chainFile: "chain.jsonl", retentionDays: 7, shotsDir: join(tmp, "shots-" + name) },
		snapshot: { textLimit: 6000, maxElements: 400 },
		...overrides
	};
	const file = join(tmp, "policy-" + name + ".json");
	writeFileSync(file, JSON.stringify(base), "utf8");
	return file;
}

// ── 1. core: classification, buckets, breaker, escalation, digests ──────────

console.log("\n[core] element classification");
check("password -> CRITICAL", classifyElement({ tag: "input", type: "password" }) === "CRITICAL");
check("submit -> STATE_CHANGING", classifyElement({ tag: "input", type: "submit" }) === "STATE_CHANGING");
check("typeless button in form -> STATE_CHANGING (fail closed)", classifyElement({ tag: "button", inForm: true }) === "STATE_CHANGING");
check("type=button -> INTERACT", classifyElement({ tag: "button", type: "button" }) === "INTERACT");
check("file input -> STATE_CHANGING", classifyElement({ tag: "input", type: "file" }) === "STATE_CHANGING");
check("download link -> STATE_CHANGING", classifyElement({ tag: "a", download: true, href: "http://x/a.pdf" }) === "STATE_CHANGING");
check("mailto -> STATE_CHANGING", classifyElement({ tag: "a", href: "mailto:x@y.z" }) === "STATE_CHANGING");
check("checkout href -> STATE_CHANGING", classifyElement({ tag: "a", href: "http://shop.com/checkout" }) === "STATE_CHANGING");
check("plain link -> INTERACT", classifyElement({ tag: "a", href: "http://example.com/page" }) === "INTERACT");
check("select -> INTERACT", classifyElement({ tag: "select" }) === "INTERACT");
// ── review-2026-12-12 regressions: classification fail-closed gaps ──────
check("onclick element -> STATE_CHANGING even with type=button (fail closed)", classifyElement({ tag: "button", type: "button", hasOnclick: true }) === "STATE_CHANGING");
check("destructive href -> STATE_CHANGING", classifyElement({ tag: "a", href: "https://x.example/delete-account" }) === "STATE_CHANGING");
check("destructiveUrlPath: verbs match, lookalikes do NOT", destructiveUrlPath("/delete-account") && destructiveUrlPath("/user/logout") && destructiveUrlPath("/sign-out") && destructiveUrlPath("/unsubscribe") && !destructiveUrlPath("/orders") && !destructiveUrlPath("/my-delete-tips") && !destructiveUrlPath("/dropdown"));
check("CLASS_RANK orders severity", CLASS_RANK.READ < CLASS_RANK.INTERACT && CLASS_RANK.INTERACT < CLASS_RANK.STATE_CHANGING && CLASS_RANK.STATE_CHANGING < CLASS_RANK.CRITICAL);
// password values must never appear in snapshot text
const pwSnap = buildSnapshotText({ url: "u", title: "t", mode: "DATA", items: [{ ref: "@e1", role: "input:password", name: "pw", value: "hunter2", password: true }], text: "", counters: {} });
check("password value suppressed in snapshot text", !pwSnap.includes("hunter2"));

console.log("\n[core] rate buckets / breaker / escalation / digests");
{
	const b = new RateBucket(3, 1000);
	check("RateBucket allows up to limit", b.allow(1000) && b.allow(1000) && b.allow(1000) && !b.allow(1000));
	const cb = new CircuitBreaker(2);
	cb.noteDenial(); cb.noteDenial();
	check("breaker opens at threshold", cb.open);
	cb.noteSuccess();
	check("breaker resets on success", !cb.open);
	check("screenshotDecision single cap (no soft/hard tiers)", screenshotDecision(0, 16) === "ok" && screenshotDecision(15, 16) === "ok" && screenshotDecision(16, 16) === "refuse");
	const txt = buildSnapshotText({ url: "http://x/", title: "t", mode: "DATA", items: [{ ref: "@e1", role: "link", name: "go", href: "http://x/" }], text: "hello", counters: { screenshotCount: 2 }, hint: "h" });
	check("snapshot text carries UNTRUSTED marker + refs + counter", txt.includes("UNTRUSTED DATA") && txt.includes("[@e1]") && txt.includes("vision escalations this session: 2") && txt.includes("HINT: h"));
	check("canonical/digest key-order independent", digestOf({ a: 1, b: 2 }) === digestOf({ b: 2, a: 1 }));
}

// ── 2. policy: egress SSRF blocks, domain postures, glob matching ───────────

console.log("\n[policy] egress hard blocks (SSRF)");
{
	const pol = loadPolicy(writePolicy("egress"));
	const blocked = [
		["http://localhost:3081/", "localhost"],
		["http://127.0.0.1:8000/v1", "127/8"],
		["http://10.0.0.1/", "10/8"],
		["http://172.16.5.5/", "172.16/12"],
		["http://192.168.1.1/", "192.168/16"],
		["http://100.64.0.10:3081/", "CGNAT/Tailscale (the GUI itself)"],
		["http://169.254.1.1/", "link-local"],
		["http://[::1]:8000/", "IPv6 loopback"],
		["http://rebind.test/", "resolves to private (rebinding)"],
		["http://tailscale.test/", "resolves to tailnet IP"],
		["file:///C:/Windows/win.ini", "file scheme"],
		["data:text/html,<script>", "data scheme"],
		["javascript:alert(1)", "javascript scheme"],
		["not a url", "invalid"],
	];
	for (const [url, label] of blocked) {
		const r = await egressCheck(url, pol, fakeResolve);
		check(`blocked: ${label}`, !r.ok, r.reason);
	}
	const okCases = [
		["http://example.com/", "public host"],
		["http://8.8.8.8/", "public IP literal"],
		["https://github.com/x/y", "https public"],
	];
	for (const [url, label] of okCases) {
		const r = await egressCheck(url, pol, fakeResolve);
		check(`allowed: ${label}`, r.ok, r.reason);
	}
	check("ipIsPrivate edges", ipIsPrivate("100.128.0.1") === false && ipIsPrivate("100.64.0.1") === true && ipIsPrivate("172.32.0.1") === false && ipIsPrivate("172.16.0.1") === true && ipIsPrivate("::1") === true && ipIsPrivate("fc00::1") === true && ipIsPrivate("2001:4860:4860::8888") === false);
	// ── review-2026-12-12 regressions: IPv6 bypasses + trailing-dot deny bypass ──
	check("ipIsPrivate ::ffff hex form (URL-normalized mapped loopback)", ipIsPrivate("::ffff:7f00:1") === true);
	check("ipIsPrivate ::ffff dotted form", ipIsPrivate("::ffff:127.0.0.1") === true);
	check("ipIsPrivate unspecified ::", ipIsPrivate("::") === true);
	check("ipIsPrivate 6to4 2002::/16", ipIsPrivate("2002:0a00:0001::") === true && ipIsPrivate("2002::1") === true);
	check("ipIsPrivate NAT64 64:ff9b:: embedded v4 decides", ipIsPrivate("64:ff9b::7f00:1") === true && ipIsPrivate("64:ff9b::808:808") === false);
	check("egressCheck blocks bracketed mapped/unspecified IPv6", !(await egressCheck("http://[::ffff:7f00:1]/", pol, fakeResolve)).ok && !(await egressCheck("http://[::]/", pol, fakeResolve)).ok);
	{
		const td = await egressCheck("http://mail.google.com./", pol, fakeResolve);
		check("egressCheck normalizes trailing dot (host without it)", td.ok === true && td.host === "mail.google.com");
		const tdd = domainDecision("interactive", "mail.google.com.", pol, false);
		check("trailing-dot host still hits deny list", tdd.decision === "deny");
	}
}

console.log("\n[policy] domain postures");
{
	const pol = loadPolicy(writePolicy("domains"));
	check("glob: *.google.com matches sub, not bare/lookalike", matchHostPattern("mail.google.com", "*.google.com") && !matchHostPattern("google.com", "*.google.com") && !matchHostPattern("evilgoogle.com", "*.google.com"));
	check("glob: *bank* substring", matchHostPattern("mybank.com", "*bank*") && !matchHostPattern("github.com", "*bank*"));
	let d = domainDecision("interactive", "mail.google.com", pol, false);
	check("interactive deny-list hit -> deny", d.decision === "deny");
	d = domainDecision("interactive", "mail.google.com", pol, true);
	check("log-only turns deny into would-deny allow", d.decision === "allow" && d.wouldDeny === true);
	d = domainDecision("interactive", "github.com", pol, false);
	check("interactive allow-by-default", d.decision === "allow");
	d = domainDecision("unattended", "github.com", pol, false);
	check("unattended allowlist hit -> allow", d.decision === "allow" && d.mode === "allowlist");
	d = domainDecision("unattended", "mail.google.com", pol, false);
	check("unattended allowlist miss -> deny (default-deny)", d.decision === "deny");
	// day-0 mechanics: allowlistOnly=false -> deny-list fallback
	const pol2 = loadPolicy(writePolicy("domains-day0", { domains: { interactive: { mode: "allow", deny: ["mail.google.com"] }, unattended: { mode: "deny", allow: [], allowlistOnly: false } } }));
	d = domainDecision("unattended", "mail.google.com", pol2, false);
	check("unattended day-0 fallback still enforces deny list", d.decision === "deny" && d.mode === "denylist-fallback");
	d = domainDecision("unattended", "github.com", pol2, false);
	check("unattended day-0 fallback allows non-denied", d.decision === "allow");
	const missing = loadPolicy(join(tmp, "does-not-exist.json"));
	check("missing policy file fails closed to defaults", missing._loadError === true && missing.rollout.mode === "enforce" && missing.domains.unattended.allowlistOnly === true);
}

// ── 3. consent: exact-action tokens ─────────────────────────────────────────

console.log("\n[consent] exact-action approval tokens");
{
	const cm = new ConsentManager({});
	const details = { tool: "browser_act", ref: "@e1", action: "click", url: "http://x/" };
	const t = cm.request({ session: "s", tool: "browser_act", details });
	check("consume succeeds once", cm.consume(t.id, t.digest) === true);
	check("single-use: second consume fails", cm.consume(t.id, t.digest) === false);
	const t2 = cm.request({ session: "s", tool: "browser_act", details });
	check("parameter drift rejected (digest mismatch)", cm.consume(t2.id, digestOf({ ...details, ref: "@e2" })) === false);
	const cm2 = new ConsentManager({ ttlMs: 5 });
	const t3 = cm2.request({ session: "s", tool: "browser_act", details });
	await new Promise((r) => setTimeout(r, 15));
	check("expired token rejected", cm2.consume(t3.id, t3.digest) === false);
	const cm3 = new ConsentManager({ maxTokens: 2 });
	cm3.request({ session: "s", tool: "t", details });
	cm3.request({ session: "s", tool: "t", details });
	cm3.request({ session: "s", tool: "t", details });
	check("bounded token map", cm3.size() === 2);
}

// ── 4. journal: hash chain, rollover, 7-day retention ───────────────────────

console.log("\n[journal] hash chain + retention");
{
	const dir = join(tmp, "journal-test");
	const jr = new Journal({ dir, chainFile: "chain.jsonl", retentionDays: 7, policyVersion: "test.1" });
	jr.append("s1", { event: "navigate", url: "http://a/" });
	jr.append("s1", { event: "act", url: "http://a/", decision: "allow" });
	jr.append("s1", { event: "deny", code: "egress-block" });
	check("chain verifies", jr.verifyToday().ok === true && jr.verifyToday().checked === 3);
	// tamper detection
	const file = jr.path();
	const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
	const tampered = JSON.parse(lines[1]);
	tampered.url = "http://evil/";
	lines[1] = JSON.stringify(tampered);
	writeFileSync(file, lines.join("\n") + "\n", "utf8");
	const v = jr.verifyToday();
	check("tampered entry detected", v.ok === false && v.badAt === 1);
	// rollover writes the closed day into the chain file
	const jr2 = new Journal({ dir: join(tmp, "journal-rollover"), chainFile: "chain.jsonl", retentionDays: 7 });
	jr2.day = "2020-01-01"; jr2.lastHash = "deadbeef"; jr2.count = 2;
	jr2.rollIfNewDay();
	const chain = readFileSync(join(tmp, "journal-rollover", "chain.jsonl"), "utf8");
	check("day rollover records closed-day digest", chain.includes("2020-01-01") && chain.includes("deadbeef"));
	// retention prunes old day files, keeps the chain
	const oldDir = join(tmp, "journal-retention");
	mkdirSync(oldDir, { recursive: true });
	writeFileSync(join(oldDir, "browser-journal-2020-01-01.jsonl"), "{}\n");
	writeFileSync(join(oldDir, "browser-journal-2020-01-02.jsonl"), "{}\n");
	new Journal({ dir: oldDir, chainFile: "chain.jsonl", retentionDays: 7 });
	check("retention prunes day files older than 7 days", !existsSync(join(oldDir, "browser-journal-2020-01-01.jsonl")) && !existsSync(join(oldDir, "browser-journal-2020-01-02.jsonl")));
	// ── review-2026-12-12 regressions: per-surface labels + retention off-by-one ──
	const jrL = new Journal({ dir: join(tmp, "journal-label"), chainFile: "chain.jsonl", retentionDays: 7, label: "dsh" });
	jrL.append("s1", { event: "navigate", url: "http://a/" });
	check("labeled journal writes browser-journal-<label>-<day>.jsonl", jrL.path().includes("browser-journal-dsh-") && existsSync(jrL.path()));
	check("labeled chain verifies", jrL.verifyToday().ok === true);
	const keepDir = join(tmp, "journal-keep");
	mkdirSync(keepDir, { recursive: true });
	const dayStr = (off) => new Date(Date.now() - off * 86400000).toISOString().slice(0, 10);
	writeFileSync(join(keepDir, `browser-journal-${dayStr(6)}.jsonl`), "{}\n");
	writeFileSync(join(keepDir, `browser-journal-${dayStr(7)}.jsonl`), "{}\n");
	new Journal({ dir: keepDir, chainFile: "chain.jsonl", retentionDays: 7 });
	check("retention 7 days = today + 6 previous (off-by-one fixed)", existsSync(join(keepDir, `browser-journal-${dayStr(6)}.jsonl`)) && !existsSync(join(keepDir, `browser-journal-${dayStr(7)}.jsonl`)));
}

// ── 5. engine gates (fake pages; no browser launch) ─────────────────────────

console.log("\n[engine] posture + strict worker ratchet");
{
	const eng = await createEngine({ policyPath: writePolicy("engine") });
	const worker = eng.getSession("w1", { modelId: "qwen4-35b-a3b-subagent" });
	check("worker model ratchets to strict+unattended", worker.strict === true && worker.posture === "unattended");
	await checkThrows("strict worker act -> read-only-worker", () => eng.act(worker, { ref: "@e1" }), "read-only-worker");
	const inter = eng.getSession("i1", { posture: "interactive" });
	check("interactive session not strict", inter.strict === false && inter.posture === "interactive");
}

console.log("\n[engine] egress + domain enforcement (pre-browser)");
{
	const eng = await createEngine({ policyPath: writePolicy("engine2") });
	const sess = eng.getSession("n1", { posture: "interactive" });
	await checkThrows("navigate to GUI's own tailnet IP blocked", () => eng.navigate(sess, { url: "http://100.64.0.10:3081/" }, { resolve: fakeResolve }), "egress-block");
	await checkThrows("navigate to localhost:8000 gateway blocked", () => eng.navigate(sess, { url: "http://127.0.0.1:8000/v1/models" }, { resolve: fakeResolve }), "egress-block");
	await checkThrows("navigate to deny-listed host blocked (enforce)", () => eng.navigate(sess, { url: "http://mail.google.com/" }, { resolve: fakeResolve }), "domain-block");
	await checkThrows("trailing-dot deny-list host blocked (enforce)", () => eng.navigate(sess, { url: "http://mail.google.com./" }, { resolve: fakeResolve }), "domain-block");
	// circuit breaker: 5 consecutive denials halt the session
	let denied = 0;
	for (let i = 0; i < 5; i++) {
		try { await eng.navigate(eng.getSession("n2", { posture: "interactive" }), { url: "http://127.0.0.1/" }, { resolve: fakeResolve }); }
		catch (e) { if (e.code === "egress-block") denied++; }
	}
	const s2 = eng.getSession("n2", { posture: "interactive" });
	check("5 denials recorded", denied === 5 && s2.breaker.consecutive === 5);
	await checkThrows("6th call -> circuit-breaker halt", () => eng.navigate(s2, { url: "http://127.0.0.1/" }, { resolve: fakeResolve }), "circuit-breaker");
}

console.log("\n[engine] consent gates + login walls (fake page)");
{
	const eng = await createEngine({ policyPath: writePolicy("engine3") });
	const fakePage = (elInfo) => ({
		isClosed: () => false,
		url: () => "http://example.com/x",
		waitForTimeout: async () => {},
		evaluate: async () => ({ title: "t", url: "http://example.com/x", items: [], text: "" }),
		locator: () => ({
			count: async () => 1,
			evaluate: async () => elInfo,
			click: async () => {}, fill: async () => {}, selectOption: async () => {},
			press: async () => {}, scrollIntoViewIfNeeded: async () => {},
		}),
	});
	const submitBtn = { tag: "button", type: "", role: "", password: false, download: false, inForm: true, href: "" };
	// interactive + enforce: STATE_CHANGING needs approval
	const s = eng.getSession("c1", { posture: "interactive" });
	s.page = fakePage(submitBtn);
	await checkThrows("submit without approval channel -> gated-no-channel (fail closed)", () => eng.act(s, { ref: "@e1" }), "gated-no-channel");
	await checkThrows("submit with user denial -> gated-rejected", () => eng.act(s, { ref: "@e1" }, { approval: async () => "denied" }), "gated-rejected");
	const okResult = await eng.act(s, { ref: "@e1" }, { approval: async () => "approved", resolve: fakeResolve });
	check("submit with approval executes, returns fresh snapshot", okResult.status === "ok" && okResult.snapshot.includes("UNTRUSTED DATA"));
	// password / login wall: refused, never gated
	s.page = fakePage({ ...submitBtn, tag: "input", type: "password" });
	await checkThrows("password field -> login-wall refusal", () => eng.act(s, { ref: "@e1", action: "fill", value: "x" }), "login-wall");
	// unattended: gated actions deny instantly (no card, no stall)
	const u = eng.getSession("c2", { posture: "unattended" });
	u.page = fakePage(submitBtn);
	await checkThrows("unattended submit -> gated-unattended", () => eng.act(u, { ref: "@e1" }), "gated-unattended");
	// stale ref handling
	const s3 = eng.getSession("c3", { posture: "interactive" });
	s3.page = { isClosed: () => false, url: () => "http://example.com/x", waitForTimeout: async () => {}, evaluate: async () => ({ title: "t", url: "http://example.com/x", items: [], text: "" }), locator: () => ({ count: async () => 0, evaluate: async () => submitBtn, click: async () => {} }) };
	const stale = await eng.act(s3, { ref: "@e9" });
	check("stale ref -> status + fail streak + hint path", stale.status === "stale-ref" && s3.actFailStreak === 1);
	// log-only: STATE_CHANGING proceeds (would-gate journaled); CRITICAL still gates
	const engLO = await createEngine({ policyPath: writePolicy("engine-lo", { rollout: { mode: "log-only" } }) });
	const lo = engLO.getSession("lo1", { posture: "interactive" });
	lo.page = fakePage(submitBtn);
	const loResult = await engLO.act(lo, { ref: "@e1" }, { resolve: fakeResolve });
	check("log-only: STATE_CHANGING proceeds without card (would-gate)", loResult.status === "ok");
	lo.page = fakePage({ ...submitBtn, tag: "input", type: "password" });
	await checkThrows("log-only: CRITICAL still gates (no channel -> fail closed)", () => engLO.act(lo, { ref: "@e1", action: "fill", value: "x" }), "login-wall");
	// screenshot cap is context-derived (theoretical max images at the compaction
	// mark) and degrades gracefully; no page needed at the cap
	const sc = eng.getSession("sc1", { posture: "interactive", contextWindow: 20000 }); // 0.8*20000/1000 = 16
	sc.screenshotCount = 16;
	const capResult = await eng.screenshot(sc, { reason: "test" });
	check("context-derived cap -> graceful cap-reached + compaction message", capResult.status === "cap-reached" && capResult.message.includes("compaction") && capResult.caps.max === 16);
	const workerSc = eng.getSession("sc2", { modelId: "qwen4-35b-a3b-subagent", contextWindow: 10000 }); // 0.8*10000/1000 = 8
	workerSc.screenshotCount = 8;
	const wCap = await eng.screenshot(workerSc, { reason: "test" });
	check("worker cap derives from its window (8) -> graceful", wCap.status === "cap-reached" && wCap.caps.max === 8);
	const defSc = eng.getSession("sc3", { posture: "interactive" }); // no window -> defaultMaxImages
	defSc.screenshotCount = 200;
	const dCap = await eng.screenshot(defSc, { reason: "test" });
	check("no context window -> generous default cap (200)", dCap.status === "cap-reached" && dCap.caps.max === 200);
}

// ── 5b. engine regressions from the 2026-12-12 review ───────────────────────

console.log("\n[engine] review-2026-12-12 regressions (policy load, URL gate, TOCTOU, bounds)");
{
	// missing policy file: engine CONSTRUCTS on fail-closed defaults + status flags it
	const engBad = await createEngine({ policyPath: join(tmp, "no-such-policy.json") });
	const stBad = engBad.status(engBad.getSession("bad1", { posture: "interactive" }));
	check("missing policy: engine constructs + status flags load error", typeof stBad.policyLoadWarning === "string" && stBad.rolloutMode === "enforce");
	// bounded session map
	const engCap = await createEngine({ policyPath: writePolicy("engine-cap") });
	for (let i = 0; i < 30; i++) engCap.getSession("cap-" + i, { posture: "interactive" });
	check("session map bounded (oldest evicted)", engCap.sessionCount() <= 24);
	// destructive URL gate (fires BEFORE any browser launch)
	const engD = await createEngine({ policyPath: writePolicy("engine-destruct") });
	const su = engD.getSession("du1", { posture: "unattended" });
	await checkThrows("destructive URL unattended -> gated-unattended", () => engD.navigate(su, { url: "https://github.com/delete-account" }, { resolve: fakeResolve }), "gated-unattended");
	const si = engD.getSession("du2", { posture: "interactive" });
	await checkThrows("destructive URL interactive w/o channel -> gated-no-channel (fail closed)", () => engD.navigate(si, { url: "https://example.com/logout" }, { resolve: fakeResolve }), "gated-no-channel");
	// TOCTOU: element mutates to a password field while the approval card is open
	const engT = await createEngine({ policyPath: writePolicy("engine-toctou") });
	const fakeShell = (elInfoFn) => ({
		isClosed: () => false,
		url: () => "http://example.com/x",
		waitForTimeout: async () => {},
		evaluate: async () => ({ title: "t", url: "http://example.com/x", items: [], text: "" }),
		locator: () => ({
			count: async () => 1,
			evaluate: async () => elInfoFn(),
			click: async () => {}, fill: async () => {}, selectOption: async () => {},
			press: async () => {}, scrollIntoViewIfNeeded: async () => {},
		}),
	});
	let probeN = 0;
	const sT = engT.getSession("ct1", { posture: "interactive" });
	sT.page = fakeShell(() => (++probeN === 1
		? { tag: "button", type: "", role: "", password: false, download: false, inForm: true, href: "", hasOnclick: false }
		: { tag: "input", type: "password", password: true, download: false, inForm: true, href: "", hasOnclick: false }));
	await checkThrows("approval TOCTOU: mutation to CRITICAL during card -> login-wall refusal", () => engT.act(sT, { ref: "@e1" }, { approval: async () => "approved" }), "login-wall");
	// press Enter in a form is an implicit submit: gated
	const sP = engT.getSession("ct2", { posture: "interactive" });
	sP.page = fakeShell(() => ({ tag: "input", type: "text", role: "", password: false, download: false, inForm: true, href: "", hasOnclick: false }));
	await checkThrows("press Enter in form -> STATE_CHANGING gate (no channel -> fail closed)", () => engT.act(sP, { ref: "@e1", action: "press", value: "Enter" }), "gated-no-channel");
	// read tools honor rate/breaker (preActionChecks)
	const sR = engT.getSession("rt1", { posture: "interactive" });
	sR.callBucket = { allow: () => false };
	let rateHit = false;
	try { await engT.snapshot(sR); } catch (e) { rateHit = e && e.code === "rate-limit"; }
	check("snapshot honors rate limit (preActionChecks on read tools)", rateHit);
}

// ── 7. OpenCode adapter (import may need the OpenCode runtime) ──────────────

console.log("\n[adapter] OpenCode browser-tools.js");
{
	try {
		const mod = await import(OPENCODE_ADAPTER);
		check("opencode adapter exports default", typeof mod.default === "function");
		const api = await mod.default();
		check("seven opencode tools", ["browser_open", "browser_snapshot", "browser_act", "browser_find", "browser_extract", "browser_screenshot", "browser_status"].every((n) => api.tool && api.tool[n]));
		check("system transform present", typeof api["experimental.chat.system.transform"] === "function");
		const output = { system: [] };
		await api["experimental.chat.system.transform"]({}, output);
		check("guidance pushed to system prompt", output.system.length === 1 && output.system[0].includes("sandboxed Chromium"));
		// review-2026-12-12 regressions (source-shape: the consent bridge needs
		// the real OpenCode runtime to execute, so pin its contract statically)
		const src = readFileSync(fileURLToPath(OPENCODE_ADAPTER), "utf8");
		check("opencode ask passes required patterns + always (SDK AskInput)", /patterns:\s*\[/.test(src) && /always:\s*\[\]/.test(src));
		check("opencode consent: resolve=approved / throw=denied (no res===true heuristic)", !/res === true/.test(src) && src.includes("return 'approved'") && src.includes("return 'denied'"));
		check("opencode plugin exposes dispose (engine closed with server)", /dispose:\s*async/.test(src));
		check("opencode records session models for the worker ratchet", src.includes("sessionModels.set") && src.includes("sessionModels.get"));
		// out-of-process engine host (2026-12-12): the OpenCode/Bun runtime
		// cannot complete Playwright's child handshake; the adapter RPCs a
		// node host instead. Labels/suffixes live in the host.
		check("opencode adapter hosts the engine out of process (node host, no in-process createEngine)", src.includes("ENGINE_HOST") && src.includes("callHost") && !src.includes("createEngine"));
		const hostSrc = readFileSync(HOME + "/llm-control/browser-tools/engine-host.mjs", "utf8");
		check("engine host uses per-surface journal label + profile suffix", hostSrc.includes("journalLabel: \"opencode\"") && hostSrc.includes("profileSuffix: \"opencode\""));
		check("engine host exposes the approval reverse-channel", hostSrc.includes("method: \"approval\"") && hostSrc.includes("callToken"));
		// stage-5 scheduled-session tagging (2026-12-12): registry read + posture ratchet
		check("opencode reads the scheduled-session registry (stage-5)", src.includes("SCHEDULED_REGISTRY") && src.includes("isScheduledSession"));
		check("opencode ratchets tagged sessions to unattended posture", /posture:\s*scheduled\s*\?\s*'unattended'\s*:\s*'interactive'/.test(src));
		check("opencode registry read fails open (catch -> false)", /catch\s*\{\s*return false;\s*\}/.test(src));
		const remSrc = readFileSync(HOME + "/.config/opencode/plugins/removal-approvals.js", "utf8");
		check("removal-approvals keeps browser_consent:'ask' when it replaces all rules", /browser_consent:'ask'/.test(remSrc));
	} catch (e) {
		const msg = String((e && e.message) || e);
		if (/Cannot find package '@opencode-ai\/plugin'|ERR_MODULE_NOT_FOUND/.test(msg)) {
			console.log("  skip  opencode adapter import — @opencode-ai/plugin resolves only inside the OpenCode runtime (verified at OpenCode start / next scheduled run)");
		} else {
			check("opencode adapter imports", false, msg.slice(0, 200));
		}
	}
}

// ── 8. engine host protocol (real node host process; status-only, no browser) ──

console.log("\n[host] engine-host RPC protocol");
{
	const { spawn } = await import("node:child_process");
	const host = spawn(process.execPath, [HOME + "/llm-control/browser-tools/engine-host.mjs"], { cwd: HOME + "/llm-control/browser-tools", stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
	host.stderr.resume(); // drain: stderr is diagnostics only
	const statusResp = await new Promise((resolve, reject) => {
		let buf = "";
		const timer = setTimeout(() => reject(new Error("host protocol test timeout")), 60000);
		host.stdout.on("data", (c) => {
			buf += c.toString("utf8");
			let idx;
			while ((idx = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, idx).trim();
				buf = buf.slice(idx + 1);
				if (!line) continue;
				let msg;
				try { msg = JSON.parse(line); } catch { continue; }
				if (msg && msg.id === "t1") { clearTimeout(timer); resolve(msg); }
			}
		});
		host.on("error", (e) => { clearTimeout(timer); reject(e); });
		host.stdin.write(JSON.stringify({ id: "t1", method: "call", tool: "browser_status", args: {}, session: { id: "host-proto", posture: "interactive", modelId: null } }) + "\n");
	});
	check("host answers status call (ok + result)", statusResp.ok === true && statusResp.result && statusResp.result.status === "ok", JSON.stringify(statusResp).slice(0, 160));
	check("host result carries policy state", statusResp.result && statusResp.result.rolloutMode === "enforce" && typeof statusResp.result.policyDigest === "string");
	host.stdin.write(JSON.stringify({ id: "t2", method: "close" }) + "\n");
	const exitCode = await new Promise((resolve) => {
		const t = setTimeout(() => resolve("timeout"), 15000);
		host.on("exit", (code) => { clearTimeout(t); resolve(code); });
	});
	check("host exits cleanly after close", exitCode === 0, "exit " + exitCode);
}

// ── summary ─────────────────────────────────────────────────────────────────
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);