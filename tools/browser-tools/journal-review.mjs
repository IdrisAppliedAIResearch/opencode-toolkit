// journal-review.mjs — browser-tools journal review/aggregation tool.
// Reads every browser-journal-*.jsonl day file in the audit directory (all
// mount labels), verifies each day's hash chain, and aggregates the rollout
// signals the enforce-flip decision needs:
//   - would-deny hosts (log-only domain misses = the deny-list tuning list)
//   - would-gate actions (log-only STATE_CHANGING = what enforce would gate)
//   - denials by code, top hosts, screenshot/cap usage, consent approvals
// Usage:
//   node journal-review.mjs
//   node ...journal-review.mjs --dir C:\path\to\logs --label dsh --days 7
// Exit 0 = clean run (chain failures are reported, not fatal: a tampered day
// is the headline of the report, not a crash).
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";

const args = process.argv.slice(2);
const arg = (name, dflt) => {
	const i = args.indexOf("--" + name);
	return i !== -1 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const DIR = arg("dir", join(import.meta.dirname, "../logs"));
const LABEL = arg("label", null); // null = all labels
const DAYS = Number(arg("days", "0")); // 0 = all retained files

const DAY_RE = /^browser-journal(?:-([a-z0-9][a-z0-9-]*))?-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function canonical(v) {
	return JSON.stringify(v, (_k, val) =>
		val && typeof val === "object" && !Array.isArray(val)
			? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: val);
}

const files = readdirSync(DIR)
	.filter((f) => DAY_RE.test(f))
	.filter((f) => {
		const lbl = DAY_RE.exec(f)[1] ?? "";
		if (LABEL !== null && lbl !== LABEL) return false;
		// Default view: production mounts only (dsh / dsh-headless / opencode).
		// Unlabeled (smoke/manual) and dsh-livetest-* journals are test
		// artifacts and would skew the tuning lists; --label targets anything.
		if (LABEL === null) return ["dsh", "dsh-headless", "opencode"].includes(lbl);
		return true;
	})
	.map((f) => {
		const m = DAY_RE.exec(f);
		return { file: f, label: m[1] ?? "(none)", day: m[2] };
	})
	.sort((a, b) => a.day.localeCompare(b.day));

if (DAYS > 0) files.splice(0, Math.max(0, files.length - DAYS));

const agg = {
	entries: 0, days: new Set(), sessions: new Set(),
	events: {}, denyCodes: {}, wouldDenyHosts: {}, wouldGate: {},
	hosts: {}, screenshots: 0, capReached: 0, consentApproved: 0,
	chainOk: 0, chainBad: [], policyVersions: {},
};

for (const { file, label, day } of files) {
	agg.days.add(day);
	let prev = "GENESIS";
	let lines;
	try { lines = readFileSync(join(DIR, file), "utf8").split("\n").filter(Boolean); }
	catch (e) { agg.chainBad.push({ file, error: String((e && e.message) || e).slice(0, 120) }); continue; }
	let fileOk = true;
	for (let i = 0; i < lines.length; i++) {
		let e;
		try { e = JSON.parse(lines[i]); } catch { fileOk = false; agg.chainBad.push({ file, error: `line ${i}: unparseable` }); continue; }
		const { hash, ...rest } = e;
		if (e.prevHash !== prev || createHash("sha256").update(e.prevHash + canonical(rest)).digest("hex") !== hash) {
			fileOk = false;
			agg.chainBad.push({ file, error: `line ${i}: chain break (prevHash/hash mismatch)` });
		}
		prev = hash ?? prev;
		agg.entries++;
		agg.days.add(day);
		agg.sessions.add(e.session ?? "?");
		agg.events[e.event ?? "?"] = (agg.events[e.event ?? "?"] ?? 0) + 1;
		if (e.policyVersion) agg.policyVersions[e.policyVersion] = (agg.policyVersions[e.policyVersion] ?? 0) + 1;
		const hostOf = (u) => { try { return u ? new URL(u).hostname : null; } catch { return null; } };
		if (e.event === "deny") agg.denyCodes[e.code ?? "?"] = (agg.denyCodes[e.code ?? "?"] ?? 0) + 1;
		if (e.wouldDeny === true && e.host) agg.wouldDenyHosts[e.host] = (agg.wouldDenyHosts[e.host] ?? 0) + 1;
		if (e.event === "request-would-deny" && e.host) agg.wouldDenyHosts[e.host] = (agg.wouldDenyHosts[e.host] ?? 0) + 1;
		if (e.decision === "would-gate") agg.wouldGate[`${e.event}:${e.klass ?? "?"}`] = (agg.wouldGate[`${e.event}:${e.klass ?? "?"}`] ?? 0) + 1;
		if (e.event === "screenshot") { agg.screenshots++; if (e.decision === "cap-refused") agg.capReached++; }
		if (e.decision === "gated-approved") agg.consentApproved++;
		const h = e.host ?? hostOf(e.url);
		if (h && (e.event === "navigate" || e.event === "request-block")) agg.hosts[h] = (agg.hosts[h] ?? 0) + 1;
	}
	if (fileOk) agg.chainOk++;
}

const top = (obj, n) => Object.entries(obj).sort((a, b) => b[1] - a[1]).slice(0, n);
console.log(`browser-tools journal review — ${DIR}`);
console.log(`files: ${files.length} day(s) [${files.map((f) => `${f.label}:${f.day}`).join(", ") || "none"}]`);
console.log(`entries: ${agg.entries} | sessions: ${agg.sessions.size} | chain: ${agg.chainOk}/${files.length} day files verified`);
if (agg.chainBad.length) {
	console.log("\n!! CHAIN/READ PROBLEMS:");
	for (const b of agg.chainBad) console.log(`   ${b.file}: ${b.error}`);
}
console.log(`policy versions seen: ${Object.entries(agg.policyVersions).map(([v, c]) => `${v}(${c})`).join(", ") || "none"}`);
console.log("\nevents by type:");
for (const [k, v] of top(agg.events, 20)) console.log(`   ${k}: ${v}`);
console.log("\ndenials by code:");
if (!Object.keys(agg.denyCodes).length) console.log("   (none)");
for (const [k, v] of top(agg.denyCodes, 20)) console.log(`   ${k}: ${v}`);
console.log("\nwould-deny hosts (log-only domain misses — DENY-LIST TUNING LIST):");
if (!Object.keys(agg.wouldDenyHosts).length) console.log("   (none yet — let real usage accumulate, then revisit)");
for (const [k, v] of top(agg.wouldDenyHosts, 30)) console.log(`   ${k}: ${v}`);
console.log("\nwould-gate actions (log-only STATE_CHANGING — what enforce would gate):");
if (!Object.keys(agg.wouldGate).length) console.log("   (none yet)");
for (const [k, v] of top(agg.wouldGate, 20)) console.log(`   ${k}: ${v}`);
console.log("\ntop hosts (navigate/request-block):");
if (!Object.keys(agg.hosts).length) console.log("   (none)");
for (const [k, v] of top(agg.hosts, 15)) console.log(`   ${k}: ${v}`);
console.log(`\nscreenshots: ${agg.screenshots} (cap-reached refusals: ${agg.capReached}) | consent approvals: ${agg.consentApproved}`);
console.log("\nreadout: would-deny hosts feed domains.interactive.deny tuning; would-gate volume says how often");
console.log("enforce mode will start asking for approvals; deny codes show hard-block pressure. Flip rollout.mode");
console.log("to enforce only after this list has been reviewed and the deny list tuned.");