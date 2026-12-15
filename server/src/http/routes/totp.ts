import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.ts';
import { authenticate, currentUser, requireAdmin } from '../auth.ts';
import { badRequest } from '../../lib/errors.ts';

/**
 * Two-step verification endpoints. Kept in this dedicated file — rather than folded
 * into routes/auth.ts — so the whole feature stays a small, drop-on-rebase patch:
 * upstream owns auth.ts, and every route here is new surface that did not exist there.
 */
export function registerTotpRoutes(app: FastifyInstance, ctx: AppContext): void {
  const authenticateFn = authenticate(ctx);

  app.get('/api/v1/me/totp', { preHandler: authenticateFn }, async (request) => {
    return { enabled: ctx.totp!.isEnabled(currentUser(request).id) };
  });

  app.post('/api/v1/me/totp/setup', { preHandler: authenticateFn }, async (request) => {
    return ctx.totp!.setup(currentUser(request).id);
  });

  app.post('/api/v1/me/totp/enable', { preHandler: authenticateFn }, async (request) => {
    const code = (request.body as { code?: unknown } | null)?.code;
    if (typeof code !== 'string' || !code.trim()) throw badRequest('请填写验证码');
    const recoveryCodes = await ctx.totp!.enable(currentUser(request).id, code);
    return { recoveryCodes };
  });

  app.post('/api/v1/me/totp/disable', { preHandler: authenticateFn }, async (request) => {
    const password = (request.body as { password?: unknown } | null)?.password;
    if (typeof password !== 'string' || !password) throw badRequest('请填写账号密码');
    await ctx.totp!.disable(currentUser(request).id, password);
    return { ok: true };
  });

  app.post('/api/v1/admin/users/:id/totp/reset', { preHandler: authenticateFn }, async (request) => {
    requireAdmin(request);
    ctx.totp!.adminReset((request.params as { id: string }).id);
    return { ok: true };
  });

  // Passwordless sign-in with an authenticator code or a recovery code. Shares the
  // login rate limits and per-account failure budget (auth-protection.ts).
  app.post('/api/v1/auth/login/totp', async (request) => {
    const body = (request.body ?? {}) as { username?: unknown; code?: unknown };
    if (
      typeof body.username !== 'string' ||
      !body.username ||
      body.username.length > 100 ||
      typeof body.code !== 'string' ||
      !body.code.trim() ||
      body.code.length > 64
    )
      throw badRequest('请填写用户名和验证码');
    const row = await ctx.totp!.authenticate(body.username, body.code);
    return ctx.users.issueSession(row, (request.headers['user-agent'] ?? '') as string);
  });
}
