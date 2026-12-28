// What the question shows is what goes: a removal that hides something is refused before anybody is asked.
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

if (path.basename(homedir()) !== '.test-home') throw new Error('Only for the made-up home folder. Run it with: npm test removal');

const { default: plugin } = await import(pathToFileURL(path.join(homedir(), '.config/opencode/plugins/removal-approvals.js')).href);

test('invisible characters, in the command or in the reason', async () => {
  const { tool } = await plugin({}), asked = [];
  // The person says no, so nothing is ever removed here.
  const wish = (command, reason = 'An old file.') => tool.approved_removal.execute({ command, reason }, { directory: homedir(), abort: new AbortController().signal, ask: async ({ patterns }) => { asked.push(patterns[0]); throw new Error('no'); } });
  for (const [what, sign] of Object.entries({ 'turns the reading direction around': '\u202e', 'has no width': '\u200b', 'looks like a space': '\u00a0', 'begins a line': '\u2028' })) {
    await assert.rejects(wish(`Remove-Item 'C:\\Work\\a${sign}b.txt'`), /contains hidden characters \(U\+/, what);
    await assert.rejects(wish("Remove-Item 'C:\\Work\\a.txt'", `An old${sign} file.`), /contains hidden characters/, `${what}, in the reason`);
  }
  assert.deepEqual(asked, []);
  const ordinary = "Remove-Item 'C:\\Work\\Größe 日本 👨‍👩‍👧.txt'"; await assert.rejects(wish(ordinary), /no/); assert.deepEqual(asked, [ordinary], 'letters of any language, and whole emoji');
});
