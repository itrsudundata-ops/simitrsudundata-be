import type { Response } from 'express';

export const SESSION_COOKIE_NAME = 'simita_session';
export const SESSION_COOKIE_TTL = 21600; // 6 hours

export function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

export function extractAuthToken(
  headerToken?: string,
  authHeader?: string,
  cookieHeader?: string,
  fallbackArg?: string,
): string {
  const h = (headerToken || '').trim();
  if (h) return h;
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    const b = authHeader.slice(7).trim();
    if (b) return b;
  }
  const cookies = parseCookieHeader(cookieHeader);
  if (cookies[SESSION_COOKIE_NAME]) {
    return cookies[SESSION_COOKIE_NAME];
  }
  return (fallbackArg || '').trim();
}

export function setSessionCookie(res: Response, token: string): void {
  const isProd = process.env.NODE_ENV === 'production';
  const secure = process.env.COOKIE_SECURE === 'true' || (isProd && process.env.PUBLIC_URL?.startsWith('https://'));
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_COOKIE_TTL}`,
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearSessionCookie(res: Response): void {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
  );
}
