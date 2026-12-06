import { getStore } from '@netlify/blobs';
import { checkOnce } from '../lib/core.mjs';

// Runs by itself on a timer. Reads your rules, fetches prices, sends Telegram if a rule is hit.
export default async () => {
  const store = getStore({ name: 'coinbook', consistency: 'strong' });
  const result = await checkOnce({ store, env: process.env });
  console.log(JSON.stringify(result));
};

// Every 5 minutes (UTC cron). Netlify's free plan has a monthly credit cap, so 5 minutes keeps usage tiny.
// If you change this, change CHECK_EVERY_MIN in netlify/lib/core.mjs too.
export const config = { schedule: '*/5 * * * *' };
