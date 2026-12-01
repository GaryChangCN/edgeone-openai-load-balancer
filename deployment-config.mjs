export function readDeploymentConfig(env = process.env) {
  const project = env.EDGEONE_PROJECT_NAME || '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(project)) {
    throw new Error('Set EDGEONE_PROJECT_NAME to a valid EdgeOne project name.');
  }
  let url;
  try { url = new URL(env.PROXY_ORIGIN); } catch {
    throw new Error('Set PROXY_ORIGIN to the HTTPS origin of the deployed proxy.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('PROXY_ORIGIN must be an HTTPS origin without credentials, a path, query or fragment.');
  }
  return { project, origin: url.origin };
}
