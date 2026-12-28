// journal.mjs — append-only audit journal (OWASP AI Agent Security Cheat
// Sheet sec 6; OWASP Agentic traceability extension / AGT ADR-0017 hash-chain
// pattern). Daily files browser-journal-YYYYMMDD.jsonl; each entry hash-chained
// (SHA-256 of prevHash + canonical entry). On day rollover the closed day's
// last hash is appended to a small chain file, so TAMPER EVIDENCE SURVIVES the
// 7-day retention prune (old day files are deleted; their digest stays in the
// chain). Retention is plugin-internal log rotation, not agent-driven deletion.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { canonical } from "./core.mjs";

// Optional per-surface label (e.g. "dsh" / "opencode"): the DSH and OpenCode
// engines share one journal DIRECTORY but must not share one hash chain — two
// processes each holding their own lastHash would interleave prevHash values
// and break verifyToday (review 2026-12-12). Labeled files:
// browser-journal-<label>-YYYY-MM-DD.jsonl; unlabeled keeps the classic name.
const DAY_RE = /^browser-journal(?:-([a-z0-9][a-z0-9-]*))?-(\d{4}-\d{2}-\d{2})\.jsonl$/;

function dayKey(d = new Date()) {
	return d.toISOString().slice(0, 10);
}

export class Journal {
	constructor({ dir, chainFile = "browser-journal-chain.jsonl", retentionDays = 7, policyVersion = "unknown", label = "" }) {
		if (!dir) throw new Error("Journal: audit.journalDir is required");
		mkdirSync(dir, { recursive: true });
		this.dir = dir;
		this.chainPath = join(dir, chainFile);
		this.retentionDays = retentionDays;
		this.policyVersion = policyVersion;
		this.label = String(label || "").replace(/[^a-z0-9-]/gi, "").replace(/^[-]+|[-]+$/g, "");
		this.day = null;
		this.seq = 0;
		this.lastHash = null;
		this.count = 0;
		this.prune();
		this.rollIfNewDay();
	}

	/** Delete day files older than retentionDays. Chain lines are kept.
	 *  retentionDays counts TODAY as day 1 (7 = today + 6 previous; the old
	 *  cutoff kept 8 files — review 2026-12-12). */
	prune() {
		const cutoff = dayKey(new Date(Date.now() - Math.max(0, this.retentionDays - 1) * 86400000));
		let files;
		try { files = readdirSync(this.dir); } catch { return; }
		for (const f of files) {
			const m = DAY_RE.exec(f);
			if (m && m[2] < cutoff) {
				try { unlinkSync(join(this.dir, f)); } catch { /* best effort */ }
			}
		}
	}

	rollIfNewDay() {
		const today = dayKey();
		if (this.day === today) return;
		if (this.day !== null && this.lastHash !== null) {
			try {
				appendFileSync(this.chainPath, JSON.stringify({
					date: this.day, entries: this.count, lastHash: this.lastHash, closedAt: new Date().toISOString()
				}) + "\n");
			} catch { /* best effort */ }
		}
		this.day = today;
		this.seq = 0;
		this.lastHash = null;
		this.count = 0;
		const p = this.path();
		if (existsSync(p)) {
			try {
				const lines = readFileSync(p, "utf8").split("\n").filter(Boolean);
				if (lines.length) {
					const last = JSON.parse(lines[lines.length - 1]);
					this.lastHash = last.hash ?? null;
					this.seq = last.seq ?? 0;
					this.count = lines.length;
				}
			} catch { /* start fresh on parse trouble */ }
		}
	}

	path() {
		return join(this.dir, `browser-journal${this.label ? "-" + this.label : ""}-${this.day}.jsonl`);
	}

	append(session, event) {
		this.rollIfNewDay();
		const entry = {
			ts: new Date().toISOString(),
			seq: this.seq + 1,
			session,
			policyVersion: this.policyVersion,
			...event
		};
		const prev = this.lastHash ?? "GENESIS";
		entry.prevHash = prev;
		entry.hash = createHash("sha256").update(prev + canonical(entry)).digest("hex");
		// Write FIRST, commit in-memory chain state only on success — a failed
		// append must not leave seq/lastHash advanced past the file (review
		// 2026-12-12: the old order desynced the chain on write errors).
		appendFileSync(this.path(), JSON.stringify(entry) + "\n");
		this.seq = entry.seq;
		this.count++;
		this.lastHash = entry.hash;
		return entry;
	}

	/** Re-verify today's chain (test/audit hook). Returns {ok, checked, badAt?}. */
	verifyToday() {
		const p = this.path();
		if (!existsSync(p)) return { ok: true, checked: 0 };
		let lines;
		try { lines = readFileSync(p, "utf8").split("\n").filter(Boolean); } catch { return { ok: false, checked: 0, badAt: "read" }; }
		let prev = "GENESIS";
		for (let i = 0; i < lines.length; i++) {
			let e;
			try { e = JSON.parse(lines[i]); } catch { return { ok: false, checked: i, badAt: i }; }
			const { hash, ...rest } = e;
			if (e.prevHash !== prev) return { ok: false, checked: i, badAt: i };
			const expect = createHash("sha256").update(e.prevHash + canonical(rest)).digest("hex");
			if (expect !== hash) return { ok: false, checked: i, badAt: i };
			prev = hash;
		}
		return { ok: true, checked: lines.length };
	}
}