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
const MAX_UNLOCK_FAILURES = 5;
const UNLOCK_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes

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
  const pin = String(body.pin || '').trim();

  if (pin.length < 4 || pin.length > 64) {
    return jsonResponse({ error: 'PIN or passphrase must be 4 to 64 characters.' }, 400);
  }

  const group = await env.DB.prepare('SELECT id, organizer_token FROM groups WHERE id = ?')
    .bind(groupId)
    .first();
  if (!group) {
    return jsonResponse({ error: 'Group not found.' }, 404);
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

    await env.DB.batch([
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
        `a-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        groupId,
        new Date().toLocaleString('en-PH', {
          month: 'short',
          day: '2-digit',
          year: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
          timeZone: 'Asia/Manila',
        }),
        'Organizer Recovery PIN/passphrase updated.'
      ),
    ]);

    return jsonResponse({ ok: true, hasRecoveryPin: true });
  }

  if (action === 'unlock') {
    const clientKey = await getClientKey(request);
    const lockoutBucket = `pin_fail:${groupId}:${clientKey}`;
    const lockout = await getFailureLockout(env.DB, lockoutBucket, MAX_UNLOCK_FAILURES);
    if (lockout.locked) {
      return jsonResponse(
        { error: `Too many failed PIN attempts. Try again in ${Math.ceil(lockout.retryAfterSec / 60)} min.` },
        429,
        { 'Retry-After': String(lockout.retryAfterSec) }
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
      const failures = await recordFailure(env.DB, lockoutBucket, UNLOCK_LOCKOUT_MS);
      const remaining = Math.max(0, MAX_UNLOCK_FAILURES - failures);
      return jsonResponse(
        {
          error:
            remaining > 0
              ? `Incorrect recovery PIN or passphrase (${remaining} attempt${remaining === 1 ? '' : 's'} left).`
              : 'Too many failed PIN attempts. Locked for 15 minutes.',
        },
        remaining === 0 ? 429 : 403
      );
    }

    await clearFailureLockout(env.DB, lockoutBucket);

    return jsonResponse({
      ok: true,
      groupId: group.id,
      organizerToken: group.organizer_token,
    });
  }

  return jsonResponse({ error: 'Unsupported recovery action.' }, 400);
}
