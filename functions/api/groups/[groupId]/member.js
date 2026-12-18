// POST /api/groups/:groupId/member -> Member-scoped D1 actions (confirm slot, submit payment, react)
import {
  jsonResponse,
  constantTimeEqual,
  isValidGroupId,
  checkSameOrigin,
  readJsonWithLimit,
  clampString,
  sanitizeProofPreview,
  getClientKey,
  checkRateLimit,
} from '../../_security.js';

const ALLOWED_REACTIONS = new Set(['🔥', '👏', '🍀', '😂']);

function nowTimestamp() {
  return new Date().toLocaleString('en-PH', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Manila',
  });
}

export async function onRequestPost({ params, request, env }) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 503);
  }
  if (!checkSameOrigin(request)) {
    return jsonResponse({ error: 'Cross-origin request blocked.' }, 403);
  }

  const { groupId } = params;
  if (!isValidGroupId(groupId)) {
    return jsonResponse({ error: 'Invalid group ID.' }, 400);
  }

  const clientKey = await getClientKey(request);
  const rl = await checkRateLimit(env.DB, `member:${groupId}:${clientKey}`, 30, 5 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: `Too many requests. Please wait ${rl.retryAfterSec}s.` },
      429,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const parsed = await readJsonWithLimit(request, 400 * 1024);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, parsed.status);
  }
  const body = parsed.data;
  const { action, memberId, inviteToken } = body;

  // Live room emoji reaction can be sent by any viewer in the group
  if (action === 'react') {
    const emoji = String(body.emoji || '');
    if (!ALLOWED_REACTIONS.has(emoji)) {
      return jsonResponse({ error: 'Invalid reaction.' }, 400);
    }
    const group = await env.DB.prepare('SELECT live_room_json FROM groups WHERE id = ?').bind(groupId).first();
    if (!group) return jsonResponse({ error: 'Group not found.' }, 404);

    const liveRoom = JSON.parse(group.live_room_json || '{}');
    const reactions = { ...(liveRoom.reactions || {}) };
    reactions[emoji] = Number(reactions[emoji] || 0) + 1;
    const nextLiveRoom = { ...liveRoom, reactions };

    await env.DB.prepare('UPDATE groups SET live_room_json = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(nextLiveRoom), new Date().toISOString(), groupId)
      .run();

    return jsonResponse({ ok: true, reactions });
  }

  if (!memberId || !inviteToken) {
    return jsonResponse({ error: 'Missing memberId or inviteToken.' }, 401);
  }

  const member = await env.DB.prepare(
    'SELECT id, name, invite_token, confirmed FROM members WHERE group_id = ? AND id = ?'
  )
    .bind(groupId, clampString(memberId, 64))
    .first();

  if (!member || !constantTimeEqual(member.invite_token, String(inviteToken))) {
    return jsonResponse({ error: 'Invalid member invite link.' }, 403);
  }

  const timestamp = nowTimestamp();
  const logId = `a-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`;

  if (action === 'confirm') {
    if (member.confirmed) {
      return jsonResponse({ ok: true, alreadyConfirmed: true });
    }
    await env.DB.batch([
      env.DB.prepare(
        'UPDATE members SET confirmed = 1, confirmed_at = ? WHERE group_id = ? AND id = ?'
      ).bind(timestamp, groupId, member.id),
      env.DB.prepare(
        'INSERT OR IGNORE INTO audit_logs (id, group_id, logged_at, text) VALUES (?, ?, ?, ?)'
      ).bind(logId, groupId, timestamp, `${member.name} confirmed assigned slot & late-fee rules.`),
      env.DB.prepare('UPDATE groups SET updated_at = ? WHERE id = ?').bind(new Date().toISOString(), groupId),
    ]);
    return jsonResponse({ ok: true, confirmedAt: timestamp });
  }

  if (action === 'submit_payment') {
    const round = Math.floor(Number(body.round || 0));
    const refNumber = clampString(body.refNumber, 80);
    const proofPreview = sanitizeProofPreview(body.proofPreview, groupId);
    if (!refNumber) {
      return jsonResponse({ error: 'Reference number is required.' }, 400);
    }

    const [group, memberCountRow] = await Promise.all([
      env.DB.prepare('SELECT contribution FROM groups WHERE id = ?').bind(groupId).first(),
      env.DB.prepare('SELECT COUNT(*) AS total FROM members WHERE group_id = ?').bind(groupId).first(),
    ]);
    if (!group) return jsonResponse({ error: 'Group not found.' }, 404);
    const maxRounds = Math.max(1, Number(memberCountRow?.total || 1));
    if (!Number.isFinite(round) || round < 1 || round > maxRounds) {
      return jsonResponse({ error: `Round must be between 1 and ${maxRounds}.` }, 400);
    }

    const paymentKey = `${round}_${member.id}`;
    const existing = await env.DB.prepare(
      'SELECT status, late_fee, waived, waive_reason FROM payments WHERE group_id = ? AND payment_key = ?'
    )
      .bind(groupId, paymentKey)
      .first();

    if (existing?.status === 'Paid') {
      return jsonResponse(
        { error: `Round ${round} is already marked Paid and cannot be overwritten.` },
        409
      );
    }

    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO payments (
          group_id, payment_key, round, member_id, status, ref_number, amount,
          note, submitted_at, late_fee, waived, waive_reason, receipt_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, payment_key) DO UPDATE SET
          status = excluded.status,
          ref_number = excluded.ref_number,
          amount = excluded.amount,
          note = excluded.note,
          submitted_at = excluded.submitted_at,
          receipt_url = excluded.receipt_url`
      ).bind(
        groupId,
        paymentKey,
        round,
        member.id,
        'For Verification',
        refNumber,
        Number(group.contribution || 0),
        'Submitted via Member Portal',
        timestamp,
        Number(existing?.late_fee || 0),
        existing?.waived ? 1 : 0,
        String(existing?.waive_reason || ''),
        proofPreview
      ),
      env.DB.prepare(
        'INSERT OR IGNORE INTO audit_logs (id, group_id, logged_at, text) VALUES (?, ?, ?, ?)'
      ).bind(logId, groupId, timestamp, `${member.name} submitted Round ${round} payment proof (Ref: ${refNumber}).`),
      env.DB.prepare('UPDATE groups SET updated_at = ? WHERE id = ?').bind(new Date().toISOString(), groupId),
    ]);

    return jsonResponse({ ok: true, submittedAt: timestamp });
  }

  return jsonResponse({ error: 'Unsupported member action.' }, 400);
}
