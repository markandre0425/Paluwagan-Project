// GET & PUT /api/groups/:groupId -> Read and sync a Paluwagan group in Cloudflare D1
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
} from '../_security.js';

const ALLOWED_SCHEDULES = new Set(['Daily', 'Weekly', '15th/30th Semi-Monthly', 'Monthly']);
const ALLOWED_STATUSES = new Set(['Unpaid', 'For Verification', 'Paid', 'Late', 'Delinquent']);
const MAX_MEMBERS = 100;
const MAX_AUDIT_LOGS = 500;

function randomToken(len = 16) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export async function onRequestGet({ params, request, env }) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database binding (DB) is not configured.' }, 503);
  }

  const { groupId } = params;
  if (!isValidGroupId(groupId)) {
    return jsonResponse({ error: 'Invalid group ID.' }, 400);
  }

  const clientKey = await getClientKey(request);
  const rl = await checkRateLimit(env.DB, `read:${groupId}:${clientKey}`, 120, 5 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: `Too many requests. Retry in ${rl.retryAfterSec}s.` },
      429,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const organizerToken = request.headers.get('X-Organizer-Token') || '';
  const group = await env.DB.prepare('SELECT * FROM groups WHERE id = ?').bind(groupId).first();
  if (!group) {
    return jsonResponse({ error: 'Group not found.' }, 404);
  }

  const isOrganizer = Boolean(organizerToken && constantTimeEqual(group.organizer_token, organizerToken));

  const [membersRes, paymentsRes, logsRes] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM members WHERE group_id = ? ORDER BY slot_index ASC').bind(groupId),
    env.DB.prepare('SELECT * FROM payments WHERE group_id = ?').bind(groupId),
    env.DB.prepare('SELECT * FROM audit_logs WHERE group_id = ? ORDER BY id DESC').bind(groupId),
  ]);

  const rawMembers = membersRes.results || [];
  let authenticatedMemberId = null;
  if (!isOrganizer) {
    const reqMemberId = clampString(request.headers.get('X-Member-Id'), 64);
    const reqInviteToken = request.headers.get('X-Invite-Token') || '';
    if (reqMemberId && reqInviteToken) {
      const matched = rawMembers.find(
        (m) => m.id === reqMemberId && constantTimeEqual(m.invite_token, reqInviteToken)
      );
      if (matched) authenticatedMemberId = matched.id;
    }
  }

  const members = rawMembers.map((m) => ({
    id: m.id,
    name: m.name,
    ...(isOrganizer ? { inviteToken: m.invite_token } : {}),
    confirmed: Boolean(m.confirmed),
    confirmedAt: m.confirmed_at || null,
    payoutReceived: Boolean(m.payout_received),
    payoutDate: m.payout_date || null,
    payoutHeld: Boolean(m.payout_held),
  }));

  const payments = {};
  for (const p of paymentsRes.results || []) {
    const canViewProof = isOrganizer || (authenticatedMemberId && p.member_id === authenticatedMemberId);
    payments[p.payment_key] = {
      status: p.status,
      refNumber: canViewProof ? p.ref_number : '',
      amount: p.amount,
      note: p.note,
      submittedAt: p.submitted_at,
      lateFee: p.late_fee,
      waived: Boolean(p.waived),
      waiveReason: p.waive_reason,
      proofPreview: canViewProof ? p.receipt_url || null : null,
    };
  }

  const auditLog = (logsRes.results || []).map((a) => ({
    id: a.id,
    time: a.logged_at,
    text: isOrganizer ? a.text : String(a.text || '').replace(/\(Ref:\s*[^)]+\)/g, '(Ref: hidden)'),
  }));

  let hasRecoveryPin = false;
  try {
    const rec = await env.DB.prepare('SELECT 1 AS ok FROM organizer_recovery WHERE group_id = ?')
      .bind(groupId)
      .first();
    hasRecoveryPin = Boolean(rec);
  } catch {
    hasRecoveryPin = false;
  }

  return jsonResponse({
    groupId: group.id,
    groupName: group.name,
    contribution: group.contribution,
    schedule: group.schedule,
    startDate: group.start_date,
    organizerName: group.organizer_name,
    gcashNumber: group.gcash_number,
    mayaNumber: group.maya_number,
    rules: JSON.parse(group.rules_json || '{}'),
    draw: JSON.parse(group.draw_json || '{}'),
    liveRoom: JSON.parse(group.live_room_json || '{}'),
    members,
    payments,
    auditLog,
    hasRecoveryPin,
    updatedAt: group.updated_at,
  });
}

export async function onRequestPut({ params, request, env }) {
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
  const rl = await checkRateLimit(env.DB, `sync:${groupId}:${clientKey}`, 120, 5 * 60 * 1000);
  if (!rl.allowed) {
    return jsonResponse(
      { error: `Sync rate limit reached. Retry in ${rl.retryAfterSec}s.` },
      429,
      { 'Retry-After': String(rl.retryAfterSec) }
    );
  }

  const organizerToken = request.headers.get('X-Organizer-Token') || '';
  const existing = await env.DB.prepare(
    'SELECT organizer_token, updated_at, rules_json FROM groups WHERE id = ?'
  )
    .bind(groupId)
    .first();

  if (!existing) {
    return jsonResponse({ error: 'Group not found.' }, 404);
  }
  if (!organizerToken || !constantTimeEqual(existing.organizer_token, organizerToken)) {
    return jsonResponse({ error: 'Unauthorized organizer token.' }, 403);
  }

  const parsed = await readJsonWithLimit(request, 1024 * 1024);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, parsed.status);
  }
  const body = parsed.data;

  // Optimistic concurrency guard: prevent stale organizer tabs from overwriting member submissions
  const expectedUpdatedAt =
    typeof body.expectedUpdatedAt === 'string' && body.expectedUpdatedAt.trim()
      ? body.expectedUpdatedAt.trim()
      : '';
  if (expectedUpdatedAt && existing.updated_at !== expectedUpdatedAt) {
    return jsonResponse(
      {
        error: 'Group was updated by a member or another device.',
        updatedAt: existing.updated_at,
      },
      409
    );
  }

  let existingRules = {};
  try {
    existingRules = JSON.parse(existing.rules_json || '{}');
  } catch {
    existingRules = {};
  }
  const nextRules = body.rules && typeof body.rules === 'object' ? { ...body.rules } : {};
  if (nextRules.paymentQrUrl === '__KEEP__') {
    if (existingRules.paymentQrUrl) nextRules.paymentQrUrl = existingRules.paymentQrUrl;
    else delete nextRules.paymentQrUrl;
  } else {
    const sanitizedQr = sanitizeProofPreview(nextRules.paymentQrUrl, groupId);
    if (sanitizedQr) nextRules.paymentQrUrl = sanitizedQr;
    else delete nextRules.paymentQrUrl;
  }

  const payments = body.payments && typeof body.payments === 'object' ? body.payments : {};
  const paymentEntries = Object.entries(payments).slice(0, MAX_MEMBERS * MAX_MEMBERS);
  const needsExistingReceipts = paymentEntries.some(([, payment]) => payment?.proofPreview === '__KEEP__');
  const existingReceipts = new Map();
  if (needsExistingReceipts) {
    const receiptRows = await env.DB.prepare(
      'SELECT payment_key, receipt_url FROM payments WHERE group_id = ?'
    )
      .bind(groupId)
      .all();
    for (const row of receiptRows.results || []) {
      if (row.receipt_url) existingReceipts.set(row.payment_key, row.receipt_url);
    }
  }

  const members = Array.isArray(body.members) ? body.members.slice(0, MAX_MEMBERS) : [];
  const contribution = Math.min(10_000_000, Math.max(0, Number(body.contribution || 0) || 0));
  const schedule = ALLOWED_SCHEDULES.has(body.schedule) ? body.schedule : '15th/30th Semi-Monthly';

  const now = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      `UPDATE groups SET
        name = ?, contribution = ?, schedule = ?, start_date = ?,
        organizer_name = ?, gcash_number = ?, maya_number = ?,
        rules_json = ?, draw_json = ?, live_room_json = ?, updated_at = ?
      WHERE id = ?`
    ).bind(
      clampString(body.groupName, 100),
      contribution,
      schedule,
      clampString(body.startDate || now.slice(0, 10), 20),
      clampString(body.organizerName, 80),
      clampString(body.gcashNumber, 40),
      clampString(body.mayaNumber, 40),
      JSON.stringify(nextRules),
      JSON.stringify(body.draw || {}),
      JSON.stringify(body.liveRoom || {}),
      now,
      groupId
    ),
    env.DB.prepare('DELETE FROM members WHERE group_id = ?').bind(groupId),
    env.DB.prepare('DELETE FROM payments WHERE group_id = ?').bind(groupId),
  ];

  members.forEach((m, idx) => {
    statements.push(
      env.DB.prepare(
        `INSERT INTO members (
          id, group_id, name, slot_index, invite_token, confirmed, confirmed_at,
          payout_received, payout_date, payout_held
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        clampString(m.id, 64),
        groupId,
        clampString(m.name, 80),
        idx,
        clampString(m.inviteToken || randomToken(), 48),
        m.confirmed ? 1 : 0,
        m.confirmedAt ? clampString(m.confirmedAt, 48) : null,
        m.payoutReceived ? 1 : 0,
        m.payoutDate ? clampString(m.payoutDate, 48) : null,
        m.payoutHeld ? 1 : 0
      )
    );
  });

  for (const [key, p] of paymentEntries) {
    const [roundStr, ...memberParts] = key.split('_');
    const clampedKey = clampString(key, 80);
    const status = ALLOWED_STATUSES.has(p.status) ? p.status : 'Unpaid';
    const receiptUrl =
      p.proofPreview === '__KEEP__'
        ? existingReceipts.get(clampedKey) ?? null
        : sanitizeProofPreview(p.proofPreview, groupId);
    statements.push(
      env.DB.prepare(
        `INSERT INTO payments (
          group_id, payment_key, round, member_id, status, ref_number, amount,
          note, submitted_at, late_fee, waived, waive_reason, receipt_url
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        groupId,
        clampedKey,
        Math.min(MAX_MEMBERS, Math.max(1, Number(roundStr || 1) || 1)),
        clampString(memberParts.join('_'), 64),
        status,
        clampString(p.refNumber, 80),
        Math.min(10_000_000, Math.max(0, Number(p.amount || 0) || 0)),
        clampString(p.note, 200),
        clampString(p.submittedAt, 48),
        Math.min(10_000_000, Math.max(0, Number(p.lateFee || 0) || 0)),
        p.waived ? 1 : 0,
        clampString(p.waiveReason, 200),
        receiptUrl
      )
    );
  }

  // Append-only audit logs (ignore duplicates by primary key)
  const auditLog = Array.isArray(body.auditLog) ? body.auditLog.slice(0, MAX_AUDIT_LOGS) : [];
  for (const entry of auditLog) {
    statements.push(
      env.DB.prepare(
        'INSERT OR IGNORE INTO audit_logs (id, group_id, logged_at, text) VALUES (?, ?, ?, ?)'
      ).bind(
        clampString(entry.id, 64),
        groupId,
        clampString(entry.time || now, 48),
        clampString(entry.text, 300)
      )
    );
  }

  await env.DB.batch(statements);
  return jsonResponse({ ok: true, updatedAt: now });
}
