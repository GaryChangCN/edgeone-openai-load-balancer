import { appendFileSync } from 'node:fs';
import { readConfig } from '../config.mjs';
import { readDeploymentConfig } from '../deployment-config.mjs';
const names = ['OPENAI_API_KEYS_JSON', 'PROXY_TOKEN', 'EDGEONE_API_TOKEN'];
const missing = names.filter(name => !process.env[name]?.trim());
const missingVariables = ['EDGEONE_PROJECT_NAME', 'PROXY_ORIGIN'].filter(name => !process.env[name]?.trim());
if (missing.length || missingVariables.length) {
  if (missing.length) console.log(`::notice::Deployment skipped. Fill production Environment Secrets: ${missing.join(', ')}.`);
  if (missingVariables.length) console.log(`::notice::Deployment skipped. Fill production Environment Variables: ${missingVariables.join(', ')}.`);
  console.log('Run this workflow manually after completing configuration.');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'ready=false\n');
} else {
  readDeploymentConfig();
  const { keys, token } = readConfig(process.env, { required: true });
  // JSON secrets need each constituent registered as well as the entire JSON.
  for (const value of [token, process.env.EDGEONE_API_TOKEN, ...keys.map(k => k.key)]) {
    const escaped = value.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
    console.log(`::add-mask::${escaped}`);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'ready=true\n');
  console.log('Required deployment secrets and target variables are configured.');
}
