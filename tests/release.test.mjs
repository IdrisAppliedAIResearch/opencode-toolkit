import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const script = path.resolve(import.meta.dirname, '../scripts/release.mjs');
const top = fs.mkdtempSync(path.join(os.tmpdir(), 'release-test-'));
after(() => fs.rmSync(top, { recursive: true, force: true, maxRetries: 5 }));

let project, live, round = 0;
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: project, stdio: 'pipe' });
const commit = () => { git('add', '-A'); git('commit', '-qm', 'step'); };
const release = (...args) => { const { stdout, stderr, status } = spawnSync(process.execPath, [script, ...args], { cwd: project, encoding: 'utf8' }); return { out: stdout + stderr, status }; };
const state = () => Object.fromEntries(fs.readdirSync(live, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => [path.relative(live, path.join(e.parentPath, e.name)).replaceAll('\\', '/'), fs.readFileSync(path.join(e.parentPath, e.name), 'utf8')]));

beforeEach(() => {
  [project, live] = [`project${++round}`, `live${round}`].map(name => path.join(top, name));
  write(path.join(live, 'index.html'), 'old page'); write(path.join(live, 'assets/old.js'), 'old code'); write(path.join(live, 'mine.txt'), 'not ours');
  write(path.join(project, 'web/index.html'), 'new page'); write(path.join(project, 'web/assets/new.js'), 'new code');
  write(path.join(project, 'release.json'), JSON.stringify({ settings: 'settings.json', places: [{ from: 'web', to: 'folders.app', mirror: 'assets', last: 'index.html' }], then: 'Restart it.' }));
  write(path.join(project, 'settings.json'), JSON.stringify({ folders: { app: live } })); write(path.join(project, '.gitignore'), 'settings.json\n.releases/\n');
  git('init', '-q'); commit();
});

test('a check changes nothing', () => {
  const before = state(), { out, status } = release();
  assert.equal(status, 0); assert.match(out, /3 files differ/); assert.deepEqual(state(), before);
});

test('a release copies, clears old assets, leaves other files alone, and can be undone', () => {
  const before = state();
  assert.match(release('apply').out, /released .*Restart it/);
  assert.deepEqual(state(), { 'index.html': 'new page', 'assets/new.js': 'new code', 'mine.txt': 'not ours' });
  assert.match(release().out, /0 files differ/);
  assert.equal(release('back').status, 0); assert.deepEqual(state(), before);
  assert.equal(release('back').status, 1);
});

test('only committed work is released', () => {
  write(path.join(project, 'web/index.html'), 'half done');
  const before = state(), { out, status } = release('apply');
  assert.equal(status, 1); assert.match(out, /Commit your changes first/); assert.deepEqual(state(), before);
});

test('an edit in the live folder is never lost silently', () => {
  release('apply'); write(path.join(live, 'index.html'), 'fixed by hand');
  assert.equal(release('back').status, 1);
  write(path.join(project, 'web/index.html'), 'newer page'); commit();
  const { out, status } = release('apply');
  assert.equal(status, 1); assert.match(out, /! .*index\.html/); assert.equal(state()['index.html'], 'fixed by hand');
  assert.equal(release('apply', '--force').status, 0); assert.equal(state()['index.html'], 'newer page');
  release('back'); assert.equal(state()['index.html'], 'fixed by hand');
});

test('a place can be a folder further down, and take a file along that git ignores', () => {
  write(path.join(project, 'release.json'), JSON.stringify({ settings: 'settings.json', places: [{ from: 'web', to: 'folders.app', under: 'a/b', also: ['local.json'] }] }));
  write(path.join(project, '.gitignore'), 'settings.json\nlocal.json\n*.log\n.releases/\n'); commit();
  write(path.join(project, 'web/local.json'), '{}'); write(path.join(project, 'web/noise.log'), 'x');
  release('apply'); assert.deepEqual(Object.keys(state()).filter(name => name.startsWith('a/')).sort(), ['a/b/assets/new.js', 'a/b/index.html', 'a/b/local.json']);
});

test('built packages of a monorepo go to the installed packages of the same name', () => {
  const tool = path.join(project, 'fork/release.mjs');
  write(tool, fs.readFileSync(script, 'utf8')); write(path.join(project, 'fork/release.json'), JSON.stringify({ settings: 'settings.json', places: [{ workspaces: ['packages', 'apps/cli'], to: 'installed', under: 'node_modules' }] }));
  write(path.join(project, '.gitignore'), 'settings.json\nlib/\n.releases/\n'); fs.rmSync(path.join(project, 'release.json'));
  for (const [folder, name] of [['packages/core/agent', '@x/agent'], ['packages/new', '@x/new'], ['apps/cli', '@x/cli']]) { write(path.join(project, folder, 'package.json'), JSON.stringify({ name })); write(path.join(project, folder, 'lib/index.js'), `new ${name}`); }
  for (const name of ['@x/agent', '@x/cli']) write(path.join(live, 'node_modules', name, 'lib/index.js'), 'old');
  write(path.join(project, 'fork/settings.json'), JSON.stringify({ installed: live })); commit();
  const { status } = spawnSync(process.execPath, [tool, 'apply'], { cwd: project, encoding: 'utf8' }), now = state();
  assert.equal(status, 0); assert.equal(now['node_modules/@x/agent/lib/index.js'], 'new @x/agent'); assert.equal(now['node_modules/@x/cli/lib/index.js'], 'new @x/cli');
  assert.ok(!Object.keys(now).some(name => name.includes('@x/new')), 'a package that is not installed stays out'); assert.ok(fs.existsSync(path.join(project, 'fork/.releases')));
});

test('texts get the values of this PC, and examples stay here', () => {
  write(path.join(project, 'release.json'), JSON.stringify({ settings: 'settings.json', fill: 'fill', rename: 'rename', places: [{ from: 'web', to: 'folders.app' }] }));
  write(path.join(project, 'web/index.html'), '__HOME__\\page of @idris/chat for me@__HOST__, __name__, __dirname and @__PURE__ stay'); write(path.join(project, 'web/keys.example.json'), '{}'); write(path.join(project, 'web/list.json'), '{"at": "__HOME__\\\\x"}');
  write(path.join(project, 'web/picture.png'), Buffer.from('\0__HOME__'));
  const settings = { folders: { app: live }, fill: { HOME: 'C:\\Users\\me $& $1', HOST: 'pc' }, rename: { '@idris/': '@me/' } };
  write(path.join(project, 'settings.json'), JSON.stringify(settings)); commit();
  release('apply');
  assert.equal(state()['index.html'], 'C:\\Users\\me $& $1\\page of @me/chat for me@pc, __name__, __dirname and @__PURE__ stay');
  assert.equal(state()['picture.png'], '\0__HOME__'); assert.equal(state()['keys.example.json'], undefined);
  assert.equal(JSON.parse(state()['list.json']).at, 'C:\\Users\\me $& $1\\x');
  write(path.join(project, 'settings.json'), JSON.stringify({ ...settings, fill: {} }));
  const { out, status } = release(); assert.equal(status, 1); assert.match(out, /web\/index\.html needs fill\.HOME/);
});

test('a file that was just deleted is no longer released', () => {
  fs.rmSync(path.join(project, 'web/assets/new.js'));
  const { out, status } = release(); assert.equal(status, 0, out); assert.doesNotMatch(out, /new\.js/);
});

test('a trial fills other folders, also with what is not committed yet', () => {
  const before = state(), elsewhere = path.join(top, `elsewhere${round}`);
  write(path.join(project, 'web/draft.js'), 'draft'); write(path.join(top, 'trial.json'), JSON.stringify({ folders: { app: elsewhere } }));
  assert.match(release('trial', path.join(top, 'trial.json')).out, /3 files written/);
  assert.deepEqual(fs.readdirSync(elsewhere).sort(), ['assets', 'draft.js', 'index.html']);
  assert.deepEqual(state(), before); assert.ok(!fs.existsSync(path.join(project, '.releases')));
});

test('settings can also be NAME=value lines, some of them empty', () => {
  write(path.join(project, 'release.json'), JSON.stringify({ settings: '.env.local', places: [{ from: 'web', to: 'RELEASE_DIR' }] })); write(path.join(project, '.gitignore'), '.env.local\n.releases/\n'); commit();
  write(path.join(project, '.env.local'), `# mine\r\nEMPTY=\r\nRELEASE_DIR="${live}"\r\n`);
  assert.match(release('apply').out, /released/); assert.equal(state()['index.html'], 'new page');
});

test('without the settings file it says what to do', () => {
  fs.rmSync(path.join(project, 'settings.json'));
  const { out, status } = release(); assert.equal(status, 1); assert.match(out, /Copy the example/);
});
