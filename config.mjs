// Never include environment values in validation errors or logs.
export function readConfig(env = {}, { required = false } = {}) {
  const raw = env.OPENAI_API_KEYS_JSON;
  const token = env.PROXY_TOKEN || '';
  if (!raw && !token && !required) return { keys: [], token: '' };
  const fail = () => { throw new Error('Invalid secrets: check OPENAI_API_KEYS_JSON and PROXY_TOKEN against the README.'); };
  let keys;
  try { keys = JSON.parse(raw); } catch { fail(); }
  if (!Array.isArray(keys) || !keys.length || typeof token !== 'string' || !token.trim() || /\s|REPLACE/.test(token)) fail();
  const ids = new Set(), values = new Set();
  for (const k of keys) {
    if (!k || typeof k !== 'object' || Array.isArray(k)) fail();
    if (Object.keys(k).some(name => !['id', 'key', 'group', 'enabled'].includes(name))) fail();
    if (typeof k.id !== 'string' || !/^[\w-]{1,64}$/.test(k.id) || ids.has(k.id)) fail();
    if (typeof k.group !== 'string' || !/^[\w-]{1,64}$/.test(k.group)) fail();
    if (typeof k.key !== 'string' || !k.key.trim() || /\s|REPLACE/.test(k.key) || values.has(k.key)) fail();
    if (typeof k.enabled !== 'boolean') fail();
    ids.add(k.id); values.add(k.key);
  }
  if (!keys.some(k => k.enabled)) fail();
  return { keys, token };
}
