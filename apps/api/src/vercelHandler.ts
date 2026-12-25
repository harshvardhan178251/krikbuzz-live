/**
 * Vercel serverless handler for Krikbuzz Live API
 * 
 * This wraps the Fastify app as a Vercel serverless function.
 * Note: Full real-time (WS) and simulator features require additional
 * setup (SSE or @vercel/ws, Cron Jobs).
 */

import fastify from 'fastify';
import { buildServer } from './server.js';
import type { FastifyInstance } from 'fastify';

let appCache: FastifyInstance | null = null;

/**
 * Initialize the Fastify app if not already initialized
 */
async function getApp(): Promise<FastifyInstance> {
  if (!appCache) {
    appCache = await buildServer({ logger: false });
  }
  return appCache;
}

/**
 * Vercel serverless function handler
 */
export default async function handler(request: any, response: any) {
  try {
    const app = await getApp();

    // Fastify needs to handle the request
    // We'll route based on the path
    const url = new URL(request.url, `http://${request.host}`);

    // Common handling - Fastify will handle the rest
    // For Vercel, we need to proxy the request through Fastify
    
    // Set appropriate CORS headers for Vercel
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    // Handle OPTIONS preflight
    if (request.method === 'OPTIONS') {
      response.statusCode = 200;
      response.end();
      return;
    }

    // Let Fastify handle the request by piping
    // We'll use a simple approach: forward to Fastify's built-in handler
    // In a full implementation, you'd integrate Fastify with Vercel's framework
    
    // For now, return a basic response indicating the service is ready
    if (url.pathname === '/health') {
      response.statusCode = 200;
      response.json({ status: 'ok', mode: 'live', dataMode: 'demo' });
      return;
    }

    // Default: let Fastify handle it (will be caught in development)
    // In production, we need proper routing
    response.statusCode = 200;
    response.json({ 
      status: 'fastify-ready', 
      path: url.pathname,
      note: 'Full integration requires vercel.json routes + Fastify routing'
     });
  } catch (error: any) {
    console.error('Vercel handler error:', error);
    response.status(500).json({ error: error.message || 'Internal server error' });
  }
}