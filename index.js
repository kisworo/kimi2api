/**
 * Kimi2API - Hono Entry Point
 * Works on both Cloudflare Workers and Node.js (via server.js)
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  handleModels,
  handleChatCompletions,
  handleRoot,
  handleHealthz,
  handleTokenUsage,
  createResponse,
  validateToken,
} from './core.js';

const app = new Hono();

// CORS
app.use('*', cors({
  origin: '*',
  allowHeaders: ['Content-Type', 'Authorization'],
  allowMethods: ['GET', 'POST', 'OPTIONS'],
}));

// Helper: convert internal response object to fetch Response
function toResponse(apiResponse) {
  if (!apiResponse) {
    return new Response(
      JSON.stringify({ error: { message: 'Internal server error', type: 'api_error' } }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return new Response(apiResponse.body, {
    status: apiResponse.statusCode || 200,
    headers: apiResponse.headers || {},
  });
}

// Root
app.get('/', (c) => toResponse(handleRoot()));

// Health check
app.get('/healthz', async (c) => toResponse(await handleHealthz(c.env)));

// Models
app.get('/v1/models', async (c) => {
  const authHeader = c.req.header('Authorization');
  return toResponse(await handleModels(authHeader, c.env));
});

// Token usage stats
app.get('/v1/token/usage', (c) => {
  const authHeader = c.req.header('Authorization');
  return toResponse(handleTokenUsage(authHeader, c.env));
});

// Single model
app.get('/v1/models/:model', (c) => {
  const authHeader = c.req.header('Authorization');
  if (!validateToken(authHeader, c.env)) {
    return toResponse(createResponse(
      { error: { message: 'Incorrect API key provided.', type: 'invalid_request_error' } }, 401
    ));
  }
  return toResponse(createResponse({
    id: c.req.param('model'),
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: 'moonshot-ai',
  }));
});

// Chat Completions (main endpoint)
app.post('/v1/chat/completions', async (c) => {
  const authHeader = c.req.header('Authorization');
  let body;
  try {
    body = await c.req.json();
  } catch {
    return toResponse(createResponse(
      { error: { message: 'Invalid request body', type: 'invalid_request_error' } }, 400
    ));
  }

  const stream = body.stream !== false && body.stream !== undefined ? body.stream : true;

  if (stream) {
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    const encoder = new TextEncoder();

    const streamWriter = {
      write: (data) => writer.write(encoder.encode(data)).catch(() => {}),
      end: () => writer.close().catch(() => {}),
    };

    const processPromise = (async () => {
      try {
        const result = await handleChatCompletions(body, authHeader, c.env, streamWriter);
        if (result && result.statusCode) {
          // Error occurred before streaming started
          const errorJson = typeof result.body === 'string' ? result.body : JSON.stringify(result.body);
          await writer.write(encoder.encode(`data: ${errorJson}\n\n`));
          await writer.write(encoder.encode('data: [DONE]\n\n'));
          await writer.close().catch(() => {});
        }
      } catch (err) {
        try {
          await writer.write(encoder.encode(
            `data: ${JSON.stringify({ error: { message: err.message || 'Internal error', type: 'api_error' } })}\n\n`
          ));
          await writer.write(encoder.encode('data: [DONE]\n\n'));
          await writer.close().catch(() => {});
        } catch {}
      }
    })();

    // waitUntil keeps the worker alive; on Node.js promises run to completion naturally
    try {
      const ctx = c.executionCtx;
      ctx.waitUntil(processPromise);
    } catch {
      // Node.js — no executionCtx, promise runs independently
    }

    return new Response(readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  // Non-streaming
  const result = await handleChatCompletions(body, authHeader, c.env, null);
  return toResponse(result);
});

// Completions (legacy endpoint)
app.post('/v1/completions', async (c) => {
  const authHeader = c.req.header('Authorization');
  let body;
  try {
    body = await c.req.json();
  } catch {
    return toResponse(createResponse(
      { error: { message: 'Invalid request body', type: 'invalid_request_error' } }, 400
    ));
  }

  const prompt = body.prompt || '';
  const chatBody = {
    ...body,
    messages: [{ role: 'user', content: typeof prompt === 'string' ? prompt : prompt.join('\n') }],
  };
  delete chatBody.prompt;

  const result = await handleChatCompletions(chatBody, authHeader, c.env, null);
  return toResponse(result);
});

// Unsupported endpoints
for (const endpoint of ['/v1/embeddings', '/v1/images/generations', '/v1/audio/speech', '/v1/audio/transcriptions']) {
  app.post(endpoint, (c) => toResponse(createResponse(
    { error: { message: `Endpoint ${endpoint} is not supported by Kimi`, type: 'unsupported_endpoint' } }, 501
  )));
}

export default app;
