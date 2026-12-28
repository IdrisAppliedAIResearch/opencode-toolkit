// policy.mjs — policy load + egress/domain checks. Pure except the DNS
// resolver, which is injectable for tests. Design: research\
// 20261212-browser-plugin-security-design.md (P1, P3, sec 4.2).
import { readFileSync } from "node:fs";
import { promises as dnsPromises } from "node:dns";
import net from "node:net";
import { join } from "node:path";

export const DEFAULTS = {
	version: "0.0.0-dev",
	rollout: { mode: "enforce" },
	egress: { allowedSchemes: ["http", "https"], blockPrivateRanges: true },
	domains: {
		interactive: { mode: "allow", deny: [] },
		unattended: { mode: "deny", allow: [], allowlistOnly: true }
	},
	actions: {
		stateChanging: "consent",
		critical: "consent",
		unattended: { stateChanging: "deny", critical: "deny" },
		criticalAlwaysGatesInLogOnly: true,
		loginWalls: "refuse"
	},
	identity: {
		attachToRunningBrowser: false,
		profileDir: "",
		ephemeralForUnattended: true
	},
	workers: {
		strict: true, read_only: true, allowlist_only: false, consent_path: "deny"
	},
	escalation: { autoHintAfterFails: 2 },
	// Single screenshot cap (no soft/hard tiers): the theoretical max images that
	// fit the session's context window at the compaction mark. Context-derived per
	// session when the adapter supplies the window; generous default otherwise.
	screenshot: { contextFraction: 0.8, approxImageTokens: 1000, defaultMaxImages: 200 },
	rateLimits: { navigationsPerMinute: 20, toolCallsPerMinute: 60, circuitBreakerDenials: 5, bucketMaxKeys: 5000 },
	// Default journalDir is a real path (not "") so a MISSING/UNREADABLE policy
	// file still yields a constructible fail-closed engine (review 2026-12-12:
	// empty dir made the Journal ctor throw, defeating _loadError handling).
	audit: { journalDir: join(import.meta.dirname, "../../logs"), chainFile: "browser-journal-chain.jsonl", retentionDays: 7, shotsDir: "" },
	snapshot: { textLimit: 6000, maxElements: 400 }
};

function isPlainObject(v) {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

/** Deep-merge `over` onto `base` (plain objects only; arrays replace). */
export function mergeDefaults(base, over) {
	if (!isPlainObject(over)) return structuredClone(base);
	const out = structuredClone(base);
	for (const [k, v] of Object.entries(over)) {
		if (k.startsWith("_")) continue; // _comment keys are documentation
		if (isPlainObject(v) && isPlainObject(out[k])) out[k] = mergeDefaults(out[k], v);
		else out[k] = v;
	}
	return out;
}

export function loadPolicy(path) {
	let file = {};
	try {
		file = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// Unreadable/missing policy file => fail closed to safe defaults
		// (enforce, unattended allowlist-only). The adapter surfaces this.
		return { ...DEFAULTS, _loadError: true };
	}
	return mergeDefaults(DEFAULTS, file);
}

// ── egress checks (SSRF hard block — always enforced, every rollout mode) ───

const V4_BLOCKS = [
	["0.0.0.0", 8], ["10.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16],
	["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10], ["198.18.0.0", 15]
];

function ipv4ToUint32(ip) {
	const parts = ip.split(".").map(Number);
	if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
	return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inV4Block(u32, base, bits) {
	const b = ipv4ToUint32(base);
	if (b === null) return false;
	const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
	return ((u32 & mask) >>> 0) === ((b & mask) >>> 0);
}

/** Parse an IPv6 literal into its eight 16-bit groups (handles "::"
 *  compression and any textual form). Returns null when invalid. */
function parseIPv6Groups(ip) {
	let s = String(ip).toLowerCase();
	const z = s.indexOf("%"); // strip zone id (fe80::1%eth0)
	if (z !== -1) s = s.slice(0, z);
	// Trailing embedded IPv4 (RFC 4291 compat form): ::ffff:127.0.0.1,
	// 64:ff9b::1.2.3.4 — rewrite the dotted quad into two hex groups.
	const emb = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
	if (emb) {
		const q = emb[1].split(".").map(Number);
		if (q.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
			s = s.slice(0, emb.index) + ((q[0] << 8) | q[1]).toString(16) + ":" + ((q[2] << 8) | q[3]).toString(16);
		}
	}
	const halves = s.split("::");
	if (halves.length > 2) return null;
	const headParts = halves[0] ? halves[0].split(":") : [];
	const tailParts = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
	for (const g of [...headParts, ...tailParts]) {
		if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
	}
	const missing = 8 - headParts.length - tailParts.length;
	if (missing < 0) return null;
	if (halves.length === 1 && missing !== 0) return null;
	const groups = [];
	for (const g of headParts) groups.push(parseInt(g, 16));
	if (halves.length === 2) for (let i = 0; i < missing; i++) groups.push(0);
	for (const g of tailParts) groups.push(parseInt(g, 16));
	return groups;
}

function groupsToIPv4(g6) {
	const u = (g6[6] << 16) | g6[7];
	return `${(u >>> 24) & 255}.${(u >>> 16) & 255}.${(u >>> 8) & 255}.${u & 255}`;
}

export function ipIsPrivate(ip) {
	const v4 = net.isIP(ip) === 4 ? ip : null;
	if (v4) {
		const u32 = ipv4ToUint32(v4);
		if (u32 === null) return false;
		return V4_BLOCKS.some(([base, bits]) => inV4Block(u32, base, bits));
	}
	if (net.isIP(ip) === 6) {
		const g = parseIPv6Groups(ip);
		if (!g) return false;
		if (g.every((x) => x === 0)) return true; // :: unspecified — fail closed
		if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) return true; // ::1
		if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
		if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
		if (g[0] === 0x2002) return true; // 2002::/16 6to4 — transition traffic, fail closed
		// IPv4-mapped ::ffff:a.b.c.d (dotted OR hex form — WHATWG URL normalizes
		// ::ffff:127.0.0.1 to ::ffff:7f00:1, the form that slipped past the old
		// regex; review 2026-12-12). Check the embedded v4 against the v4 rules.
		if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
			return ipIsPrivate(groupsToIPv4(g));
		}
		// NAT64 well-known prefix 64:ff9b::/32 (RFC 6052) — embedded v4 decides.
		if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
			return ipIsPrivate(groupsToIPv4(g));
		}
		return false;
	}
	return false;
}

export async function defaultResolve(hostname) {
	const resolver = new dnsPromises.Resolver({ timeout: 5000, tries: 2 });
	const [v4, v6] = await Promise.all([
		resolver.resolve4(hostname).catch(() => []),
		resolver.resolve6(hostname).catch(() => []),
	]);
	return [...v4, ...v6];
}

/** Normalize a host for policy comparison: lowercase, unbracket, strip the
 *  FQDN trailing dot ("mail.google.com." is the SAME host as
 *  "mail.google.com" — the old code let the dotted form bypass the deny list;
 *  review 2026-12-12). */
function normalizeHost(raw) {
	return String(raw).toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}

/**
 * Host-only egress check (local names + private/reserved ranges), shared by
 * egressCheck (top-level navigation) and the engine's per-request interception
 * guard (in-page navigations, redirects, subresources).
 * Returns {ok:true, host} or {ok:false, reason}.
 */
export async function egressCheckHost(rawHost, policy, resolveFn = defaultResolve) {
	const host = normalizeHost(rawHost);
	if (!host) return { ok: false, reason: "empty host" };
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
		return { ok: false, reason: `host '${host}' is a local/mDNS name — blocked (SSRF hard block)` };
	}
	if (policy.egress.blockPrivateRanges) {
		if (net.isIP(host)) {
			if (ipIsPrivate(host)) return { ok: false, reason: `IP ${host} is in a private/reserved range — blocked (SSRF hard block)` };
		} else {
			let addrs = [];
			try { addrs = await resolveFn(host); } catch { addrs = []; }
			if (!addrs.length) return { ok: false, reason: `DNS resolution failed for ${host}` };
			const priv = addrs.filter(ipIsPrivate);
			if (priv.length) {
				return { ok: false, reason: `${host} resolves to private/reserved address(es) ${priv.join(", ")} — blocked (SSRF hard block)` };
			}
		}
	}
	return { ok: true, host };
}

/**
 * Egress gate, checked BEFORE navigation and re-checked after DNS resolution
 * (resolve-then-connect happens in the plugin, not the browser — the browser
 * would resolve again on its own, but the block decision is made here).
 * Returns {ok:true} or {ok:false, reason}.
 */
export async function egressCheck(url, policy, resolveFn = defaultResolve) {
	let u;
	try {
		u = new URL(String(url));
	} catch {
		return { ok: false, reason: `invalid URL: ${url}` };
	}
	const scheme = u.protocol.replace(/:$/, "").toLowerCase();
	if (!policy.egress.allowedSchemes.map((s) => s.toLowerCase()).includes(scheme)) {
		return { ok: false, reason: `scheme '${scheme}:' blocked (allowed: ${policy.egress.allowedSchemes.join(", ")})` };
	}
	return egressCheckHost(u.hostname, policy, resolveFn);
}

// ── domain policy ───────────────────────────────────────────────────────────

/** Glob host match: '*' matches any run of characters (incl. dots). */
export function matchHostPattern(host, pattern) {
	const re = new RegExp(
		"^" + String(pattern).toLowerCase().split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*") + "$"
	);
	return re.test(String(host).toLowerCase());
}

/**
 * Domain decision for a posture.
 *  interactive: allow-by-default + deny list.
 *  unattended + allowlistOnly: deny-by-default + allow list (approved end state).
 *  unattended + !allowlistOnly (day-0 mechanics): interactive deny list applies,
 *    recorded as mode 'denylist-fallback' so the journal shows what happened.
 * logOnly (rollout.mode=log-only) turns a 'deny' into {decision:'allow',
 * wouldDeny:true} — the action proceeds, the journal records it.
 */
export function domainDecision(posture, host, policy, logOnly, opts = {}) {
	const h = normalizeHost(host); // trailing-dot / case normalization (deny bypass fix)
	// Option B (2026-12-12): SUBRESOURCE requests (CSS/JS/img/font/fetch — anything
	// that is not a navigation) skip the unattended allow list, so a page the agent
	// IS allowed to open renders with its real assets exactly like a user's browser
	// (github.com pulls githubassets.com without being asked). Subresources still
	// respect the deny list, and egress/SSRF is enforced separately for EVERY request
	// in guardRequest. Navigation requests keep full posture gating (allow list for
	// unattended) — the security boundary is WHERE the agent is taken, not what an
	// allowed page loads in order to render.
	const subresource = opts.subresource === true;
	if (!subresource && posture === "unattended" && policy.domains.unattended.allowlistOnly !== false) {
		const allowed = (policy.domains.unattended.allow ?? []).some((p) => matchHostPattern(h, p));
		if (allowed) return { decision: "allow", mode: "allowlist" };
		return logOnly
			? { decision: "allow", wouldDeny: true, mode: "allowlist", reason: `host '${h}' not in unattended allow list` }
			: { decision: "deny", mode: "allowlist", reason: `host '${h}' not in unattended allow list — unattended browsing is default-deny` };
	}
	const list = posture === "unattended" ? policy.domains.interactive.deny : policy.domains.interactive.deny;
	const denied = list.some((p) => matchHostPattern(h, p));
	const mode = subresource ? "denylist-subresource" : (posture === "unattended" ? "denylist-fallback" : "denylist");
	if (denied) {
		return logOnly
			? { decision: "allow", wouldDeny: true, mode, reason: `host '${h}' matches deny list` }
			: { decision: "deny", mode, reason: `host '${h}' matches deny list` };
	}
	return { decision: "allow", mode };
}

// ── worker detection ────────────────────────────────────────────────────────
// delegate_35b workers run on the subagent mirror route (cordis:
// qwen4-35b-a3b-subagent). That model id is the day-0 worker signal on both
// surfaces; adapters may also pass an explicit strict flag.
export const WORKER_MODEL_IDS = new Set(["qwen4-35b-a3b-subagent"]);
export function isWorkerModel(modelId) {
	return WORKER_MODEL_IDS.has(String(modelId ?? ""));
}