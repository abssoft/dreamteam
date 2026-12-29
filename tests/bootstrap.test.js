// The DreamTeam half of the startup probe: the role-model table and the
// launcher parameters a dispatcher copies verbatim, and the project profile
// read into a policy with the tracker check. Codex support is verified
// against a models_cache.json fixture; the Claude ladder needs none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readFile, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scriptPath = join(process.cwd(), 'skills', 'project-manager', 'scripts', 'bootstrap.mjs');
const DEVELOPER_ROWS = ['xs', 's', 'm', 'l', 'xl'].map((size) => `developer_${size}`);
const REVIEWER_ROWS = [1, 2, 3, 4, 5].map((level) => `reviewer_depth_${level}`);
const RESEARCH_ROWS = ['xs', 's', 'm', 'l', 'xl'].map((size) => `research_${size}`);
const LAUNCH_ROWS = [...DEVELOPER_ROWS, 'developer_ultra', ...REVIEWER_ROWS, 'reviewer_ultra'];
const ROWS = ['research', ...RESEARCH_ROWS, 'research_ultra', ...LAUNCH_ROWS];

const probe = (args) => JSON.parse(execFileSync(process.execPath, [scriptPath, JSON.stringify(args)], { encoding: 'utf8' }));
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function withDir(fn) {
  const root = await mkdtemp(join(tmpdir(), 'dt-bootstrap-'));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function repo(root, profile) {
  const dir = join(root, 'repo');
  await mkdir(dir, { recursive: true });
  git(dir, ['init', '-q', '--initial-branch=main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  await mkdir(join(dir, 'docs'));
  await writeFile(join(dir, 'docs', 'terms.md'), '# Terms\n');
  await writeFile(join(dir, '.gitignore'), '.worktrees/\n.dreamteam/\n');
  if (profile) await writeFile(join(dir, 'dreamteam.json'), JSON.stringify(profile));
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

const levels = (...efforts) => efforts.map((effort) => ({ effort }));
const CACHE_MODELS = [
  { slug: 'gpt-6.1-sol', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
  { slug: 'gpt-6.1-terra', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
  { slug: 'gpt-6.3-astra', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
  { slug: 'gpt-5.5', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh') },
  { slug: 'gpt-6.2-sol', supported_reasoning_levels: levels('low', 'medium', 'high', 'xhigh', 'max', 'ultra') },
];
async function writeCache(root, models) {
  const path = join(root, 'models_cache.json');
  await writeFile(path, JSON.stringify({ models }));
  return path;
}

test('--usage prints the contract; bad arguments are data, never a crash', async () => {
  assert.ok(execFileSync(process.execPath, [scriptPath, '--usage'], { encoding: 'utf8' }).startsWith('bootstrap.mjs — '));
  assert.equal(probe({ runtime: 'gemini', projectRoot: '/' }).code, 'bad_args');
  assert.equal(JSON.parse(execFileSync(process.execPath, [scriptPath, 'nope'], { encoding: 'utf8' })).code, 'bad_args');
});

test('claude default resolves development and research by size on sonnet then opus, ultra only on the ultra rows', async () => {
  await withDir(async (root) => {
    const result = probe({ runtime: 'claude', projectRoot: root });
    assert.equal(result.ok, true);
    assert.equal(result.models.source, 'default_ceiling');
    assert.deepEqual(result.models.research, { model: 'opus', effort: 'think' });
    assert.deepEqual(DEVELOPER_ROWS.map((row) => result.models[row]), [
      { model: 'sonnet', effort: null }, { model: 'sonnet', effort: 'think' }, { model: 'sonnet', effort: 'think hard' }, { model: 'opus', effort: 'think hard' }, { model: 'opus', effort: 'think harder' },
    ]);
    assert.deepEqual(result.models.developer_ultra, { model: 'opus', effort: 'ultracode' });
    assert.deepEqual(REVIEWER_ROWS.map((row) => result.models[row]), [
      { model: 'sonnet', effort: null }, { model: 'sonnet', effort: 'think hard' }, { model: 'opus', effort: null }, { model: 'opus', effort: 'think hard' }, { model: 'opus', effort: 'think harder' },
    ]);
    assert.deepEqual(result.models.reviewer_ultra, { model: 'opus', effort: 'ultrathink' });
    assert.deepEqual(Object.keys(result.spawn_args), LAUNCH_ROWS);
    for (const row of LAUNCH_ROWS) assert.deepEqual(result.spawn_args[row], { model: result.models[row].model });
    const override = probe({ runtime: 'claude', projectRoot: root, model: 'sonnet' });
    assert.equal(override.models.source, 'override');
    for (const row of ROWS) assert.equal(override.models[row].model, 'sonnet');
    assert.equal(probe({ runtime: 'claude', projectRoot: root, model: 42 }).models.source, 'default_ceiling');
  });
});

test('codex default runs developer rows on gpt-6.2-sol then astra by size, research on gpt-6.2-sol, review on gpt-6.1-terra, astra at depth 5 and ultra', async () => {
  await withDir(async (root) => {
    const cache = await writeCache(root, CACHE_MODELS);
    const result = probe({ runtime: 'codex', projectRoot: root, modelsCachePath: cache });
    assert.equal(result.models.warning_reason, null);
    const ladder = ['medium', 'medium', 'high', 'xhigh', 'xhigh'];
    assert.deepEqual(DEVELOPER_ROWS.map((row) => result.models[row]), [
      { model: 'gpt-6.2-sol', effort: 'medium' }, { model: 'gpt-6.2-sol', effort: 'high' }, { model: 'gpt-6.3-astra', effort: 'medium' }, { model: 'gpt-6.3-astra', effort: 'high' }, { model: 'gpt-6.3-astra', effort: 'xhigh' },
    ]);
    assert.deepEqual(RESEARCH_ROWS.map((row) => result.models[row]), ladder.map((effort) => ({ model: 'gpt-6.2-sol', effort })));
    assert.deepEqual(REVIEWER_ROWS.map((row) => result.models[row]), [
      { model: 'gpt-6.1-terra', effort: 'medium' }, { model: 'gpt-6.1-terra', effort: 'high' }, { model: 'gpt-6.1-terra', effort: 'xhigh' }, { model: 'gpt-6.1-terra', effort: 'xhigh' }, { model: 'gpt-6.3-astra', effort: 'xhigh' },
    ]);
    assert.deepEqual(result.models.reviewer_ultra, { model: 'gpt-6.3-astra', effort: 'ultra' });
    assert.deepEqual(result.spawn_args.developer_ultra, { fork_turns: 'none', model: 'gpt-6.3-astra', reasoning_effort: 'ultra' });
    // An override clamps to the model's levels; a missing default blocks the affected row.
    const clamped = probe({ runtime: 'codex', projectRoot: root, model: 'gpt-5.5', modelsCachePath: cache });
    assert.deepEqual([clamped.models.developer_ultra.effort, clamped.models.developer_m.effort], ['xhigh', 'medium']);
    const blocked = probe({ runtime: 'codex', projectRoot: root, modelsCachePath: await writeCache(root, [CACHE_MODELS[3]]) });
    assert.equal(blocked.models.warning_reason, 'ceiling_not_in_models_cache');
    assert.equal(blocked.spawn_args.developer_ultra, undefined);
    assert.deepEqual(blocked.models.developer_ultra.error, { code: 'ceiling_not_in_models_cache', model: 'gpt-6.3-astra' });
    assert.equal(blocked.models.research.error.code, 'ceiling_not_in_models_cache');
    const fallbackCache = await writeCache(root, [
      ...CACHE_MODELS.filter((entry) => entry.slug !== 'gpt-6.3-astra'),
      { slug: 'gpt-6.2-astra', supported_reasoning_levels: levels('medium', 'high', 'xhigh', 'ultra') },
    ]);
    const fallback = probe({ runtime: 'codex', projectRoot: root, modelsCachePath: fallbackCache });
    assert.equal(fallback.models.warning_reason, null);
    assert.deepEqual(fallback.models.developer_ultra, { model: 'gpt-6.2-astra', effort: 'ultra' });
    assert.deepEqual(fallback.models.reviewer_depth_5, { model: 'gpt-6.2-astra', effort: 'xhigh' });
    const unknown = probe({ runtime: 'codex', projectRoot: root, model: 'gpt-9-future', modelsCachePath: cache });
    assert.equal(unknown.models.warning_reason, 'override_not_in_models_cache');
    assert.equal(probe({ runtime: 'codex', projectRoot: root, modelsCachePath: join(root, 'absent.json') }).models.reviewer_depth_5.model, 'gpt-6.3-astra');
  });
});

test('codex override takes a family alias — the newest selectable model — and an effort clamped to its levels', async () => {
  await withDir(async (root) => {
    const cache = await writeCache(root, [
      ...CACHE_MODELS,
      { slug: 'gpt-6.10-astra', visibility: 'list', supported_reasoning_levels: levels('low', 'medium', 'high') },
      { slug: 'gpt-7-terra', visibility: 'hide', supported_reasoning_levels: levels('low') },
    ]);
    const run = (model, modelsCachePath = cache) => probe({ runtime: 'codex', projectRoot: root, model, modelsCachePath }).models;
    for (const [names, slug] of [[['astra', 'астра', 'Astra'], 'gpt-6.10-astra'], [['sol', 'сол', 'cол'], 'gpt-6.2-sol'], [['terra', 'терра'], 'gpt-6.1-terra']]) {
      for (const name of names) {
        const models = run(name);
        assert.deepEqual([models.source, models.warning_reason], ['override', null]);
        for (const row of ROWS) assert.equal(models[row].model, slug, name);
      }
    }
    // Without an effort the rows keep their own ladder.
    assert.deepEqual([run('sol').developer_xs.effort, run('sol').developer_ultra.effort], ['medium', 'ultra']);
    for (const [value, effort] of [['sol low', 'low'], ['sol mid', 'medium'], ['сол xhigh', 'xhigh'], ['terra ultra', 'ultra'], ['astra ultra', 'high'], ['gpt-5.5 ultra', 'xhigh']]) {
      const models = run(value);
      for (const row of ROWS) assert.equal(models[row].effort, effort, value);
    }
    const spawn = probe({ runtime: 'codex', projectRoot: root, model: 'sol high', modelsCachePath: cache }).spawn_args;
    assert.deepEqual(spawn.developer_xs, { fork_turns: 'none', model: 'gpt-6.2-sol', reasoning_effort: 'high' });
    // No readable cache: the newest of the family in the launch table.
    assert.deepEqual(run('astra high', join(root, 'absent.json')).developer_m, { model: 'gpt-6.3-astra', effort: 'high' });
  });
});

test('antigravity rows are invoke_subagent tiers: flash for small, pro for M–XL and depth 3–4, explicit choice at depth 5 and ultra', async () => {
  await withDir(async (root) => {
    const result = probe({ runtime: 'antigravity', projectRoot: root });
    assert.equal(result.ok, true);
    const tier = (row) => result.models[row].model;
    assert.deepEqual(DEVELOPER_ROWS.map(tier), ['flash', 'flash', 'pro', 'pro', 'pro']);
    assert.deepEqual(REVIEWER_ROWS.map(tier), ['flash', 'flash', 'pro', 'pro', null]);
    assert.deepEqual(RESEARCH_ROWS.map(tier), ['flash', 'flash', 'pro', 'pro', 'pro']);
    assert.deepEqual(['research', 'research_ultra', 'developer_ultra', 'reviewer_ultra'].map(tier), ['pro', null, null, null]);
    assert.ok(ROWS.every((row) => result.models[row].effort === null));
    assert.deepEqual(Object.keys(result.spawn_args).sort(), LAUNCH_ROWS.filter((row) => tier(row) !== null).sort());
    assert.deepEqual(result.spawn_args.developer_m, { Model: 'pro' });
    assert.equal(result.spawn_args.reviewer_ultra, undefined);
    assert.equal(result.models.reviewer_ultra.error.code, 'explicit_model_required');
    assert.deepEqual(probe({ runtime: 'antigravity', projectRoot: root, model: 'inherit' }).spawn_args.reviewer_ultra, { Model: 'inherit' });
    assert.deepEqual(probe({ runtime: 'antigravity', projectRoot: root, model: 'flash' }).spawn_args.developer_xl, { Model: 'flash' });
    await rm(result.run_dir, { recursive: true, force: true });
  });
});

test('the profile becomes the policy, rung by rung, with the tracker check and the terminology path', async () => {
  await withDir(async (root) => {
    const dir = await repo(root, { version: 1, tracker: { kind: 'file', prefix: 'PRJ' }, delivery: 'merge_push', references: { terminology: 'docs/terms.md' }, checks: ['npm test'], worktree: { root: '.worktrees' } });
    const result = probe({ runtime: 'claude', projectRoot: dir, key: 'PRJ-7', defaults: { base: 'develop', returns: 5 }, tracker: { kind: 'file', label: 'file-dispatcher' } });
    assert.equal(result.ok, true);
    assert.equal(result.version, JSON.parse(execFileSync('cat', ['package.json'], { encoding: 'utf8' })).version);
    assert.deepEqual(result.policy, { base: 'develop', delivery: 'merge_push', returns: 5, source: { base: 'adapter', delivery: 'profile', returns: 'adapter' } });
    assert.deepEqual(result.tracker, { declared: true, kind: 'file', prefix: 'PRJ', problems: [] });
    assert.deepEqual([result.profile.present, result.profile.checks, result.profile.worktree, result.profile.stage, result.profile.error], [true, true, true, false, null]);
    assert.equal(result.references.terminology, join(await realpath(dir), 'docs', 'terms.md'));
    assert.deepEqual(result.references_missing, []);
    assert.equal(result.repo.default_branch, 'main');
    // The checkout ignores .dreamteam/ → the workflow directory lives there and survives the run.
    const workflowDir = join(await realpath(dir), '.dreamteam', 'workflow', 'PRJ-7');
    assert.deepEqual(result.workflow, { root: join(await realpath(dir), '.dreamteam', 'workflow'), placement: 'repository', dir: workflowDir, journal: join(workflowDir, 'journal.md') });
    assert.ok(result.run_dir.startsWith(join(workflowDir, 'runs') + '/'));
    assert.equal(git(dir, ['status', '--porcelain']), '', 'nothing of the workflow directory is visible to git');
    assert.equal(typeof result.scripts.validate_profile, 'string');
    assert.ok(result.roles.present.includes('code-reviewer'));

    const wrong = probe({ runtime: 'claude', projectRoot: dir, key: 'SB-1', tracker: { kind: 'plane', label: 'plane-dispatcher' } });
    assert.deepEqual(wrong.tracker.problems, [
      'Профиль проекта объявляет трекер file с префиксом PRJ, а команда пришла из plane-dispatcher. Запусти задачу через её диспетчер или поправь блок tracker',
      'Ключ SB-1 не из проекта PRJ, который объявляет dreamteam.json',
    ]);

    const bare = await repo(join(root, 'two'), null);
    const none = probe({ runtime: 'claude', projectRoot: bare, key: 'PRJ-1' });
    assert.deepEqual(none.policy, { base: 'main', delivery: 'branch', returns: 2, source: { base: 'repository', delivery: 'dream-team', returns: 'dream-team' } });
    assert.deepEqual([none.profile.present, none.profile.checks, none.tracker.declared], [false, false, false]);
    assert.equal(none.workflow.placement, 'repository', 'the ignore rule decides, not the profile');

    // A checkout that does not ignore .dreamteam/ could stage the directory: the workflow falls back to the temp dir, same layout.
    const open = await repo(join(root, 'four'), null);
    await writeFile(join(open, '.gitignore'), '.worktrees/\n');
    git(open, ['commit', '-q', '-am', 'open']);
    const temp = probe({ runtime: 'claude', projectRoot: open, key: 'PRJ-9' });
    assert.equal(temp.workflow.placement, 'temp');
    assert.ok(!temp.run_dir.startsWith(await realpath(open)));
    assert.equal(temp.workflow.journal, join(temp.workflow.root, 'PRJ-9', 'journal.md'));
    assert.ok(temp.run_dir.startsWith(join(temp.workflow.root, 'PRJ-9', 'runs') + '/'));
    await rm(join(temp.workflow.root, 'PRJ-9'), { recursive: true, force: true });
    const keyless = probe({ runtime: 'claude', projectRoot: bare });
    // No key, no item to keep a journal for: the run stays in the temp dir even in an ignoring checkout.
    assert.deepEqual([keyless.workflow.placement, keyless.workflow.dir, keyless.workflow.journal], ['temp', null, null]);
    assert.ok(keyless.run_dir.includes(join('dream-team', 'no-key', 'runs')));
    await rm(keyless.run_dir, { recursive: true, force: true });

    const broken = await repo(join(root, 'three'), { version: 1, delivery: 'push' });
    const invalid = probe({ runtime: 'claude', projectRoot: broken, key: 'PRJ-1' });
    assert.equal(invalid.profile.error.code, 'profile_invalid');
    assert.equal(invalid.profile.error.key, 'delivery');
    assert.deepEqual(invalid.profile.error.detail, ['dreamteam.json: delivery принимает merge_push или branch, получено "push"']);
  });
});

test('the line is also written to run_dir/bootstrap.json, for a context that lost it', async () => {
  await withDir(async (root) => {
    const dir = await repo(root, { version: 1, checks: ['make check'] });
    const report = probe({ runtime: 'claude', projectRoot: dir, repo: dir, key: 'DT-1' });
    const saved = JSON.parse(await readFile(join(report.run_dir, 'bootstrap.json'), 'utf8'));
    assert.deepEqual(saved, report);
    await rm(report.run_dir, { recursive: true, force: true });
  });
});

test('an Antigravity install keeps plugin.json at the plugin root: the version is read from there', async () => {
  await withDir(async (root) => {
    const plugin = join(root, 'dream-team');
    await cp(join(process.cwd(), 'contracts'), join(plugin, 'contracts'), { recursive: true });
    await cp(join(process.cwd(), 'skills', 'project-manager'), join(plugin, 'skills', 'project-manager'), { recursive: true });
    await writeFile(join(plugin, 'plugin.json'), JSON.stringify({ name: 'dream-team', version: '9.8.7' }));
    const script = join(plugin, 'skills', 'project-manager', 'scripts', 'bootstrap.mjs');
    const report = JSON.parse(execFileSync(process.execPath, [script, JSON.stringify({ runtime: 'claude', projectRoot: root })], { encoding: 'utf8' }));
    assert.equal(report.ok, true);
    assert.equal(report.version, '9.8.7');
    await rm(report.run_dir, { recursive: true, force: true });
  });
});
