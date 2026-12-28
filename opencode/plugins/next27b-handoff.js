// SPDX-License-Identifier: AGPL-3.0-or-later
import { tool } from '@opencode-ai/plugin';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const CONTROL = os.homedir().replaceAll('\\', '/') + '/llm-control';
const WORKER_MUSE = 'muse-glimmer';
const WORKER_MUSE_DELEGATE = 'muse-glimmer-delegate';
// 2026-12-23: caller-route modes (parity with the DSH @idris/dsh-delegate-muse
// tool). A Muse Glimmer main chat runs delegate_muse CO-RESIDENT: no config
// rewrite, no card restart; the engine parks the idle main chat in RAM and
// restores it when the batch returns (probe 2026-12-23: main 888K + 5x299K,
// demand 718K over the pool ceiling, main restored in 3.1 s). Any other main
// model still RELAYS: unload itself, load Muse sub-agent mode (300,000
// ceiling, 5 lanes), run the batch, restore the CALLER's model.
// 2026-12-23: sub-agent-mode model id for delegate_muse workers. The relay
// restarts the ENGINE at the 300,000 ceiling per batch; this id makes the
// CLIENT agree: the opencode.json entry of the same id sizes limit.context
// at 300,000, so OpenCode compacts workers inside the window (compaction
// trigger 255,000) instead of growing them into the engine's
// fit-max-tokens clamp. The gateway (handoff-router.py +
// context_preflight.py) prices this id at 300,000 and normalizes it back to
// muse-glimmer before llama-swap sees it.
// 2026-12-23: delegate_35b (Qwen4 pool, 5 x 147,456) RETIRED on both surfaces
// after the wall-clock A/B (llm-control\muse-vs-qwen4-wallclock-20261223\REPORT.md):
// delegate_muse is faster (581 s vs 777 s), higher ceiling, better
// large-context recall (60/60 vs 34/60), and far lower hardware pressure.
// The Qwen4 main model itself stays selectable.

// One batch machinery, one worker pool since the 2026-12-04 retirement of the 27B
// route (its delegate_27b_batch entry and the WORKER_27B const were removed with it;
// runtime + pack quarantined under backups\retired-qwen38-27b-20261204). The
// delegate_muse entry pins Muse Glimmer with a cap of five and names the main
// model to reload after the batch. handoff-router.py enforces
// worker_model/cap/restore_model per lease; the schema here mirrors them.
// Every batch runs through the sub-agent-mode relay — switch the serve config
// to the ceiling window + parallel lanes, card-restart the backend, warm-gate,
// verify the RUNNING engine window, run the batch, restore + verify + receipt
// (see RELAY_MUSE below).
const HANDOFFS = [
  {
    toolName: 'delegate_muse',
    workerModel: WORKER_MUSE_DELEGATE,
    relay: 'muse',
    cap: 5,
    label: 'Muse',
    restoreMainModel: true,
    description: 'Delegate one complete batch of one to five independent tasks to local Muse Glimmer 1.5 30B workers, whatever model this chat runs on. From a Muse Glimmer main chat the batch runs CO-RESIDENT: no restart, no window rewrite; the engine parks this chat\'s idle history in RAM while five 300,000-token workers (compaction at 255,000) run in parallel and restores it when the batch returns (probe 2026-12-23: main 888K + 5x299K, demand over the pool ceiling, main restored in 3.1 s). From any other main model the batch RELAYS: the sanctioned card restart switches the Muse engine into sub-agent mode (300,000 ceiling, 5 lanes), verifies the running engine serves that window, runs all workers as a concurrent parallel batch, then restores the live config and reloads the caller\'s main model. On a relay batch the card stops the WHOLE model stack for the batch window - do not message other sessions on any route mid-batch. Supply self-contained assignments, relevant context and non-overlapping file ownership. Wait for this tool to return before continuing. Workers have normal OpenCode tools; they cannot delegate further. Results and child sessions are saved. When a worker reads a file sequentially in chunks, it must issue ONE read call per turn - parallel read batches defeat compaction retention granularity and leave post-compaction prompts near 55K instead of the ~35K retainTokens target.',
  },
];

// ---- Sub-agent-mode relay (parity with the DSH @idris/dsh-delegate-muse tool) ----
// Every batch switches the muse serve config to sub-agent mode (worst-case ceiling
// context window + parallel lanes), restarts the backend through the sanctioned
// phone-control card path, warm-gates on a real completion, verifies the RUNNING
// engine serves the new window from its newest `context N x M sessions` log line,
// runs the batch, then restores the original config, restarts, verifies, and
// receipts. The card transport is the DSH-proven one: in-plugin CIM/Stop-Process
// kills ran silently ineffective from server contexts (2026-12-05), and
// Runtime.stop takes the ENTIRE model stack down (router + llama-swap +
// backends), so a restart is always STOP+START with preload — a stop-only
// restart can never warm. Fail-closed: a relay that did not really restart the
// backend restores the config, receipts it, and throws instead of serving the
// wrong window. Every helper is injectable so the plugin-layer suite can
// exercise the relay without touching real state.
const RELAY_MUSE = {
  enabled: true,
  model: WORKER_MUSE,
  // 2026-12-23 wall-clock A/B: 5 lanes x 300,000 = 1,500,000 positions worst
  // case, inside the measured 1,665,013-position / 10.97 GiB int8 KV pool
  // ceiling (relay batches only; co-resident batches share the pool with the parked main chat).
  contextWindow: 300000,
  maxRunning: 5,
  windowPattern: 'sessions',
  serveConfigPath: `${CONTROL}/basalt-muse.json`,
  // Separate from the DSH tool's receipt so each surface keeps its own record.
  receiptPath: `${CONTROL}/muse-delegate-relay-receipt-opencode.json`,
  cardBase: 'http://127.0.0.1:4098',
};
const RELAYS = { muse: RELAY_MUSE };
// The card API takes short model keys; a lease names main models by full id.
// The sub-agent id maps to the muse card key -- a main session accidentally
// left on it would otherwise restore onto muse (the fallback).
const CARD_MODELS = { 'qwen4-35b-a3b': 'qwen4', 'deepseek-v4.1-flash-1214': 'dsv411214', 'muse-glimmer': 'muse', 'muse-glimmer-subagent': 'muse', 'muse-glimmer-delegate': 'muse', 'mistral-5-nano': 'mistral' };
const cardKeyFor = (model) => CARD_MODELS[model] || 'muse';

/** Rewrite every "max-context"/"max-running" in the serve config; returns the original text.
 *  With `cache`, also set the engine-section conversation-cache budget (the
 *  daily config may not carry those keys; restore writes original bytes back). */
async function setServeMode(path_, contextWindow, maxRunning, cache) {
  const raw = await readFile(path_, 'utf8');
  let next = raw.replace(/("max-context"\s*:\s*)\d+/g, (_, prefix) => `${prefix}${contextWindow}`);
  if (next === raw) throw new Error(`setServeMode: no "max-context" keys found in ${path_}`);
  if (maxRunning !== undefined && maxRunning !== null) {
    const withRunning = next.replace(/("max-running"\s*:\s*)\d+/g, (_, prefix) => `${prefix}${maxRunning}`);
    if (withRunning === next) throw new Error(`setServeMode: no "max-running" key found in ${path_}`);
    next = withRunning;
  }
  if (cache?.mib !== undefined || cache?.slots !== undefined) {
    const cfg = JSON.parse(next);
    if (!cfg.engine || typeof cfg.engine !== 'object') throw new Error(`setServeMode: no "engine" section in ${path_}`);
    if (cache.mib !== undefined) cfg.engine['conversation-cache-mib'] = cache.mib;
    if (cache.slots !== undefined) cfg.engine['conversation-cache-slots'] = cache.slots;
    next = JSON.stringify(cfg, null, 2) + '\n';
  }
  await writeFile(path_, next, 'utf8');
  return raw;
}

async function cardJson(cardBase, path, init) {
  const res = await fetch(cardBase + path, init);
  if (!res.ok) throw new Error(`card ${path}: HTTP ${res.status}`);
  return res.json();
}
async function getCsrf(cardBase, timeoutMs = 300000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { const s = await cardJson(cardBase, '/api/status'); if (s.csrf) return s.csrf; } catch { /* card not up yet */ }
    await new Promise((r) => setTimeout(r, 10000));
  }
  return '';
}
async function cardAction(cardBase, csrf, action, confirm, model = 'next', extra = null) {
  const body = { action, model, request_id: randomUUID() };
  if (confirm) body.confirmation = confirm;
  // 2026-12-06: extra lets the relay's own START calls carry { relay: true }, the
  // marker phone-control's schedule-sentinel guard accepts mid-run; without it a
  // scheduled batch would wait for itself. A marker, not a security boundary: the
  // card is localhost + CSRF-gated.
  if (extra) Object.assign(body, extra);
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await cardJson(cardBase, '/api/action', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'X-Control-Token': csrf, Origin: cardBase },
      });
    } catch (e) {
      const msg = String((e && e.message) || e);
      await new Promise((r) => setTimeout(r, /409|400|403/.test(msg) ? 30000 : 15000));
    }
  }
  throw new Error(`card action ${action} never accepted`);
}
async function waitCardJob(cardBase, csrf, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15000));
    try { const s = await cardJson(cardBase, '/api/status'); if (s.job && s.job.state && s.job.state !== 'running') return s.job.state; } catch { /* keep polling */ }
  }
  return 'timeout';
}
/** Card STOP MODELS then START(preload) — the only sequence that can warm (stop kills the whole stack). */
async function restartBackend(cardBase, startModel = 'muse') {
  const csrf = await getCsrf(cardBase);
  if (!csrf) throw new Error('restartBackend: phone-control never came back');
  await cardAction(cardBase, csrf, 'stop', 'STOP MODELS');
  await waitCardJob(cardBase, csrf, 900000);
  // relay:true — the schedule sentinel must not refuse the relay's own restart.
  await cardAction(cardBase, csrf, 'start', '', startModel, { relay: true });
  await waitCardJob(cardBase, csrf, 900000);
}
/** Gate on a real completion, never on /v1/models (the pack lazily loads). */
async function warmGate(model = WORKER_MUSE, timeoutMs = 300000) {
  const body = JSON.stringify({ model, messages: [{ role: 'user', content: 'Say ok.' }], max_tokens: 8, temperature: 0 });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch('http://127.0.0.1:8001/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      if (res.ok) return true;
    } catch { /* backend still down */ }
    await new Promise((resolve) => setTimeout(resolve, 6000));
  }
  return false;
}
/** Verify the RUNNING engine serves the requested window from its newest load line. */
async function verifyEngineWindow(expectedWindow, pattern) {
  const cacheRoot = join(os.homedir(), '.cache', 'basalt');
  let dirs;
  try { dirs = await readdir(cacheRoot); } catch { throw new Error('verifyEngineWindow: Basalt cache root unreadable'); }
  const tsRe = /^(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})\s/;
  // Basalt 0.10.0 (muse-glimmer) logs "context <window> x <n> sessions"; older
  // Basalt logs carry "kv slot cuda0 <bytes> <window>" (0.8.0 dropped the
  // trailing address field; 0.7.1-era logs still carry "<bytes> <window> <addr>").
  // The optional third field keeps BOTH parseable — the strict 3-field regex
  // matched nothing on 0.8.0, so verify() fell back to an old log line and every
  // batch failed closed.
  const slotRe = /kv slot cuda0 \d+ (\d+)(?: \d+)?/;
  const slotRes = pattern === 'sessions'
    ? [/context (\d+) x \d+ sessions/]
    : [slotRe];
  let best = null;
  const now = Date.now();
  const year = new Date().getFullYear();
  for (const dir of dirs) {
    let text;
    try { text = await readFile(join(cacheRoot, dir, 'engine.log'), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = slotRes.map((re) => re.exec(line)).find(Boolean);
      if (!m) continue;
      const t = tsRe.exec(line);
      if (!t) continue;
      const ts = new Date(year, +t[1] - 1, +t[2], +t[3], +t[4], +t[5]).getTime();
      if (ts > now + 120000) continue;
      if (!best || ts > best.ts) best = { ts, window: +m[1] };
    }
  }
  if (!best) throw new Error('verifyEngineWindow: no timestamped kv-slot line in any engine log');
  if (best.window !== expectedWindow) {
    throw new Error(`newest engine load serves window ${best.window}, expected ${expectedWindow} — the backend restart did not take effect`);
  }
  return best;
}
/** Co-resident batches run on the DAILY engine, so it must already hold the
 *  probe-verified shape: max-running >= lanes and one cache slot per lane PLUS
 *  the parked main chat. Fail closed with the exact bump needed. */
async function verifyCoResidentConfig(path_, lanes) {
  const raw = await readFile(path_, 'utf8');
  const running = [...raw.matchAll(/"max-running"\s*:\s*(\d+)/g)].map((m) => +m[1]);
  const slots = [...raw.matchAll(/"conversation-cache-slots"\s*:\s*(\d+)/g)].map((m) => +m[1]);
  const maxRunning = running.length ? Math.max(...running) : 0;
  const cacheSlots = slots.length ? Math.max(...slots) : 0;
  if (maxRunning < lanes || cacheSlots < lanes + 1) {
    throw new Error(`delegate_muse: co-resident batch from a Muse main needs the daily ${path_} to carry max-running >= ${lanes} and conversation-cache-slots >= ${lanes + 1} (probe-verified shape: main + ${lanes} lanes, engine parks the main chat in RAM); got max-running ${maxRunning}, conversation-cache-slots ${cacheSlots}. Bump the daily config once and card-restart muse, then retry.`);
  }
  return { maxRunning, cacheSlots };
}
/** Best-effort post-restore preload of the restore target (card start). */
async function cardStart(cardBase, model = 'muse') {
  const csrf = await getCsrf(cardBase, 60000);
  if (csrf) {
    await cardAction(cardBase, csrf, 'start', '', model, { relay: true });
    await waitCardJob(cardBase, csrf, 900000);
  }
}
const writeReceipt = async (receiptPath, value) => { await writeFile(receiptPath, JSON.stringify(value, null, 2), 'utf8'); };

/** Merge caller/test overrides over a relay base; injected helpers win. */
function makeRelay(overrides = {}, base = RELAY_MUSE) {
  const r = { ...base, ...overrides };
  return {
    ...r,
    setServeMode: r.setServeMode ?? ((p, w, n, cache) => setServeMode(p, w, n, cache)),
    restoreConfig: r.restoreConfig ?? ((original) => writeFile(r.serveConfigPath, original, 'utf8')),
    restartBackend: r.restartBackend ?? ((startModel) => restartBackend(r.cardBase, startModel)),
    warmGate: r.warmGate ?? ((timeoutMs) => warmGate(r.model, timeoutMs)),
    verifyEngineWindow: r.verifyEngineWindow ?? ((w) => verifyEngineWindow(w, r.windowPattern)),
    verifyCoResidentConfig: r.verifyCoResidentConfig ?? ((path_, lanes) => verifyCoResidentConfig(path_, lanes)),
    cardStart: r.cardStart ?? ((model) => cardStart(r.cardBase, model)),
    writeReceipt: r.writeReceipt ?? ((value) => writeReceipt(r.receiptPath, value)),
  };
}

// Makes OpenCode ask before `key`, one of our own permission names: what no rule mentions, it allows. The last rule that fits
// wins there, so ours goes to the end and repeats every rule that fits, in the same order. An "ask" or a "deny" stays, and an
// "allow" that was not written for this key becomes what was, or else "ask". All other rules stay. An agent's rules come after
// the general ones, so an agent without a rule that fits needs none. The same in every plugin that asks.
function askFirst(key, permission, agent = false) {
  const rules = typeof permission === 'string' ? { '*': permission } : { ...permission };
  const written = typeof rules[key] === 'string' ? rules[key] : 'ask';
  const fits = name => new RegExp('^' + name.replaceAll('\\', '/').replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.').replace(/ \.\*$/, '( .*)?') + '$',
    process.platform === 'win32' ? 'si' : 's').test(key);      // as OpenCode compares
  const ours = new Map(agent ? [] : [['*', 'ask']]);
  for (const [name, rule] of Object.entries(rules)) if (fits(name)) {
    for (const [pattern, action] of Object.entries(typeof rule === 'string' ? { '*': rule } : rule)) {
      ours.delete(pattern);                                    // what comes later wins, so it goes to the end
      ours.set(pattern, action === 'allow' && name !== key ? written : action);
    }
  }
  if (ours.size === 0) return permission;
  delete rules[key];
  rules[key] = ours.size === 1 && ours.has('*') ? ours.get('*') : Object.fromEntries(ours);
  return rules;
}

export default async function HandoffPlugin({ client, directory, relay: relayOptions }) {
  const workers = new Map();
  const models = new Map();
  const previousModels = new Map();
  const running = new Map();
  const workerBatches = new Map();
  async function replyPermission(batch, sessionID, id, response) {
    const result = await client.postSessionIdPermissionsPermissionId({ path: { id: sessionID, permissionID: id },
      query: { directory: batch.directory }, body: { response } });
    if (result.error) throw new Error(JSON.stringify(result.error));
  }
  function queueApproval(batch, row, request) {
    batch.approvals = batch.approvals.then(async () => {
      if (batch.cancelled || batch.finished || !row.permissions.has(request.id)) return;
      let response = 'reject';
      try {
        // A separate permission category prevents parent tool allow-rules from
        // silently satisfying a stricter child permission. Remembering approval
        // is limited to the displayed worker + operation + path combinations.
        const patterns = (request.patterns.length ? request.patterns : ['(no path)'])
          .map(pattern => `Worker ${row.name} | ${request.permission} | ${pattern}`);
        await batch.context.ask({ permission: 'worker_approval',
          patterns, always: patterns, metadata: { batchID: batch.id, worker: row.name, workerSessionID: row.sessionID,
            workerRequestID: request.id, originalPermission: request.permission,
            note: 'Allow always remembers only the displayed worker, operation and path combinations. Child requests are released once.' } });
        response = 'once';
      } catch { response = 'reject'; }
      if (batch.cancelled || batch.finished || !row.permissions.has(request.id)) return;
      try { await replyPermission(batch, row.sessionID, request.id, response); }
      catch (error) {
        row.status = 'failed';row.approvalError = String(error);publishWorkers(batch);
        await client.session.abort({ path: { id: row.sessionID }, query: { directory: batch.directory } });
      }
    }).catch(() => {});
  }
  function publishWorkers(batch) {
    if (batch.finished) return;
    const rows = batch.rows.map(row => ({ ...row, permissions: [...row.permissions.values()] }));
    const waiting = rows.filter(row => row.permissions.length);
    const label = waiting.length
      ? `${batch.label}: approval needed - ${waiting.map(row => row.name).join(', ')}`
      : `${batch.label} workers: ${rows.filter(row => row.status === 'complete').length}/${batch.count} complete`;
    batch.context.metadata({ title: label, metadata: { batchID: batch.id, workers: rows,
      approvalLocation: 'Approve or deny in this OpenCode chat. Worker permissions are bridged into the parent approval prompt.' } });
  }
  function workerEvent(event) {
    const value = event.properties || {};
    const sessionID = value.sessionID || value.info?.sessionID;
    const parentBatch = running.get(sessionID);
    if (parentBatch && value.metadata?.workerRequestID && event.type === 'permission.asked') {
      parentBatch.parentPermissions.set(value.id, value.metadata.workerRequestID);return;
    }
    if (parentBatch && event.type === 'permission.replied') parentBatch.parentPermissions.delete(value.requestID || value.permissionID);
    const owned = workerBatches.get(sessionID);
    if (!owned || owned.batch.finished) return;
    const { batch, row } = owned;
    if (event.type === 'permission.asked' || event.type === 'permission.updated') {
      const id = value.id || value.requestID;
      if (!id || row.permissions.has(id)) return;
      row.permissions.set(id, { id, permission: value.permission || value.type,
        patterns: value.patterns || [], metadata: value.metadata || {} });
      row.status = 'waiting_for_approval';
      if (batch.cancelled) void replyPermission(batch, row.sessionID, id, 'reject').catch(() => {});
      else queueApproval(batch, row, { ...value, id, permission: value.permission || value.type, patterns: value.patterns || [] });
    } else if (event.type === 'permission.replied') {
      const requestID = value.requestID || value.permissionID || value.id;
      row.permissions.delete(requestID);
      // A decision made directly in the child also clears any parent mirror.
      for (const [parentID, childID] of batch.parentPermissions) {
        if (childID === requestID) void replyPermission(batch, batch.context.sessionID, parentID, 'reject').catch(() => {});
      }
      row.status = row.permissions.size ? 'waiting_for_approval' : 'running';
    } else return;
    // The parent receives one request at a time; denial cannot reject sibling approvals.
    publishWorkers(batch);
  }
  async function control(path, body) {
    const key = (await readFile(join(CONTROL, 'state/handoff-key.txt'), 'utf8')).trim();
    const request = new Request((process.env.LOCAL_HANDOFF_URL || 'http://127.0.0.1:8000') + '/handoff/' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-Key': key },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    request.timeout = false; // Bun: a slow cold load is not an inference deadline.
    const response = await fetch(request);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error?.message || `Handoff HTTP ${response.status}`);
    return result;
  }
  function data(result) {
    if (result.error) throw new Error(JSON.stringify(result.error));
    if (!result.data) throw new Error('OpenCode returned no session data');
    return result.data;
  }
  async function abortChildren(batch) {
    batch.cancelled = true;
    await Promise.allSettled([
      ...[...batch.parentPermissions.keys()].map(id => replyPermission(batch, batch.context.sessionID, id, 'reject')),
      ...batch.rows.flatMap(row => [...row.permissions.keys()].map(id => replyPermission(batch, row.sessionID, id, 'reject'))),
    ]);
    await Promise.allSettled(batch.sessions.map(id => client.session.abort({ path: { id }, query: { directory: batch.directory } })));
  }
  function makeDefinition(h) {
    const definition = tool({
      description: h.description,
      args: {
        tasks: tool.schema.array(tool.schema.object({
          name: tool.schema.string().min(1).max(120),
          prompt: tool.schema.string().min(1).max(2000000),
          agent: tool.schema.enum(['general', 'explore']).default('general'),
        })).min(1).max(h.cap),
      },
      async execute({ tasks }, context) {
        if (workers.has(context.sessionID)) throw new Error('Workers cannot start nested handoff batches');
        // Capacity, not main-model identity, is the limit: the controller grants one
        // lease and handoff-router.py caps a batch at the lease's worker cap (five for
        // the measured Qwen4 pool; the 27B pool was retired 2026-12-04). With a
        // worker-model main, this chat is already on that pool and its idle history is
        // the resident the engine reclaims during the batch, costing one re-prefill after.
        models.set(context.sessionID, models.get(context.sessionID) || (context.model?.id ?? 'unknown'));
        // 2026-12-05: the deep/shallow split is gone - every batch
        // is a concurrent parallel batch; the cap moved six -> five after the
        // ceiling probe (research/20261205-lane-fairness-qwen4.md): five lanes stay
        // fair to 147,456 (0 evictions, text + vision worst case) while 162K+ per
        // worker crosses the no-eviction wall at five workers.
        const cap = h.cap;
        if (tasks.length < 1 || tasks.length > cap) throw new Error(`A batch requires one to ${cap} tasks`);
        if (context.abort.aborted) throw new Error('Delegation cancelled before starting');
        if (running.has(context.sessionID)) throw new Error('This chat already has a worker batch');
        const batch = { id: randomUUID(), directory: context.directory || directory, sessions: [], cancelled: false, token: null, context, rows: [], count: tasks.length, finished: false, approvals: Promise.resolve(), parentPermissions: new Map(), label: h.label };
        const folder = join(CONTROL, 'logs/handoff-batches', batch.id);
        let results = [], restorationError;
        const onAbort = () => { void abortChildren(batch); };
        context.abort.addEventListener('abort', onAbort, { once: true });
        // Built OUTSIDE the try: the final return (also outside it) reads the
        // restore target off this object.
        const request = { request_id: batch.id, owner_session: context.sessionID, owner_pid: process.pid,
          worker_model: h.workerModel, cap };
        // The delegate tool names the main model so restore() reloads THAT model, not
        // always Next.
        if (h.restoreMainModel) {
          const main = models.get(context.sessionID);
          if (main && main !== 'unknown') request.restore_model = main;
        }
        // 2026-12-23 caller-route mode: a Muse main chat IS the resident the
        // batch uses, so the batch is co-resident (no relay, lease marked
        // co_resident so the gateway admits main traffic and skips the reload).
        const mainModel = models.get(context.sessionID) || 'unknown';
        const coResident = mainModel === WORKER_MUSE;
        if (coResident) request.co_resident = true;
        // Sub-agent-mode relay switch (parity with the DSH delegate_muse tool).
        // This runs BEFORE the lease: Runtime.start refuses while a batch is
        // active (phone-control idle() guard) while Runtime.stop has no such
        // guard and takes the whole stack down, so STOP+START is the only
        // warming sequence and it must see an idle gate. The lease is then
        // created on the router this restart brings up; the restore in the
        // finally supersedes control('end') because the card restart kills the
        // router that holds the in-memory lease.
        const relay = makeRelay(relayOptions, h.relay ? RELAYS[h.relay] : RELAY_MUSE);
        let serveOriginal = null;
        let relayRestored = false;
        let relayWindowVerified = null;
        const relayReceipt = (extra) => relay.writeReceipt({ ts: new Date().toISOString(), contextWindow: relay.contextWindow, maxRunning: relay.maxRunning, workers: 0, ...extra }).catch(() => {});
        if (relay.enabled && !coResident) {
          try {
            serveOriginal = await relay.setServeMode(relay.serveConfigPath, relay.contextWindow, relay.maxRunning,
              relay.cacheMib !== undefined ? { mib: relay.cacheMib, slots: relay.cacheSlots } : undefined);
            await relay.restartBackend(cardKeyFor(h.workerModel));
            if (!(await relay.warmGate())) {
              try { await relay.restoreConfig(serveOriginal); } catch { /* restore failed - receipt records it */ }
              relayRestored = true;
              try { await relay.restartBackend(cardKeyFor(request.restore_model)); } catch { /* best effort */ }
              let recovered = false;
              try { recovered = await relay.warmGate(120000); } catch { /* keep the failure */ }
              try { await relay.cardStart(cardKeyFor(request.restore_model || WORKER_MUSE)); } catch { /* best effort */ }
              await relayReceipt({ restored: recovered, warmFailure: true });
              throw new Error(`${h.toolName}: sub-agent relay could not warm the backend at ${relay.contextWindow}/${relay.maxRunning}; serve config restored`);
            }
            try {
              await relay.verifyEngineWindow(relay.contextWindow);
            } catch (verifyError) {
              /* The restart did not take: fail closed, restore, record. */
              try { await relay.restoreConfig(serveOriginal); } catch { /* restore failed - receipt records it */ }
              relayRestored = true;
              try { await relay.restartBackend(cardKeyFor(request.restore_model)); } catch { /* best effort */ }
              let recovered = false;
              try { recovered = await relay.warmGate(120000); } catch { /* keep the failure */ }
              try { await relay.cardStart(cardKeyFor(request.restore_model || WORKER_MUSE)); } catch { /* best effort */ }
              await relayReceipt({ restored: recovered, verifyFailure: true });
              throw new Error(`${h.toolName}: sub-agent relay could not verify the engine window at ${relay.contextWindow}: ${verifyError.message}; serve config restored`);
            }
          } catch (relayError) {
            /* A failure BEFORE the lease (e.g. the card never came back) must still
               restore the config and receipt the relay. */
            if (serveOriginal !== null && !relayRestored) {
              try { await relay.restoreConfig(serveOriginal); } catch { /* restore failed */ }
              try { await relay.cardStart(cardKeyFor(request.restore_model || WORKER_MUSE)); } catch { /* best effort */ }
              await relayReceipt({ restored: true, restartFailure: true });
            }
            batch.finished = true;
            context.abort.removeEventListener('abort', onAbort);
            throw relayError;
          }
        } else if (relay.enabled && coResident) {
          /* Muse lead: daily engine, no relay. Fail closed before any worker
             starts when the daily config cannot hold main + lanes. */
          try {
            await relay.verifyCoResidentConfig(relay.serveConfigPath, relay.maxRunning);
          } catch (verifyError) {
            batch.finished = true;
            context.abort.removeEventListener('abort', onAbort);
            throw verifyError;
          }
        }
        running.set(context.sessionID, batch);
        try {
          await mkdir(folder, { recursive: true });
          await writeFile(join(folder, 'assignments.json'), JSON.stringify({ parent: context.sessionID, main_model: models.get(context.sessionID) || 'unknown', worker_model: h.workerModel, cap, directory: batch.directory, tasks }, null, 2));
          let lease;
          try { lease = await control('begin', request); }
          catch (error) {
            // A dropped response may still have acquired the lease. Same key makes
            // this retry recover it without starting a second worker batch.
            if (error instanceof TypeError) lease = await control('begin', request);
            else throw error;
          }
          batch.token = lease.token;
          context.metadata({ title: `${h.label} worker batch (${tasks.length} tasks)`, metadata: { batchID: batch.id } });
          // Register every child before starting requests, enforcing the batch's
          // worker cap in the controller as well as the tool schema.
          for (const task of tasks) {
            if (batch.cancelled || context.abort.aborted) throw new Error('Delegation cancelled');
            const child = data(await client.session.create({ body: { parentID: context.sessionID, title: `${h.label}: ${task.name}` }, query: { directory: batch.directory } }));
            batch.sessions.push(child.id);
            workers.set(child.id, batch.token);
            const row = { sessionID: child.id, name: task.name, status: 'running', permissions: new Map() };
            batch.rows.push(row);workerBatches.set(child.id, { batch, row });
            publishWorkers(batch);
            await control('register', { token: batch.token, session: child.id });
          }
          await writeFile(join(folder, 'sessions.json'), JSON.stringify(batch.sessions));
          const jobs = tasks.map(async (task, index) => {
            const session = batch.sessions[index];
            try {
              if (batch.cancelled || context.abort.aborted) throw new Error('Delegation cancelled');
              const reply = data(await client.session.prompt({
                path: { id: session }, query: { directory: batch.directory },
                body: {
                  model: { providerID: 'unsloth-desktop', modelID: h.workerModel },
                  agent: task.agent || 'general',
                  tools: { task: false, delegate_muse: false },
                  system: 'You are a worker in a local delegation batch. Complete only your assigned task using the available tools. Do not spawn subagents or switch/restart model servers. Other workers share the filesystem: respect the assigned file ownership. Report results, changed files, checks, and any unresolved issue to the parent. Do not claim work you did not perform.',
                  parts: [{ type: 'text', text: task.prompt }],
                },
              }));
              if (reply.info?.error) throw new Error(JSON.stringify(reply.info.error));
              if (reply.info?.finish !== 'stop' || !reply.info?.time?.completed || reply.info?.summary)
                throw new Error(`Worker stopped without a final report (finish: ${reply.info?.finish || 'unfinished'}). Intermediate updates are not completed work; inspect this worker session.`);
              if (reply.parts.some(p => p.type === 'tool' && ['pending', 'running'].includes(p.state?.status)))
                throw new Error('Worker returned with unfinished tool calls');
              const text = reply.parts.filter(p => p.type === 'text').map(p => p.text).join('\n');
              if (!text.trim()) throw new Error('Worker finished without a text report');
              batch.rows[index].status = batch.cancelled ? 'cancelled' : 'complete';
              batch.rows[index].permissions.clear();publishWorkers(batch);
              return { name: task.name, session, status: batch.cancelled ? 'cancelled' : 'complete', text };
            } catch (error) {
              batch.rows[index].status = batch.cancelled ? 'cancelled' : 'failed';
              batch.rows[index].permissions.clear();publishWorkers(batch);
              return { name: task.name, session, status: batch.cancelled ? 'cancelled' : 'failed', error: String(error) };
            }
          });
          results = await Promise.all(jobs);
          await writeFile(join(folder, 'results.json'), JSON.stringify(results, null, 2));
        } finally {
          // Save partial state even if child creation, permissions or the client
          // failed. On the relay path the restore SUPERSEDES control('end'): the
          // card restart kills the router that holds the in-memory lease, and its
          // START(preload main) is the main-model reload the lease's restore()
          // would have performed. If the restore itself fails, control('end') is
          // the fallback so the lease cannot strand the gate.
          if (batch.cancelled || context.abort.aborted) await abortChildren(batch);
          if (relay.enabled && !coResident && serveOriginal !== null && !relayRestored) {
            try {
              await relay.restoreConfig(serveOriginal);
              await relay.restartBackend(cardKeyFor(request.restore_model || WORKER_MUSE));
              const ok = await relay.warmGate(120000);
              try {
                const wm = /"max-context"\s*:\s*(\d+)/.exec(serveOriginal);
                if (wm) { await relay.verifyEngineWindow(+wm[1]); relayWindowVerified = true; }
              } catch { relayWindowVerified = false; }
              try { await relay.cardStart(cardKeyFor(request.restore_model || WORKER_MUSE)); } catch { /* best effort */ }
              await relay.writeReceipt({ ts: new Date().toISOString(), restored: ok, windowVerified: relayWindowVerified, contextWindow: relay.contextWindow, maxRunning: relay.maxRunning, workers: batch.rows.length });
            } catch (restoreError) {
              restorationError = String(restoreError);
              await relay.writeReceipt({ ts: new Date().toISOString(), restored: false, restoreFailure: true, contextWindow: relay.contextWindow, maxRunning: relay.maxRunning, workers: batch.rows.length }).catch(() => {});
              if (batch.token) {
                try { await control('end', { token: batch.token, reason: batch.cancelled ? 'cancelled' : 'complete' }); }
                catch { /* the router may be down with the card */ }
              }
            }
          } else if (batch.token) {
            try { await control('end', { token: batch.token, reason: batch.cancelled ? 'cancelled' : 'complete' }); }
            catch (error) { restorationError = String(error); }
          }
          batch.finished = true;
          for (const id of batch.sessions) { workers.delete(id);workerBatches.delete(id); }
          running.delete(context.sessionID);
          context.abort.removeEventListener('abort', onAbort);
          await writeFile(join(folder, 'completion.json'), JSON.stringify({ sessions: batch.sessions, cancelled: batch.cancelled, restorationError: restorationError || null }, null, 2)).catch(() => {});
        }
        const reports = results.map(r => ({ ...r, text: r.text?.slice(0, 24000), report_truncated: (r.text?.length || 0) > 24000 }));
        return JSON.stringify({ batch_id: batch.id, saved_results: folder, restored: !restorationError,
          restored_model: h.restoreMainModel ? (request.restore_model || WORKER_MUSE) : WORKER_MUSE,
          restored_next: !restorationError,
          restoration_error: restorationError, cancelled: batch.cancelled,
          relay: relay.enabled ? { mode: coResident ? 'co-resident' : 'relay', contextWindow: relay.contextWindow, maxRunning: relay.maxRunning, windowVerified: relayWindowVerified } : null,
          status: batch.cancelled ? 'cancelled' : restorationError ? 'restoration_failed' : reports.every(r => r.status === 'complete') ? 'complete' : 'incomplete',
          workers: reports });
      },
    });
    return definition;
  }
  // fromEntries reads properties '0'/'1' off each entry (it does not require
  // arrays), so the map must yield [name, definition] pairs explicitly.
  const definitions = Object.fromEntries(HANDOFFS.map(h => [h.toolName, makeDefinition(h)]));
  return {
    config: async (config) => {
      // Only tighten the bridge's own category. Existing directory/tool rules stay intact.
      config.permission = askFirst('worker_approval', config.permission);
      for (const agent of Object.values(config.agent ?? {})) agent.permission = askFirst('worker_approval', agent.permission, true);
    },
    tool: definitions,
    event: async ({ event }) => {
      workerEvent(event);
      const info = event.properties?.info;
      if (event.type === 'message.updated' && info?.role === 'assistant' && info.finish && !info.error && !info.summary)
        previousModels.set(info.sessionID, info.modelID);
    },
    'chat.headers': async (input, output) => {
      models.set(input.sessionID, input.model.id);
      if (!previousModels.has(input.sessionID)) {
        // Read the last successful normal response, excluding an in-progress
        // compactor. This also survives OpenCode restarts without copying history.
        const history = data(await client.session.messages({ path: { id: input.sessionID }, query: { directory } }));
        const prior = history.filter(m => m.info.role === 'assistant' && m.info.finish && !m.info.error && !m.info.summary)
          .sort((a,b) => a.info.id.localeCompare(b.info.id)).at(-1);
        previousModels.set(input.sessionID, prior?.info.modelID || input.model.id);
      }
      output.headers['X-Local-Session'] = input.sessionID;
      output.headers['X-Local-Agent'] = typeof input.agent === 'string' ? input.agent : input.agent?.name || '';
      output.headers['X-Local-Previous-Model'] = previousModels.get(input.sessionID);
      const limit = input.model.limit;
      if (limit?.context) output.headers['X-Local-Input-Budget'] = String(Math.max(1,Math.min(limit.input || limit.context,limit.context)-8000));
      const token = workers.get(input.sessionID);
      if (token) {
        output.headers['X-Handoff-Batch'] = token;
        output.headers['X-Handoff-Session'] = input.sessionID;
      }
    },
    'tool.execute.before': async (input) => {
      const delegationTools = ['task', ...HANDOFFS.map(handoff => handoff.toolName)];
      if (workers.has(input.sessionID) && delegationTools.includes(input.tool))
        throw new Error('This worker must finish its own task; nested delegation is disabled');
      if (workers.has(input.sessionID) && input.tool === 'question')
        throw new Error('A delegation worker cannot ask the user a question; state the blocker in your final report instead');
      if (input.tool === 'task' && models.get(input.sessionID) === WORKER_MUSE)
        throw new Error('Use delegate_muse (Muse Glimmer workers, one to five) to run local subagents, with all independent assignments in one batch');
    },
    'experimental.chat.system.transform': async (input, output) => {
      // Delegation works from any main model; the pool is one (Muse workers,
      // 300K ceiling, 5 lanes), but the mode depends on THIS chat's model.
      if (!workers.has(input.sessionID)) {
        const mainModel = input.model?.id || models.get(input.sessionID);
        const coResident = mainModel === WORKER_MUSE;
        const mode = coResident
          ? 'From this Muse Glimmer main chat the batch runs CO-RESIDENT: no restart, no window rewrite; the engine parks this chat\'s idle history in RAM while the batch runs and restores it when the batch returns (probe 2026-12-23: main 888K + 5x299K, demand 718K over the pool ceiling, main restored in 3.1 s). Your own turn stays blocked until the tool returns; other sessions can still send traffic and the engine parks idle conversations.'
          : 'From this main model the batch RELAYS: the sanctioned card restart unloads this model into Muse sub-agent mode (300,000 ceiling, 5 lanes) and reloads your model afterwards - during a relay batch do NOT message other sessions on ANY route (the relay card-stops the whole stack and other routes cannot cold-load alongside the sub-agent engine).';
        output.system.push(
          'Local delegation: whenever you need subagents, put ALL independent work into ONE batch call with self-contained assignments and non-overlapping file ownership, and wait for it to return before continuing. One worker pool exists: delegate_muse runs up to five Muse Glimmer 1.5 30B workers (300,000-token ceiling, 5 parallel lanes, compaction at 255,000). ' + mode + ' Once a batch call has started, issue no other request from this chat - no process sampling, no log peeking, no progress narration - until it returns. Do not invoke the built-in task tool, run model-control shell commands, or spawn background model clients. Give workers non-overlapping edit ownership, and ask each worker to answer under about 4 KB plus the path to its own full notes file. Muse workers: keep image use modest and sequential. When a worker reads a file sequentially in chunks it must issue ONE read call per turn - parallel read batches defeat compaction retention granularity. Inspect each worker status and report failures honestly.');
      }
    },
    dispose: async () => { await Promise.allSettled([...running.values()].map(abortChildren)); },
  };
}

// NOTE (2026-12-06): do NOT add named function exports here. OpenCode's plugin
// loader probes the module's named exports at instance bootstrap, and a named
// cardAction export made the load fail with "card action undefined never
// accepted" (it was called probe-style: action=undefined ran the 20-retry loop
// to exhaustion). The relay suites pin the marker wiring at the source level
// instead; keep this file's export surface default-only, like every other plugin.
