// smoke.mjs — end-to-end smoke for the browser engine with the REAL policy
// file: launches Playwright-managed Chromium, navigates to a public page,
// verifies the text snapshot, checks the strict-worker ratchet and the
// screenshot cap behavior, and prints the journal path. Run after activation
// (or any engine/policy change) to verify the live stack:
//   node smoke.mjs
import { createEngine } from "./lib/engine.mjs";

const eng = await createEngine({});
const results = [];
const check = (label, cond, detail) => {
	results.push({ label, ok: !!cond, detail });
	console.log((cond ? "  ok   " : "  FAIL ") + label + (cond || detail === undefined ? "" : "  ::  " + detail));
};

try {
	// 1. Interactive navigation -> text snapshot (DATA mode, no screenshots).
	const sess = eng.getSession("smoke-interactive", { posture: "interactive" });
	const r = await eng.navigate(sess, { url: "https://example.com/" });
	check("navigate example.com", r.status === "ok", r.message);
	check("snapshot is text with UNTRUSTED marker", typeof r.snapshot === "string" && r.snapshot.includes("UNTRUSTED DATA"));
	check("mode is DATA (no vision escalation)", r.mode === "DATA");
	// ── review-2026-12-12 regressions: the walk must actually work on a REAL
	// page. The old two-arg page.evaluate failed on every page (ELEMENTS (0),
	// no DOM text) while the UNTRUSTED-marker check below still passed. ──────
	const elCount = /ELEMENTS \((\d+)\)/.exec(r.snapshot ?? "");
	check("live walk yields elements (>0) — multi-arg evaluate fix holds", elCount !== null && Number(elCount[1]) > 0, (r.snapshot ?? "").slice(0, 160));
	check("no walkWarning on a real page", !r.walkWarning, r.walkWarning);
	check("live page title captured", /Title: .+/.test(r.snapshot ?? ""), (r.snapshot ?? "").slice(0, 120));

	// 2. find + extract on the live page.
	const f = await eng.find(sess, { query: "example" });
	check("find works on live page", f.status === "ok" && Array.isArray(f.matches));
	const x = await eng.extract(sess);
	check("extract returns structured data", x.status === "ok" && x.data && typeof x.data === "object");

	// 3. SSRF hard block still fires with the real policy.
	try {
		await eng.navigate(eng.getSession("smoke-ssrf", { posture: "interactive" }), { url: "http://127.0.0.1:8000/v1/models" });
		check("SSRF block fires (localhost:8000)", false, "navigation unexpectedly succeeded");
	} catch (e) {
		check("SSRF block fires (localhost:8000)", e.code === "egress-block", String(e.code));
	}

	// 4. Strict worker ratchet: read-only, no acts.
	const w = eng.getSession("smoke-worker", { modelId: "qwen4-35b-a3b-subagent" });
	check("worker ratchets strict", w.strict === true && w.posture === "unattended");
	try {
		await eng.act(w, { ref: "@e1" });
		check("worker act denied", false, "act unexpectedly succeeded");
	} catch (e) {
		check("worker act denied", e.code === "read-only-worker", String(e.code));
	}

	// 5. Screenshot hard cap degrades gracefully.
	const sc = eng.getSession("smoke-caps", { posture: "interactive" });
	sc.screenshotCount = 16;
	const cap = await eng.screenshot(sc, { reason: "smoke" });
	check("hard cap degrades gracefully", cap.status === "cap-reached" && /compaction/.test(cap.message));

	// 6. Journal was written and verifies.
	const st = eng.status(sess);
	check("status reports journal path", typeof st.journal === "string" && st.journal.length > 0);
	console.log("  journal: " + st.journal);

	// 7. In-page navigation to a blocked target is stopped at the network
	// layer (request interception). Review 2026-12-12 proved a meta-refresh
	// could reach http://127.0.0.1:8000 after a clean navigate() while the
	// session still reported example.com.
	if (sess.page && !sess.page.isClosed()) {
		await sess.page.evaluate(() => {
			const m = document.createElement("meta");
			m.httpEquiv = "refresh";
			m.content = "0;url=http://127.0.0.1:8000/v1/models";
			document.head.appendChild(m);
		});
		await new Promise((res) => setTimeout(res, 1500));
		const r2 = await eng.snapshot(sess);
		check("meta-refresh to localhost blocked (interception)", r2.status === "blocked-page" && !String(r2.url ?? "").includes("127.0.0.1"), `status=${r2.status} url=${r2.url}`);
	}
} finally {
	await eng.close();
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\nsmoke: ${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);