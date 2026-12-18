// POST /api/groups/:groupId/recovery
// Supports:
//  - action: "set_pin" (requires X-Organizer-Token header) -> hashes & stores recovery PIN/passphrase in D1
//  - action: "unlock" (public, brute-force protected) -> verifies PIN/passphrase and returns { groupId, organizerToken }

import {
  jsonResponse,
  constantTimeEqual,
  isValidGroupId,
  checkSameOrigin,
  readJsonWithLimit,
  getClientKey,
  getFailureLockout,
  recordFailure,
  clearFailureLockout,
} from '../../_security.js';

const PBKDF2_ITERATIONS = 100_000;
const MIN_PIN_LENGTH = 6;
const MAX_UNLOCK_FAILURES = 5;
const UNLOCK_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes per IP
const MAX_GROUP_UNLOCK_FAILURES = 15;
const GROUP_LOCKOUT_MS = 60 * 60 * 1000; // 60 minutes per group across all IPs

function randomToken(len = 32) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(len);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

function nowManilaTimestamp() {
  return new Date().toLocaleString('en-PH', {
    month: 'short',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Manila',
  });
}

function toHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

async function derivePinHash(pin, saltHex) {
  const enc = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: fromHex(saltHex),
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return toHex(new Uint8Array(derived));
}

async function ensureRecoveryTable(db) {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS organizer_recovery (
        group_id TEXT PRIMARY KEY,
        pin_salt TEXT NOT NULL,
        pin_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
      )`
    )
    .run();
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

  const parsed = await readJsonWithLimit(request, 8 * 1024);
  if (parsed.error) {
    return jsonResponse({ error: parsed.error }, parsed.status);
  }
  const body = parsed.data;
  const action = String(body.action || '');

  const group = await env.DB.prepare('SELECT id, organizer_token FROM groups WHERE id = ?')
    .bind(groupId)
    .first();
  if (!group) {
    return jsonResponse({ error: 'Group not found.' }, 404);
  }

  if (action === 'rotate_token') {
    const organizerToken = request.headers.get('X-Organizer-Token') || '';
    if (!organizerToken || !constantTimeEqual(group.organizer_token, organizerToken)) {
      return jsonResponse({ error: 'Unauthorized organizer token.' }, 403);
    }
    const nextToken = randomToken(32);
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare('UPDATE groups SET organizer_token = ?, updated_at = ? WHERE id = ?').bind(
        nextToken,
        now,
        groupId
      ),
      env.DB.prepare(
        'INSERT OR IGNORE INTO audit_logs (id, group_id, logged_at, text) VALUES (?, ?, ?, ?)'
      ).bind(
        `a-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`,
        groupId,
        nowManilaTimestamp(),
        'Organizer session rotated; other devices signed out.'
      ),
    ]);
    return jsonResponse({ ok: true, organizerToken: nextToken, updatedAt: now });
  }

  const pin = String(body.pin || '').trim();
  if (pin.length < MIN_PIN_LENGTH || pin.length > 64) {
    return jsonResponse(
      { error: `PIN or passphrase must be ${MIN_PIN_LENGTH} to 64 characters.` },
      400
    );
  }

  await ensureRecoveryTable(env.DB);

  if (action === 'set_pin') {
    const organizerToken = request.headers.get('X-Organizer-Token') || '';
    if (!organizerToken || !constantTimeEqual(group.organizer_token, organizerToken)) {
      return jsonResponse({ error: 'Unauthorized organizer token.' }, 403);
    }

    const saltBytes = new Uint8Array(16);
    crypto.getRandomValues(saltBytes);
    const pinSalt = toHex(saltBytes);
    const pinHash = await derivePinHash(pin, pinSalt);
    const now = new Date().toISOString();
    const shouldRotate = Boolean(body.rotateToken);
    const nextToken = shouldRotate ? randomToken(32) : group.organizer_token;

    const stmts = [
      env.DB.prepare(
        `INSERT INTO organizer_recovery (group_id, pin_salt, pin_hash, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(group_id) DO UPDATE SET
           pin_salt = excluded.pin_salt,
           pin_hash = excluded.pin_hash,
           updated_at = excluded.updated_at`
      ).bind(groupId, pinSalt, pinHash, now),
      env.DB.prepare(
        'INSERT OR IGNORE INTO audit_logs (id, group_id, logged_at, text) VALUES (?, ?, ?, ?)'
      ).bind(
        `a-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`,
        groupId,
        nowManilaTimestamp(),
        shouldRotate
          ? 'Organizer Recovery PIN updated and other devices signed out.'
          : 'Organizer Recovery PIN/passphrase updated.'
      ),
    ];
    if (shouldRotate) {
      stmts.unshift(
        env.DB.prepare('UPDATE groups SET organizer_token = ?, updated_at = ? WHERE id = ?').bind(
          nextToken,
          now,
          groupId
        )
      );
    }

    await env.DB.batch(stmts);
    return jsonResponse({
      ok: true,
      hasRecoveryPin: true,
      ...(shouldRotate ? { organizerToken: nextToken, updatedAt: now } : {}),
    });
  }

  if (action === 'unlock') {
    const clientKey = await getClientKey(request);
    const ipLockoutBucket = `pin_fail:${groupId}:${clientKey}`;
    const groupLockoutBucket = `pin_fail_group:${groupId}`;

    const [ipLockout, groupLockout] = await Promise.all([
      getFailureLockout(env.DB, ipLockoutBucket, MAX_UNLOCK_FAILURES),
      getFailureLockout(env.DB, groupLockoutBucket, MAX_GROUP_UNLOCK_FAILURES),
    ]);

    if (groupLockout.locked) {
      return jsonResponse(
        {
          error: `Too many failed PIN attempts on this group. Try again in ${Math.ceil(
            groupLockout.retryAfterSec / 60
          )} min.`,
        },
        429,
        { 'Retry-After': String(groupLockout.retryAfterSec) }
      );
    }
    if (ipLockout.locked) {
      return jsonResponse(
        {
          error: `Too many failed PIN attempts. Try again in ${Math.ceil(
            ipLockout.retryAfterSec / 60
          )} min.`,
        },
        429,
        { 'Retry-After': String(ipLockout.retryAfterSec) }
      );
    }

    const record = await env.DB.prepare(
      'SELECT pin_salt, pin_hash FROM organizer_recovery WHERE group_id = ?'
    )
      .bind(groupId)
      .first();

    if (!record) {
      return jsonResponse(
        { error: 'No recovery PIN has been set for this group yet.' },
        404
      );
    }

    const candidateHash = await derivePinHash(pin, record.pin_salt);
    if (!constantTimeEqual(candidateHash, record.pin_hash)) {
      const [ipFailures, groupFailures] = await Promise.all([
        recordFailure(env.DB, ipLockoutBucket, UNLOCK_LOCKOUT_MS),
        recordFailure(env.DB, groupLockoutBucket, GROUP_LOCKOUT_MS),
      ]);
      const remainingIp = Math.max(0, MAX_UNLOCK_FAILURES - ipFailures);
      const remainingGroup = Math.max(0, MAX_GROUP_UNLOCK_FAILURES - groupFailures);
      const lockedOut = remainingIp === 0 || remainingGroup === 0;
      return jsonResponse(
        {
          error: !lockedOut
            ? `Incorrect recovery PIN or passphrase (${remainingIp} attempt${
                remainingIp === 1 ? '' : 's'
              } left).`
            : remainingGroup === 0
              ? 'Too many failed PIN attempts on this group. Locked for 60 minutes.'
              : 'Too many failed PIN attempts. Locked for 15 minutes.',
        },
        lockedOut ? 429 : 403
      );
    }

    await Promise.all([
      clearFailureLockout(env.DB, ipLockoutBucket),
      clearFailureLockout(env.DB, groupLockoutBucket),
    ]);

    return jsonResponse({
      ok: true,
      groupId: group.id,
      organizerToken: group.organizer_token,
    });
  }

  return jsonResponse({ error: 'Unsupported recovery action.' }, 400);
}
