// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { render } from '../src/shared/ui/render-root.ts';
import { RuntimeContext } from '../src/app/providers/runtime-context.tsx';
import { LoginPage } from '../src/features/auth/pages/LoginPage.tsx';
import { ApiError } from '../src/api/errors.ts';

const root = document.createElement('div');
document.body.append(root);
const server = 'https://reader.example.com';
const changes = new Set<() => void>();

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({
    get matches() {
      return false;
    },
    addEventListener: (_: string, listener: () => void) => changes.add(listener),
    removeEventListener: (_: string, listener: () => void) => changes.delete(listener),
  }));
});

afterEach(() => {
  act(() => render(null, root));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('treats TOTP_REQUIRED as a login challenge, not a dead session', () => {
  const challenge = new ApiError('unauthorized', '账号已开启两步验证', 'TOTP_REQUIRED', 401);
  expect(challenge.isAuthFailure).toBe(false);
  // The neighbouring semantics stay put: a plain 401 still ends the session.
  expect(new ApiError('unauthorized', 'invalid', 'BAD_CREDENTIALS', 401).isAuthFailure).toBe(true);
});

function paint(api: Record<string, unknown>) {
  const runtime = {
    api: {
      baseUrl: server,
      setBaseUrl: vi.fn(),
      instance: vi.fn().mockResolvedValue({ userCount: 1, features: { totp: true } }),
      ...api,
    },
    settings: { setServerUrl: vi.fn() },
    authenticated: vi.fn().mockResolvedValue(undefined),
  };
  act(() => {
    render(
      <RuntimeContext value={runtime as never}>
        <LoginPage />
      </RuntimeContext>,
      root,
    );
  });
  return runtime;
}

function setInput(selector: string, value: string) {
  const field = root.querySelector<HTMLInputElement>(selector)!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function submit() {
  act(() => {
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

const flush = () => act(async () => {});
/**
 * Waits past the login page's 350ms server-probe debounce so `instance` resolves.
 * Real time on purpose: fake timers leaked across test files and broke the shared jsdom
 * environment for login-theme; 400ms per test is cheap and honest.
 */
const probe = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });

it('shows the authenticator entry only when the server advertises totp, and swaps fields', async () => {
  paint({});
  await probe();
  expect(root.querySelector('#login-password')).not.toBeNull();
  expect(root.querySelector('#login-totp-code')).toBeNull();
  expect(root.textContent).toContain('使用验证器登录');
  act(() => {
    [...root.querySelectorAll('button')].find((b) => b.textContent === '使用验证器登录')!.click();
  });
  expect(root.querySelector('#login-totp-code')).not.toBeNull();
  expect(root.querySelector('#login-password')).toBeNull();
  expect(root.textContent).toContain('使用密码登录');
});

it('a TOTP_REQUIRED password login switches the form to the code step without an error banner', async () => {
  paint({ login: vi.fn().mockRejectedValue(new ApiError('unauthorized', '账号已开启两步验证', 'TOTP_REQUIRED', 401)) });
  await probe();
  setInput('#login-username', 'owner');
  setInput('#login-password', 'password123');
  submit();
  await flush();
  expect(root.querySelector('#login-totp-code')).not.toBeNull();
  expect(root.querySelector('.login-notice.is-error')).toBeNull();
  expect(root.textContent).toContain('验证器动态码');
});

it('authenticator mode signs in through loginTotp and completes the session handshake', async () => {
  const runtime = paint({ loginTotp: vi.fn().mockResolvedValue({}) });
  await probe();
  act(() => {
    [...root.querySelectorAll('button')].find((b) => b.textContent === '使用验证器登录')!.click();
  });
  setInput('#login-username', 'owner');
  setInput('#login-totp-code', '123456');
  submit();
  await flush();
  expect(
    (runtime.api as unknown as { loginTotp: (u: string, c: string) => Promise<unknown> }).loginTotp,
  ).toHaveBeenCalledWith('owner', '123456');
  expect(
    (runtime as { settings: { setServerUrl: ReturnType<typeof vi.fn> } }).settings.setServerUrl,
  ).toHaveBeenCalledWith(server);
  expect((runtime as { authenticated: ReturnType<typeof vi.fn> }).authenticated).toHaveBeenCalled();
});

it('hides the authenticator entry when the server does not advertise totp', async () => {
  const runtime = {
    api: {
      baseUrl: server,
      setBaseUrl: vi.fn(),
      instance: vi.fn().mockResolvedValue({ userCount: 1, features: { totp: false } }),
    },
    settings: { setServerUrl: vi.fn() },
    authenticated: vi.fn(),
  };
  act(() => {
    render(
      <RuntimeContext value={runtime as never}>
        <LoginPage />
      </RuntimeContext>,
      root,
    );
  });
  await probe();
  expect(root.textContent).not.toContain('使用验证器登录');
  expect(root.querySelector('#login-totp-code')).toBeNull();
});
