import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
// The only shell-only workflows: pinned exact bytes; all others still require Node 26.
const reviewedShellOnly = Object.freeze({
  'p0-dispatch-latency-canary.yml': '5c10a65aeee1b0dadfbc474ea7ae16a08288f5ec55de6992ea16b1d1677e51dc',
  'p0-schedule-latency-canary.yml': '16c444cd5726eb963b679a0c9453c28f9db6edbf1ebbd2f7babb639efa5e09b8'
});
const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
test('runtime major is bounded and consistent with quality-gate CI', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(pkg.engines.node, '>=26.13.1 <27');
  assert.equal(lock.packages[''].engines.node, pkg.engines.node);
  const ci = read('.github/workflows/ci.yml');
  const versions = [...ci.matchAll(/node-version:\s*'([^']+)'/g)].map(m => m[1]);
  assert.ok(versions.length >= 2);
  assert.ok(versions.every(version => version === '26'));
  for(const name of readdirSync(new URL('.github/workflows/',root)).filter(x=>x.endsWith('.yml'))){
    const workflow=read('.github/workflows/'+name);
    if(Object.hasOwn(reviewedShellOnly,name)){
      assert.equal(createHash('sha256').update(workflow).digest('hex'),reviewedShellOnly[name],name);
      assert.equal((workflow.match(/^\s+run:/gm)||[]).length,1,name);
      assert.match(workflow,/^        run: 'true'$/m,name);
      assert.doesNotMatch(workflow,/\buses:|\bnode-version:|\bsecrets\b/,name);
      continue;
    }
    const setups=[...workflow.matchAll(/node-version:\s*'([^']+)'\n\s*check-latest: true/g)];
    assert.ok(setups.length>0,name);assert.ok(setups.every(m=>m[1]==='26'),name);
  }
});
test('Blueprint retains locked no-lifecycle installation, gates and HTTP health path', () => {
  const yaml = read('render.yaml');
  assert.match(yaml, /buildCommand: npm ci --ignore-scripts --no-audit --no-fund && npm run check && npm test/);
  assert.match(yaml, /healthCheckPath: \/api\/health/);
  assert.match(yaml, /startCommand: npm start/);
});
