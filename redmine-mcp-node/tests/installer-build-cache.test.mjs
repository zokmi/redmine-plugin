import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildDeployment } from '../test-support/installer-build.mjs';

test('installer fixture reuses only complete builds with the same staged inputs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rm-fixture-build-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const cache = join(root, 'cache');
  let deployments = 0, builds = 0;
  async function stage(changes = {}) {
    const dir = join(root, String(++deployments));
    await mkdir(join(dir, 'src'), {recursive:true});
    const inputs = {'src/cli.ts':'cli', 'src/supervisor.ts':'supervisor', 'package.json':'{}', 'package-lock.json':'{}', 'tsconfig.json':'{}', ...changes};
    for (const [name, value] of Object.entries(inputs)) await writeFile(join(dir, name), value);
    return dir;
  }
  async function run(dir, fail = false) {
    return buildDeployment(dir, cache, async () => {
      ++builds;
      await mkdir(join(dir, 'dist'));
      await writeFile(join(dir, 'dist', 'cli.js'), await readFile(join(dir, 'src', 'cli.ts')));
      if (fail) throw Error('compiler failed');
      await writeFile(join(dir, 'dist', 'supervisor.js'), 'supervisor');
    });
  }
  await assert.rejects(run(await stage(), true), /compiler failed/);
  const first = await stage();
  assert.equal(await run(first), 'built');
  await writeFile(join(first, 'dist', 'cli.js'), 'first deployment changed');
  const second = await stage();
  assert.equal(await run(second), 'restored');
  assert.equal(await readFile(join(second, 'dist', 'cli.js'), 'utf8'), 'cli');
  assert.equal(builds, 2);
  for (const name of ['src/cli.ts','tsconfig.json','package.json','package-lock.json']) {
    assert.equal(await run(await stage({[name]:'changed'})), 'built', name);
  }
  await assert.rejects(run(await stage({'src/cli.ts':'bad'}), true), /compiler failed/);
  assert.equal(await run(await stage()), 'restored');
  await rm(join(cache, 'dist', 'supervisor.js'));
  const repaired = await stage();
  assert.equal(await run(repaired), 'built');
  assert.equal(await readFile(join(repaired, 'dist', 'supervisor.js'), 'utf8'), 'supervisor');
});
