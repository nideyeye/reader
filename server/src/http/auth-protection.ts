import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AuthRateLimiter } from '../services/auth-limits.ts';

function loginName(request: FastifyRequest): string | null {
  const path = request.routeOptions.url;
  if (path !== '/api/v1/auth/login' && path !== '/api/v1/auth/login/totp') return null;
  const username = (request.body as { username?: unknown } | null)?.username;
  return typeof username === 'string' && username.length <= 100 ? username.trim().toLowerCase() : null;
}

function accountKey(request: FastifyRequest): string | null {
  const name = loginName(request);
  return name === null ? null : JSON.stringify(['login', request.ip, name]);
}

/**
 * Failures per account, whatever address they come from. A 6-digit code has a 3-in-a-
 * million chance per guess, so per-IP budgets alone are beatable by rotating addresses;
 * this budget is the one an attacker cannot multiply.
 */
function accountWideKey(request: FastifyRequest): string | null {
  const name = loginName(request);
  return name === null ? null : JSON.stringify(['login-account', name]);
}

export function registerAuthProtection(app: FastifyInstance): void {
  const limiter = new AuthRateLimiter();
  app.addHook('onRequest', async (request) => {
    if (request.method !== 'POST') return;
    const path = request.routeOptions.url;
    let policy: { limit: number; windowMs: number } | undefined;
    // The TOTP endpoint shares the login budget: its 6-digit codes have the same
    // brute-force surface a password does, only smaller.
    if (path === '/api/v1/auth/login' || path === '/api/v1/auth/login/totp') policy = { limit: 60, windowMs: 60_000 };
    else if (path === '/api/v1/auth/register') policy = { limit: 5, windowMs: 600_000 };
    else if (path === '/api/v1/auth/refresh') policy = { limit: 240, windowMs: 60_000 };
    else if (
      path === '/api/v1/auth/password' ||
      path === '/api/v1/me/totp/disable' ||
      path === '/api/v1/admin/users/:id/password'
    )
      policy = { limit: 20, windowMs: 600_000 };
    if (policy) limiter.consume(JSON.stringify([path, request.ip]), policy.limit, policy.windowMs);
  });
  app.addHook('preHandler', async (request) => {
    const key = accountKey(request);
    if (key) limiter.consume(key, 10, 60_000);
    const wide = accountWideKey(request);
    if (wide) limiter.consume(wide, 20, 15 * 60_000);
  });
  app.addHook('onResponse', async (request, reply) => {
    if (reply.statusCode >= 400) return;
    for (const key of [accountKey(request), accountWideKey(request)]) if (key) limiter.reset(key);
  });
}
