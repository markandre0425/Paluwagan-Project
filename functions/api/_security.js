// Shared cybersecurity guardrails for Cloudflare Pages Functions (D1 + R2)
// - D1-backed sliding-window rate limiting & brute-force lockout
// - Payload size caps & strict input validation
// - Constant-time token comparison
// - Same-origin enforcement & hardened security headers

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function isValidGroupId(groupId) {
  return typeof groupId === 'string' && /^[a-z0-9]{6,24}$/.test(groupId);
}

export function checkSameOrigin(request) {
  const origin = request.headers.get('Origin');
  if (!origin) return true; // Non-browser or same-origin requests without Origin header
  try {
    const reqUrl = new URL(request.url);
    const originUrl = new URL(origin);
    return reqUrl.origin === originUrl.origin;
  } catch {
    return false;
  }
}

export async function readJsonWithLimit(request, maxBytes = 256 * 1024) {
  const contentLength = Number(request.headers.get('Content-Length') || 0);
  if (contentLength > maxBytes) {
    return { error: `Payload too large (max ${Math.round(maxBytes / 1024)} KB).`, status: 413 };
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { error: `Payload too large (max ${Math.round(maxBytes / 1024)} KB).`, status: 413 };
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { error: 'Expected JSON object.', status: 400 };
    }
    return { data };
  } catch {
    return { error: 'Invalid JSON body.', status: 400 };
  }
}

export function clampString(val, maxLen = 120) {
  return String(val ?? '').trim().slice(0, maxLen);
}

export function sanitizeProofPreview(val, groupId) {
  if (val == null || val === '') return null;
  const s = String(val);
  if (s.length > 350_000) return null; // Cap inline data-URL receipts at ~350 KB
  if (s.startsWith(`/api/groups/${encodeURIComponent(groupId)}/receipts?key=`)) {
    return s;
  }
  // Allow only raster image data URLs (never SVG or HTML)
  if (/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    return s;
  }
  return null;
}

export function isValidImageMagicBytes(bytes, mimeType) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) return false;
  if (mimeType === 'image/png') {
    return (
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === 'image/jpeg') {
    return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return (
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

async function sha256Hex(str) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function getClientKey(request) {
  const ip =
    request.headers.get('CF-Connecting-IP') ||
    request.headers.get('X-Forwarded-For')?.split(',')[0]?.trim() ||
    'unknown';
  return (await sha256Hex(`rl:${ip}`)).slice(0, 24);
}

async function ensureRateLimitTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS api_rate_limits (
        bucket_key TEXT PRIMARY KEY,
        count INTEGER NOT NULL,
        reset_at INTEGER NOT NULL
      )`
    )
    .run();
}

/**
 * Fixed-window D1 rate limiter.
 * Returns { allowed: true, remaining, resetAt } or { allowed: false, retryAfterSec }.
 */
export async function checkRateLimit(db, bucketKey, maxRequests, windowMs) {
  const now = Date.now();
  await ensureRateLimitTable(db);

  const row = await db
    .prepare('SELECT count, reset_at FROM api_rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first();

  if (!row || row.reset_at <= now) {
    const resetAt = now + windowMs;
    await db
      .prepare(
        `INSERT INTO api_rate_limits (bucket_key, count, reset_at)
         VALUES (?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET count = 1, reset_at = excluded.reset_at`
      )
      .bind(bucketKey, resetAt)
      .run();
    // Opportunistic cleanup of expired buckets to keep api_rate_limits bounded
    await db.prepare('DELETE FROM api_rate_limits WHERE reset_at < ?').bind(now).run().catch(() => {});
    return { allowed: true, remaining: maxRequests - 1, resetAt };
  }

  if (row.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((row.reset_at - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  await db
    .prepare('UPDATE api_rate_limits SET count = count + 1 WHERE bucket_key = ?')
    .bind(bucketKey)
    .run();

  return { allowed: true, remaining: maxRequests - row.count - 1, resetAt: row.reset_at };
}

export async function getFailureLockout(db, bucketKey, maxFailures) {
  const now = Date.now();
  await ensureRateLimitTable(db);
  const row = await db
    .prepare('SELECT count, reset_at FROM api_rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first();
  if (row && row.reset_at > now && row.count >= maxFailures) {
    return { locked: true, retryAfterSec: Math.max(1, Math.ceil((row.reset_at - now) / 1000)) };
  }
  return { locked: false, retryAfterSec: 0 };
}

export async function recordFailure(db, bucketKey, windowMs) {
  const now = Date.now();
  await ensureRateLimitTable(db);
  const row = await db
    .prepare('SELECT count, reset_at FROM api_rate_limits WHERE bucket_key = ?')
    .bind(bucketKey)
    .first();
  if (!row || row.reset_at <= now) {
    await db
      .prepare(
        `INSERT INTO api_rate_limits (bucket_key, count, reset_at)
         VALUES (?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET count = 1, reset_at = excluded.reset_at`
      )
      .bind(bucketKey, now + windowMs)
      .run();
    return 1;
  }
  await db
    .prepare('UPDATE api_rate_limits SET count = count + 1 WHERE bucket_key = ?')
    .bind(bucketKey)
    .run();
  return row.count + 1;
}

export async function clearFailureLockout(db, bucketKey) {
  await ensureRateLimitTable(db);
  await db.prepare('DELETE FROM api_rate_limits WHERE bucket_key = ?').bind(bucketKey).run();
}
