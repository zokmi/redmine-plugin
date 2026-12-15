import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const checker = fileURLToPath(new URL('../../scripts/check-plugin-release.mjs', import.meta.url));
const {version} = JSON.parse(readFileSync(new URL('../package.json', import.meta.url),'utf8'));
const check = tag => spawnSync(process.execPath,[checker,tag],{encoding:'utf8',windowsHide:true});

test('release checker accepts the current package and detects mismatched stable and RC versions',()=>{
  const current = check('v' + version);
  assert.equal(current.status,0,current.stderr);
  for (const tag of ['v1.0.0','v1.0.1','v1.0.0-rc.1','v1.0.0-rc.3','v1.0.0-rc.12']) {
    if (tag === 'v' + version) continue;
    const other = check(tag);
    assert.equal(other.status,1);
    assert.match(other.stderr,/AssertionError.*plugin\.json/);
  }
});

test('reject malformed release and candidate tags before comparing manifests',()=>{
  for (const tag of ['1.0.0','v01.0.0','v1.0.0-rc','v1.0.0-rc.0','v1.0.0-rc.01','v1.0.0-rc.1-extra']) {
    const result = check(tag);
    assert.equal(result.status,1,tag);
    assert.match(result.stderr,/Expected vMAJOR/);
  }
});
