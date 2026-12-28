// What may go without a question: only what really is in the scratch folder, however its path is written. Made-up folders only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test scratch');

const plugin = pathToFileURL(path.join(homedir(), '.config/opencode/plugins/removal-approvals.js')).href;
const scratch = path.join(process.env.LOCALAPPDATA, 'Temp', 'opencode'), documents = path.join(homedir(), 'made-up documents'), keep = path.join(documents, 'keep.txt');
const write = file => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'x'); };
const link = (name, to) => { fs.mkdirSync(path.dirname(name), { recursive: true }); fs.symlinkSync(to, name, 'junction'); };
const shortName = name => execFileSync('cmd', ['/d', '/c', `for %I in ("${name}") do @echo %~sI`], { windowsVerbatimArguments: true, encoding: 'utf8' }).trim();

/** Asks the guard for a removal the way an agent does. The person says no to every question. */
async function wish(command, version = '') {
  const { tool } = await (await import(plugin + version)).default({});
  let asked = false;
  const ask = async () => { asked = true; throw new Error('no'); };
  try { await tool.approved_removal.execute({ command, reason: 'test' }, { directory: homedir(), abort: new AbortController().signal, ask }); return 'done'; }
  catch (error) { return asked ? 'asked' : `refused: ${error.message}`; }
}

write(keep);
link(path.join(scratch, 'link'), documents);
link(path.join(scratch, 'second'), path.join(scratch, 'link'));
link(path.join(scratch, 'folder', 'link'), documents);
link(path.join(scratch, 'broken'), path.join(homedir(), 'gone'));

test('what is in the scratch folder goes at once, and the links in it go without what they lead to', async () => {
  const file = path.join(scratch, 'a ~$b%20c%20(1).txt'), folder = path.join(scratch, 'box');
  write(file); write(path.join(folder, 'b.txt')); link(path.join(folder, 'link'), documents);
  assert.equal(await wish(`Remove-Item -LiteralPath '${file}' -Force`), 'done');
  assert.ok(!fs.existsSync(file));
  assert.equal(await wish(`Remove-Item '${folder}' -Recurse -Force`), 'done');
  assert.ok(!fs.existsSync(folder)); assert.ok(fs.existsSync(keep));
});

test('what leads out of it is asked for, however it is written', async () => {
  const short = shortName(documents), slashes = text => text.replaceAll('\\', '/');
  for (const name of ['$x', 'a`b', "it''s", 'it\u2019s', '%x%']) write(path.join(scratch, name));
  const cases = {
    'two dots': `Remove-Item '${scratch}\\..\\..\\..\\..\\made-up documents' -Recurse`,
    'two dots, with /': `Remove-Item '${slashes(scratch)}/../../../../made-up documents/keep.txt'`,
    'a link': `Remove-Item '${scratch}\\link' -Recurse`,
    'behind a link': `Remove-Item '${scratch}\\link\\keep.txt'`,
    'behind two links': `Remove-Item '${scratch}\\second\\keep.txt'`,
    'behind a link in a folder': `Remove-Item '${scratch}\\folder\\link\\keep.txt'`,
    'a broken link': `Remove-Item '${scratch}\\broken'`,
    'behind a broken link': `Remove-Item '${scratch}\\broken\\x'`,
    'a network path': `Remove-Item '\\\\localhost\\${keep[0]}$${keep.slice(2)}'`,
    'a dot that Windows drops': `Remove-Item '${scratch}\\link.\\keep.txt'`,
    'a stream': `Remove-Item '${scratch}\\a.txt:b'`,
    // these names exist, but PowerShell and cmd read something else
    'a variable': `Remove-Item "${scratch}\\$x"`,
    'a backtick': `Remove-Item "${scratch}\\a\`b"`,
    'a doubled quote': `Remove-Item '${scratch}\\it''s'`,
    'a typographic quote': `Remove-Item '${scratch}\\it\u2019s'`,
    'a variable for cmd': `cmd /c del "${scratch}\\%x%"`,
    'a script, with a scratch path after it': `python -c "import shutil; shutil.rmtree('${slashes(documents)}')" '${scratch}\\folder'`,
    ...short === documents ? {} : { 'a short name': `Remove-Item '${short}\\keep.txt'` },      // some drives have none
  };
  for (const [name, command] of Object.entries(cases)) assert.equal(await wish(command), 'asked', name);
  assert.match(await wish(`Remove-Item -LiteralPath '\\\\?\\${keep}'`), /^refused: Wildcard/);
  assert.ok(fs.existsSync(keep));
});

test('a scratch folder that is itself a link does not count', async () => {
  const roots = path.join(homedir(), 'roots');
  link(path.join(roots, 'link'), documents); write(path.join(roots, 'folder', 'a.txt'));
  process.env.OPENCODE_SCRATCH_ROOTS = `${roots}\\link;${roots}\\folder\\`;
  assert.equal(await wish(`Remove-Item '${roots}\\link\\keep.txt'`, '?roots'), 'asked');
  assert.equal(await wish(`Remove-Item '${roots}\\folder\\a.txt'`, '?roots'), 'done');
  assert.ok(fs.existsSync(keep));
});
