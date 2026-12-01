import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readConfig } from './config.mjs';
const pool = [1,2,3,4].map(n => ({id:`key-${n}`,key:`fake-${n}`,group:`org-${n}`,enabled:true}));
const env = keys => ({ OPENAI_API_KEYS_JSON: JSON.stringify(keys), PROXY_TOKEN: 'fake-proxy-token' });
test('unconfigured runtime fails closed and production build requires secrets', () => {
  assert.deepEqual(readConfig({}), {keys:[],token:''});
  assert.throws(() => readConfig({}, {required:true}));
});
test('configuration preserves stable quota groups and arbitrary pool size', () => {
  assert.deepEqual(readConfig(env(pool)).keys, pool);
  const five = [...pool,{id:'key-5',key:'fake-5',group:'org-4',enabled:true}];
  assert.deepEqual(readConfig(env(five)).keys, five);
});
test('invalid, duplicate, placeholder and disabled-only configurations are rejected without values', () => {
  for (const keys of [null, [], {}, [null], [{...pool[0],enabled:'true'}], [pool[0],pool[0]], [pool[0],{...pool[1],key:pool[0].key}], [{...pool[0],key:'sk-REPLACE_ME'}], [{...pool[0],group:''}], pool.map(k=>({...k,enabled:false}))]) {
    assert.throws(() => readConfig(env(keys)), e => !e.message.includes('fake-') && e.message.startsWith('Invalid secrets:'));
  }
  assert.throws(() => readConfig({OPENAI_API_KEYS_JSON:'private-invalid-json',PROXY_TOKEN:'private-token'}), e=>!e.message.includes('private-'));
});
