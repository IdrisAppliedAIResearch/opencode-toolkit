// The owner lock (https://github.com/IdrisAppliedAIResearch/owner-lock) compares its lines in the deletion guard letter for letter, and
// refuses to be switched on when they are different. Its list comes from the project next to this one, otherwise from GitHub.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const COMMIT = 'a7630a46b726c26ff6f426080ac9c6656060bcd7', SHA256 = '91333552fbc16ae3c14511857186a37d2cfcdf76c5e090f772b01e2712bd50f7';
const near = path.join(import.meta.dirname, '../../owner-lock/install/guards.mjs');

test('the owner lock finds its lines', async t => {
  let list = existsSync(near) ? readFileSync(near) : undefined;
  if (!list) {
    const answer = await fetch(`https://raw.githubusercontent.com/IdrisAppliedAIResearch/owner-lock/${COMMIT}/install/guards.mjs`).catch(() => undefined);
    if (!answer) return t.skip('no connection to GitHub');
    list = Buffer.from(await answer.arrayBuffer());
    assert.equal(createHash('sha256').update(list).digest('hex'), SHA256, `GitHub sent something else (${answer.status})`);
  }
  // Only its texts are needed here, not the files of the lock that it uses when it changes something.
  const alone = list.toString('utf8').replace(/^import .* from '\.\.?\/.*$/gm, '');
  const { patched, ...lines } = await import(`data:text/javascript;base64,${Buffer.from(alone).toString('base64')}`);
  for (const [part, file] of Object.entries({ OPENCODE: 'opencode/plugins/removal-approvals.js' })) {
    const { done, problem } = patched(readFileSync(path.join(import.meta.dirname, '..', file), 'utf8'), lines[part]);
    assert.ok(done, `${file}: ${problem ?? 'the lines are not there'}. Take the texts from owner-lock/install/guards.mjs`);
  }
});
