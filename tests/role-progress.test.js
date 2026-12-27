// Run the launcher across a real pipe, holding the fake vendor open until
// we have queried live status. No runtime credentials or network are needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { roleProgress, roleStatus } from '../skills/project-manager/scripts/lib/role-progress.mjs';

const launcher = join(process.cwd(), 'skills/project-manager/scripts/launch-role.mjs');
const fake = `#!${process.execPath}
const fs = require('node:fs');
const claude = process.argv[1].endsWith('claude');
if (claude && (!process.argv.includes('stream-json') || !process.argv.includes('--verbose'))) process.exit(2);
console.log('not JSON');
console.log(JSON.stringify(claude ? { type: 'system', session_id: 'first' } : { type: 'thread.started', thread_id: 'first' }));
const line = JSON.stringify(claude
  ? { type: 'assistant', message: { content: [
      { type: 'text', text: 'private text' },
      { type: 'tool_use', name: 'Read', input: {file_path: process.cwd() + '/voice.mjs'} },
      { type: 'tool_use', name: 'Bash', input: {command: 'grep private session.mjs .env secret.js'} },
    ] } }
  : { type: 'item.started', item: { type: 'command_execution', command: 'rg private ./voice.mjs' } });
process.stdout.write(line.slice(0, 15));
setTimeout(() => {
  console.log(line.slice(15));
  if (!claude) console.log(JSON.stringify({type: 'item.completed', item: {type: 'file_change', changes: [{path:'session.mjs'}]}}));
}, 20);
console.error('private diagnostic');
const wait = setInterval(() => {
  if (!fs.existsSync('release')) return;
  clearInterval(wait);
  fs.writeFileSync('result-one.json', '{}');
  console.log(JSON.stringify({type: 'result', session_id: 'first'}));
}, 20);
setTimeout(() => process.exit(3), 15000).unref();
`;

async function fixture(t, role) {
  const root = await mkdtemp(join(tmpdir(), 'dt-progress-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packet = join(root, 'packet.json');
  await writeFile(packet, JSON.stringify({ role, assignment_id: 'one' }));
  return { root, packet, path: packet + '.progress.json' };
}

for (const cli of ['claude', 'codex']) for (const role of ['software-developer', 'code-reviewer']) {
  test(`${cli} ${role}: progress stays outside the parent stream, even before coverage`, async (t) => {
    const { root, packet, path } = await fixture(t, role);
    for (const name of ['voice.mjs', 'session.mjs', 'secret.js']) await writeFile(join(root, name), '');
    await writeFile(join(root, cli), fake, { mode: 0o755 });
    const journal = join(root, 'review-journal-one.json');
    if (role === 'code-reviewer') {
      await writeFile(join(root, 'review-pack-one.md.json'), JSON.stringify({ files: ['voice.mjs', 'session.mjs'] }));
      await writeFile(journal, JSON.stringify({ findings: [], phases: {}, coverage: {} }));
    }
    const args = { launch: { cli, model: 'test' }, packet, workspace: root };
    const child = spawn(process.execPath, [launcher, JSON.stringify(args)], { env: { ...process.env, PATH: root } });
    const closed = once(child, 'close');
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    try {
      for (let i = 0; i < 200 && roleStatus(packet).tools !== 2; i++) await delay(25);
      const snapshot = await readFile(path, 'utf8');
      assert.doesNotMatch(snapshot, /private|secret|\.env|grep |rg |diagnostic/);
      const query = () => JSON.parse(execFileSync(process.execPath, [launcher, '--status', packet], { encoding: 'utf8' }));
      const report = query();
      assert.equal(report.status, 'running');
      assert.equal(report.tools, 2);
      assert.ok(JSON.stringify(report).length < 400);
      assert.match(report.actions, /voice\.mjs.*session\.mjs/);
      assert.equal(roleStatus(packet, Date.now() + 301000).status, 'quiet');
      if (role === 'code-reviewer') {
        assert.deepEqual(report.review, { reviewed: '0/2', phases: [], findings: 0 });
        await writeFile(journal, '{');
        assert.equal(query().review, null);
        await writeFile(journal, JSON.stringify({
          coverage: { 'voice.mjs': {status:'reviewed'}, 'session.mjs': {status:'blocked'}, scenario: {status:'reviewed'} },
          phases: { behavior: 'private' }, findings: [{ problem: 'private' }],
        }));
        assert.deepEqual(query().review, { reviewed: '1/2', phases: ['behavior'], findings: 1 });
      } else assert.equal(report.edit_requests, cli === 'claude' ? 0 : 1);
      assert.equal(await readFile(path, 'utf8'), snapshot);
      assert.equal(stdout + stderr, '');
    } finally {
      await writeFile(join(root, 'release'), '');
      await closed;
    }
    assert.equal(child.exitCode, 0);
    assert.equal(stdout.trim().split('\n').length, 1);
    assert.equal(JSON.parse(stdout).session_id, 'first');
    assert.equal(roleStatus(packet).status, 'finished');
    if (cli === 'claude') assert.doesNotMatch(await readFile(packet + '.log', 'utf8'), /private text|grep private/);
  });
}

test('an unavailable monitor never blocks work, and a lost PID is not a quiet CLI', async (t) => {
  const { root, packet, path } = await fixture(t, 'software-developer');
  const monitor = roleProgress(packet, root, { cli: 'claude', model: 'test' }, { role: 'software-developer' });
  monitor.start(null);
  assert.equal(roleStatus(packet).status, 'unreachable');
  monitor.start(process.pid);
  monitor.event({ type: 'assistant', message: { content: [{type:'tool_use', name:'Edit', input:{}}] } });
  assert.equal(roleStatus(packet).edit_requests, 1);
  assert.equal(JSON.parse(await readFile(path)).attempt, 2);
  await rm(path);
  await mkdir(path);
  monitor.finish('cli_failed');
  assert.equal(roleStatus(packet).code, 'progress_unavailable');
});
