import { getStore } from '@netlify/blobs';
import { handleSync } from '../lib/core.mjs';

// The app talks to this: it saves your alert rules and shows the server status.
export default async (req) => handleSync(req, { store: getStore({ name: 'coinbook', consistency: 'strong' }), env: process.env });

export const config = { path: '/api/sync' };
