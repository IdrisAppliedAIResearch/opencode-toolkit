// SPDX-License-Identifier: AGPL-3.0-or-later
// The agents' tool restart_service for OpenCode: restart OpenCode itself, the local model, or DSH, and go on afterwards in
// the same session. DSH has the same tool (its chat plugin). What restarts is a program outside, llm-control/restart.
import { tool } from '@opencode-ai/plugin';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const HOME = join(homedir(), 'llm-control', 'restart'), JOBS = join(HOME, 'jobs'), SERVER = 'http://127.0.0.1:4096';
const NAMES = { opencode: 'OpenCode', model: 'the model', dsh: 'DSH' };
const sleep = ms => new Promise(done => setTimeout(done, ms));

export default async function RestartService({ client, serverUrl, directory }) {
  if (!existsSync(join(HOME, 'restart.mjs'))) return {};
  const program = await import(`file:///${join(HOME, 'restart.mjs').replaceAll('\\', '/')}`);
  let running = null;

  async function execute({ service, note }, context) {
    if (note.trim().length < 15) throw Error('Write a note that tells you afterwards what you wanted and what to do next.');
    if (running) throw Error(`${NAMES[running]} is being restarted right now. One at a time.`);
    const where = { path: { id: context.sessionID }, query: { directory: context.directory ?? directory } };
    const { data: session } = await client.session.get(where);
    if (session?.parentID) throw Error('Only the main chat may restart a service. Tell it what you need.');
    if (service === 'opencode' && new URL(serverUrl ?? SERVER).port !== new URL(SERVER).port) throw Error('This OpenCode is not the server on port 4096, so it cannot be restarted from here.');
    const { data: messages = [] } = await client.session.messages(where);
    const recent = messages.filter(({ info, parts }) => info.role === 'user' && info.time?.created > Date.now() - 30 * 60_000 && parts.some(part => part.type === 'text' && /\(restart-[0-9a-f]{8}\)\]/.test(part.text ?? '')));
    if (recent.length >= 4) throw Error(`This session has restarted something ${recent.length} times in half an hour. Another restart will hardly help: find the cause, or tell the human what you see.`);
    const check = await program.step('check', service, `own:${context.sessionID}`);
    if (!check.ok) throw Error(check.said || 'It may not be restarted right now.');
    const id = `restart-${randomBytes(4).toString('hex')}`, file = join(JOBS, `${id}.json`), result = join(JOBS, `${id}.result`);
    const asked = messages.findLast(({ info }) => info.role === 'user')?.info ?? {};
    const job = { id, service, detail: service === 'model' ? check.said : '', note: note.trim(), result,
      // DSH is not what this agent runs on, so it waits for that. The others go on without it, and it is told afterwards.
      ...service === 'dsh' ? {} : { prompt: { url: SERVER, session: context.sessionID, directory: where.query.directory, agent: context.agent ?? asked.agent, model: asked.model && { providerID: asked.model.providerID, modelID: asked.model.modelID } } } };
    await mkdir(JOBS, { recursive: true });
    await writeFile(file, JSON.stringify(job, null, 2));
    running = service;
    try { await program.startOutside(file); } catch (error) { running = null; await rm(file, { force: true }); throw error; }
    context.metadata({ title: `Restarting ${NAMES[service]}` });
    if (service !== 'dsh') {
      // This server ends, or the model is away and back. The session at rest is the sign that this one is over.
      setTimeout(() => { running = null; }, 20 * 60_000).unref();
      void (async () => { while (running && existsSync(file)) await sleep(1000); running = null; })();
      return `${NAMES[service][0].toUpperCase()}${NAMES[service].slice(1)} restarts as soon as you have ended this turn: end it now with one short sentence, and call nothing else. When it is back, you get a message here with the outcome and your note, and go on. (${id})`;
    }
    try {
      for (const end = Date.now() + 20 * 60_000; Date.now() < end; await sleep(500)) {
        if (context.abort.aborted) throw Error('Stopped waiting. The restart goes on.');
        const outcome = await readFile(result, 'utf8').then(JSON.parse).catch(() => null);
        if (!outcome || outcome.state === 'running') continue;
        const said = program.report(job, outcome).split('\n')[0].replace(/^\[/, '').replace(/ This message is automatic.*$/, '');
        if (outcome.state !== 'done') throw Error(said);
        return said;
      }
      throw Error('It has taken more than 20 minutes. Look at Desktop Controls.');
    } finally { running = null; await rm(file, { force: true }); await rm(result, { force: true }); }
  }

  return { tool: { restart_service: tool({
    description: 'Restart a service of this computer and go on with your task afterwards, in this same session. opencode: the server you run on, for example after a change of its settings or plugins; model: the local model that is loaded, which you think with; dsh: DeepSeek Harness. '
      + 'For opencode and model: end your turn right after the call. The restart happens from outside once your turn is over, and then you get a message here with the outcome and your note. '
      + 'This is the only way to restart what you run on: a stop command, a script or a background job of your own cuts you off in the middle of a step, and nobody wakes you again. '
      + 'Finish everything else first and check that the new settings are valid. Afterwards check whether the restart brought what you wanted.',
    args: {
      service: tool.schema.enum(['opencode', 'model', 'dsh']).describe('What to restart.'),
      note: tool.schema.string().describe('For yourself, afterwards: why, what you have done, what to check, and what is left to do. Clear on its own.'),
    },
    execute,
  }) } };
}
