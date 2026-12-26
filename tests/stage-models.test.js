// Models per stage across vendors: the table models.mjs resolves, and the CLI
// launch of launch-role.mjs against stand-in `codex` and `claude` binaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const scripts = join(process.cwd(), 'skills', 'project-manager', 'scripts');
const call = (script, args, env = {}) => JSON.parse(execFileSync(process.execPath, [join(scripts, script), JSON.stringify(args)], { encoding: 'utf8', env: { ...process.env, ...env } }));
const levels = ['low', 'medium', 'high', 'xhigh'].map((effort) => ({ effort }));

async function withDir(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dt-stage-models-'));
  try {
    const modelsCachePath = join(root, 'cache.json');
    await writeFile(modelsCachePath, JSON.stringify({ models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'].map((slug) => ({ slug, supported_reasoning_levels: levels })) }));
    await fn(root, modelsCachePath);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('a Claude session develops on opus and reviews on astra, and bootstrap.json keeps the choice', async () => {
  await withDir(async (root, modelsCachePath) => {
    await writeFile(join(root, 'bootstrap.json'), JSON.stringify({ policy: { base: 'main' }, models: {}, spawn_args: {} }));
    const answer = call('models.mjs', { runtime: 'claude', runDir: root, developer: 'опус', reviewer: 'astra ultra', modelsCachePath });
    assert.equal(answer.ok, true);
    assert.deepEqual(answer.spawn_args.developer_xs, { model: 'opus' });
    assert.equal(answer.models.developer_m.effort, 'think hard');
    assert.deepEqual(answer.spawn_args.reviewer_depth_1, { cli: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', phrase: null });
    const saved = JSON.parse(await readFile(join(root, 'bootstrap.json'), 'utf8'));
    assert.deepEqual([saved.policy, saved.spawn_args], [{ base: 'main' }, answer.spawn_args]);
  });
});

test('a Codex session develops on astra and reviews on opus; a stage without a model keeps its rows', async () => {
  await withDir(async (root, modelsCachePath) => {
    const run = (stages) => call('models.mjs', { runtime: 'codex', runDir: root, modelsCachePath, ...stages });
    const mixed = run({ developer: 'астра high', reviewer: 'opus' }).spawn_args;
    assert.deepEqual(mixed.developer_s, { fork_turns: 'none', model: 'gpt-6.3-astra', reasoning_effort: 'high' });
    assert.deepEqual(mixed.reviewer_depth_4, { cli: 'claude', model: 'opus', effort: null, phrase: 'think hard' });
    assert.deepEqual(run({ reviewer: 'opus ultra' }).spawn_args.reviewer_depth_1, { cli: 'claude', model: 'opus', effort: 'max', phrase: null });
    assert.equal(run({ reviewer: 'opus' }).models.developer_s.model, 'gpt-6.2-sol');
  });
});

test('one foreign model for the run fills the roles and leaves research with the session vendor; an unknown name is refused', async () => {
  await withDir(async (root, modelsCachePath) => {
    const all = call('models.mjs', { runtime: 'claude', runDir: root, all: 'sol', modelsCachePath });
    assert.deepEqual([all.models.research_m.model, all.models.developer_m.runtime, all.models.reviewer_ultra.model], ['opus', 'codex', 'gpt-6.2-sol']);
    assert.deepEqual(call('models.mjs', { runtime: 'claude', runDir: root, developer: 'opus high', modelsCachePath }).spawn_args.developer_xs, { model: 'opus', effort: 'high' });
    assert.deepEqual(call('models.mjs', { runtime: 'claude', runDir: root, reviewer: 'astro', modelsCachePath }), { ok: false, code: 'model_unknown', unknown: ['astro'] });
    for (const bad of [{}, { all: 'opus', reviewer: 'sol' }, { reviewer: '' }]) assert.equal(call('models.mjs', { runtime: 'claude', runDir: root, ...bad }).code, 'bad_args');
  });
});

// The stand-in logs its arguments and writes the Result on call number WRITE_ON.
const STAND_IN = `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.CALLS, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n');
const calls = fs.readFileSync(process.env.CALLS, 'utf8').trim().split('\\n').length;
console.log(JSON.stringify({ type: 'thread.started', [process.argv[1].endsWith('codex') ? 'thread_id' : 'session_id']: 'session-one' }));
if (process.env.FAIL) { console.error('not logged in'); process.exit(1); }
if (calls === Number(process.env.WRITE_ON)) fs.writeFileSync(process.env.RESULT, '{}');
`;

test('launch-role runs the role through the vendor CLI, reminds once, and names every failure', async () => {
  await withDir(async (root) => {
    const bin = join(root, 'bin');
    const workspace = join(root, 'workspace');
    await mkdir(bin); await mkdir(workspace);
    for (const cli of ['codex', 'claude']) { await writeFile(join(bin, cli), STAND_IN); await chmod(join(bin, cli), 0o755); }
    const packet = join(root, 'packet.json');
    await writeFile(packet, JSON.stringify({ assignment_id: 'a1', role: 'code-reviewer' }));
    const RESULT = join(root, 'result-a1.json');
    const CALLS = join(root, 'calls');
    const codex = { cli: 'codex', model: 'gpt-6.3-astra', effort: 'high', phrase: null };
    const go = async (launch, env) => {
      await rm(RESULT, { force: true }); await rm(CALLS, { force: true });
      const answer = call('launch-role.mjs', { launch, packet, workspace }, { PATH: `${bin}:${dirname(process.execPath)}`, CODEX_HOME: root, CALLS, RESULT, ...env });
      const calls = await readFile(CALLS, 'utf8').then((text) => text.trim().split('\n').map(JSON.parse), () => []);
      return { answer, calls };
    };

    const first = await go(codex, { WRITE_ON: '1' });
    assert.deepEqual(first.answer, { ok: true, runtime: 'codex', session_id: 'session-one', log: `${packet}.log`, result: RESULT });
    assert.equal(first.calls.length, 1);
    assert.ok(first.calls[0].cwd.endsWith('/workspace'));
    const args = first.calls[0].args.join(' ');
    for (const part of ['-m gpt-6.3-astra', 'model_reasoning_effort="high"', '-s workspace-write', 'skills/code-reviewer/SKILL.md', `@${packet}`]) assert.ok(args.includes(part), part);

    // The user's own sandbox choice stands.
    await writeFile(join(root, 'config.toml'), 'sandbox_mode = "read-only"\n[other]\n');
    assert.ok(!(await go(codex, { WRITE_ON: '1' })).calls[0].args.includes('-s'));

    const reminded = await go({ cli: 'claude', model: 'opus', effort: null, phrase: 'think hard' }, { WRITE_ON: '2' });
    assert.equal(reminded.answer.ok, true);
    assert.equal(reminded.calls.length, 2);
    assert.ok(reminded.calls[0].args[1].endsWith('think hard'));
    assert.ok(reminded.calls[1].args.join(' ').includes('--resume session-one'));

    assert.equal((await go(codex, { WRITE_ON: '9' })).answer.code, 'result_missing');
    const failed = await go(codex, { FAIL: '1' });
    assert.deepEqual([failed.answer.code, failed.answer.exit, failed.calls.length], ['cli_failed', 1, 1]);
    assert.ok(failed.answer.error_tail.includes('not logged in'));
    assert.equal((await go(codex, { PATH: root })).answer.code, 'cli_unavailable');
    assert.equal(call('launch-role.mjs', { launch: codex, packet: join(root, 'absent'), workspace }).code, 'bad_args');
  });
});
