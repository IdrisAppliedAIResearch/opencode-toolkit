// Puts this project's files where they are used, and takes the last release back.
//   node scripts/release.mjs          say what would change, change nothing
//   node scripts/release.mjs apply    copy what differs; what it replaces is kept in .releases/
//   node scripts/release.mjs back     undo the last release
//   node scripts/release.mjs trial FILE   write everything into the folders of another settings file, for a test
// release.json says which files go where: those that git knows below "from", or all of them where they are "built",
// and those in "also", such as a settings file. "workspaces" stands for the built packages of a monorepo, each to the
// installed package of its name. The folders are in the local settings file it names. All paths start at the project,
// or at the folder of this script when release.json is there. Example files stay here.
// Where release.json has "fill", __NAME__ in a text becomes that name's value from this part of the settings, and
// "rename" is a part with words to replace: { "@idris/": "@you/" }.
// Only committed work can be released, so every live state has a commit. Nothing is ever restarted.
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd(), BASE = fs.existsSync(path.join(ROOT, 'release.json')) ? ROOT : import.meta.dirname, KEPT = path.join(BASE, '.releases');
const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const hash = data => data && createHash('sha256').update(data).digest('hex');
const read = file => { try { return fs.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
const stop = text => { console.error(text); process.exit(1); };

/** The local settings: NAME=value lines, or JSON, where "release.app" means { release: { app } }. */
function settings(file) {
  const text = read(path.join(BASE, file))?.toString('utf8');
  if (!text) stop(`${file} is missing. Copy the example next to it and fill it in.`);
  if (file.endsWith('.json')) return name => name.split('.').reduce((node, key) => node?.[key], JSON.parse(text));
  const values = Object.fromEntries([...text.matchAll(/^[ \t]*(\w+)[ \t]*=[ \t]*"?(.*?)"?[ \t\r]*$/gm)].map(([, name, value]) => [name, value]));
  return name => values[name];
}

const walk = folder => fs.readdirSync(folder, { withFileTypes: true, recursive: true })
  .filter(entry => entry.isFile()).map(entry => path.relative(folder, path.join(entry.parentPath, entry.name)).replaceAll('\\', '/'));

/** The built files of every package below these folders that is also installed: [here, there] */
function* packages(folders, installed) {
  for (const folder of folders) {
    for (const entry of fs.globSync(`${folder}/{*,*/*,.}/package.json`, { cwd: ROOT })) {
      const here = path.join(ROOT, path.dirname(entry)), there = path.join(installed, JSON.parse(fs.readFileSync(path.join(ROOT, entry), 'utf8')).name ?? '-');
      for (const part of ['lib', 'dist']) {
        if (!fs.existsSync(path.join(here, part)) || !fs.existsSync(path.join(there, part))) continue;
        for (const name of walk(path.join(here, part))) if (!/tsbuildinfo$/.test(name)) yield [path.join(here, part, name), path.join(there, part, name)];
      }
    }
  }
}

/** A text with the values of this PC in it. */
function filled(data, file, setting) {
  if (!config.fill || data.includes(0)) return data;
  const written = value => file.endsWith('.json') ? JSON.stringify(value).slice(1, -1) : value;      // C:\\Users in a JSON text
  const values = setting(config.fill) ?? {}, words = Object.entries(setting(config.rename ?? '') ?? {});
  const text = data.toString('utf8').replace(/__(?!PURE__|NO_SIDE_EFFECTS__)([A-Z][A-Z_]*[A-Z])__/g, (_, name) => written(values[name] ?? stop(`${file} needs ${config.fill}.${name}, which is not in the settings.`)));
  return Buffer.from(words.reduce((result, [here, there]) => result.replaceAll(here, there), text));
}

/** Every file that belongs in a live folder, and every one that no longer does. */
function plan(config) {
  const setting = settings(config.settings), changes = [];
  for (const { from, workspaces, to, under = '', also = [], built, mirror, last } of config.places) {
    const folder = setting(to);
    if (!folder) { console.log(`skipped ${from ?? workspaces}: ${to} is not set`); continue; }
    if (!fs.existsSync(folder)) action === 'trial' ? fs.mkdirSync(folder, { recursive: true }) : stop(`${to} points to a folder that does not exist.`);
    if (workspaces) { for (const [here, there] of packages(workspaces, path.join(folder, under))) changes.push({ file: there, data: fs.readFileSync(here) }); continue; }
    const target = path.join(folder, under);
    const names = [...(built ? walk(path.join(ROOT, from)) : git('ls-files', '-co', '--exclude-standard', '--', from).split('\n').filter(name => name && fs.existsSync(path.join(ROOT, name))).map(name => path.posix.relative(from, name))), ...also]
      .filter(name => !/\.example\.\w+$/.test(name));
    for (const name of names.sort((a, b) => (a === last) - (b === last))) changes.push({ file: path.join(target, name), data: filled(fs.readFileSync(path.join(ROOT, from, name)), `${from}/${name}`, setting) });
    if (mirror && fs.existsSync(path.join(target, mirror))) {
      for (const name of walk(path.join(target, mirror))) if (!names.includes(`${mirror}/${name}`)) changes.push({ file: path.join(target, mirror, name), data: null });
    }
  }
  return changes.map(change => ({ ...change, before: read(change.file) })).filter(({ data, before }) => hash(data) !== hash(before));
}

const releases = () => fs.existsSync(KEPT) ? fs.readdirSync(KEPT).filter(name => /^\d+$/.test(name)).sort((a, b) => a - b).map(name => ({ folder: path.join(KEPT, name), ...JSON.parse(fs.readFileSync(path.join(KEPT, name, 'release.json'), 'utf8')) })) : [];

function put(file, data) {
  if (data === null) return fs.rmSync(file, { force: true });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.new`, data);
  fs.renameSync(`${file}.new`, file);
}

function build(command) {
  try { execSync(command, { cwd: ROOT, stdio: 'pipe' }); }
  catch (error) { stop(`${error.stdout}${error.stderr}The build failed. Nothing was released.`); }
}

/** Does the address that people open already show what was released? */
async function visible({ url, file }) {
  const address = settings(config.settings)(url);
  if (!address) return;
  const page = await fetch(address, { signal: AbortSignal.timeout(5000) }).then(response => response.text()).catch(() => null);
  console.log(page === fs.readFileSync(path.join(ROOT, file), 'utf8') ? `live at ${address}` : `NOT live at ${address}${page === null ? ': nothing answers there' : ''}`);
}

const [action = 'check', force] = process.argv.slice(2);
if (!['check', 'apply', 'back', 'trial'].includes(action)) stop('Say check, apply, back or trial.');
const config = JSON.parse(fs.readFileSync(path.join(BASE, 'release.json'), 'utf8')), done = releases(), latest = done.at(-1);

if (action === 'trial') {
  const changes = plan({ ...config, settings: path.relative(BASE, path.resolve(force)) });
  for (const { file, data } of changes) put(file, data);
  console.log(`trial: ${changes.length} files written`);
} else if (action === 'back') {
  if (!latest) stop('There is no release to undo.');
  const moved = latest.files.filter(({ file, after }) => (hash(read(file)) ?? null) !== after);
  if (moved.length && force !== '--force') stop(`Changed since the release, so nothing was undone (--force does it anyway):\n${moved.map(({ file }) => `  ${file}`).join('\n')}`);
  for (const [index, { file, before }] of latest.files.entries()) put(file, before && fs.readFileSync(path.join(latest.folder, String(index))));
  fs.rmSync(latest.folder, { recursive: true });
  console.log(`${latest.files.length} files are back as they were before ${latest.version}. ${config.then ?? ''}`);
} else {
  if (action === 'apply' && git('status', '--porcelain')) stop('Commit your changes first: only committed work is released.');
  if (config.build) build(config.build);
  const changes = plan(config), version = git('describe', '--tags', '--always', '--dirty');
  console.log(`live: ${latest ? `${latest.version}, released ${latest.at}` : 'not released from here yet'}; this: ${version}; ${changes.length} files differ`);
  // A file that is neither what the last release left there nor what this one brings was edited in place.
  const written = new Map(done.flatMap(({ files }) => files.map(({ file, after }) => [file, after])));
  const edited = changes.filter(({ file, before }) => written.has(file) && (hash(before) ?? null) !== written.get(file));
  for (const change of changes) console.log(` ${edited.includes(change) ? '!' : change.data === null ? '-' : change.before ? '~' : '+'} ${change.file}`);
  if (edited.length) console.log('! was edited in the live folder. Bring that change into the project first, or use --force to overwrite it.');
  if (action === 'apply' && changes.length) {
    if (edited.length && force !== '--force') stop('Nothing was released.');
    const folder = path.join(KEPT, String((done.length ? Number(path.basename(latest.folder)) : 0) + 1));
    fs.mkdirSync(folder, { recursive: true });
    changes.forEach(({ before }, index) => before && fs.writeFileSync(path.join(folder, String(index)), before));
    fs.writeFileSync(path.join(folder, 'release.json'), JSON.stringify({ version, commit: git('rev-parse', 'HEAD'), at: new Date().toISOString(), files: changes.map(({ file, before, data }) => ({ file, before: hash(before) ?? null, after: hash(data) ?? null })) }, null, 1));
    for (const { file, data } of changes) put(file, data);
    console.log(`released ${version}. ${config.then ?? ''}`);
    if (config.served) await visible(config.served);
  }
}
