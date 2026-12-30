// The tool restart_service, with a made-up restart program in place of desktop-controls' own. Nothing real is restarted.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const FILE = path.join(homedir(), '.config/opencode/plugins/restart-service.js'), HOME = path.join(homedir(), 'tmp', 'restarts'), RESTART = path.join(HOME, 'llm-control', 'restart');
process.env.HOME = process.env.USERPROFILE = HOME;      // a home folder of its own, so that nothing of it is left in the others' way
const { default: plugin } = await import(pathToFileURL(FILE).href);
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const NOTE = 'The new settings are in place. Check that the plugin loads, then go on with step 3.';
let session = {}, messages = [];
const client = { session: { get: async () => ({ data: session }), messages: async () => ({ data: messages }) } };
const start = async () => (await plugin({ client, serverUrl: new URL('http://127.0.0.1:4096'), directory: 'C:\\work' })).tool?.restart_service;
const context = { sessionID: 'ses_1', directory: 'C:\\work', agent: 'build', abort: new AbortController().signal, metadata: () => {} };
const jobs = () => fs.existsSync(path.join(RESTART, 'jobs')) ? fs.readdirSync(path.join(RESTART, 'jobs')) : [];

test('without the restart program there is no such tool', async () => assert.equal(await start(), undefined));

test('with it', async t => {
  fs.mkdirSync(RESTART, { recursive: true });
  // It allows what the file "answer" allows, writes down what it was asked, and never does anything.
  fs.writeFileSync(path.join(RESTART, 'restart.mjs'), `import fs from 'node:fs'; import path from 'node:path'; const at = name => path.join(import.meta.dirname, name);
    export const step = async (...asked) => { fs.writeFileSync(at('asked'), JSON.stringify(asked)); return JSON.parse(fs.readFileSync(at('answer'), 'utf8')); };
    export const startOutside = async file => { const job = JSON.parse(fs.readFileSync(file, 'utf8')); fs.writeFileSync(at('started'), JSON.stringify(job)); if (job.service === 'dsh') fs.writeFileSync(job.result, JSON.stringify({ state: 'done' })); };
    export const report = ({ id }, { state }) => '[DSH: ' + state + '. This message is automatic. (' + id + ')]\\nYour note: ...';`);
  const answer = value => fs.writeFileSync(path.join(RESTART, 'answer'), JSON.stringify(value)), read = name => JSON.parse(fs.readFileSync(path.join(RESTART, name), 'utf8'));
  answer({ ok: true, said: 'muse' });

  await t.test('it wants a note, and only the main chat may call it', async () => {
    const tool = await start();
    await assert.rejects(tool.execute({ service: 'model', note: 'later' }, context), /Write a note/);
    session = { parentID: 'ses_0' };
    await assert.rejects(tool.execute({ service: 'model', note: NOTE }, context), /Only the main chat/);
    session = {};
    assert.deepEqual(jobs(), []);
  });

  await t.test('what the steps for this PC forbid does not happen', async () => {
    const tool = await start();
    answer({ ok: false, said: 'A scheduled task is running.' });
    await assert.rejects(tool.execute({ service: 'opencode', note: NOTE }, context), /A scheduled task is running/);
    assert.deepEqual(read('asked'), ['check', 'opencode', 'own:ses_1']);
    assert.deepEqual(jobs(), []);
    answer({ ok: true, said: 'muse' });
  });

  await t.test('a model restarts after the turn, and the job says which session goes on, with which model', async () => {
    messages = [{ info: { role: 'user', time: { created: Date.now() }, agent: 'build', model: { providerID: 'local', modelID: 'muse-glimmer', variant: 'x' } }, parts: [{ type: 'text', text: 'restart the model' }] }];
    const said = await (await start()).execute({ service: 'model', note: `  ${NOTE} ` }, context), { id, result, ...job } = read('started');
    assert.match(said, /^The model restarts as soon as you have ended this turn/); assert.ok(said.includes(id)); assert.match(id, /^restart-[0-9a-f]{8}$/); assert.equal(path.dirname(result), path.join(RESTART, 'jobs'));
    assert.deepEqual(job, { service: 'model', detail: 'muse', note: NOTE, prompt: { url: 'http://127.0.0.1:4096', session: 'ses_1', directory: 'C:\\work', agent: 'build', model: { providerID: 'local', modelID: 'muse-glimmer' } } });
    fs.rmSync(path.join(RESTART, 'jobs', `${id}.json`));      // what the program does when it is finished
  });

  await t.test('it waits for DSH in the same turn, and leaves nothing behind', async () => {
    const said = await (await start()).execute({ service: 'dsh', note: NOTE }, context);
    assert.equal(said, 'DSH: done.'); assert.equal(read('started').prompt, undefined); assert.deepEqual(jobs(), []);
  });

  await t.test('a session that goes round in circles is stopped', async () => {
    messages = Array.from({ length: 4 }, (_, i) => ({ info: { role: 'user', time: { created: Date.now() - i * 60_000 } }, parts: [{ type: 'text', text: `[The model has restarted. (restart-0000000${i})]\nYour note: x` }] }));
    await assert.rejects((await start()).execute({ service: 'model', note: NOTE }, context), /4 times in half an hour/);
  });
});
