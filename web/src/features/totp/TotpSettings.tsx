import { useEffect, useState } from 'react';
import type { ReaderApi } from '../../api/client.ts';
import { ApiError, describeError } from '../../api/errors.ts';

/**
 * 两步验证 (TOTP) enrollment and management (/me/account).
 *
 * The QR encoder (`uqr`, ~4KB) is imported lazily so it only loads on this page, and
 * the QR is rendered from the otpauth URI the server just handed us — nothing about
 * the account is derived client-side.
 */
type Phase = 'loading' | 'off' | 'setup' | 'recovery' | 'on';

export function TotpSettings({ api }: { api: ReaderApi }) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [enroll, setEnroll] = useState<{ secret: string; otpauthUri: string } | null>(null);
  const [qrSvg, setQrSvg] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void api
      .totpStatus()
      .then((status) => {
        if (active) setPhase(status.enabled ? 'on' : 'off');
      })
      .catch(() => {
        if (active) setPhase('off');
      });
    return () => {
      active = false;
    };
  }, [api]);

  useEffect(() => {
    if (phase !== 'setup' || !enroll) return;
    let active = true;
    void import('uqr').then(({ renderSVG }) => {
      if (active) setQrSvg(renderSVG(enroll.otpauthUri));
    });
    return () => {
      active = false;
    };
  }, [phase, enroll]);

  const run = async (work: () => Promise<void>, invalid = '') => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (reason) {
      // Server wording is English, and describeError hides it; say the useful thing.
      setError(
        invalid && reason instanceof ApiError && ['BAD_PASSWORD', 'INVALID_CODE'].includes(reason.code)
          ? invalid
          : describeError(reason, '操作失败，请重试'),
      );
    } finally {
      setBusy(false);
    }
  };

  const copyText = async (label: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setNotice(`已复制${label}`);
      setTimeout(() => setNotice(''), 2000);
    } catch {
      setError('当前环境不支持一键复制，请手动选择复制');
    }
  };

  const downloadCodes = () => {
    const blob = new Blob([`reader 恢复码\n\n${recoveryCodes.join('\n')}\n`], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'reader-recovery-codes.txt';
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="media-account-panel totp-settings" aria-label="两步验证">
      <h3>两步验证</h3>
      {phase === 'loading' && <p>正在读取两步验证状态…</p>}
      {phase === 'off' && (
        <>
          <p>
            开启后可用验证器 App（Google Authenticator、Aegis、1Password 等）的 6 位动态码直接登录，无需密码；
            密码登录也会要求补一次动态码。开启前会生成 8 个一次性恢复码，请务必保存。
          </p>
          <button
            type="button"
            className="media-primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                setEnroll(await api.totpSetup());
                setCode('');
                setPhase('setup');
              })
            }
          >
            开启两步验证
          </button>
        </>
      )}
      {phase === 'setup' && enroll && (
        <>
          <p>用验证器 App 扫描二维码，或手动输入密钥，然后输入 App 当前显示的 6 位动态码确认。</p>
          {qrSvg && <div className="totp-qr" aria-label="两步验证二维码" dangerouslySetInnerHTML={{ __html: qrSvg }} />}
          <dl>
            <dt>密钥（手动输入用）</dt>
            <dd className="totp-secret">{enroll.secret.replace(/(.{4})/g, '$1 ').trim()}</dd>
          </dl>
          <label className="totp-code-field">
            动态码
            <input
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(event) => setCode(event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            className="media-primary"
            disabled={busy || !code.trim()}
            onClick={() =>
              void run(async () => {
                const { recoveryCodes: codes } = await api.totpEnable(code.trim());
                setRecoveryCodes(codes);
                setPhase('recovery');
              }, '动态码不正确，请检查验证器时间后重试')
            }
          >
            确认开启
          </button>
        </>
      )}
      {phase === 'recovery' && (
        <>
          <p>
            两步验证已开启。请把恢复码保存到安全的地方——丢失验证器时它们是唯一的自助登录方式，每个只能用一次，
            关闭此页面后不再显示。
          </p>
          <ul className="totp-recovery">
            {recoveryCodes.map((value) => (
              <li key={value}>{value}</li>
            ))}
          </ul>
          <div className="totp-recovery-actions">
            <button type="button" disabled={busy} onClick={() => void copyText('全部恢复码', recoveryCodes.join('\n'))}>
              复制全部
            </button>
            <button type="button" disabled={busy} onClick={downloadCodes}>
              下载为文本
            </button>
          </div>
          <button
            type="button"
            className="media-primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                // The server already revoked this session when 2FA was enabled; signing
                // out locally walks the user through their first code-based login.
                await api.signOut();
              })
            }
          >
            我已保存，用验证器重新登录
          </button>
        </>
      )}
      {phase === 'on' && (
        <>
          <p>已开启：验证器动态码可直接登录，密码登录需补动态码。</p>
          <label className="totp-code-field">
            账号密码
            <input
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            className="media-primary"
            disabled={busy || !password}
            onClick={() =>
              void run(async () => {
                await api.totpDisable(password);
                setPhase('off');
                setPassword('');
              }, '密码不正确')
            }
          >
            关闭两步验证
          </button>
        </>
      )}
      {notice && (
        <p role="status" className="totp-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="totp-notice is-error">
          {error}
        </p>
      )}
    </section>
  );
}
