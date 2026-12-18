// POST & GET /api/groups/:groupId/receipts -> Upload & fetch receipt images in Cloudflare R2
import {
  jsonResponse,
  constantTimeEqual,
  isValidGroupId,
  checkSameOrigin,
  clampString,
  isValidImageMagicBytes,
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

  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 503);
  }

  {
    const clientKey = await getClientKey(request);
    const rl = await checkRateLimit(env.DB, `receipt:${groupId}:${clientKey}`, 20, 10 * 60 * 1000);
    if (!rl.allowed) {
      return jsonResponse(
        { error: `Too many receipt uploads. Retry in ${rl.retryAfterSec}s.` },
        429,
        { 'Retry-After': String(rl.retryAfterSec) }
      );
    }

    const group = await env.DB.prepare('SELECT organizer_token FROM groups WHERE id = ?')
      .bind(groupId)
      .first();
    if (!group) {
      return jsonResponse({ error: 'Group not found.' }, 404);
    }

    const organizerToken = request.headers.get('X-Organizer-Token') || '';
    const isOrganizer = Boolean(
      organizerToken && constantTimeEqual(group.organizer_token, organizerToken)
    );

    if (!isOrganizer) {
      const memberId = clampString(request.headers.get('X-Member-Id'), 64);
      const inviteToken = request.headers.get('X-Invite-Token') || '';
      if (!memberId || !inviteToken) {
        return jsonResponse({ error: 'Organizer or valid member credentials required.' }, 401);
      }
      const member = await env.DB.prepare(
        'SELECT invite_token FROM members WHERE group_id = ? AND id = ?'
      )
        .bind(groupId, memberId)
        .first();
      if (!member || !constantTimeEqual(member.invite_token, inviteToken)) {
        return jsonResponse({ error: 'Invalid member invite credentials.' }, 403);
      }
    }
  }

  const rawType = (request.headers.get('Content-Type') || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_IMAGE_TYPES.has(rawType)) {
    return jsonResponse({ error: 'Only PNG, JPEG, and WebP images are supported.' }, 400);
  }

  const declaredLen = Number(request.headers.get('Content-Length') || 0);
  if (declaredLen > 5 * 1024 * 1024) {
    return jsonResponse({ error: 'Receipt image must be under 5 MB.' }, 413);
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0) {
    return jsonResponse({ error: 'Empty file upload.' }, 400);
  }
  if (bytes.byteLength > 5 * 1024 * 1024) {
    return jsonResponse({ error: 'Receipt image must be under 5 MB.' }, 413);
  }
  if (!isValidImageMagicBytes(new Uint8Array(bytes), rawType)) {
    return jsonResponse({ error: 'Invalid or corrupted image file.' }, 400);
  }

  const ext = rawType === 'image/png' ? 'png' : rawType === 'image/webp' ? 'webp' : 'jpg';
  const key = `${groupId}/${Date.now()}-${crypto.randomUUID()}.${ext}`;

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
