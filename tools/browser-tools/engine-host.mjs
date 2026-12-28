// engine-host.mjs — node-hosted browser engine for surfaces whose runtime
// cannot drive Playwright's child processes directly.
//
// WHY: the OpenCode server (opencode.exe, Bun-compiled) cannot complete
// Playwright's browser handshake — chromium/headless-shell launches (process
// spawns fine) but the CDP connection never completes (validated 2026-12-12:
// the same binary + library works from node — DSH's own validation run loaded
// github.com in the same minute the OpenCode run hit 180s launch timeouts).
// The OpenCode adapter therefore hosts the engine HERE, in a plain node
// process, and talks JSON-lines RPC over stdio.
//
// PROTOCOL (one JSON object per line on each direction):
//   adapter -> host  {id, method:"call", tool, args, session:{id, posture, modelId, strict}, callToken}
//   host -> adapter  {id, ok:true, result} | {id, ok:false, error:{code, message}}
//   host -> adapter  {id, method:"approval", callToken, details}   (consent bridge:
//                     the engine's act/navigate approval callback runs in the
//                     adapter, where the OpenCode context.ask lives)
//   adapter -> host  {id, ok:true, outcome:"approved"|"denied"|"cancelled"|"unavailable"}
//   adapter -> host  {id, method:"close"}  -> host closes the engine, exits 0
//   stdin EOF       -> host closes the engine, exits (adapter-crash resilience)
//
// stdout carries ONLY protocol lines; diagnostics go to stderr.
// Run: node engine-host.mjs   (spawned by the OpenCode adapter; not manual)
import { createInterface } from "node:readline";
import { createEngine, EngineError } from "./lib/engine.mjs";

const engine = await createEngine({ journalLabel: "opencode", profileSuffix: "opencode" });

let seq = 0;
const nextId = () => "h" + (++seq);

function send(obj) {
	try { process.stdout.write(JSON.stringify(obj) + "\n"); }
	catch { /* stdout gone: the adapter is dead; EOF handling will follow */ }
}

// Pending adapter-side requests (approval callbacks) awaiting a response.
const pendingAdapter = new Map(); // id -> {resolve, reject}

// callToken -> the approval bridge for the in-flight call (act/open consent).
function approvalBridge(callToken) {
	return async (details) => {
		const id = nextId();
		const p = new Promise((resolve, reject) => pendingAdapter.set(id, { resolve, reject }));
		send({ id, method: "approval", callToken: callToken ?? null, details });
		const resp = await p;
		if (!resp || resp.ok !== true) return "unavailable"; // fail closed
		const outcome = String(resp.outcome || "unavailable");
		return ["approved", "denied", "cancelled", "unavailable"].includes(outcome) ? outcome : "unavailable";
	};
}

const METHODS = {
	browser_open: (sess, args, callToken) => engine.navigate(sess, args, { approval: approvalBridge(callToken) }),
	browser_snapshot: (sess) => engine.snapshot(sess),
	browser_act: (sess, args, callToken) => engine.act(sess, args, { approval: approvalBridge(callToken) }),
	browser_find: (sess, args) => engine.find(sess, args),
	browser_extract: (sess) => engine.extract(sess),
	browser_screenshot: (sess, args) => engine.screenshot(sess, args),
	browser_status: (sess) => engine.status(sess),
};

async function handleCall(req) {
	const { tool, args, session, callToken } = req;
	const fn = METHODS[tool];
	if (!fn) throw new EngineError("unknown-tool", `engine-host: unknown tool '${tool}'`);
	if (!session || typeof session.id !== "string" || !session.id) {
		throw new EngineError("invalid-session", "engine-host: call requires session.id");
	}
	const posture = session.posture === "unattended" ? "unattended" : "interactive";
	const sess = engine.getSession(session.id, { posture, modelId: session.modelId ?? null, strict: session.strict === true });
	const result = await fn(sess, args ?? {}, callToken);
	return result;
}

async function handleRequest(req) {
	if (req && req.method === "close") {
		send({ id: req.id, ok: true, result: { closed: true } });
		await engine.close().catch(() => {});
		process.exit(0);
		return;
	}
	if (req && req.method === "call") {
		try {
			const result = await handleCall(req);
			send({ id: req.id, ok: true, result });
		} catch (e) {
			send({
				id: req.id, ok: false,
				error: { code: (e && typeof e.code === "string") ? e.code : "host-error", message: String((e && e.message) || e).slice(0, 400) },
			});
		}
		return;
	}
	// Unknown method: structured error so the adapter is never left hanging.
	send({ id: (req && req.id) || nextId(), ok: false, error: { code: "unknown-method", message: `engine-host: unknown method '${req && req.method}'` } });
}

// Adapter-side responses (approval outcomes) resolve the pending promises.
function handleResponse(resp) {
	if (!resp || typeof resp.id !== "string") return;
	const pending = pendingAdapter.get(resp.id);
	if (!pending) return; // late/unknown: ignore
	pendingAdapter.delete(resp.id);
	pending.resolve(resp);
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
	const text = line.trim();
	if (!text) return;
	let req;
	try { req = JSON.parse(text); }
	catch { process.stderr.write("engine-host: unparseable line ignored\n"); return; }
	// Adapter->host lines are either requests (method present) or responses
	// (ok/outcome present, no method).
	if (req && typeof req.method === "string") handleRequest(req).catch(() => {});
	else handleResponse(req);
});

rl.on("close", async () => {
	// stdin EOF: the adapter died or is shutting down — release the browser.
	await engine.close().catch(() => {});
	process.exit(0);
});

process.on("unhandledRejection", (e) => {
	process.stderr.write("engine-host: unhandled rejection: " + String((e && e.message) || e).slice(0, 300) + "\n");
});
process.stderr.write("engine-host: ready (pid " + process.pid + ")\n");