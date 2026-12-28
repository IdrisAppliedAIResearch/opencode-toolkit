// The plugins add their own questions to OpenCode's permissions and never loosen a rule: "deny stays deny".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const at = name => path.join(homedir(), '.config/opencode/plugins', name);
const ASKS = { 'removal-approvals.js': 'deletion', 'browser-tools.js': 'browser_consent', 'next27b-handoff.js': 'worker_approval' };
const load = async file => (await (await import(pathToFileURL(file).href)).default({ client: {}, directory: homedir() })).config;
const run = async (hook, permission, agent) => { const config = structuredClone({ permission, agent }); await hook(config); return config; };

/** What OpenCode 1.18 does: the last rule that fits wins, an agent's rules come after the general ones, and what no rule mentions is allowed. */
function decides(key, target, ...sets) {
  const slashes = text => text.replaceAll('\\', '/');
  const fits = (pattern, text) => new RegExp(`^${slashes(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/ \.\*$/, '( .*)?')}$`, process.platform === 'win32' ? 'si' : 's').test(slashes(text));
  let decision = 'allow';
  for (const set of sets) for (const [name, rule] of Object.entries(typeof set === 'string' ? { '*': set } : set ?? {}))
    for (const [pattern, action] of Object.entries(typeof rule === 'string' ? { '*': rule } : rule)) if (fits(name, key) && fits(pattern, target)) decision = action;
  return decision;
}
const strictness = ['allow', 'ask', 'deny'];

for (const [name, key] of Object.entries(ASKS)) {
  const start = key.slice(0, 4) + '*';
  test(`${name} asks, and never loosens a rule`, async () => {
    const hook = await load(at(name));
    for (const [rules, expected] of [
      [undefined, 'ask'], [{}, 'ask'], ['allow', 'ask'], [{ '*': 'allow' }, 'ask'], [{ bash: 'deny' }, 'ask'], [{ [start]: 'allow' }, 'ask'], [{ '*': 'deny', [start]: 'allow' }, 'ask'],
      ['ask', 'ask'], [{ [key]: 'ask', '*': 'allow' }, 'ask'],
      // a later rule that says nothing about this target
      [{ ...Object.fromEntries(Object.values(ASKS).map(name => [name, 'ask'])), '*': { '*.env': 'deny' } }, 'ask'], [{ '*': { '*.env': 'deny' } }, 'ask'], [{ '*': { x: 'deny', '*': 'allow' } }, 'ask'],
      ['deny', 'deny'], [{ '*': 'deny' }, 'deny'], [{ [key]: 'deny' }, 'deny'], [{ [start]: 'deny' }, 'deny'], [{ [key]: 'deny', '*': 'allow' }, 'deny'], [{ [key]: 'ask', '*': 'deny' }, 'deny'],
      [{ '*': { x: 'deny' } }, 'deny'], [{ '*': 'deny', [start]: { y: 'allow' } }, 'deny'], [{ [start.toUpperCase()]: 'deny' }, 'deny'], [{ [`${key} *`]: 'deny' }, 'deny'],
      [{ [key]: 'allow' }, 'allow'],      // said in so many words, so it is the person's own choice
    ]) {
      assert.equal(decides(key, 'x', (await run(hook, rules)).permission), expected, JSON.stringify(rules));
      if (expected !== 'allow') {
        const { permission, agent } = await run(hook, { bash: 'ask' }, { one: { permission: rules } });
        assert.equal(decides(key, 'x', permission, agent.one.permission), expected, `an agent with ${JSON.stringify(rules)}`);
      }
    }
  });

  test(`${name} leaves every other rule as it is`, async () => {
    const hook = await load(at(name)), mine = { '*': { '*': 'allow', 'secret*': 'deny' }, bash: { '*': 'ask', 'rm *': 'deny' }, external_directory: 'ask', edit: 'deny' };
    const config = await run(hook, mine, { careful: { permission: { '*': 'deny', read: 'allow' } }, plain: { model: 'local/x' } });
    for (const set of [undefined, config.agent.careful.permission]) {
      const before = set && { '*': 'deny', read: 'allow' };
      for (const permission of ['bash', 'edit', 'read', 'external_directory', 'anything', ...Object.values(ASKS)]) for (const target of ['x', 'secret plan', 'rm x']) {
        const [was, is] = [decides(permission, target, mine, before), decides(permission, target, config.permission, set)];
        if (permission === key) assert.ok(strictness.indexOf(is) >= Math.max(1, strictness.indexOf(was)), `${permission} ${target}: ${was} became ${is}`);
        else assert.equal(is, was, `${permission} ${target}`);
      }
    }
    assert.deepEqual(Object.keys(config), ['permission', 'agent']); assert.equal(config.agent.plain.permission, undefined);
  });
}

test('random rules: never looser than OpenCode alone, and a question unless "allow" was written for this very name', async () => {
  let seed = 1; const random = n => (seed = seed * 48271 % 2147483647) % n, pick = list => list[random(list.length)], action = () => pick(strictness);
  const patterns = ['*', '*', '*.env', 'rm *', 'RM *', 'a*', '?', 'x', '*x*', 'C:\\*', '**'], targets = ['x', 'RM X', 'rm', 'a.env', 'C:\\a', 'c:/x y'];
  for (const [name, key] of Object.entries(ASKS)) {
    const hook = await load(at(name)), names = ['*', '*', key, key, key.toUpperCase(), `${key.slice(0, 4)}*`, `?${key.slice(1)}`, `${key} *`, `*${key.slice(-3).toUpperCase()}`, 'bash', 'edit', '*_*'];
    const rules = () => random(9) === 0 ? pick([undefined, ...strictness])
      : Object.fromEntries(Array.from({ length: random(5) }, () => [pick(names), random(2) ? action() : Object.fromEntries(Array.from({ length: 1 + random(3) }, () => [pick(patterns), action()]))]));
    for (let round = 0; round < 1500; round++) {
      const before = { permission: rules(), agent: { one: { permission: rules() } } }, now = await run(hook, before.permission, before.agent), told = `${key}: ${JSON.stringify(before)} became ${JSON.stringify(now)}`;
      for (const sets of [config => [config.permission], config => [config.permission, config.agent.one.permission]]) for (const target of targets) {
        const [was, is] = [before, now].map(config => decides(key, target, ...sets(config))), written = sets(before).some(set => JSON.stringify(set?.[key] ?? '').includes('allow'));
        assert.ok(strictness.indexOf(is) >= strictness.indexOf(was) && (is !== 'allow' || written), `${target} was ${was} and is ${is}. ${told}`);
        for (const other of ['bash', 'anything']) assert.equal(decides(other, target, ...sets(now)), decides(other, target, ...sets(before)), `${other}, ${target}. ${told}`);
      }
    }
  }
});

test('all three together ask three times and change nothing else', async () => {
  const config = { permission: { bash: 'deny' }, agent: { open: { permission: 'allow' } } };
  for (const name of Object.keys(ASKS).sort()) await (await load(at(name)))(config);
  const added = Object.fromEntries(Object.values(ASKS).map(key => [key, 'ask']));
  assert.deepEqual(config, { permission: { bash: 'deny', ...added }, agent: { open: { permission: { '*': 'allow', ...added } } } });
});

test('REPLACE_ALL_PERMISSION_RULES, when somebody turns it on, replaces every rule and keeps the three questions', async () => {
  const text = fs.readFileSync(at('removal-approvals.js'), 'utf8'), copy = path.join(homedir(), 'tmp', 'replace-all.mjs');
  assert.equal(text.split("'false' === 'true'").length, 2, 'the example settings leave it off');
  fs.writeFileSync(copy, text.replace("'false' === 'true'", "'true' === 'true'"));
  const config = await run(await load(copy), { '*': 'deny' }, { one: { permission: { bash: 'deny' } } });
  for (const sets of [[config.permission], [config.permission, config.agent.one.permission]]) {
    for (const key of ['bash', 'edit', 'external_directory', 'anything']) assert.equal(decides(key, 'x', ...sets), 'allow', key);
    for (const key of Object.values(ASKS)) assert.equal(decides(key, 'x', ...sets), 'ask', key);
  }
});

test('the function that does it is the same in all three', () => {
  const [first, ...others] = Object.keys(ASKS).map(name => fs.readFileSync(at(name), 'utf8').match(/\/\/ Makes OpenCode ask before `key`[\s\S]*?\n}\n/)?.[0]);
  assert.ok(first); for (const other of others) assert.equal(other, first);
});
