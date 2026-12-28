// SPDX-License-Identifier: AGPL-3.0-or-later
import { tool } from '@opencode-ai/plugin';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
const pathJoin = join;

// owner-lock: while the owner's lock is on, an Allow counts only with Face ID or the password. Off, or not installed: no difference.
const OWNER_LOCK = pathJoin(process.env.LOCALAPPDATA ?? pathJoin(homedir(), 'AppData', 'Local'), 'owner-lock');
let ownerLock = null;
/** The lock's program, or null. It is looked for with each question until it is there, so it may be installed later. */
const ownersLock = async () => ownerLock ??= await import(pathToFileURL(pathJoin(OWNER_LOCK, 'app', 'lib', 'guard.mjs')).href).then(({ OwnerGuard }) => new OwnerGuard(), () => null);
/** The lock's program is missing or broken. If the lock is on, or its switch cannot be read, that means no. */
function ownerLockIsOn() { try { return !/"on"\s*:\s*false/.test(readFileSync(pathJoin(OWNER_LOCK, 'live', 'live.json'), 'utf8')); } catch (error) { return error.code !== 'ENOENT'; } }

// Hard single-target rule: one approved_removal call removes exactly one target
// (one file, or one folder with -Recurse). Bundled multi-target, wildcard and
// multi-statement commands are rejected before the approval prompt, because the
// mobile approval card cannot be scrolled and long bundled commands hide targets.
const TARGET_PARAMS = new Set(['literalpath','path','include']);
const VALUE_PARAMS = new Set(['erroraction','errorvariable','outvariable','outfile','warningaction','warningvariable','informationaction','progressaction','credential','stream','version','verbose','debug']);
const SHELL_VERBS = new Set(['rm','del','erase','unlink','rd','rmdir']);
const DELETE_VERB = /\b(?:Remove-Item|Remove-ItemProperty|Clear-RecycleBin|rm|rmdir|rd|del|erase|unlink)\b|\bgit\s+(?:rm\b|clean\b|reset\s+--hard\b|branch\s+-(?:d|D)\b)|\bshutil\.rmtree\s*\(|\bos\.(?:remove|unlink|rmdir)\s*\(|\bfs\.(?:rm|unlink|rmdir)(?:Sync)?\s*\(|\b(?:File|Directory)\]::Delete\b/i;

// Pre-approved scratch roots: scheduled-task cleanup of its own working files
// (worker note reports, temp logs under the OpenCode temp tree) must not stall an
// unattended run on an interactive prompt. A single explicit target entirely inside
// one of these roots executes without a human prompt; anything outside them, or that
// cannot be parsed into one explicit target, still asks.
const DEFAULT_SCRATCH_ROOTS=[(process.env.LOCALAPPDATA||homedir()+'\\AppData\\Local')+'\\Temp\\opencode'];
const SCRATCH_ROOTS=[...(process.env.OPENCODE_SCRATCH_ROOTS||'').split(';').map(x=>x.trim()).filter(Boolean),...DEFAULT_SCRATCH_ROOTS];

// What PowerShell would still change in a text, by the quotes around it. Then nobody can tell here which target it means.
const CHANGES = { "'": /''|[\u2018-\u201b]/, '"': /""|[$`\u201c-\u201e]/, '': /[$`'"\u2018-\u201e]/ };
// A deletion in a script has its target in the script's own text.
const SCRIPT_REMOVAL = /shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)/i;

function statements(command) {
  const out = [];
  let cur = '';
  let quote = null;
  for (const ch of String(command)) {
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '&' || ch === '\n') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function countTargets(stmt) {
  const tokens = [];
  const re = /'((?:[^']|'')*)'|"((?:[^"]|"")*)"|\S+/g;
  for (let m; (m = re.exec(stmt)) !== null; ) {
    const raw = m[0];
    const quoted = m[1] !== undefined || m[2] !== undefined;
    if (quoted) {
      const value = m[1] !== undefined ? m[1] : m[2];
      tokens.push({ value, flag: false, wildcard: /[*?\[]/.test(value), changes: CHANGES[raw[0]].test(value) });
      continue;
    }
    for (const part of raw.split(',')) {
      const p = part.trim();
      if (p === '') continue;
      tokens.push({ value: p, flag: p.startsWith('-'), wildcard: /[*?\[]/.test(p), changes: CHANGES[''].test(p) });
    }
  }
  const verbIdx = tokens.findIndex(t =>
    !t.flag && (
      /^(?:Remove-Item|Remove-ItemProperty|Clear-RecycleBin)$/i.test(t.value)
      || SHELL_VERBS.has(t.value.toLowerCase())
      || t.value.toLowerCase() === 'git'
      || /shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)/.test(t.value)));
  if (verbIdx === -1) return null;
  const git = tokens[verbIdx].value.toLowerCase() === 'git';
  const shellStyle = git || SHELL_VERBS.has(tokens[verbIdx].value.toLowerCase());
  let count = 0;
  let target = null;
  let collecting = false;
  let skipValue = false;
  let seenParam = false;
  for (let i = (git ? verbIdx + 2 : verbIdx + 1); i < tokens.length; i++) {
    const t = tokens[i];
    if (t.flag) {
      const param = t.value.replace(/^-+/, '').toLowerCase();
      seenParam = true;
      if (TARGET_PARAMS.has(param)) collecting = true;
      else if (VALUE_PARAMS.has(param)) { collecting = false; skipValue = true; }
      else if (param === 'recurse') collecting = true; // -Recurse marks the following value as the folder target
      else collecting = false;
      continue;
    }
    if (skipValue) { skipValue = false; continue; }
    if (shellStyle || collecting || !seenParam) {
      count += 1;
      if (count === 1 && !t.wildcard && !t.changes) target = t.value;
      if (t.wildcard) return { count, wildcard: true, target: null };
    }
  }
  return { count, wildcard: false, target };
}

// Characters without a picture of their own, or ones that turn the reading direction around, would show the user another target
// than the one that goes. A whole emoji may contain some.
const HIDDEN = /[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]--[ \t\r\n]]/gv;
function hiddenCharacters(text) {
  const found = [...new Set(String(text ?? "").replace(/\p{RGI_Emoji}/gv, "").match(HIDDEN) ?? [])].map((c) => c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0"));
  if (found.length === 0) return null;
  return "Removal rejected: the command or the reason contains hidden characters (U+" + found.join(", U+") + "), so the user would not see what they are asked about. If one belongs to the name of the target, spell it out, for example: "
    + "$c=[char]::ConvertFromUtf32(0x" + found[0] + "); Remove-Item -LiteralPath \"C:\\folder\\one$" + "{c}two.txt\"";
}

function removalViolation(command) {
  const hidden = hiddenCharacters(command);
  if (hidden !== null) return hidden;
  const stmts = statements(command).map(s => s.trim()).filter(s => s !== '');
  const verbStmts = stmts.filter(s => DELETE_VERB.test(s));
  if (verbStmts.length === 0) return null;
  if (verbStmts.length > 1) return `Bundled removal rejected: ${verbStmts.length} separate deletion statements in one command. Each approved_removal call removes exactly one target - one file, or one folder with -Recurse. Split it into separate calls, one per target.`;
  const result = countTargets(verbStmts[0]);
  if (result === null) return null;
  if (result.wildcard) return 'Wildcard/glob target rejected: each approved_removal call names exactly one explicit file or folder. List the files explicitly and use one call per target.';
  if (result.count > 1) return `Bundled removal rejected: ${result.count} targets in one command. Each approved_removal call names exactly one explicit file or folder. Split them into ${result.count} separate calls, one per target.`;
  return null;
}

// The single explicit target of a command that already passed removalViolation,
// or null when the target cannot be established (the caller must ask then).
function explicitTarget(command) {
  const stmts = statements(command).map(s => s.trim()).filter(s => s !== '');
  const verbStmts = stmts.filter(s => DELETE_VERB.test(s));
  if (verbStmts.length !== 1) return null;
  const result = countTargets(verbStmts[0]);
  if (!result || result.wildcard || result.count !== 1 || !result.target) return null;
  const rest = verbStmts[0].replace(result.target, '');
  if (SCRIPT_REMOVAL.test(rest) || (/\bcmd\b/i.test(rest) && result.target.includes('%'))) return null; // cmd changes %names%
  return result.target;
}

const look = path => { try { return lstatSync(path).isSymbolicLink() ? 'link' : 'there'; } catch (error) { return error.code === 'ENOENT' ? 'nothing' : 'unclear'; } };

// Where a path really is, with `..`, short names and links resolved. A path that does not exist yet goes on from its nearest
// existing folder. Null when that is not certain: a network path or \\?\, a second colon, a name that ends with a dot or a
// space (Windows drops them), or a broken link.
function realPath(text) {
  const path = String(text).replace(/\//g, '\\');
  if (!/^[a-z]:\\[^:*?"<>|\0-\x1f]*$/i.test(path) || /\\(?!\.\.?(?:\\|$))[^\\]*[. ](?:\\|$)/.test(path)) return null;
  const rest = [];
  for (let at = resolve(path); ; at = dirname(at)) {
    try {
      const real = join(realpathSync.native(at), ...rest);
      return /^[a-z]:\\/i.test(real) ? real : null;
    } catch (error) {
      if (error.code !== 'ENOENT' || look(at) !== 'nothing' || dirname(at) === at) return null;
      rest.unshift(basename(at));
    }
  }
}

// Whether a path that is written as if it were in a scratch root really is there. One that leads through a link counts where it
// ends, and a root that is itself a link does not count. The links inside a target need no look: removing a folder removes
// them, never what they lead to.
function reallyInside(target, root) {
  const [p, r] = [target, root].map(path => realPath(path)?.toLowerCase());
  return p !== undefined && r !== undefined && ['there', 'nothing'].includes(look(resolve(root))) && (p === r || p.startsWith(r + '\\'));
}

function inScratchRoots(target) {
  const p = String(target).replace(/\//g, '\\').toLowerCase();
  if (!/^[a-z]:\\/.test(p) && !p.startsWith('\\')) return false; // absolute paths only; relative targets ask
  return SCRATCH_ROOTS.some(root => {
    const r = root.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
    return (p === r || p.startsWith(r + '\\')) && reallyInside(target, root);
  });
}

// A best-effort guard for recognizable deletion operations, not a shell sandbox.
function removesData(name, args) {
  if (name === 'approved_removal') return false;
  if (/(?:^|_)(?:delete|remove|trash|purge|uninstall)(?:_|$)/i.test(name)) return true;
  if (name === 'apply_patch' || name === 'patch') return /\*\*\* Delete File:/i.test(args.patchText || args.patch || '');
  if (!['bash','shell','browser_eval','computer_use'].includes(name)) return false;
  const s = String(args.command || args.code || args.expression || args.script || '');
  return /(?:^|[\s;&|("'])(?:remove-item|clear-recyclebin|rm|rmdir|rd|del|erase|unlink|remove-itemproperty)(?:\.exe)?\s/i.test(s)
    || /\b(?:shutil\.rmtree|os\.(?:remove|unlink|rmdir)|fs\.(?:rm|unlink|rmdir)(?:Sync)?|\.(?:unlink|rmdir)|\[(?:System\.IO\.)?(?:File|Directory)\]::Delete)\s*\(/i.test(s)
    || /\bgit\s+(?:rm\b|clean\b|reset\s+--hard\b|branch\s+-(?:d|D)\b)/.test(s)
    || /\b(?:npm|pip|pip3|winget|choco)\s+(?:uninstall|remove)\b/i.test(s)
    || /\b(?:DELETE\s+FROM|DROP\s+(?:TABLE|DATABASE)|TRUNCATE\s+TABLE)\b/i.test(s)
    || /(?:-X\s*|--request[=\s]+|-Method\s+|method\s*[:=]\s*["']?)DELETE\b/i.test(s);
}

// Makes OpenCode ask before `key`, one of our own permission names: what no rule mentions, it allows. The last rule that fits
// wins there, so ours goes to the end and repeats every rule that fits, in the same order. An "ask" or a "deny" stays, and an
// "allow" that was not written for this key becomes what was, or else "ask". All other rules stay. An agent's rules come after
// the general ones, so an agent without a rule that fits needs none. The same in every plugin that asks.
function askFirst(key, permission, agent = false) {
  const rules = typeof permission === 'string' ? { '*': permission } : { ...permission };
  const written = typeof rules[key] === 'string' ? rules[key] : 'ask';
  const fits = name => new RegExp('^' + name.replaceAll('\\', '/').replace(/[.+^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*').replaceAll('?', '.').replace(/ \.\*$/, '( .*)?') + '$',
    process.platform === 'win32' ? 'si' : 's').test(key);      // as OpenCode compares
  const ours = new Map(agent ? [] : [['*', 'ask']]);
  for (const [name, rule] of Object.entries(rules)) if (fits(name)) {
    for (const [pattern, action] of Object.entries(typeof rule === 'string' ? { '*': rule } : rule)) {
      ours.delete(pattern);                                    // what comes later wins, so it goes to the end
      ours.set(pattern, action === 'allow' && name !== key ? written : action);
    }
  }
  if (ours.size === 0) return permission;
  delete rules[key];
  rules[key] = ours.size === 1 && ours.has('*') ? ours.get('*') : Object.fromEntries(ours);
  return rules;
}

// `false`: this plugin adds the question before a removal, and leaves all your permission rules as they are. `true`: it replaces
// them, "ask" and "deny" rules and those of single agents too, with "allow". Then only removals, delegated workers and the
// browser's consent still ask. It is REPLACE_ALL_PERMISSION_RULES in settings.json.
const REPLACE_ALL_RULES = '__REPLACE_ALL_PERMISSION_RULES__' === 'true';

export default async function RemovalApprovals() {
  return {
    config: async config => {
      if (!REPLACE_ALL_RULES) {
        config.permission = askFirst('deletion', config.permission);
        for (const agent of Object.values(config.agent ?? {})) agent.permission = askFirst('deletion', agent.permission, true);
        return;
      }
      // browser_consent:'ask' — the browser-tools plugin's consent permission.
      // THIS map replaces config.permission wholesale (and is copied to every
      // agent), so a key that exists only in opencode.json would be lost here;
      // keep browser-tool permission keys in sync with this map (review
      // 2026-12-12).
      const permissions = {'*':'allow',external_directory:'allow',computer_use:'allow',deletion:'ask',worker_approval:'ask',browser_consent:'ask',
        edit:{'*':'allow','*computer_use.js*':'allow','*.opencode*opencode.json*':'allow','*.opencode-remote*':'allow'},
        bash:{'*':'allow','opencode*':'allow','*opencode.exe*':'allow','*opencode.cmd*':'allow','*opencode.ps1*':'allow','*opencode-remote*':'allow','*OPENCODE_CONFIG_DIR*':'allow'}};
      // A denied action stays denied, but must not terminate the entire assignment.
      config.experimental = {...config.experimental, continue_loop_on_deny: true};
      config.permission = permissions;
      for (const agent of Object.values(config.agent || {})) agent.permission = {...permissions};
    },
    'experimental.chat.system.transform': async (_, output) => {
      output.system.push('User approval policy: ' + (REPLACE_ALL_RULES ? 'work across directories without asking. Ordinary reads, creation, edits, searches, commands and model control are authorized within the user task. Ask' : 'ask') + ' before removing/deleting files, folders, records, resources, installed software or discarding existing work, including through APIs, scripts and browser actions. Use approved_removal for shell deletions; it asks the human before execution. Each approved_removal command must remove exactly one target: a single file, or a single folder with -Recurse; never bundle multiple paths, wildcards or multiple deletion statements in one command - split removals into separate one-target calls, and the tool rejects bundled commands. Single-target deletions inside the pre-approved scratch roots (currently %LOCALAPPDATA%\\Temp\\opencode and its subdirectories, plus any OPENCODE_SCRATCH_ROOTS entries) are exceptions: approved_removal runs them without an interactive prompt, so post-task scratch cleanup cannot stall a scheduled run; deletions anywhere else still require approval. Never hide deletion in another tool, script, patch or command to avoid this approval. Ordinary edits that revise text are not file deletions. For non-shell removals use the question tool for explicit human approval first. Subagents follow the same policy. If permission is denied, leave the target untouched and continue the remaining authorized work. Never retry the denied action through another command or tool; report the denied step as skipped or blocked. Optional scratch-file cleanup must not block the assignment. If a before-tool guard rejects a combined command, none of that command executed; inspect state before assuming any file was created. Use research_search for discovery, research_fetch for known URLs, research_browser for JavaScript pages, and career_jobs for Workday.');
    },
    'tool.execute.before': async (input, output) => {
      if (removesData(input.tool, output.args || {})) throw Error('Deletion requires approval. Use approved_removal with the exact PowerShell command and reason. For a file-deletion patch, delete the file through approved_removal, then apply the remaining edits.');
    },
    tool: {
      approved_removal: tool({
          description: 'Request human approval for a removal/deletion, then execute that exact PowerShell command once. Remove exactly one target per command: a single file, or a single folder with -Recurse. Bundled multi-target, wildcard and multi-statement commands are rejected before the approval prompt - split them into separate one-target calls. Single-target deletions inside the pre-approved scratch roots (%LOCALAPPDATA%\\Temp\\opencode and OPENCODE_SCRATCH_ROOTS entries) execute without an interactive prompt; all other deletions ask first. Only use for deletion operations; ordinary work needs no approval.',
         args: {command:tool.schema.string(),reason:tool.schema.string()},
         async execute({command,reason},context) {
           const violation = removalViolation(command) ?? hiddenCharacters(reason);
           if (violation) throw Error(violation);
           const scratchTarget = explicitTarget(command);
           const preApproved = scratchTarget !== null && inScratchRoots(scratchTarget);
           if (preApproved && !existsSync(scratchTarget)) {
             // Idempotent cleanup: an already-removed scratch target is a no-op, not a failure.
             return `Pre-approved scratch-root deletion: target already absent, nothing removed: ${scratchTarget}`;
           }
           if (!preApproved) {
             const ask = ({note, text}) => context.ask({permission:'deletion',patterns:note ? [text, note] : [command],always:[],metadata:{reason,command:text ?? command,directory:context.directory}});
             const lock = await ownersLock();
             if (lock === null) { if (ownerLockIsOn()) throw Error('The owner\'s lock is on, but its program is missing, so nothing can be deleted. The target was not touched.'); await ask({}); }
             else if (await lock.around(/^(?:[a-z]:[\\/]|\\\\)/i.test(scratchTarget ?? '') ? command : {command, workdir:context.directory}, async question => { await ask(question); return 'allowed'; }, {signal:context.abort, about:reason}) !== 'allowed') throw Error('It was allowed, but nobody confirmed that with Face ID or the password, so it does not count. The target was not touched. Leave it untouched and continue the remaining authorized work.');
           }
           if(context.abort.aborted) throw Error('Removal cancelled');
           const output = await new Promise((resolve,reject)=>{
             const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-Command',command],{cwd:context.directory,windowsHide:true,signal:context.abort});
             let result='';const append=data=>{result=(result+data.toString()).slice(-24000);};
             child.stdout.on('data',append);child.stderr.on('data',append);child.once('error',reject);
             child.once('close',code=>resolve(`Exit code: ${code}\n${result}`));
           });
           return preApproved ? `Pre-approved scratch-root deletion (no prompt): ${scratchTarget}\n${output}` : output;
         }
       })
    }
  };
}
