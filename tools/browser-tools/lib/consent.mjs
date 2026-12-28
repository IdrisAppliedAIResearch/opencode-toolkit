// consent.mjs — exact-action approval tokens (OWASP AI Agent Security Cheat
// Sheet sec 1/4; AGT ADR-0030 action-bound approval protocol):
//   - approval binds to the EXACT normalized action digest (actor session,
//     tool, target, parameters);
//   - single-use, consumed atomically (synchronous check-and-set) immediately
//     before execution;
//   - parameter changes require a NEW approval (digest mismatch => false);
//   - short TTL; bounded map (evict oldest on overflow).
// The engine never trusts an agent-asserted "approved" flag: consume() is the
// only path to execution.
import { randomUUID } from "node:crypto";
import { digestOf } from "./core.mjs";

export class ConsentManager {
	constructor({ ttlMs = 120_000, maxTokens = 1000 } = {}) {
		this.ttlMs = ttlMs;
		this.maxTokens = maxTokens;
		this.tokens = new Map();
	}

	/** Issue a token bound to the exact action. Returns {id, digest}. */
	request({ session, tool, details }) {
		const digest = digestOf({ session, tool, details });
		const id = randomUUID();
		if (this.tokens.size >= this.maxTokens) {
			const first = this.tokens.keys().next().value;
			if (first !== undefined) this.tokens.delete(first);
		}
		this.tokens.set(id, { id, session, tool, digest, expires: Date.now() + this.ttlMs, used: false });
		return { id, digest };
	}

	/** Atomic single-use consume. Any mismatch (unknown, used, expired,
	 *  parameter drift) => false => the engine MUST deny. */
	consume(id, digest) {
		const t = this.tokens.get(id);
		if (!t) return false;
		if (t.used) return false;
		if (Date.now() > t.expires) { this.tokens.delete(id); return false; }
		if (t.digest !== digest) return false;
		t.used = true;
		return true;
	}

	size() { return this.tokens.size; }
}