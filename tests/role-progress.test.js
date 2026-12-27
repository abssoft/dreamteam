// Run the launcher across a real pipe, holding the fake vendor open until
// we have queried live status. No runtime credentials or network are needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm, mkdir, utimes } from 'node:fs/promises';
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
    const child = spawn(process.execPath, [launcher, '--notify', JSON.stringify(args)], { env: { ...process.env, PATH: root } });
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

// Speed up only the worker's heartbeat. The fake CLI and the parent use
// real pipes, clocks and process lifetimes. Never add a test timeout knob
// to the production launcher.
const clock = `
import { existsSync } from 'node:fs';
if (process.argv[2] === '--review-worker') {
  const now = Date.now, interval = setInterval;
  Date.now = () => now() + (existsSync('idle') ? 610_000 : 0);
  globalThis.setInterval = (fn, ms) => interval(fn, ms === 60_000 ? 25 : ms);
}
`;
const slow = `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync('calls', 'launch');
console.log(JSON.stringify({type:'system',session_id:'one'}));
fs.writeFileSync('idle', '');
const timer = setInterval(() => {
  console.log('{"type":"ping"}');
  if (!fs.existsSync('release')) return;
  clearInterval(timer);
  fs.unlinkSync('idle');
  if (process.env.FAIL) { console.error('cli stopped'); process.exit(1); }
  console.log(JSON.stringify({type:'assistant', message:{content:[{type:'text',text:'private'}]}}));
  fs.writeFileSync('result-one.json', '{}');
  console.log('{"type":"result"}');
}, 25);
setTimeout(() => process.exit(3), 12000).unref();
`;

for (const fail of [false, true]) {
  test(`review idle wakes the shell once, then delivers ${fail ? 'failure' : 'recovery and result'} without relaunch`, async t => {
    const { root, packet } = await fixture(t, 'code-reviewer');
    await writeFile(join(root, 'claude'), slow, { mode: 0o755 });
    await writeFile(join(root, 'clock.mjs'), clock);
    const options = { cwd: root, env: { ...process.env, PATH: root, FAIL: fail ? '1' : '' }, timeout: 6000 };
    const input = JSON.stringify({ launch: { cli: 'claude', model: 'test' }, packet, workspace: root });
    const start = () => JSON.parse(execFileSync(process.execPath, ['--import', './clock.mjs', launcher, '--notify', input], options));
    const wait = cursor => JSON.parse(execFileSync(process.execPath, [launcher, '--wait', packet, cursor], options));
    let idle;
    try {
      idle = start();
      assert.equal(idle.notice, 'review_idle');
      assert.ok(idle.idle_seconds >= 600);
      assert.deepEqual(Object.keys(idle).sort(), ['cursor', 'idle_seconds', 'notice']);
      // Many more heartbeats while still idle must not queue duplicate alerts.
      await delay(150);
    } finally {
      await writeFile(join(root, 'release'), '');
    }
    let answer = wait(idle.cursor);
    if (!fail) {
      assert.equal(answer.notice, 'review_resumed');
      assert.deepEqual(Object.keys(answer).sort(), ['cursor', 'notice']);
      answer = wait(answer.cursor);
      assert.equal(answer.ok, true);
      assert.equal(answer.result, join(root, 'result-one.json'));
    } else {
      assert.equal(answer.code, 'cli_failed');
      assert.match(answer.error_tail, /cli stopped/);
    }
    assert.equal(answer.session_id, 'one');
    assert.equal(await readFile(join(root, 'calls'), 'utf8'), 'launch');
  });
}

test('five silent minutes stay local, only a review alerts at ten, journal writes reset the alarm', async t => {
  let heartbeat;
  t.mock.method(globalThis, 'setInterval', fn => {
    heartbeat = fn;
    return { unref() {} };
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const role of ['software-developer', 'code-reviewer']) {
    const { root, packet, path } = await fixture(t, role);
    now = new Date().getTime();
    const notices = [];
    const monitor = roleProgress(packet, root, {cli:'codex'}, {role, assignment_id:'one'}, event => notices.push(event.notice));
    monitor.start(process.pid);
    const start = Date.parse(JSON.parse(await readFile(path)).attempt_started_at);
    now = start + 300_000;
    heartbeat();
    assert.equal(roleStatus(packet).status, 'quiet');
    now = start + 599_999;
    heartbeat();
    assert.deepEqual(notices, []);
    now++;
    heartbeat();
    now += 600_000;
    heartbeat();
    if (role === 'software-developer') {
      assert.deepEqual(notices, []);
    } else {
      assert.deepEqual(notices, ['review_idle']);
      const journal = join(root, 'review-journal-one.json');
      await writeFile(join(root, 'review-pack-one.md.json'), '{"files":[]}');
      await writeFile(journal, '{"coverage":{},"findings":[],"phases":{}}');
      await utimes(journal, new Date(now), new Date(now));
      heartbeat();
      heartbeat();
      assert.deepEqual(notices, ['review_idle', 'review_resumed']);
      now += 601_000;
      heartbeat();
      assert.deepEqual(notices, ['review_idle', 'review_resumed', 'review_idle']);
    }
    monitor.finish('result_received');
  }
});
