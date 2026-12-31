// Installs everything into a made-up home folder, as a release would, and runs the tests there.
//   npm test               all of them
//   npm test browser       only the files with this word in their name
//   npm test -- --live     also the parts that open example.com in a real browser
// The shared browser needs a real Chromium for minutes: node --test tests/browser-live.mjs tests/browser-attacks.mjs
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..'), HOME = path.join(ROOT, '.test-home'), at = (...parts) => path.join(HOME, ...parts);
const words = process.argv.slice(2).filter(word => !word.startsWith('--')), live = process.argv.includes('--live');
const remove = () => fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
const moved = text => text.replaceAll('C:\\\\Users\\\\you', JSON.stringify(HOME).slice(1, -1)).replaceAll('C:/Users/you', HOME.replaceAll('\\', '/'));
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const example = (from, to) => write(to, moved(fs.readFileSync(path.join(ROOT, from), 'utf8')));

remove();
example('settings.example.json', at('settings.json'));
const install = spawnSync(process.execPath, ['scripts/release.mjs', 'trial', at('settings.json')], { cwd: ROOT, encoding: 'utf8' });
if (install.status) { console.error(install.stdout + install.stderr); process.exit(1); }
example('tools/browser-policy.example.json', at('llm-control/browser-policy.json'));
example('tools/research/settings.example.json', at('llm-control/research/settings.json'));
example('tools/research/guidance.example.txt', at('llm-control/research/guidance.txt'));
write(at('llm-control/state/handoff-key.txt'), 'made-up');
for (const folder of ['llm-control/logs', 'tmp', 'AppData/Local']) fs.mkdirSync(at(folder), { recursive: true });

const env = { ...process.env, HOME, USERPROFILE: HOME, APPDATA: at('AppData/Roaming'), LOCALAPPDATA: at('AppData/Local'), TEMP: at('tmp'), TMP: at('tmp') };
let failed = 0;
for (const name of fs.readdirSync(import.meta.dirname).filter(name => /^(test-|browser-(?!live|attacks)|.*\.test\.)/.test(name) && (!words.length || words.some(word => name.includes(word))))) {
  const args = name.endsWith('.py') ? ['python', [path.join('tests', name)]] : [process.execPath, [...name.includes('.test.') ? ['--test'] : [], path.join('tests', name), ...live && name === 'browser-abuse.mjs' ? ['--live'] : []]];
  const { status, stdout, stderr } = spawnSync(...args, { cwd: ROOT, env, encoding: 'utf8', timeout: 300_000 });
  if (status) failed++;
  console.log(status ? `FAILED ${name}\n${stdout}${stderr}` : `ok     ${name}  ${stdout.match(/\d+(?:\/\d+)? .*passed.*|pass \d+/g)?.at(-1) ?? ''}`);
}
if (!failed) remove();
console.log(failed ? `${failed} files failed. What was installed is in ${HOME}` : 'All tests passed.');
process.exitCode = failed ? 1 : 0;
