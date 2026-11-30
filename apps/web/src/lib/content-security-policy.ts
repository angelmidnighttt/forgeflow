/**
 * The Content-Security-Policy of every page. Scripts run only with this request's nonce, or when
 * a script that has it loads them ('strict-dynamic'): an injected <script> or event handler does
 * not run even if markup gets through. Next.js puts the nonce on its own scripts by reading this
 * header (src/proxy.ts sets it; app/layout.tsx renders every page per request so a nonce exists).
 *
 * Inline styles stay allowed: React and Radix write style attributes into server-rendered markup,
 * and styles cannot run code. Everything else (fetch, fonts, images) comes from the site itself;
 * the api is served under the same origin, at /api.
 */
export function contentSecurityPolicy(nonce: string, development = false): string {
  return [
    "default-src 'self'",
    // In development React evaluates code to rebuild server error stacks in the browser.
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ''}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' blob: data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    // Locally the site is plain http: upgrading would send its requests to https://localhost.
    ...(development ? [] : ['upgrade-insecure-requests']),
  ].join('; ');
}

/** A fresh nonce: 128 random bits, base64. */
export function newNonce(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('base64');
}
