import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readDeploymentConfig } from './deployment-config.mjs';
test('deployment targets come entirely from environment variables', () => {
  for (const project of ['my-openai-proxy','another-project']) {
    assert.deepEqual(readDeploymentConfig({EDGEONE_PROJECT_NAME:project,PROXY_ORIGIN:`https://${project}.example.com/`}),{project,origin:`https://${project}.example.com`});
  }
});
test('missing or unsafe deployment targets are rejected before deployment', () => {
  for (const origin of [undefined,'','http://example.com','https://user:pass@example.com','https://example.com/v1','https://example.com/?x=1','https://example.com/#x']) {
    assert.throws(()=>readDeploymentConfig({EDGEONE_PROJECT_NAME:'proxy',PROXY_ORIGIN:origin}));
  }
  for (const project of [undefined,'','--option','has spaces']) {
    assert.throws(()=>readDeploymentConfig({EDGEONE_PROJECT_NAME:project,PROXY_ORIGIN:'https://proxy.example.com'}));
  }
});
