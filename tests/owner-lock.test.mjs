// The guard and a lock that wants to know who said yes. The lock's program is a stand-in; nothing outside the made-up home is touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test owner-lock');

const plugin = pathToFileURL(path.join(homedir(), '.config/opencode/plugins/removal-approvals.js')).href;
const lock = path.join(process.env.LOCALAPPDATA, 'owner-lock'), program = path.join(lock, 'app', 'lib', 'guard.mjs'), file = path.join(homedir(), 'made-up documents', 'old.txt');
const write = (name, text) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.writeFileSync(name, text); };
const REMOVE = `Remove-Item -LiteralPath '${file}'`;
let runs = 0;

/** Asks for the removal as an agent does. The person says yes; `loaded` is a guard that is already running. */
async function wish(loaded, command = REMOVE) {
  const { tool } = await (loaded ?? await import(`${plugin}?${++runs}`)).default({}), asked = [];
  const result = await tool.approved_removal.execute({ command, reason: 'A test file.' }, { directory: homedir(), abort: new AbortController().signal, ask: async question => { asked.push(question.patterns); } }).then(() => 'done', error => error.message);
  return { result, asked, there: fs.existsSync(file) };
}
/** Answers as the lock does, and keeps what the guard told it: the command, or the whole call if its folder matters. */
const standIn = answer => `export class OwnerGuard { async around(call, put, { about }) { globalThis.told = { call, about }; const said = await put({ note: 'Needs your Face ID (WXYZ-2345)', text: 'What the person sees' }); return ${JSON.stringify(answer)} ?? said; } }`;

beforeEach(() => { fs.rmSync(lock, { recursive: true, force: true }); write(file, 'x'); });
after(() => { fs.rmSync(lock, { recursive: true, force: true }); });      // the other tests share this home

test('not installed, or switched off: a yes is a yes, as always', async () => {
  assert.deepEqual(await wish(), { result: 'done', asked: [[REMOVE]], there: false });
  write(file, 'x'); write(path.join(lock, 'live', 'live.json'), '{"on": false}');
  assert.deepEqual(await wish(), { result: 'done', asked: [[REMOVE]], there: false });
});

test('switched on, but its program is missing, or the switch cannot be read: nobody is asked, nothing is deleted', async () => {
  for (const text of ['{"on": true}', '{"on": tr', '']) {
    write(path.join(lock, 'live', 'live.json'), text);
    const { result, asked, there } = await wish();
    assert.match(result, /its program is missing/, text); assert.deepEqual([asked, there], [[], true], text);
  }
});

test('switched on: only what the lock confirms is deleted, and it hears the exact command', async () => {
  write(path.join(lock, 'live', 'live.json'), '{"on": true}'); write(program, standIn('unproven'));
  const refused = await wish();
  assert.match(refused.result, /nobody confirmed that/); assert.deepEqual([refused.asked, refused.there], [[['What the person sees', 'Needs your Face ID (WXYZ-2345)']], true]);
  assert.deepEqual(globalThis.told, { call: REMOVE, about: 'A test file.' });
  await wish(undefined, 'Remove-Item old.txt');      // which one? The folder has to be in the question
  assert.deepEqual(globalThis.told.call, { command: 'Remove-Item old.txt', workdir: homedir() });
});

test('a lock that is installed later counts from the next question on', async () => {
  const loaded = await import(`${plugin}?${++runs}`);
  assert.equal((await wish(loaded)).result, 'done');
  write(file, 'x'); write(path.join(lock, 'live', 'live.json'), '{"on": true}');
  assert.match((await wish(loaded)).result, /its program is missing/);
});
