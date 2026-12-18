// POST & GET /api/groups/:groupId/receipts -> Upload & fetch receipt images in Cloudflare R2
import {
  jsonResponse,
  isValidGroupId,
  checkSameOrigin,
  getClientKey,
  checkRateLimit,
} from '../../_security.js';

const ALLOWED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

export async function onRequestPost({ params, request, env }) {
  if (!env.RECEIPTS) {
    return jsonResponse({ error: 'R2 bucket binding (RECEIPTS) is not configured.' }, 503);
  }
  if (!checkSameOrigin(request)) {
    return jsonResponse({ error: 'Cross-origin request blocked.' }, 403);
  }

  const { groupId } = params;
  if (!isValidGroupId(groupId)) {
    return jsonResponse({ error: 'Invalid group ID.' }, 400);
  }

  if (env.DB) {
    const clientKey = await getClientKey(request);
    const rl = await checkRateLimit(env.DB, `receipt:${groupId}:${clientKey}`, 20, 10 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: `Too many receipt uploads. Retry in ${rl.retryAfterSec}s.` },
        429,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }
    const exists = await env.DB.prepare('SELECT 1 AS ok FROM groups WHERE id = ?').bind(groupId).first();
    if (!exists) {
      return jsonResponse({ error: 'Group not found.' }, 404);
    }
  }

  const rawType = (request.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(rawType)) {
    return jsonResponse({ error: 'Only PNG, JPEG, and WebP images are supported.' }, 400);
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) {
    return jsonResponse({ error: 'Empty file upload.' }, 400);
  }
  if (bytes.byteLength > 5 * 1024 * 1024) {
    return jsonResponse({ error: 'Receipt image must be under 5 MB.' }, 413);
  }

  const ext = rawType === 'image/png' ? 'png' : rawType === 'image/webp' ? 'webp' : 'jpg';
  const key = `${groupId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;

  await env.RECEIPTS.put(key, bytes, {
    httpMetadata: { contentType: rawType },
  });

  const url = `/api/groups/${encodeURIComponent(groupId)}/receipts?key=${encodeURIComponent(key)}`;
  return jsonResponse({ key, url }, 201);
}

export async function onRequestGet({ params, request, env }) {
  if (!env.RECEIPTS) {
    return new Response('R2 bucket binding (RECEIPTS) is not configured.', { status: 503 });
  }

  const { groupId } = params;
  if (!isValidGroupId(groupId)) {
    return new Response('Bad Request', { status: 400 });
  }

  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  if (!key.startsWith(`${groupId}/`) || key.includes('..')) {
    return new Response('Forbidden', { status: 403 });
  }

  const obj = await env.RECEIPTS.get(key);
  if (!obj) {
    return new Response('Not Found', { status: 404 });
  }

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set('Cache-Control', 'private, max-age=3600');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox");
  return new Response(obj.body, { headers });
}
