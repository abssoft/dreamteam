// Finished items of the file tracker move into git: the adapter's `archive`
// operation and deliver's `documents` mode together, over real repositories.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const adapterPath = join(process.cwd(), 'skills', 'tracker', 'scripts', 'adapter.mjs');
const deliverPath = join(process.cwd(), 'skills', 'project-manager', 'scripts', 'deliver.mjs');
const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const deliver = (args) => JSON.parse(execFileSync(process.execPath, [deliverPath, JSON.stringify(args)], { encoding: 'utf8' }));

async function withProject(fn) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dt-archive-')));
  const repo = join(root, 'repo');
  try {
    git(root, ['init', '-q', '--initial-branch=main', repo]);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    fs.writeFileSync(join(repo, '.gitignore'), '.dreamteam/\n');
    fs.writeFileSync(join(repo, 'code.txt'), 'base\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-q', '-m', 'base']);
    const bare = join(root, 'origin.git');
    git(root, ['clone', '-q', '--bare', repo, bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
    const store = join(repo, '.dreamteam', 'tasks');
    const call = (operation, input, primary = repo) => JSON.parse(spawnSync(process.execPath, [adapterPath, '--root', join(primary, '.dreamteam', 'tasks'), '--prefix', 'PRJ', '--repo', primary, '--base', 'main', operation, JSON.stringify(input)], { encoding: 'utf8' }).stdout);
    await fn({ root, repo, bare, store, call });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a delivered item leaves the store only when the base holds it, stays readable, and reopens on a write', async () => {
  await withProject(({ root, repo, bare, store, call }) => {
    const description = join(root, 'description.md');
    fs.writeFileSync(description, '🖼️ Макет: shot.png — preview');
    call('create', { title: 'Родитель', description });
    call('create', { title: 'Часть', parent: 'PRJ-1' });
    call('create', { title: 'Другая' });
    fs.writeFileSync(join(root, 'shot.png'), 'png');
    call('attach', { key: 'PRJ-1', files: [join(root, 'shot.png')] });
    const tree = join(root, 'tree');
    git(repo, ['worktree', 'add', '-q', '-b', 'PRJ-1', tree]);
    call('close', { key: 'PRJ-2' });
    assert.deepEqual(call('archive', { key: 'PRJ-1', workspace: tree }), { ok: true, copied: [], paths: [], removed: [], malformed: [] }, 'a finished child waits for its parent');
    call('close', { key: 'PRJ-1' });
    call('close', { key: 'PRJ-3' });
    const copy = call('archive', { key: 'PRJ-1', workspace: tree });
    assert.deepEqual(copy.copied, ['PRJ-1', 'PRJ-2'], 'the parent with its children, no other item');
    assert.deepEqual(copy.paths, ['docs/prd/PRJ-1.md', 'docs/prd/PRJ-1.attachments/shot.png', 'docs/prd/PRJ-2.md']);
    assert.equal(deliver({ mode: 'commit', workspace: tree, key: 'PRJ-1', base: 'main', paths: ['docs/prd'], message: 'PRJ-1 PRD' }).committed, true);
    assert.deepEqual(call('archive', { workspace: null }).removed, [], 'nothing goes before the merge');
    assert.equal(deliver({ mode: 'merge', workspace: repo, key: 'PRJ-1', base: 'main' }).pushed, true);
    assert.deepEqual(call('archive', { workspace: null }).removed, ['PRJ-1', 'PRJ-2']);
    assert.deepEqual(fs.readdirSync(store).sort(), ['PRJ-3.md']);

    const resolved = call('resolve', { key: 'PRJ-1', dir: join(root, 'run'), self: true, attachments: true });
    assert.deepEqual([resolved.target.kind, resolved.target.stage, resolved.children.list.length], ['parent', 'done', 1]);
    assert.deepEqual(resolved.media, [{ path: join(repo, 'docs', 'prd', 'PRJ-1.attachments', 'shot.png'), name: 'shot.png' }]);
    assert.equal(call('list', {}).items.length, 3);

    // Another machine: a fresh clone sees the archive and does not reuse its numbers.
    const clone = join(root, 'clone');
    git(root, ['clone', '-q', bare, clone]);
    assert.equal(call('create', { title: 'Новая' }, clone).key, 'PRJ-3');
    assert.equal(call('resolve', { key: 'PRJ-2', dir: join(root, 'run2') }, clone).parent.key, 'PRJ-1');
    // A primary checkout parked before the archive still counts the base's keys.
    git(repo, ['checkout', '-q', '-b', 'old', 'main~1']);
    fs.rmSync(join(store, 'PRJ-3.md'));
    assert.equal(call('create', { title: 'Новая' }).key, 'PRJ-3');
    git(repo, ['checkout', '-q', 'main']);

    fs.writeFileSync(join(root, 'note.md'), 'Вернулись к задаче\n');
    assert.equal(call('comment', { key: 'PRJ-1', comment: join(root, 'note.md') }).posted, true);
    assert.deepEqual(fs.readdirSync(store).sort(), ['PRJ-1.attachments', 'PRJ-1.md', 'PRJ-3.md']);
    assert.equal(git(repo, ['status', '--porcelain']), '', 'the committed copy is not edited');
    assert.deepEqual(call('archive', { workspace: null }).removed, [], 'a changed item is not dropped');
  });
});

test('mode documents commits the archive on the base past uncommitted work and pushes it', async () => {
  await withProject(({ root, repo, bare, call }) => {
    for (const title of ['Первая', 'Вторая', 'Открытая']) call('create', { title });
    call('close', { key: 'PRJ-1' });
    call('close', { key: 'PRJ-2' });
    fs.writeFileSync(join(repo, 'code.txt'), 'unstaged\n');
    fs.writeFileSync(join(repo, 'staged.txt'), 'staged\n');
    git(repo, ['add', 'staged.txt']);
    const before = git(repo, ['status', '--porcelain']);
    const source = join(root, 'archive');
    assert.equal(deliver({ mode: 'documents', workspace: repo, source, base: 'main' }).code, 'nothing_to_archive');
    assert.deepEqual(call('archive', { workspace: source }).copied, ['PRJ-1', 'PRJ-2']);
    const done = deliver({ mode: 'documents', workspace: repo, source, base: 'main' });
    assert.deepEqual([done.ok, done.committed, done.pushed, done.branch], [true, true, true, 'main'], JSON.stringify(done));
    assert.equal(git(repo, ['show', '--format=', '--name-only', 'HEAD']), 'docs/prd/PRJ-1.md\ndocs/prd/PRJ-2.md');
    assert.equal(git(repo, ['log', '-1', '--format=%B']), 'PRD завершённых задач (2)\n\nPRJ-1, PRJ-2');
    assert.equal(git(repo, ['status', '--porcelain']), before, 'uncommitted work is untouched');
    assert.equal(git(bare, ['rev-parse', 'main']), done.head);
    assert.deepEqual(call('archive', { workspace: null }).removed, ['PRJ-1', 'PRJ-2']);
    assert.equal(deliver({ mode: 'documents', workspace: repo, source, base: 'main' }).committed, false, 'a repeat makes no empty commit');
    git(repo, ['stash', '-q']);
    git(repo, ['checkout', '-q', '-b', 'other']);
    assert.equal(deliver({ mode: 'documents', workspace: repo, source, base: 'main' }).code, 'not_on_base');
  });
});

test('mode documents under delivery branch leaves the base alone and keeps the items until a human merges', async () => {
  await withProject(({ root, repo, call }) => {
    call('create', { title: 'Первая' });
    call('close', { key: 'PRJ-1' });
    const base = git(repo, ['rev-parse', 'main']);
    const run = (name) => { call('archive', { workspace: join(root, name) }); return deliver({ mode: 'documents', workspace: repo, source: join(root, name), base: 'main', delivery: 'branch' }); };
    const first = run('a');
    assert.deepEqual([first.committed, first.pushed, first.branch], [true, false, 'prd-archive']);
    assert.equal(git(repo, ['rev-parse', 'main']), base);
    assert.deepEqual(call('archive', { workspace: null }).removed, []);
    call('create', { title: 'Вторая' });
    call('close', { key: 'PRJ-2' });
    run('b');
    assert.equal(git(repo, ['rev-parse', 'prd-archive~1']), first.head, 'an unmerged archive branch is continued');
    git(repo, ['merge', '-q', '--no-ff', '-m', 'archive', 'prd-archive']);
    assert.deepEqual(call('archive', { workspace: null }).removed, ['PRJ-1', 'PRJ-2']);
    git(repo, ['checkout', '-q', 'prd-archive']);
    assert.equal(deliver({ mode: 'documents', workspace: repo, source: join(root, 'a'), base: 'main', delivery: 'branch' }).code, 'documents_branch_checked_out');
  });
});

test('a later archive keeps the documents the base already holds', async () => {
  await withProject(({ root, repo, store, call }) => {
    const archive = (name) => { call('archive', { workspace: join(root, name) }); deliver({ mode: 'documents', workspace: repo, source: join(root, name), base: 'main' }); call('archive', { workspace: null }); };
    fs.writeFileSync(join(root, 'shot[1].png'), 'png');
    const description = join(root, 'description.md');
    fs.writeFileSync(description, '🖼️ Макет: shot[1].png — preview');
    call('create', { title: 'Первая', description });
    call('attach', { key: 'PRJ-1', files: [join(root, 'shot[1].png')] });
    const sources = ['brief.pdf', 'input.docx', 'data.xlsx', 'photo.png', 'source.zip'];
    for (const name of sources) fs.writeFileSync(join(root, name), name);
    call('attach', { key: 'PRJ-1', files: sources.map((name) => join(root, name)) });
    call('close', { key: 'PRJ-1' });
    archive('a');
    call('create', { title: 'Вторая' });
    call('close', { key: 'PRJ-2' });
    archive('b');
    for (const name of sources) {
      assert.equal(fs.readFileSync(join(store, 'PRJ-1.attachments', name), 'utf8'), name);
    }
    assert.equal(git(repo, ['ls-files', 'docs/prd']), 'docs/prd/PRJ-1.attachments/shot[1].png\ndocs/prd/PRJ-1.md\ndocs/prd/PRJ-2.md');
  });
});

test('archive neither overwrites uncommitted documents nor drops an item the primary shows differently', async () => {
  await withProject(({ root, repo, store, call }) => {
    call('create', { title: 'Первая' });
    call('close', { key: 'PRJ-1' });
    call('archive', { workspace: join(root, 'a') });
    deliver({ mode: 'documents', workspace: repo, source: join(root, 'a'), base: 'main' });
    const document = join(repo, 'docs', 'prd', 'PRJ-1.md');
    fs.writeFileSync(document, 'hand edit\n');
    const refused = call('archive', { workspace: repo });
    assert.deepEqual([refused.ok, refused.code], [false, 'workspace_conflict']);
    assert.equal(fs.readFileSync(document, 'utf8'), 'hand edit\n');
    assert.deepEqual(call('archive', { workspace: null }).removed, []);
    assert.deepEqual(fs.readdirSync(store), ['PRJ-1.md']);
  });
});

test('a rerun pushes the archive commit a rejected push left on the base', async () => {
  await withProject(({ root, repo, bare, call }) => {
    const hook = join(bare, 'hooks', 'pre-receive');
    call('create', { title: 'Первая' });
    call('close', { key: 'PRJ-1' });
    call('archive', { workspace: join(root, 'a') });
    fs.writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const rejected = deliver({ mode: 'documents', workspace: repo, source: join(root, 'a'), base: 'main' });
    assert.equal(rejected.code, 'push_rejected');
    fs.rmSync(hook);
    assert.deepEqual(call('archive', { workspace: join(root, 'b') }).copied, []);
    const retried = deliver({ mode: 'documents', workspace: repo, source: join(root, 'b'), base: 'main' });
    assert.deepEqual([retried.ok, retried.pushed], [true, true], JSON.stringify(retried));
    assert.equal(git(bare, ['rev-parse', 'main']), rejected.head);
  });
});
