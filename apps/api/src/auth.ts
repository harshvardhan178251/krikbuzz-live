import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from './config.js';
import { getUserById, publicUser } from './db.js';

export type AuthedUser = ReturnType<typeof publicUser>;

export function hashPassword(password: string): string {
  return bcrypt.hashSync(password, 10);
}

export function verifyPassword(password: string, hash: string): boolean {
  try {
    return bcrypt.compareSync(password, hash);
  } catch {
    return false;
  }
}

export function signToken(user: { id: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, role: user.role, kind: 'access' },
    config.jwtSecret,
    { expiresIn: '7d' }
  );
}

/** Short-lived (60s) single-purpose token for WebSocket handshakes. */
export function signWsTicket(user: { id: string; role: string }): string {
  return jwt.sign(
    { sub: user.id, role: user.role, kind: 'ws-ticket' },
    config.jwtSecret,
    { expiresIn: '60s' }
  );
}

export async function userFromWsTicket(ticket: string | null): Promise<AuthedUser | null> {
  if (!ticket) return null;
  try {
    const payload = jwt.verify(ticket, config.jwtSecret) as { sub: string; kind?: string };
    if (payload.kind !== 'ws-ticket') return null;
    const row = await getUserById(payload.sub);
    return row ? publicUser(row) : null;
  } catch { return null; }
}

/** Returns the user for a token, or null. Never throws. */
export async function userFromToken(token: string | undefined | null): Promise<AuthedUser | null> {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwtSecret) as { sub: string };
    if (!payload || typeof payload.sub !== 'string') return null;
    const row = await getUserById(payload.sub);
    return row ? publicUser(row) : null;
  } catch {
    return null;
  }
}

function bearer(req: FastifyRequest): string | null {
  const header = req.headers.authorization;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export async function authenticate(req: FastifyRequest, reply: FastifyReply) {
  const user = await userFromToken(bearer(req));
  if (!user) {
    return reply.code(401).send({ error: 'Authentication required' });
  }
  (req as any).user = user;
}

export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  await authenticate(req, reply);
  if (reply.sent) return;
  const user = (req as any).user as AuthedUser;
  if (user.role !== 'admin') {
    return reply.code(403).send({ error: 'Admin role required' });
  }
}

export function requestUser(req: FastifyRequest): AuthedUser | null {
  return (req as any).user ?? null;
}

/** Used by the WebSocket route where browsers cannot set an Authorization header. */
export function tokenFromAnywhere(req: FastifyRequest, url: URL): string | null {
  const fromQuery = url.searchParams.get('token');
  if (fromQuery) return fromQuery;
  const cookies = req.headers.cookie || '';
  const match = /(?:^|;\s*)krikbuzz_token=([^;]+)/.exec(cookies);
  if (match) return decodeURIComponent(match[1]);
  return bearer(req);
}
