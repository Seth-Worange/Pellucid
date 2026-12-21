import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const accountWorker = 'https://pellucid-sync-test.pellucid.workers.dev';
const project = 'https://lnyrwplnvahncnapiqcx.supabase.co';
const endpoints = ['PELLUCID_SUPABASE_URL', 'PELLUCID_SUPABASE_PUBLISHABLE_KEY', 'PELLUCID_R2_WORKER_URL'];

// Resolve only configured service origins. No request paths, tokens, or user
// content are passed to the desktop process or to a system PAC script.
export async function accountProxy(origin, services, resolveProxy) {
  if (typeof origin !== 'string' || !services.some(value => {
    const url = value && URL.parse(value);
    return url?.protocol === 'https:' && url.origin === origin;
  })) return null;
  try {
    return await resolveProxy(origin + '/');
  } catch {
    return null;
  }
}

// Only public client configuration may cross the packaging boundary.
export function publicAccountConfig(value) {
  if (value?.project !== project || typeof value.key !== 'string' ||
      !/^sb_publishable_[a-zA-Z0-9_-]{16,160}$/.test(value.key)) {
    throw Error('Unexpected Pellucid public account configuration');
  }
  return { project, key: value.key };
}

export function accountDefaults(directory, env, fileEnv) {
  // Never mix a custom Auth project with the official file service, even if
  // the custom configuration is partial or intentionally blank.
  if (endpoints.some(key => env[key] !== undefined || fileEnv[key] !== undefined)) return {};
  try {
    const { key } = publicAccountConfig(JSON.parse(readFileSync(join(directory, 'account-service.json'), 'utf8')));
    return {
      PELLUCID_SUPABASE_URL: project,
      PELLUCID_SUPABASE_PUBLISHABLE_KEY: key,
      PELLUCID_R2_WORKER_URL: accountWorker,
      PELLUCID_OAUTH_PROVIDERS: env.PELLUCID_OAUTH_PROVIDERS ?? fileEnv.PELLUCID_OAUTH_PROVIDERS ?? 'google,github',
    };
  } catch {
    // A missing or damaged optional resource must not block the local library.
    return {};
  }
}
