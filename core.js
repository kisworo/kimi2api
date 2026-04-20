/**
 * Kimi2API - Core Business Logic
 * Reverse-engineers www.kimi.com web interface to provide OpenAI-compatible API.
 * Uses gRPC-Web (Connect protocol) to communicate with Kimi backend.
 */

// Node.js imports for file-based token loading (silently unavailable in Workers)
let _fs, _path, _url;
try {
  _fs = await import('node:fs');
  _path = await import('node:path');
  _url = await import('node:url');
} catch {}

// ============================================
// UUID Generation
// ============================================

function uuidv4() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// ============================================
// Configuration
// ============================================

const KIMI_BASE_URL = 'https://www.kimi.com';
const KIMI_CHAT_PATH = '/apiv2/kimi.gateway.chat.v1.ChatService/Chat';
const KIMI_SUBSCRIPTION_PATH = '/apiv2/kimi.gateway.order.v1.SubscriptionService/GetSubscription';
const KIMI_RESEARCH_USAGE_PATH = '/api/chat/research/usage';
const KIMI_SCENARIO = 'SCENARIO_K2D5';

const FAKE_HEADERS = {
  'Accept': '*/*',
  'Accept-Encoding': 'gzip, deflate, br, zstd',
  'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
  'Cache-Control': 'no-cache',
  'Pragma': 'no-cache',
  'Origin': KIMI_BASE_URL,
  'R-Timezone': 'Asia/Shanghai',
  'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
  'Sec-Ch-Ua-Mobile': '?0',
  'Sec-Ch-Ua-Platform': '"Windows"',
  'Sec-Fetch-Dest': 'empty',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Site': 'same-origin',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Priority': 'u=1, i',
  'X-Msh-Platform': 'web',
};

const THINKING_STAGE_NAME = 'STAGE_NAME_THINKING';

// Model aliases: map convenient names to features
const MODEL_ALIASES = {
  'kimi-k2.5': { model: 'kimi-k2.5', thinking: false, search: false },
  'kimi-k2': { model: 'kimi-k2', thinking: false, search: false },
  'kimi-k2.5-thinking': { model: 'kimi-k2.5', thinking: false, search: false },
  'kimi-k2-thinking': { model: 'kimi-k2', thinking: false, search: false },
  'kimi-k2.5-search': { model: 'kimi-k2.5', thinking: false, search: true },
  'kimi-k2-search': { model: 'kimi-k2', thinking: false, search: true },
  'kimi-k2.5-thinking-search': { model: 'kimi-k2.5', thinking: false, search: true },
  'kimi-k2.5-search-thinking': { model: 'kimi-k2.5', thinking: false, search: true },
  'kimi-k2-thinking-search': { model: 'kimi-k2', thinking: false, search: true },
  'kimi-k2-search-thinking': { model: 'kimi-k2', thinking: false, search: true },
  'kimi-thinking': { model: 'kimi-k2.5', thinking: false, search: false },
  'kimi-search': { model: 'kimi-k2.5', thinking: false, search: true },
  'kimi-thinking-search': { model: 'kimi-k2.5', thinking: false, search: true },
  'kimi-search-thinking': { model: 'kimi-k2.5', thinking: false, search: true },
};

// ============================================
// JWT Utilities
// ============================================

function parseJwt(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let payload = parts[1];
    payload += '='.repeat((4 - payload.length % 4) % 4);
    let decoded;
    if (typeof Buffer !== 'undefined') {
      decoded = Buffer.from(payload, 'base64url').toString('utf-8');
    } else {
      decoded = atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    }
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

function extractDeviceId(token) {
  const payload = parseJwt(token);
  return payload?.device_id || null;
}

function generateDeviceId() {
  // Generate a random 19-digit number like Kimi web client does
  const min = BigInt('7000000000000000000');
  const max = BigInt('7999999999999999999');
  const range = max - min;
  const rand = BigInt(Math.floor(Math.random() * Number(range))) + min;
  return rand.toString();
}

function generateSessionId() {
  const min = BigInt('1700000000000000000');
  const max = BigInt('1799999999999999999');
  const range = max - min;
  const rand = BigInt(Math.floor(Math.random() * Number(range))) + min;
  return rand.toString();
}

// ============================================
// gRPC-Web Frame Encoding/Decoding
// ============================================

function packGrpcWebFrame(payload) {
  const data = typeof payload === 'string'
    ? payload
    : JSON.stringify(payload);
  const encoded = new TextEncoder().encode(data);
  const frame = new Uint8Array(5 + encoded.length);
  frame[0] = 0; // data frame flag
  frame[1] = (encoded.length >> 24) & 0xff;
  frame[2] = (encoded.length >> 16) & 0xff;
  frame[3] = (encoded.length >> 8) & 0xff;
  frame[4] = encoded.length & 0xff;
  frame.set(encoded, 5);
  return frame;
}

function* parseGrpcWebFrames(buffer) {
  let offset = 0;
  while (offset + 5 <= buffer.length) {
    const flag = buffer[offset];
    const length = (buffer[offset + 1] << 24)
      | (buffer[offset + 2] << 16)
      | (buffer[offset + 3] << 8)
      | buffer[offset + 4];
    const frameEnd = offset + 5 + length;
    if (frameEnd > buffer.length) break;

    const payload = buffer.slice(offset + 5, frameEnd);
    offset = frameEnd;

    // Skip trailer frames (flag & 0x80)
    if (flag & 0x80) continue;

    const text = new TextDecoder().decode(payload).trim();
    if (!text) continue;

    try {
      yield JSON.parse(text);
    } catch {
      // skip non-JSON frames
    }
  }
  return offset; // return consumed bytes count
}

// ============================================
// Authentication
// ============================================

function getApiTokens(env) {
  const tokens = env?.API_TOKENS || process?.env?.API_TOKENS;
  if (!tokens) return [];
  return tokens.split(',').map(t => t.trim()).filter(t => t);
}

function validateToken(authHeader, env) {
  const tokens = getApiTokens(env);
  if (tokens.length === 0) return true;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  return tokens.includes(token);
}

// ============================================
// Token Type Detection
// ============================================

function detectTokenType(token) {
  if (!token || typeof token !== 'string') return 'unknown';
  if (token.startsWith('eyJ') && token.split('.').length === 3) {
    const payload = parseJwt(token);
    if (payload && payload.app_id === 'kimi' && payload.typ === 'access') {
      return 'access'; // JWT access token
    }
  }
  return 'refresh'; // Treat everything else as refresh token
}

function isTokenExpired(token) {
  const payload = parseJwt(token);
  if (!payload?.exp) return false; // No exp claim, assume valid
  const now = Math.floor(Date.now() / 1000);
  return now >= (payload.exp - 60); // 60 second buffer
}

// ============================================
// Kimi Token Manager (Auto-refresh + Anonymous)
// ============================================

const TOKEN_REFRESH_PATH = '/api/auth/token/refresh';

class KimiTokenManager {
  constructor() {
    // Per-token state: Map<rawToken, { accessToken, deviceId, sessionId, lastRefresh }>
    this._tokenState = new Map();
    // Anonymous token state (when no KIMI_TOKEN is set)
    this._anonymousState = null;
    this._anonymousLock = null;
    this._refreshLocks = new Map();
  }

  /**
   * Get a ready-to-use access token + metadata.
   * Handles: access tokens, refresh tokens, and anonymous auto-registration.
   */
  async getAccessInfo(rawToken, env) {
    // Case 1: A token is provided (KIMI_TOKEN / KIMI_TOKENS)
    if (rawToken) {
      return this._resolveProvidedToken(rawToken);
    }

    // Case 2: No token provided - try anonymous session
    return this._resolveAnonymousToken(env);
  }

  async _resolveProvidedToken(rawToken) {
    const type = detectTokenType(rawToken);

    if (type === 'access') {
      // Direct JWT access token
      if (!isTokenExpired(rawToken)) {
        const deviceId = extractDeviceId(rawToken) || this._getOrCreateDeviceId(rawToken);
        return {
          accessToken: rawToken,
          deviceId,
          sessionId: this._getOrCreateSessionId(rawToken),
        };
      }
      // Access token expired, but we can't refresh without a refresh token
      console.warn('[kimi2api][token] Access token expired. Please provide a new token or use a refresh token.');
      return {
        accessToken: rawToken, // Try anyway
        deviceId: extractDeviceId(rawToken) || this._getOrCreateDeviceId(rawToken),
        sessionId: this._getOrCreateSessionId(rawToken),
      };
    }

    // It's a refresh token - exchange for access token
    return this._refreshAccessToken(rawToken);
  }

  async _refreshAccessToken(refreshToken) {
    const state = this._tokenState.get(refreshToken);

    // If we have a cached access token that's still valid, use it
    if (state?.accessToken && !isTokenExpired(state.accessToken)) {
      return {
        accessToken: state.accessToken,
        deviceId: state.deviceId,
        sessionId: state.sessionId,
      };
    }

    // Prevent concurrent refresh for the same token
    if (this._refreshLocks.has(refreshToken)) {
      return this._refreshLocks.get(refreshToken);
    }

    const refreshPromise = this._doRefresh(refreshToken);
    this._refreshLocks.set(refreshToken, refreshPromise);

    try {
      return await refreshPromise;
    } finally {
      this._refreshLocks.delete(refreshToken);
    }
  }

  async _doRefresh(refreshToken) {
    const deviceId = this._getOrCreateDeviceId(refreshToken);
    const sessionId = this._getOrCreateSessionId(refreshToken);

    console.log('[kimi2api][token] Refreshing access token...');

    const baseHeaders = {
      ...FAKE_HEADERS,
      'Origin': KIMI_BASE_URL,
      'Referer': `${KIMI_BASE_URL}/`,
      'Authorization': `Bearer ${refreshToken}`,
      'X-Msh-Device-Id': deviceId,
      'X-Msh-Session-Id': sessionId,
    };

    // Try multiple refresh strategies (endpoint/method combinations)
    const strategies = [
      { url: `${KIMI_BASE_URL}${TOKEN_REFRESH_PATH}`, method: 'GET', body: false },
      { url: `${KIMI_BASE_URL}${TOKEN_REFRESH_PATH}`, method: 'POST', body: true },
      { url: `https://kimi.moonshot.cn${TOKEN_REFRESH_PATH}`, method: 'GET', body: false },
      { url: `https://kimi.moonshot.cn${TOKEN_REFRESH_PATH}`, method: 'POST', body: true },
    ];

    for (const strategy of strategies) {
      try {
        const fetchOpts = {
          method: strategy.method,
          headers: strategy.body
            ? { ...baseHeaders, 'Content-Type': 'application/json' }
            : { ...baseHeaders },
        };
        if (strategy.body) fetchOpts.body = JSON.stringify({});

        const resp = await fetch(strategy.url, fetchOpts);

        if (!resp.ok) {
          const errorText = await resp.text().catch(() => '');
          console.warn(`[kimi2api][token] Refresh ${strategy.method} ${strategy.url} → HTTP ${resp.status}`);
          continue;
        }

        const data = await resp.json();
        const accessToken = data?.access_token;
        const newRefreshToken = data?.refresh_token;

        if (accessToken) {
          console.log(`[kimi2api][token] ✅ Access token refreshed via ${strategy.method} ${strategy.url}`);
          const newDeviceId = extractDeviceId(accessToken) || deviceId;

          this._tokenState.set(refreshToken, {
            accessToken,
            deviceId: newDeviceId,
            sessionId,
            lastRefresh: Date.now(),
          });

          if (newRefreshToken && newRefreshToken !== refreshToken) {
            this._tokenState.set(newRefreshToken, {
              accessToken,
              deviceId: newDeviceId,
              sessionId,
              lastRefresh: Date.now(),
            });
          }

          return { accessToken, deviceId: newDeviceId, sessionId };
        }
      } catch (err) {
        console.warn(`[kimi2api][token] Refresh ${strategy.method} ${strategy.url} error: ${err.message}`);
      }
    }

    console.warn('[kimi2api][token] All refresh strategies failed, using raw token directly');
    return { accessToken: refreshToken, deviceId, sessionId };
  }

  async _resolveAnonymousToken(env) {
    // If we already have a valid anonymous token, use it
    if (this._anonymousState?.accessToken && !isTokenExpired(this._anonymousState.accessToken)) {
      return { ...this._anonymousState };
    }

    // If we have a refresh token from a previous anonymous session, try refreshing
    if (this._anonymousState?.refreshToken) {
      try {
        const result = await this._refreshAccessToken(this._anonymousState.refreshToken);
        this._anonymousState = { ...this._anonymousState, ...result };
        return { accessToken: result.accessToken, deviceId: result.deviceId, sessionId: result.sessionId };
      } catch {
        // Refresh failed, try re-registering
      }
    }

    // Prevent concurrent anonymous registration
    if (this._anonymousLock) {
      return this._anonymousLock;
    }

    const regPromise = this._registerAnonymous(env);
    this._anonymousLock = regPromise;
    try {
      return await regPromise;
    } finally {
      this._anonymousLock = null;
    }
  }

  async _registerAnonymous(env) {
    const deviceId = generateDeviceId();
    const sessionId = generateSessionId();

    console.log('[kimi2api][token] Attempting anonymous session registration...');

    const headers = {
      ...FAKE_HEADERS,
      'Origin': KIMI_BASE_URL,
      'Referer': `${KIMI_BASE_URL}/`,
      'X-Msh-Device-Id': deviceId,
      'X-Msh-Session-Id': sessionId,
      'Content-Type': 'application/json',
    };

    // Try anonymous registration endpoint
    try {
      const resp = await fetch(`${KIMI_BASE_URL}/api/user`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          device_id: deviceId,
          platform: 'web',
        }),
      });

      if (resp.ok) {
        const data = await resp.json();
        const accessToken = data?.access_token || data?.token;
        const refreshToken = data?.refresh_token;

        if (accessToken) {
          console.log('[kimi2api][token] ✅ Anonymous session registered successfully');
          this._anonymousState = {
            accessToken,
            refreshToken,
            deviceId: extractDeviceId(accessToken) || deviceId,
            sessionId,
          };
          return {
            accessToken: this._anonymousState.accessToken,
            deviceId: this._anonymousState.deviceId,
            sessionId: this._anonymousState.sessionId,
          };
        }
      }
    } catch (err) {
      console.warn(`[kimi2api][token] Anonymous registration via /api/user failed: ${err.message}`);
    }

    // Try alternative anonymous endpoint
    try {
      const resp = await fetch(`${KIMI_BASE_URL}/api/auth/anonymous`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          device_id: deviceId,
          platform: 'web',
        }),
      });

      if (resp.ok) {
        const data = await resp.json();
        const accessToken = data?.access_token || data?.token;
        const refreshToken = data?.refresh_token;

        if (accessToken) {
          console.log('[kimi2api][token] ✅ Anonymous session created via /api/auth/anonymous');
          this._anonymousState = {
            accessToken,
            refreshToken,
            deviceId: extractDeviceId(accessToken) || deviceId,
            sessionId,
          };
          return {
            accessToken: this._anonymousState.accessToken,
            deviceId: this._anonymousState.deviceId,
            sessionId: this._anonymousState.sessionId,
          };
        }
      }
    } catch (err) {
      console.warn(`[kimi2api][token] Anonymous registration via /api/auth/anonymous failed: ${err.message}`);
    }

    throw new Error(
      'Could not obtain Kimi token automatically. ' +
      'Please set KIMI_TOKEN env variable with your JWT or refresh token from www.kimi.com. ' +
      'Get it from DevTools → Network → look for Authorization: Bearer header.'
    );
  }

  _getOrCreateDeviceId(token) {
    const state = this._tokenState.get(token);
    if (state?.deviceId) return state.deviceId;
    const id = generateDeviceId();
    if (!this._tokenState.has(token)) {
      this._tokenState.set(token, { deviceId: id, sessionId: generateSessionId() });
    }
    return id;
  }

  _getOrCreateSessionId(token) {
    const state = this._tokenState.get(token);
    if (state?.sessionId) return state.sessionId;
    const id = generateSessionId();
    if (this._tokenState.has(token)) {
      this._tokenState.get(token).sessionId = id;
    }
    return id;
  }
}

// Singleton token manager
const tokenManager = new KimiTokenManager();

// Load tokens from tokens.txt file (one per line, # comments ignored)
let _fileTokensCache = null;
function loadFileTokens() {
  if (_fileTokensCache !== null) return _fileTokensCache;
  try {
    if (!_fs || !_path || !_url) { _fileTokensCache = []; return _fileTokensCache; }
    const dir = _path.dirname(_url.fileURLToPath(import.meta.url));
    const content = _fs.readFileSync(_path.join(dir, 'tokens.txt'), 'utf-8');
    _fileTokensCache = content
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('#'));
    if (_fileTokensCache.length > 0) {
      console.log(`[kimi2api][tokens] Loaded ${_fileTokensCache.length} token(s) from tokens.txt`);
    }
    return _fileTokensCache;
  } catch {
    _fileTokensCache = [];
    return _fileTokensCache;
  }
}

function getKimiTokens(env) {
  const envTokens = env?.KIMI_TOKENS || process?.env?.KIMI_TOKENS || env?.KIMI_TOKEN || process?.env?.KIMI_TOKEN;
  const fromEnv = envTokens ? envTokens.split(',').map(t => t.trim()).filter(t => t) : [];
  const fromFile = loadFileTokens();
  const all = [...fromEnv, ...fromFile];
  // Deduplicate
  return [...new Set(all)];
}

// Token usage tracking
const tokenUsage = new Map(); // Map<maskedToken, { requests, errors, lastUsed, index }>

function maskToken(token) {
  if (!token || token.length < 20) return token || 'unknown';
  return token.slice(0, 10) + '...' + token.slice(-6);
}

function trackTokenUsage(token, success = true) {
  const masked = maskToken(token);
  if (!tokenUsage.has(masked)) {
    tokenUsage.set(masked, { requests: 0, errors: 0, lastUsed: null, index: tokenUsage.size + 1 });
  }
  const stats = tokenUsage.get(masked);
  stats.requests++;
  if (!success) stats.errors++;
  stats.lastUsed = new Date().toISOString();
}

let kimiTokenIndex = 0;
function getNextRawKimiToken(env) {
  const tokens = getKimiTokens(env);
  if (tokens.length === 0) return null;
  const token = tokens[kimiTokenIndex % tokens.length];
  kimiTokenIndex++;
  return token;
}

/**
 * Get a ready-to-use access token + device/session IDs.
 * Automatically handles: refresh tokens, token expiry, and anonymous sessions.
 */
async function getReadyToken(env) {
  const rawToken = getNextRawKimiToken(env);
  const info = await tokenManager.getAccessInfo(rawToken, env);
  // Track which raw token was used
  if (rawToken) info._rawToken = rawToken;
  return info;
}

// ============================================
// Response Utilities
// ============================================

function createResponse(body, status = 200, headers = {}) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  };
}

function createStreamResponse(body) {
  return {
    statusCode: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    },
    body,
  };
}

// ============================================
// Message Formatting
// ============================================

function normalizeInputString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  if (lower === '[undefined]' || lower === 'undefined' || lower === '[null]' || lower === 'null') {
    return '';
  }
  return trimmed;
}

function formatMessagesForKimi(messages) {
  const systemLines = [];
  const bodyLines = [];

  for (const msg of messages) {
    const role = msg.role || 'user';
    let text = '';

    if (typeof msg.content === 'string') {
      text = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      const parts = [];
      for (const part of msg.content) {
        if (typeof part === 'string') {
          parts.push(part);
        } else if (part?.type === 'text') {
          parts.push(part.text || '');
        } else if (part?.text) {
          parts.push(part.text);
        }
      }
      text = parts.filter(Boolean).join('\n');
    }

    // Handle tool calls from assistant
    if (role === 'assistant' && msg.tool_calls) {
      const toolCallsText = msg.tool_calls.map(call => {
        const name = call?.function?.name || '';
        const args = call?.function?.arguments || '';
        return `[call:${name}]${args}[/call]`;
      }).join('\n');
      if (toolCallsText) {
        text = `[function_calls]\n${toolCallsText}\n[/function_calls]`;
      }
    }

    // Handle tool results
    if (role === 'tool' && msg.tool_call_id) {
      text = `[TOOL_RESULT for ${msg.tool_call_id}] ${text}`.trim();
    }

    if (!text) continue;

    if (role === 'system') {
      systemLines.push(text);
      continue;
    }

    if (role === 'user') {
      // Wrap URLs for Kimi
      bodyLines.push(`user:${text}`);
    } else if (role === 'assistant') {
      bodyLines.push(`assistant:${text}`);
    } else {
      bodyLines.push(`user:${text}`);
    }
  }

  return [
    ...systemLines.map(line => `system:${line}`),
    ...bodyLines,
  ].join('\n').trim();
}

// ============================================
// Model Resolution
// ============================================

function resolveModel(modelName, body, env) {
  const name = normalizeInputString(modelName) || 'kimi-k2.5';
  const alias = MODEL_ALIASES[name];

  let baseModel = alias ? alias.model : name;
  let enableThinking = alias ? alias.thinking : false;
  let enableSearch = alias ? alias.search : false;

  // Allow explicit overrides from request body
  if (body?.enable_thinking !== undefined) enableThinking = !!body.enable_thinking;
  if (body?.reasoning !== undefined) enableThinking = !!body.reasoning;
  if (body?.enable_web_search !== undefined) enableSearch = !!body.enable_web_search;
  if (body?.web_search !== undefined) enableSearch = !!body.web_search;
  if (body?.search !== undefined) enableSearch = !!body.search;

  // Also check env for global search enable
  const envSearch = (env?.ENABLE_SEARCH || process?.env?.ENABLE_SEARCH || '').toLowerCase();
  if (envSearch === 'true') enableSearch = true;

  return { model: baseModel, enableThinking, enableSearch };
}

// ============================================
// Kimi Chat Payload Builder
// ============================================

function buildChatPayload(model, content, context, enableThinking, enableSearch) {
  const tools = enableSearch
    ? [{ type: 'TOOL_TYPE_SEARCH', search: {} }]
    : [];

  return {
    scenario: KIMI_SCENARIO,
    chat_id: context.remoteChatId || '',
    tools,
    message: {
      parent_id: context.lastAssistantMessageId || '',
      role: 'user',
      blocks: [
        {
          message_id: '',
          text: { content },
        },
      ],
      scenario: KIMI_SCENARIO,
    },
    options: {
      thinking: enableThinking,
      model,
    },
  };
}

// ============================================
// Kimi gRPC Event Processing
// ============================================

function updateContextFromEvent(context, event) {
  if (event?.chat?.id) {
    context.remoteChatId = event.chat.id;
  }
  if (event?.message?.role === 'assistant' && event?.message?.id) {
    context.lastAssistantMessageId = event.message.id;
  }
}

function extractPhase(event, currentPhase) {
  const stages = event?.block?.multiStage?.stages;
  if (Array.isArray(stages) && stages.length > 0) {
    const firstStage = stages[0];
    if (firstStage?.name === THINKING_STAGE_NAME) {
      return firstStage?.status === 'completed' ? 'answer' : 'thinking';
    }
  }

  const flags = event?.block?.text?.flags;
  if (flags === 'thinking') return 'thinking';
  if (flags === 'answer') return 'answer';
  return currentPhase;
}

function extractDelta(event, currentPhase) {
  if (event?.heartbeat) {
    return { phase: currentPhase, content: null, reasoning_content: null };
  }

  const phase = extractPhase(event, currentPhase);
  const mask = event?.mask || '';

  // Handle think blocks
  if (mask.includes('block.think')) {
    return {
      phase,
      content: null,
      reasoning_content: event?.block?.think?.content || null,
    };
  }

  // Handle text blocks
  if (mask.includes('block.text')) {
    const textContent = event?.block?.text?.content || null;
    if (phase === 'thinking') {
      return { phase, content: null, reasoning_content: textContent };
    }
    return { phase, content: textContent, reasoning_content: null };
  }

  // Fallback: try to extract content from block.text
  const textContent = event?.block?.text?.content || null;
  if (phase === 'thinking') {
    return { phase, content: null, reasoning_content: textContent };
  }
  return { phase, content: textContent, reasoning_content: null };
}

// ============================================
// Logging
// ============================================

function logDetail(runtime, event, detail = {}) {
  const rawFlag = (typeof process !== 'undefined' && process?.env?.CHAT_DETAIL_LOG) || '';
  const enabled = ['1', 'true', 'yes', 'on'].includes(String(rawFlag).toLowerCase());
  if (!enabled) return;
  const prefix = `[kimi2api][${runtime}][chat]`;
  try {
    console.log(`${prefix} ${event}`, JSON.stringify(detail));
  } catch {
    console.log(`${prefix} ${event}`);
  }
}

// ============================================
// Conversation Context Management
// ============================================

const conversationContexts = new Map();
const CONTEXT_MAX_AGE = 30 * 60 * 1000; // 30 minutes

function getOrCreateContext(conversationId) {
  const existing = conversationContexts.get(conversationId);
  if (existing) return existing;

  const ctx = {
    requestConversationId: conversationId,
    remoteChatId: null,
    lastAssistantMessageId: null,
    createdAt: Date.now(),
  };
  conversationContexts.set(conversationId, ctx);

  // Cleanup old contexts
  if (conversationContexts.size > 100) {
    const now = Date.now();
    for (const [key, val] of conversationContexts) {
      if (now - val.createdAt > CONTEXT_MAX_AGE) {
        conversationContexts.delete(key);
      }
    }
  }

  return ctx;
}

// ============================================
// API Handlers
// ============================================

async function handleModels(authHeader, env) {
  if (!validateToken(authHeader, env)) {
    return createResponse({ error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } }, 401);
  }

  const models = [
    'kimi-k2.5', 'kimi-k2', 'kimi-k2.5-thinking', 'kimi-k2-thinking',
    'kimi-k2.5-search', 'kimi-k2-search',
    'kimi-k2.5-thinking-search', 'kimi-k2-thinking-search',
    'kimi-thinking', 'kimi-search', 'kimi-thinking-search',
  ];

  return createResponse({
    object: 'list',
    data: models.map(id => ({
      id,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: 'moonshot-ai',
    })),
  });
}

async function handleChatCompletions(body, authHeader, env, streamWriter) {
  logDetail('core', 'request.entry', { hasAuthHeader: !!authHeader, bodyType: typeof body });

  if (!validateToken(authHeader, env)) {
    return createResponse({ error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } }, 401);
  }

  const { messages, stream = true } = body;
  if (!messages?.length) {
    return createResponse({ error: { message: 'Messages are required', type: 'invalid_request_error' } }, 400);
  }

  // Auto-resolve token (refresh, access, or anonymous)
  let tokenInfo;
  try {
    tokenInfo = await getReadyToken(env);
  } catch (err) {
    return createResponse({ error: { message: err.message, type: 'configuration_error' } }, 500);
  }

  const { accessToken, deviceId, sessionId } = tokenInfo;

  const { model: actualModel, enableThinking, enableSearch } = resolveModel(body.model, body, env);

  logDetail('core', 'request.received', {
    stream: !!stream,
    model: actualModel,
    messageCount: messages.length,
    enableThinking,
    enableSearch,
    tokenType: detectTokenType(accessToken),
  });

  // Format messages for Kimi
  const content = formatMessagesForKimi(messages);
  if (!content) {
    return createResponse({ error: { message: 'Messages content must not be empty', type: 'invalid_request_error' } }, 400);
  }

  // Get or create conversation context
  const conversationId = body.conversation_id || uuidv4();
  const context = getOrCreateContext(conversationId);

  // Build request headers
  const headers = {
    ...FAKE_HEADERS,
    'Origin': KIMI_BASE_URL,
    'Referer': `${KIMI_BASE_URL}/`,
    'X-Msh-Device-Id': deviceId,
    'X-Msh-Session-Id': sessionId,
    'Connect-Protocol-Version': '1',
    'Content-Type': 'application/connect+json',
    'Authorization': `Bearer ${accessToken}`,
  };

  // Build gRPC-Web payload
  const chatPayload = buildChatPayload(actualModel, content, context, enableThinking, enableSearch);
  const requestBody = packGrpcWebFrame(chatPayload);

  logDetail('core', 'chat.sending', { model: actualModel, conversationId, enableThinking, enableSearch });

  // Send request to Kimi
  const chatUrl = `${KIMI_BASE_URL}${KIMI_CHAT_PATH}`;
  let chatResp;
  try {
    chatResp = await fetch(chatUrl, {
      method: 'POST',
      headers,
      body: requestBody,
    });
  } catch (err) {
    const message = err?.message || 'Network error connecting to Kimi';
    trackTokenUsage(tokenInfo._rawToken, false);
    return createResponse({ error: { message, type: 'api_error' } }, 502);
  }

  if (!chatResp.ok) {
    const errorText = await chatResp.text().catch(() => '');
    logDetail('core', 'chat.error', { status: chatResp.status, error: errorText });
    trackTokenUsage(tokenInfo._rawToken, false);
    return createResponse({ error: { message: errorText || `Kimi returned HTTP ${chatResp.status}`, type: 'api_error' } }, chatResp.status);
  }

  const responseId = `chatcmpl-${uuidv4()}`;
  const created = Math.floor(Date.now() / 1000);
  const modelName = body.model || 'kimi-k2.5';

  // Track successful request
  trackTokenUsage(tokenInfo._rawToken, true);

  // If Express stream writer is provided, use real streaming
  if (streamWriter && stream) {
    logDetail('core', 'stream.proxy.express', { model: modelName });
    return streamGrpcToWriter(chatResp, streamWriter, context, responseId, created, modelName);
  }

  // Collect full response
  const reader = chatResp.body.getReader();
  const chunks = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }

  // Merge all chunks into a single buffer
  const totalLength = chunks.reduce((sum, c) => sum + c.length, 0);
  const fullBuffer = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    fullBuffer.set(chunk, offset);
    offset += chunk.length;
  }

  // Parse gRPC-Web events
  const contentParts = [];
  const reasoningParts = [];
  let currentPhase = null;

  for (const event of parseGrpcWebFrames(fullBuffer)) {
    if (event?.error) {
      const errMsg = event.error?.message || JSON.stringify(event.error);
      return createResponse({ error: { message: errMsg, type: 'api_error' } }, 502);
    }

    updateContextFromEvent(context, event);
    const delta = extractDelta(event, currentPhase);
    currentPhase = delta.phase;

    if (delta.reasoning_content) reasoningParts.push(delta.reasoning_content);
    if (delta.content) contentParts.push(delta.content);
  }

  const finalContent = contentParts.join('').trim();
  const finalReasoning = reasoningParts.join('').trim();

  logDetail('core', 'chat.completed', { outputLength: finalContent.length, reasoningLength: finalReasoning.length });

  if (stream) {
    // Build SSE from collected events
    const sseEvents = [];

    // First chunk: role
    sseEvents.push(`data: ${JSON.stringify({
      id: responseId, object: 'chat.completion.chunk', created, model: modelName,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
    })}\n\n`);

    // Reasoning content
    if (finalReasoning) {
      sseEvents.push(`data: ${JSON.stringify({
        id: responseId, object: 'chat.completion.chunk', created, model: modelName,
        choices: [{ index: 0, delta: { reasoning_content: finalReasoning }, finish_reason: null }]
      })}\n\n`);
    }

    // Content
    if (finalContent) {
      sseEvents.push(`data: ${JSON.stringify({
        id: responseId, object: 'chat.completion.chunk', created, model: modelName,
        choices: [{ index: 0, delta: { content: finalContent }, finish_reason: null }]
      })}\n\n`);
    }

    // Stop
    sseEvents.push(`data: ${JSON.stringify({
      id: responseId, object: 'chat.completion.chunk', created, model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
    })}\n\n`);

    sseEvents.push('data: [DONE]\n\n');
    return createStreamResponse(sseEvents.join(''));
  }

  // Non-streaming response
  return createResponse({
    id: responseId,
    object: 'chat.completion',
    created,
    model: modelName,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: finalContent || null,
        ...(finalReasoning ? { reasoning_content: finalReasoning } : {}),
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
}

// ============================================
// Express Stream Writer (gRPC-Web → SSE)
// ============================================

async function streamGrpcToWriter(response, writer, context, responseId, created, model) {
  const reader = response.body.getReader();
  let buffer = new Uint8Array(0);
  let currentPhase = null;
  let sentRole = false;
  let sentStop = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      // Append new data to buffer
      const newBuffer = new Uint8Array(buffer.length + value.length);
      newBuffer.set(buffer, 0);
      newBuffer.set(value, buffer.length);
      buffer = newBuffer;

      // Try parsing frames from buffer
      let offset = 0;
      while (offset + 5 <= buffer.length) {
        const flag = buffer[offset];
        const length = (buffer[offset + 1] << 24)
          | (buffer[offset + 2] << 16)
          | (buffer[offset + 3] << 8)
          | buffer[offset + 4];
        const frameEnd = offset + 5 + length;
        if (frameEnd > buffer.length) break;

        const payload = buffer.slice(offset + 5, frameEnd);
        offset = frameEnd;

        if (flag & 0x80) continue;

        const text = new TextDecoder().decode(payload).trim();
        if (!text) continue;

        let event;
        try {
          event = JSON.parse(text);
        } catch {
          continue;
        }

        // Handle errors
        if (event?.error) {
          const errMsg = event.error?.message || JSON.stringify(event.error);
          writer.write(`data: ${JSON.stringify({ error: { message: errMsg, type: 'api_error' } })}\n\n`);
          continue;
        }

        updateContextFromEvent(context, event);

        // Send role on first delta
        if (!sentRole) {
          sentRole = true;
          writer.write(`data: ${JSON.stringify({
            id: responseId, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]
          })}\n\n`);
        }

        const delta = extractDelta(event, currentPhase);
        currentPhase = delta.phase;

        if (delta.reasoning_content) {
          writer.write(`data: ${JSON.stringify({
            id: responseId, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { reasoning_content: delta.reasoning_content }, finish_reason: null }]
          })}\n\n`);
        }

        if (delta.content) {
          writer.write(`data: ${JSON.stringify({
            id: responseId, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { content: delta.content }, finish_reason: null }]
          })}\n\n`);
        }

        if (event.done) {
          sentStop = true;
          writer.write(`data: ${JSON.stringify({
            id: responseId, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }]
          })}\n\n`);
          writer.write('data: [DONE]\n\n');
          break;
        }
      }

      // Remove consumed bytes from buffer
      if (offset > 0) {
        buffer = buffer.slice(offset);
      }

      if (sentStop) break;
    }
  } catch (err) {
    const message = err?.message || 'stream proxy error';
    writer.write(`data: ${JSON.stringify({ error: { message, type: 'api_error' } })}\n\n`);
  } finally {
    if (!sentStop) {
      writer.write('data: [DONE]\n\n');
    }
    writer.end();
  }
}

// ============================================
// Health / Root
// ============================================

function handleRoot() {
  const html = '<html><head><title>Kimi2API</title></head><body><center><h1>Kimi2API - Running</h1><p>OpenAI-compatible proxy for Kimi Web</p></center></body></html>';
  return createResponse(html, 200, { 'Content-Type': 'text/html' });
}

function handleTokenUsage(authHeader, env) {
  if (!validateToken(authHeader, env)) {
    return createResponse({ error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } }, 401);
  }
  const tokens = getKimiTokens(env);
  const entries = tokens.map((token, i) => {
    const masked = maskToken(token);
    const stats = tokenUsage.get(masked) || { requests: 0, errors: 0, lastUsed: null };
    const type = detectTokenType(token);
    const expired = type === 'access' ? isTokenExpired(token) : false;
    return {
      index: i + 1,
      token: masked,
      type,
      expired,
      requests: stats.requests,
      errors: stats.errors,
      last_used: stats.lastUsed,
    };
  });
  return createResponse({
    total_tokens: tokens.length,
    total_requests: entries.reduce((s, e) => s + e.requests, 0),
    total_errors: entries.reduce((s, e) => s + e.errors, 0),
    tokens: entries,
  });
}

async function handleHealthz(env) {
  try {
    const tokenInfo = await getReadyToken(env);
    if (!tokenInfo?.accessToken) {
      return createResponse({ status: 'error', message: 'No Kimi token available' }, 503);
    }
    return createResponse({
      status: 'ok',
      token_type: detectTokenType(tokenInfo.accessToken),
    });
  } catch (err) {
    return createResponse({ status: 'error', message: err.message }, 503);
  }
}

// ============================================
// Exports
// ============================================

export {
  handleModels,
  handleChatCompletions,
  handleRoot,
  handleHealthz,
  handleTokenUsage,
  createResponse,
  validateToken,
  uuidv4,
  resolveModel,
  formatMessagesForKimi,
  buildChatPayload,
  packGrpcWebFrame,
  parseGrpcWebFrames,
  extractDelta,
  updateContextFromEvent,
  getReadyToken,
  streamGrpcToWriter,
  detectTokenType,
  trackTokenUsage,
  tokenManager,
};
