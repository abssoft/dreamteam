import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

test('stops the exact tree and reports failures without requiring lsd', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dt-lsd-'));
  const bin = join(dir, 'lsd');
  const log = join(dir, 'calls');
  const module = pathToFileURL(join(process.cwd(), 'skills/project-manager/scripts/lib/lsd.mjs')).href;
  const run = () => execFileSync(process.execPath, ['--input-type=module', '-e', `import { stopLsd } from ${JSON.stringify(module)}; console.log(JSON.stringify(stopLsd('/tree with spaces')))`], { env: { ...process.env, PATH: dir, LSD_TEST_LOG: log }, encoding: 'utf8' }).trim();
  try {
    assert.equal(run(), 'null');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Where a symbol is declared"; else printf "%s\\n" "$2" > "$LSD_TEST_LOG"; fi\n');
    await chmod(bin, 0o755);
    assert.equal(run(), 'null');
    assert.equal(await readFile(log, 'utf8'), '/tree with spaces\n');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Where a symbol is declared"; else echo "Server is not running" >&2; exit 3; fi\n');
    assert.equal(run(), 'null');
    await writeFile(bin, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Where a symbol is declared"; else exit 1; fi\n');
    assert.equal(run(), '"lsd_stop_failed"');
    await writeFile(bin, '#!/bin/sh\necho "unrelated lsd"\n');
    assert.equal(run(), 'null');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
