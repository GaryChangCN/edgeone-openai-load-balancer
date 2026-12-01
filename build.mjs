import { build } from 'esbuild';
import { mkdir, copyFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { readConfig } from './config.mjs';

const check = process.argv.includes('--check');
// CI and PR builds use fake credentials, even if the caller has secrets set.
const config = readConfig(check ? {
  OPENAI_API_KEYS_JSON: JSON.stringify([{ id: 'test-key', key: 'fake-ci-key', group: 'test-group', enabled: true }]),
  PROXY_TOKEN: 'fake-ci-proxy-token',
} : process.env, { required: true });
const root = fileURLToPath(new URL('.', import.meta.url));
const out = join(root, 'build-global-quota');
await rm(out, { recursive: true, force: true });
await mkdir(join(out, 'cloud-functions'), { recursive: true });
await build({
  entryPoints: [join(root, 'deploy/cloud-functions/[[path]].js')],
  outfile: join(out, 'cloud-functions/[[path]].js'),
  bundle: true, platform: 'node', target: 'node20', format: 'iife', globalName: 'ProxyBundle',
  // EdgeOne requires the literal default function declaration.
  footer: { js: 'export default async function onRequest(context) { return ProxyBundle.default(context); }' },
  define: {
    'process.env.OPENAI_API_KEYS_JSON': JSON.stringify(JSON.stringify(config.keys)),
    'process.env.PROXY_TOKEN': JSON.stringify(config.token),
    'process.env.PROXY_REVISION': JSON.stringify(check ? 'ci-check' : (process.env.GITHUB_SHA || 'local')),
  },
  logLevel: 'silent',
});
for (const name of ['edgeone.json', 'index.html']) await copyFile(join(root, 'deploy', name), join(out, name));
console.log(check ? 'Build check passed using fake credentials.' : 'Built server-only deployment. Do not publish this directory as a GitHub artifact.');
