import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Walk up from this file to find the monorepo root (the folder containing package.json with name krikbuzz-live). */
export const ROOT_DIR = (() => {
  let dir = here;
  for (let i = 0; i < 6; i++) {
    const pkg = path.join(dir, 'package.json');
    if (fs.existsSync(pkg)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkg, 'utf8'));
        if (parsed.name === 'krikbuzz-live') return dir;
      } catch { /* keep walking */ }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return process.cwd();
})();

/** Minimal .env loader - no dependency, reads the nearest .env at the repo root. */
(function loadEnv() {
  const file = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(file)) return;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
})();

function intEnv(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;
}

function isProductionValue() {
  return (process.env.NODE_ENV || '').toLowerCase() === 'production';
}

export const config = {
  port: intEnv('PORT', 3000),
  host: process.env.HOST || '0.0.0.0',
  publicUrl: process.env.PUBLIC_URL || 'http://localhost:3000',
  dbDriver: (process.env.DB_DRIVER || 'sqlite').toLowerCase() as 'sqlite' | 'postgres',
  dbPath: path.resolve(ROOT_DIR, process.env.DB_PATH || './data/krikbuzz.db'),
  databaseUrl: process.env.DATABASE_URL || '',
  pgPoolMax: intEnv('PG_POOL_MAX', 20),
  jwtSecret: process.env.JWT_SECRET || 'krikbuzz-dev-secret-change-me-please-32chars',
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@krikbuzz.local').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',
  // A public production deployment must not ship a seeded admin login.
  adminSeedEnabled: isProductionValue()
    ? (process.env.ADMIN_SEED_ENABLED || 'false').toLowerCase() === 'true'
    : (process.env.ADMIN_SEED_ENABLED ?? 'true').toLowerCase() === 'true',
  simulatorEnabled: (process.env.SIMULATOR_ENABLED ?? 'true').toLowerCase() !== 'false',
  simIntervalMs: intEnv('SIM_INTERVAL_MS', 2800),
  inningsBalls: intEnv('INNINGS_BALLS', 36),
  inningsBreakMs: intEnv('INNINGS_BREAK_MS', 5000),
  matchEndHoldMs: intEnv('MATCH_END_HOLD_MS', 10000),
  redisUrl: process.env.REDIS_URL || '',
  corsOrigin: process.env.CORS_ORIGIN || '',
  apiRateLimit: intEnv('API_RATE_LIMIT', 300),
  aiAskRateLimit: intEnv('AI_ASK_RATE_LIMIT', 20),
  commentaryLangs: (process.env.COMMENTARY_LANGS || 'en').split(',').map((s) => s.trim()).filter(Boolean),
  commentaryStyle: (process.env.COMMENTARY_STYLE || 'professional').toLowerCase(),
  dataMode: (process.env.DATA_MODE || 'demo').toLowerCase(),
  dataProviderUrl: process.env.DATA_PROVIDER_URL || '',
  dataProviderKey: process.env.DATA_PROVIDER_KEY || process.env.SPORTMONKS_API_KEY || '',
  adminBootstrapToken: process.env.ADMIN_BOOTSTRAP_TOKEN || '',
  logLevel: process.env.LOG_LEVEL || 'info',
  llm: {
    provider: (process.env.LLM_PROVIDER || (process.env.LLM_KEY ? 'openai-compatible' : 'mock')).toLowerCase(),
    key: process.env.LLM_KEY || '',
    baseUrl: process.env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
    model: process.env.LLM_MODEL || 'llama-3.3-70b-versatile',
    timeoutMs: intEnv('LLM_TIMEOUT_MS', 9000),
    moderationFailurePolicy: (process.env.MODERATION_FAILURE_POLICY || 'rules-fallback').toLowerCase(),
  },
  webDir: path.join(ROOT_DIR, 'apps', 'web'),
};

export const isProduction = (process.env.NODE_ENV || '').toLowerCase() === 'production';

// Fail fast on unsafe deployment configuration rather than shipping a default
// secret that everyone on the internet knows.
if (isProduction) {
  if (config.jwtSecret.length < 32 || config.jwtSecret.startsWith('krikbuzz-dev')) {
    throw new Error('JWT_SECRET must be set to a random string of at least 32 characters in production');
  }
  if (config.adminSeedEnabled && config.adminPassword === 'admin123') {
    throw new Error('ADMIN_PASSWORD must be changed from its development default in production');
  }
  if (config.dbDriver === 'postgres' && !config.databaseUrl) {
    throw new Error('DATABASE_URL is required when DB_DRIVER=postgres');
  }
  if (config.dbDriver !== 'sqlite' && config.dbDriver !== 'postgres') {
    throw new Error(`Unsupported DB_DRIVER: ${config.dbDriver}`);
  }
  if (!config.redisUrl) {
    console.warn('[config] Redis is not configured — this instance can only fan out to its own connected fans');
  }
}

export const DEMO_MATCH_ID = 'demo';
