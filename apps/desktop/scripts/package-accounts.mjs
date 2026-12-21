import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { accountWorker, publicAccountConfig } from '../electron/account-service.mjs';

// Fetch once at build time. Opening the app or showing the sign-in button
// requires no discovery request, local .env file or operator credentials.
export async function stageAccounts(directory, request = fetch) {
  for (let attempt = 1; ; attempt++) {
    const response = await request(accountWorker + '/console/config', {
      redirect: 'error', signal: AbortSignal.timeout(12000),
    }).catch(() => null);
    if (response?.ok) {
      const config = publicAccountConfig(await response.json());
      writeFileSync(join(directory, 'account-service.json'), JSON.stringify(config), { flag: 'wx' });
      return config;
    }
    await response?.body?.cancel();
    if (attempt >= 3 || (response && response.status < 500)) {
      throw Error('Could not package the account service. HTTP ' + (response?.status ?? 'unavailable'));
    }
    await delay(attempt * 1000);
  }
}
