// What a release writes: everything filled in, and every file readable for the program it is meant for.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..'), HOME = homedir();
const walk = folder => fs.readdirSync(folder, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name));
const files = walk(HOME).filter(file => !/[\\/](?:tmp|logs)[\\/]/.test(file)), of = ending => files.filter(file => file.endsWith(ending));
const text = file => fs.readFileSync(file, 'utf8');
const PLACES = /__(?!PURE__|NO_SIDE_EFFECTS__)([A-Z][A-Z_]*[A-Z])__/g, PLACE = new RegExp(PLACES.source);

test('nothing is left to fill in, and no example is installed', () => {
  assert.ok(files.length > 25);
  for (const file of files) { assert.doesNotMatch(text(file), PLACE, file); assert.doesNotMatch(file, /\.example\./); }
});

test('the example settings name everything that is filled in', () => {
  const known = Object.keys(JSON.parse(text(path.join(ROOT, 'settings.example.json'))).fill), places = JSON.parse(text(path.join(ROOT, 'release.json'))).places;
  const source = [...new Set(places.map(({ from }) => from))].flatMap(from => walk(path.join(ROOT, from)));
  const used = new Set(source.flatMap(file => [...text(file).matchAll(PLACES)].map(([, name]) => name)));
  assert.deepEqual(known.filter(name => !used.has(name)), [], 'in the settings, but used nowhere'); assert.deepEqual([...used].filter(name => !known.includes(name)), []);
});

test('scripts and settings can be read', () => {
  for (const file of [...of('.js'), ...of('.mjs')]) execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  for (const file of [...of('.json'), ...fs.globSync('examples/*.json', { cwd: ROOT }).map(name => path.join(ROOT, name))]) JSON.parse(text(file));
  const python = spawnSync('python', ['-c', 'import ast,sys\nfor name in sys.argv[1:]: ast.parse(open(name, encoding="utf-8").read(), name)', ...of('.py')], { encoding: 'utf8' });
  assert.equal(python.status, 0, python.stderr);
  const check = '$bad = 0; foreach ($file in $args) { $errors = $null; [void][Management.Automation.Language.Parser]::ParseFile($file, [ref]$null, [ref]$errors); foreach ($one in $errors) { $bad++; "${file}: $($one.Message)" } }; exit $bad';
  fs.writeFileSync(path.join(HOME, 'tmp/check.ps1'), check);
  const powershell = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(HOME, 'tmp/check.ps1'), ...of('.ps1')], { encoding: 'utf8' });
  assert.equal(powershell.status, 0, powershell.stdout + powershell.stderr);
});

test('every plugin says its license, and has nothing but a default export', async () => {
  for (const file of files.filter(file => /[\\/]plugins[\\/][^\\/]+\.m?js$/.test(file))) {
    assert.match(text(file), /^\/\/ SPDX-License-Identifier: AGPL-3\.0-or-later\n/, file);
    assert.deepEqual(Object.keys(await import(pathToFileURL(file).href)), ['default'], file);       // OpenCode refuses a plugin with anything else
  }
});
