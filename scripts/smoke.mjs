import { setTimeout as sleep } from 'node:timers/promises';
import { readDeploymentConfig } from '../deployment-config.mjs';
const { origin: base } = readDeploymentConfig();
const revision = process.env.GITHUB_SHA;
const token = process.env.PROXY_TOKEN;
if (!revision || !token) throw new Error('GITHUB_SHA and PROXY_TOKEN are required.');
let healthy = false;
for (let attempt = 0; attempt < 24; attempt++) {
  try {
    const response = await fetch(`${base}/health?revision=${revision}`, {signal:AbortSignal.timeout(10000)});
    const body = await response.json();
    if (response.ok && body.configured === true && response.headers.get('x-proxy-revision') === revision) { healthy=true; break; }
  } catch { /* A deployment may still be propagating. Do not log response bodies. */ }
  await sleep(5000);
}
if (!healthy) throw new Error('The expected production revision did not become healthy. Inspect EdgeOne deployment logs.');
// These checks do not call OpenAI or consume upstream credits.
const denied = await fetch(`${base}/v1/models`, {signal:AbortSignal.timeout(15000)});
if (denied.status !== 401) throw new Error('Unauthenticated request was not rejected.');
const auth = await fetch(`${base}/v1/deployment-auth-check`, {headers:{authorization:`Bearer ${token}`},signal:AbortSignal.timeout(15000)});
if (auth.status !== 404 || (await auth.json()).error?.code !== 'unsupported_endpoint') throw new Error('Production token check failed.');
console.log('Production revision, configuration and authentication checks passed. No upstream credits consumed.');
