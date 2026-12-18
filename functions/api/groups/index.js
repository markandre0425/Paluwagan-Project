// POST /api/groups -> Create a new Paluwagan group in Cloudflare D1
import {
  jsonResponse,
  checkSameOrigin,
  readJsonWithLimit,
  clampString,
  getClientKey,
  checkRateLimit,
  sanitizeProofPreview,
} from '../_security.js';

const ALLOWED_SCHEDULES = new Set(['Daily', 'Weekly', '15th/30th Semi-Monthly', 'Monthly']);

function randomId(len = 10) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 503);
  }
  if (!checkSameOrigin(request)) {
    return jsonResponse({ error: 'Cross-origin request blocked.' }, 403);
  }

  // Rate limit group creation: 12 groups per 10 minutes per IP
  const clientKey = await getClientKey(request);
  const rl = await checkRateLimit(env.DB, `create:${clientKey}`, 12, 10 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: `Too many groups created. Please wait ${rl.retryAfterSec}s before trying again.` },
      429,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const parsed = await readJsonWithLimit(request, 64 * 1024);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, parsed.status);
  }
  const body = parsed.data;

  const groupId = randomId(10);
  const organizerToken = randomId(32);
  const now = new Date().toISOString();
  const contribution = Math.min(10_000_000, Math.max(0, Number(body.contribution || 0) || 0));
  const schedule = ALLOWED_SCHEDULES.has(body.schedule) ? body.schedule : '15th/30th Semi-Monthly';
  const safeRules = body.rules && typeof body.rules === 'object' ? { ...body.rules } : {};
  if (safeRules.paymentQrUrl) {
    const cleanQr = sanitizeProofPreview(safeRules.paymentQrUrl, groupId);
    if (cleanQr) safeRules.paymentQrUrl = cleanQr;
    else delete safeRules.paymentQrUrl;
  }

  await env.DB.prepare(
    `INSERT INTO groups (
      id, organizer_token, name, contribution, schedule, start_date,
      organizer_name, gcash_number, maya_number, rules_json, draw_json, live_room_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      groupId,
      organizerToken,
      clampString(body.groupName, 100),
      contribution,
      schedule,
      clampString(body.startDate || now.slice(0, 10), 20),
      clampString(body.organizerName, 80),
      clampString(body.gcashNumber, 40),
      clampString(body.mayaNumber, 40),
      JSON.stringify(safeRules),
      JSON.stringify(body.draw || {}),
      JSON.stringify(body.liveRoom || {}),
      now
    )
    .run();

  return jsonResponse({ groupId, organizerToken }, 201);
}
