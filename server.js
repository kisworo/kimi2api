/**
 * Kimi2API - Node.js Server (for Docker / local dev)
 * Uses @hono/node-server to run the Hono app on Node.js
 */

import { serve } from '@hono/node-server';
import app from './index.js';
import { detectTokenType, getReadyToken } from './core.js';

const PORT = Number(process.env.PORT || 8765);
const HOST = process.env.HOST || '0.0.0.0';

serve({ fetch: app.fetch, port: PORT, hostname: HOST }, async () => {
  console.log(`
╔══════════════════════════════════════════════╗
║            Kimi2API Server Started           ║
╠══════════════════════════════════════════════╣
║  Address: http://${HOST}:${PORT}${' '.repeat(Math.max(0, 25 - HOST.length - String(PORT).length))}║
║  Endpoints:                                  ║
║    GET  /v1/models                           ║
║    POST /v1/chat/completions                 ║
║    POST /v1/completions                      ║
║    GET  /healthz                             ║
╠══════════════════════════════════════════════╣
║  Env Variables:                              ║
║    KIMI_TOKEN  - access/refresh token (opt.) ║
║    API_TOKENS  - Proxy auth tokens (optional)║
║    ENABLE_SEARCH - Enable web search         ║
╚══════════════════════════════════════════════╝
  `);

  // Token status
  const hasToken = !!(process.env.KIMI_TOKEN || process.env.KIMI_TOKENS);
  if (hasToken) {
    const rawToken = (process.env.KIMI_TOKEN || process.env.KIMI_TOKENS || '').split(',')[0].trim();
    const tokenType = detectTokenType(rawToken);
    console.log(`✅ KIMI_TOKEN provided (${tokenType})`);
    if (tokenType === 'refresh') {
      console.log('   ↳ Will auto-exchange refresh token for access token on first request');
    }
  } else {
    console.log('ℹ️  No KIMI_TOKEN set — will attempt anonymous registration on first request');
    console.log('   ↳ If anonymous fails, set KIMI_TOKEN (access or refresh token from www.kimi.com)');
  }

  // Pre-warm
  try {
    const env = { KIMI_TOKEN: process.env.KIMI_TOKEN, KIMI_TOKENS: process.env.KIMI_TOKENS };
    const token = await getReadyToken(env);
    if (token) console.log('✅ Token ready — API is fully operational');
  } catch (e) {
    console.warn(`⚠️  Token pre-warm failed: ${e.message}`);
    console.warn('   Tokens will be retried on first API request');
  }

  if (process.env.API_TOKENS) {
    const count = process.env.API_TOKENS.split(',').filter(t => t.trim()).length;
    console.log(`🔐 API authentication enabled (${count} token(s))`);
  } else {
    console.log('🔓 API authentication disabled (no API_TOKENS set)');
  }
});
