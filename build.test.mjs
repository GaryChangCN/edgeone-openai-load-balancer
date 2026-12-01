import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const cwd = fileURLToPath(new URL('.', import.meta.url));
test('deployment injects secrets only into the server bundle and exposes the expected revision', async () => {
  const token = 'fake-build-test-token';
  const key = 'fake-build-test-upstream';
  const env = {...process.env, OPENAI_API_KEYS_JSON:JSON.stringify([{id:'key-4',key,group:'org-4',enabled:true}]),PROXY_TOKEN:token,GITHUB_SHA:'test-revision'};
  execFileSync(process.execPath,['build.mjs'],{cwd,env,stdio:'pipe'});
  const root = new URL('./build-global-quota/',import.meta.url);
  assert.deepEqual(readdirSync(root).sort(),['cloud-functions','edgeone.json','index.html']);
  for (const filename of ['index.html','edgeone.json']) {
    const content=readFileSync(new URL(filename,root),'utf8');
    assert.ok(!content.includes(token) && !content.includes(key));
  }
  const {default:handler}=await import(new URL('cloud-functions/[[path]].js',root));
  const health=await handler({request:new Request('https://proxy/health')});
  assert.equal((await health.json()).configured,true);
  assert.equal(health.headers.get('x-proxy-revision'),'test-revision');
  assert.equal((await handler({request:new Request('https://proxy/v1/models')})).status,401);
  const auth=await handler({request:new Request('https://proxy/unsupported',{headers:{authorization:`Bearer ${token}`}})});
  assert.equal(auth.status,404);
  const missing=spawnSync(process.execPath,['build.mjs'],{cwd,env:{...process.env,OPENAI_API_KEYS_JSON:'',PROXY_TOKEN:''},encoding:'utf8'});
  assert.notEqual(missing.status,0);
  execFileSync(process.execPath,['build.mjs','--check'],{cwd,env,stdio:'pipe'});
  const bundle=readFileSync(new URL('cloud-functions/[[path]].js',root),'utf8');
  assert.ok(!bundle.includes(token) && !bundle.includes(key));
});
