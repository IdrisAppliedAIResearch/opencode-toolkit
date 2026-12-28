// Plugin-layer test for delegate_muse on the OpenCode side (2026-12-23,
// rebuilt when delegate_35b was retired on both surfaces after the
// wall-clock A/B: 581 s vs 777 s, Tier B recall 60/60 vs 34/60).
// The suite exercises the sub-agent-mode relay (switch -> card restart ->
// warm-gate -> verify -> workers -> restore -> verify -> receipt) through
// INJECTED relay helpers, so no test touches the real serve config, card
// API, or engine logs.
//
// Imports the REAL plugin module (~/.config/opencode/plugins/next27b-handoff.js,
// which resolves the REAL @opencode-ai/plugin + zod from ~/.config/opencode/node_modules)
// and exercises tool.execute() against a RECORDING FAKE GATEWAY and a mock OpenCode
// client — the same call shape OpenCode makes when the model invokes the tool.
// No real inference, no eviction, no server restart.
//
// Asserts:
//  1. one tool registered (27B pool retired)
//  2. schema cap: Muse accepts 5 / rejects 6
//  3. relay switch order (setServeMode 300000/5 -> restartBackend(muse) -> warmGate
//     -> verify(300000)) happens BEFORE the lease; begin pins worker+cap+restore;
//     five registrations/prompts; NO /handoff/end (the relay restore supersedes it);
//     restart sequence muse -> main key; receipt restored/windowVerified/workers
//  4. restore preload maps the main model (muse/dsv41/next)
//  5. relay OFF keeps the historical flow byte-for-byte (end called, no relay helpers)
//  6. fail-closed paths: warm failure, verify failure (restore + receipt + throw, no
//     lease), restore restart failure (restoration_error + end fallback), restore warm
//     failure (receipt restored:false)
//  7. guidance present for NEXT/QWEN4 mains with the relay + mid-batch warning,
//     absent for other models; NEXT-main task-tool block names the pool
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const results = [];
const ok = (name, cond, detail) => {
  results.push({ name, ok: !!cond, detail: String(detail) });
  console.log((cond ? 'PASS' : 'FAIL'), name, '-', detail);
};

// ---- recording fake gateway ----
const calls = [];
const fake = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    calls.push({ path: req.url, body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/handoff/begin') { res.end(JSON.stringify({ token: 'tok-' + calls.length, phase: 'workers' })); return; }
    if (req.url === '/handoff/register' || req.url === '/handoff/end') { res.end(JSON.stringify({ ok: true, restored: true })); return; }
    res.statusCode = 404;
    res.end('{}');
  });
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
process.env.LOCAL_HANDOFF_URL = 'http://127.0.0.1:' + fake.address().port;

// ---- mock OpenCode client ----
const prompts = [];
const client = {
  session: {
    create: async ({ body }) => ({ data: { id: 'child-' + Math.random().toString(36).slice(2, 8), title: body.title } }),
    prompt: async ({ path, body }) => {
      prompts.push({ session: path.id, model: body.model, tools: body.tools, system: (body.system || '').slice(0, 40) });
      return { data: { info: { finish: 'stop', time: { completed: Date.now() } }, parts: [{ type: 'text', text: 'report from ' + path.id }] } };
    },
    abort: async () => ({}),
    messages: async () => ({ data: [] }),
  },
  postSessionIdPermissionsPermissionId: async () => ({}),
};

// ---- injected relay mock (mirrors the DSH suite's injectable-helper pattern) ----
const ORIGINAL_CONFIG = '{"max-context": 1200000, "max-running": 2, "note": "original"}';
function mkRelayState() {
  return {
    log: [],                 // [name, ...args] of every relay helper call
    warmQueue: [],           // warmGate results consumed in order; default true
    verifyFailSwitch: false, // switch-phase verifyEngineWindow throws
    restoreRestartFails: false, // restore-phase restartBackend throws (2nd+ call)
    verifyCoResidentFails: false, // co-resident daily-config check throws
    receipt: null,
    restarts: [],
  };
}
function mkRelay(s) {
  return {
    enabled: true,
    contextWindow: 300000,
    maxRunning: 5,
    serveConfigPath: 'MOCK:/serve/basalt-muse.json',
    receiptPath: 'MOCK:/receipt.json',
    cardBase: 'MOCK',
    setServeMode: async (p, w, n) => { s.log.push(['setServeMode', p, w, n]); return ORIGINAL_CONFIG; },
    restoreConfig: async (orig) => { s.log.push(['restoreConfig', orig]); },
    restartBackend: async (m) => {
      s.log.push(['restartBackend', m]); s.restarts.push(m);
      if (s.restarts.length > 1 && s.restoreRestartFails) throw new Error('card down (mock)');
    },
    warmGate: async (t) => { s.log.push(['warmGate', t === undefined ? null : t]); return s.warmQueue.length ? s.warmQueue.shift() : true; },
    verifyEngineWindow: async (w) => {
      s.log.push(['verify', w]);
      if (s.verifyFailSwitch) throw new Error('mock window mismatch');
      return { ts: 0, window: w };
    },
    verifyCoResidentConfig: async (p, lanes) => {
      s.log.push(['verifyCoResidentConfig', lanes]);
      if (s.verifyCoResidentFails) throw new Error('delegate_muse: co-resident batch from a Muse main needs the daily config to carry max-running >= 5');
    },
    cardStart: async () => { s.log.push(['cardStart']); },
    writeReceipt: async (v) => { s.receipt = v; s.log.push(['receipt']); },
  };
}

// ---- load the REAL plugin (relay-on instance) ----
const PLUGIN = homedir() + '/.config/opencode/plugins/next27b-handoff.js';
const mod = await import(pathToFileURL(PLUGIN).href);
const titles = [];
const mkAbort = () => { const a = new EventTarget(); a.aborted = false; return a; };
let s = mkRelayState();
const plugin = await mod.default({ client, directory: 'C:/work', relay: mkRelay(s) });
const mkTasks = (n) => Array.from({ length: n }, (_, i) => ({ name: 't' + i, prompt: 'do ' + i }));
const reset = (state) => { calls.length = 0; prompts.length = 0; state.log.length = 0; state.restarts.length = 0; state.receipt = null; state.warmQueue.length = 0; state.verifyFailSwitch = false; state.restoreRestartFails = false; state.verifyCoResidentFails = false; };

// 1. registration (2026-12-04 retirement: the 27B pool is gone; one tool remains)
const names = Object.keys(plugin.tool);
ok('single tool registered', names.includes('delegate_muse') && !names.includes('delegate_27b_batch'), names.join(','));

// 2. schema caps (behavioral, via zod — args.tasks IS the array schema)
const t35 = plugin.tool.delegate_muse.args.tasks;
const parseErr = (r) => (r.error && r.error.issues ? JSON.stringify(r.error.issues.slice(0, 2)) : String(r.error));
ok('Muse schema accepts 5', t35.safeParse(mkTasks(5)).success, parseErr(t35.safeParse(mkTasks(5))));
ok('Muse schema rejects 6', !t35.safeParse(mkTasks(6)).success, 'safeParse(6) rejected');

// 3. relay happy path from a NON-Muse main (Mistral): switch BEFORE the lease, no /handoff/end
const ctxRelay = { sessionID: 'test-mistral-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: (m) => titles.push(m), ask: async () => {} };
reset(s);
const outRelay = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(5) }, ctxRelay));
const begin35 = calls.find((c) => c.path === '/handoff/begin');
const logNames = s.log.map((e) => e[0] + (e.length > 1 ? ':' + e[1] : ''));
ok('relay switch order before lease', logNames.slice(0, 4).join('|') === 'setServeMode:MOCK:/serve/basalt-muse.json|restartBackend:muse|warmGate:null|verify:300000', logNames.slice(0, 6).join('|'));
ok('switch pins ceiling window + lanes', s.log[0][2] === 300000 && s.log[0][3] === 5, JSON.stringify(s.log[0]));
ok('relay begin pins sub-agent worker id + cap + caller restore', begin35 && begin35.body.worker_model === 'muse-glimmer-delegate' && begin35.body.cap === 5 && begin35.body.restore_model === 'mistral-5-nano' && !begin35.body.co_resident, JSON.stringify(begin35 && begin35.body));
ok('relay five registrations', calls.filter((c) => c.path === '/handoff/register').length === 5, String(calls.filter((c) => c.path === '/handoff/register').length));
ok('relay five prompts on the sub-agent id', prompts.length === 5 && prompts.every((p) => p.model && p.model.modelID === 'muse-glimmer-delegate' && p.model.providerID === 'unsloth-desktop'), JSON.stringify(prompts.slice(0, 1)));
ok('relay prompts disable nested delegation', prompts.every((p) => p.tools && p.tools.task === false && p.tools.delegate_muse === false), JSON.stringify(prompts[0] && prompts[0].tools));
ok('relay path skips /handoff/end', !calls.some((c) => c.path === '/handoff/end'), 'end absent');
ok('restore preload maps caller model (mistral)', s.restarts.join(',') === 'muse,mistral', s.restarts.join(','));
ok('restore writes original config back', s.log.some((e) => e[0] === 'restoreConfig' && e[1] === ORIGINAL_CONFIG), JSON.stringify(s.log.filter((e) => e[0] === 'restoreConfig')));
ok('restore verifies original window (1200000)', s.log.filter((e) => e[0] === 'verify').map((e) => e[1]).join(',') === '300000,1200000', JSON.stringify(s.log.filter((e) => e[0] === 'verify')));
ok('relay receipt complete', s.receipt && s.receipt.restored === true && s.receipt.windowVerified === true && s.receipt.workers === 5 && s.receipt.contextWindow === 300000 && s.receipt.maxRunning === 5, JSON.stringify(s.receipt));
ok('relay result JSON', outRelay.restored === true && outRelay.restored_model === 'mistral-5-nano' && outRelay.status === 'complete' && outRelay.workers.length === 5 && outRelay.workers.every((w) => w.status === 'complete') && outRelay.relay && outRelay.relay.mode === 'relay' && outRelay.relay.windowVerified === true, JSON.stringify({ restored: outRelay.restored, status: outRelay.status, relay: outRelay.relay }));
ok('relay batch folder written', !!outRelay.saved_results && outRelay.saved_results.includes('handoff-batches'), outRelay.saved_results);

// 3b. Muse main: CO-RESIDENT — no relay helpers, lease marked co_resident, end clears the lease
const ctxMuse = { sessionID: 'test-muse-main', directory: 'C:/work', model: { id: 'muse-glimmer' }, abort: mkAbort(), metadata: (m) => titles.push(m), ask: async () => {} };
reset(s);
const outMuse = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(5) }, ctxMuse));
const beginMuse = calls.find((c) => c.path === '/handoff/begin');
ok('co-resident: only the daily-shape check runs', s.log.length === 1 && s.log[0][0] === 'verifyCoResidentConfig' && s.log[0][1] === 5, JSON.stringify(s.log));
ok('co-resident: lease marked co_resident + restore target', beginMuse && beginMuse.body.co_resident === true && beginMuse.body.worker_model === 'muse-glimmer-delegate' && beginMuse.body.restore_model === 'muse-glimmer', JSON.stringify(beginMuse && beginMuse.body));
ok('co-resident: five registrations and prompts', calls.filter((c) => c.path === '/handoff/register').length === 5 && prompts.length === 5 && prompts.every((p) => p.model && p.model.modelID === 'muse-glimmer-delegate' && p.model.providerID === 'unsloth-desktop'), JSON.stringify(prompts.slice(0, 1)));
ok('co-resident: lease ends with /handoff/end', calls.some((c) => c.path === '/handoff/end' && c.body && c.body.reason === 'complete'), 'end present');
ok('co-resident: no restart, no config write, no warm gate', s.restarts.length === 0 && !s.log.some((e) => ['setServeMode', 'restoreConfig', 'restartBackend', 'warmGate', 'verify'].includes(e[0])), JSON.stringify(s.log));
ok('co-resident result JSON', outMuse.restored === true && outMuse.restored_model === 'muse-glimmer' && outMuse.status === 'complete' && outMuse.workers.length === 5 && outMuse.workers.every((w) => w.status === 'complete') && outMuse.relay && outMuse.relay.mode === 'co-resident' && outMuse.relay.windowVerified === null, JSON.stringify({ restored: outMuse.restored, status: outMuse.status, relay: outMuse.relay }));
ok('co-resident batch folder written', !!outMuse.saved_results && outMuse.saved_results.includes('handoff-batches'), outMuse.saved_results);

// 3c. Muse main with a short daily config: fail closed before any worker starts
reset(s);
s.verifyCoResidentFails = true;
let shortErr = null;
try { await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { ...ctxMuse, sessionID: 'test-muse-short' }); } catch (e) { shortErr = String((e && e.message) || e); }
ok('co-resident short config fails closed', /co-resident batch from a Muse main/.test(shortErr || '') && !calls.some((c) => c.path === '/handoff/begin') && prompts.length === 0, shortErr);

// 4. restore preload mapping: dsv411214 main -> dsv411214; Qwen4 main -> qwen4
const ctxDsv = { sessionID: 'test-dsv-main', directory: 'C:/work', model: { id: 'deepseek-v4.1-flash-1214' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} };
reset(s);
await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, ctxDsv);
ok('dsv411214 main restores dsv411214', s.restarts.join(',') === 'muse,dsv411214', s.restarts.join(','));
const ctxQ4 = { sessionID: 'test-qwen4-main', directory: 'C:/work', model: { id: 'qwen4-35b-a3b' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} };
reset(s);
const outQ4 = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(2) }, ctxQ4));
ok('qwen4 main restores qwen4', s.restarts.join(',') === 'muse,qwen4', s.restarts.join(','));
ok('qwen4 main result', outQ4.restored_model === 'qwen4-35b-a3b' && outQ4.status === 'complete' && outQ4.workers.length === 2 && outQ4.relay.windowVerified === true, JSON.stringify({ restored_model: outQ4.restored_model, status: outQ4.status, relay: outQ4.relay }));

// 5. relay OFF keeps the historical flow: end called, no relay helper ever runs
const pluginOff = await mod.default({ client, directory: 'C:/work', relay: { enabled: false } });
reset(s);
const outOff = JSON.parse(await pluginOff.tool.delegate_muse.execute({ tasks: mkTasks(2) }, { sessionID: 'test-off-main', directory: 'C:/work', model: { id: 'qwen4-35b-a3b' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} }));
ok('relay off calls /handoff/end', calls.some((c) => c.path === '/handoff/end' && c.body && c.body.reason === 'complete'), 'end present');
ok('relay off runs no relay helpers', s.log.length === 0, JSON.stringify(s.log));
ok('relay off result has no relay block', outOff.relay === null && outOff.status === 'complete' && outOff.restored_model === 'qwen4-35b-a3b', JSON.stringify({ relay: outOff.relay, status: outOff.status }));

// 6a. warm failure: restore + receipt + throw; no lease; session not stuck
reset(s);
s.warmQueue.push(false); // switch warm-gate fails; recovery warm-gate defaults true
let warmErr = null;
try { await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { sessionID: 'test-warm-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} }); }
catch (e) { warmErr = String((e && e.message) || e); }
ok('warm failure throws', /could not warm the backend/.test(warmErr || ''), warmErr);
ok('warm failure: no lease created', !calls.some((c) => c.path === '/handoff/begin'), 'begin absent');
ok('warm failure: config restored + main reloaded', s.log.some((e) => e[0] === 'restoreConfig' && e[1] === ORIGINAL_CONFIG) && s.restarts.join(',') === 'muse,mistral', JSON.stringify({ restarts: s.restarts, restored: s.log.some((e) => e[0] === 'restoreConfig') }));
ok('warm failure receipt', s.receipt && s.receipt.warmFailure === true && s.receipt.restored === true && s.receipt.workers === 0, JSON.stringify(s.receipt));
let retryErr = null;
reset(s);
try { const r = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { sessionID: 'test-warm-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} })); if (r.status !== 'complete') retryErr = r.status; }
catch (e) { retryErr = String((e && e.message) || e); }
ok('warm failure frees the session for a retry', retryErr === null, String(retryErr));

// 6b. verify failure (restart did not take): fail closed
reset(s);
s.verifyFailSwitch = true;
let verifyErr = null;
try { await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { sessionID: 'test-verify-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} }); }
catch (e) { verifyErr = String((e && e.message) || e); }
ok('verify failure throws', /could not verify the engine window/.test(verifyErr || ''), verifyErr);
ok('verify failure: no lease created', !calls.some((c) => c.path === '/handoff/begin'), 'begin absent');
ok('verify failure receipt', s.receipt && s.receipt.verifyFailure === true && s.receipt.restored === true && s.receipt.workers === 0, JSON.stringify(s.receipt));

// 6c. restore restart failure: restoration_error + end fallback + receipt
reset(s);
let restoreErr = null;
let outRestore = null;
try {
  // let the switch through, fail the restore-phase restart
  const s2 = s; s2.restoreRestartFails = true;
  // the restore restart is the 2nd restartBackend call
  outRestore = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { sessionID: 'test-restore-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} }));
} catch (e) { restoreErr = String((e && e.message) || e); }
ok('restore failure surfaces restoration_error', restoreErr === null && outRestore && outRestore.restored === false && /card down/.test(outRestore.restoration_error || ''), restoreErr || JSON.stringify(outRestore && { restored: outRestore.restored, err: outRestore.restoration_error, status: outRestore.status }));
ok('restore failure receipt', s.receipt && s.receipt.restoreFailure === true && s.receipt.restored === false && s.receipt.workers === 1, JSON.stringify(s.receipt));
ok('restore failure falls back to /handoff/end', calls.some((c) => c.path === '/handoff/end'), 'end fallback present');

// 6d. restore warm failure: receipt records it, no exception
reset(s);
s.warmQueue.push(true, false); // switch gate ok; restore gate fails
const outWarm2 = JSON.parse(await plugin.tool.delegate_muse.execute({ tasks: mkTasks(1) }, { sessionID: 'test-restorewarm-main', directory: 'C:/work', model: { id: 'mistral-5-nano' }, abort: mkAbort(), metadata: () => {}, ask: async () => {} }));
ok('restore warm failure receipt restored:false', outWarm2.status === 'complete' && s.receipt && s.receipt.restored === false && s.receipt.windowVerified === true, JSON.stringify({ status: outWarm2.status, receipt: s.receipt }));

// 7. mode-aware guidance + task-tool block
const transform = plugin['experimental.chat.system.transform'];
const sysFor = (id) => { const out = { system: [] }; transform({ model: { id }, sessionID: 's-' + id }, out); return out.system.join('\n'); };
const sMuse = sysFor('muse-glimmer');
const sMistral = sysFor('mistral-5-nano');
const sQwen = sysFor('qwen4-35b-a3b');
const sDsv = sysFor('deepseek-v4.1-flash-1214');
ok('Muse main gets co-resident guidance', sMuse.includes('delegate_muse') && sMuse.includes('Muse Glimmer') && sMuse.includes('CO-RESIDENT') && sMuse.includes('255,000') && !sMuse.includes('ANY route'), sMuse.slice(0, 120));
ok('Mistral main gets relay guidance', sMistral.includes('delegate_muse') && sMistral.includes('300,000') && sMistral.includes('RELAYS') && sMistral.includes('ANY route'), sMistral.slice(0, 120));
ok('Qwen4 main gets relay guidance', sQwen.includes('delegate_muse') && sQwen.includes('ANY route'), sQwen.slice(0, 80));
ok('DeepSeek main gets relay guidance', sDsv.includes('delegate_muse') && sDsv.includes('ANY route'), sDsv.slice(0, 80));
await plugin['chat.headers']({ sessionID: 'muse-task-check', model: { id: 'muse-glimmer', limit: { context: 1048576, input: 1015808 } }, agent: 'general' }, { headers: {} });
let threw = '';
try { await plugin['tool.execute.before']({ sessionID: 'muse-task-check', tool: 'task' }); } catch (e) { threw = String(e.message || e); }
ok('Muse main task-tool block names the pool', threw.includes('delegate_muse') && !threw.includes('delegate_27b_batch'), threw);

// 8. relay card markers (2026-12-06): the relay's own START must carry
// { relay: true } — the marker phone-control's schedule-sentinel guard accepts
// mid-run. Without it, both wait for each other.
// Pinned at the source level: the plugin must keep a default-only export
// surface (named function exports make OpenCode's loader fail the plugin —
// see the NOTE at the bottom of next27b-handoff.js).
{
  const fs = await import('node:fs');
  ok('plugin keeps a default-only export surface', Object.keys(mod).join(',') === 'default', Object.keys(mod).join(','));
  const src = fs.readFileSync(PLUGIN, 'utf8');
  ok('restartBackend START carries the marker', /cardAction\(cardBase, csrf, 'start', '', startModel, \{ relay: true \}\)/.test(src), 'source regex');
  ok('cardStart START carries the marker', /cardAction\(cardBase, csrf, 'start', '', model, \{ relay: true \}\)/.test(src), 'source regex');
}

// 9. Basalt 0.8.0 kv-slot log format (2026-12-18 regression): verifyEngineWindow's
// slot regex must parse BOTH the legacy 3-field line ("kv slot cuda0 <bytes>
// <window> <addr>") and 0.8.0's 2-field line ("kv slot cuda0 <bytes> <window>").
// The strict 3-field regex matched nothing on 0.8.0, verify() fell back to a
// stale pre-promotion log line, and every delegate batch failed closed
// ("newest engine load serves window 1200000, expected 300000").
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(PLUGIN, 'utf8');
  const mRe = /const slotRe = \/([^\/\n]+)\/;/.exec(src);
  const slotRe = mRe ? new RegExp(mRe[1]) : null;
  ok('verify: slot regex extracted from source', !!slotRe, mRe ? mRe[1] : 'missing');
  ok('verify: parses legacy 3-field line (0.7.1 era)', slotRe && slotRe.exec('01-02 03:04:05 basalt load: kv slot cuda0 147392768 1200000 14615644416')?.[1] === '1200000', 'window capture');
  ok('verify: parses 0.8.0 2-field line', slotRe && slotRe.exec('01-02 03:04:05 basalt load: kv slot cuda0 120712704 300000')?.[1] === '300000', 'window capture');
  ok('verify: parses 0.8.0 zero-bytes line', slotRe && slotRe.exec('01-02 03:04:05 basalt load: kv slot cuda0 0 300000')?.[1] === '300000', 'window capture');
  ok('verify: ignores non-kv-slot lines', slotRe && slotRe.exec('01-02 03:04:05 basalt serve: prompt 59 tokens') === null, 'no match expected');
}

// 10. delegate_35b retired (2026-12-23): the Qwen4 pool is gone on both
// surfaces after the wall-clock A/B; delegate_muse is the only pool.
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(PLUGIN, 'utf8');
  ok('handoff: no delegate_35b entry', !/toolName: 'delegate_35b'/.test(src) && !/WORKER_35B/.test(src) && !/RELAYS = \{ qwen4/.test(src));
  ok('handoff: delegate_muse entry present', /toolName: 'delegate_muse'/.test(src) && /RELAY_MUSE/.test(src));
  ok('handoff: muse relay is 300000 / sessions / basalt-muse.json', /contextWindow: 300000/.test(src) && /windowPattern: 'sessions'/.test(src) && /basalt-muse\.json/.test(src));
  ok('handoff: CARD_MODELS maps muse delegate id', /'muse-glimmer-delegate': 'muse'/.test(src));
  ok('handoff: setServeMode accepts cache option', /async function setServeMode\(path_, contextWindow, maxRunning, cache\)/.test(src));
  ok('handoff: warmGate takes a model', /async function warmGate\(model = WORKER_MUSE/.test(src));
}

await new Promise((r) => fake.close(r));
const passed = results.filter((r) => r.ok).length;
console.log(`\n=== ${passed}/${results.length} plugin-layer checks passed ===`);
process.exitCode = passed === results.length ? 0 : 1;