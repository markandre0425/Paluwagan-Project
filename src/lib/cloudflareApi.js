// Lightweight client for Cloudflare Pages Functions (D1 + R2)
// Includes AbortController request timeouts and clean error surfacing.

const CLOUD_META_KEY = 'paluwagan_cf_meta_v1';
const DEFAULT_TIMEOUT_MS = 12_000;
const UPLOAD_TIMEOUT_MS = 20_000;

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Request timed out. Please check your connection and try again.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function parseError(res, fallback) {
  const data = await res.json().catch(() => ({}));
  return new Error(data.error || `${fallback} (${res.status})`);
}

export function getCloudMeta() {
  try {
    const raw = localStorage.getItem(CLOUD_META_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveCloudMeta(meta) {
  try {
    if (!meta) localStorage.removeItem(CLOUD_META_KEY);
    else localStorage.setItem(CLOUD_META_KEY, JSON.stringify(meta));
  } catch {
    // Ignore storage errors
  }
}

export function getGroupIdFromUrl() {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  return params.get('g') || null;
}

export function getMemberIdFromUrl() {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  return params.get('m') || null;
}

export function getMemberTokenFromUrl() {
  if (typeof window === 'undefined') return null;
  const params = new URLSearchParams(window.location.search);
  return params.get('t') || null;
}

export function generateInviteToken() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

export function buildMemberInviteUrl(groupId, memberId, inviteToken) {
  if (typeof window === 'undefined' || !groupId) return '';
  const base = `${window.location.origin}${window.location.pathname}`;
  const params = new URLSearchParams();
  params.set('g', groupId);
  if (memberId) params.set('m', memberId);
  if (inviteToken) params.set('t', inviteToken);
  return `${base}?${params.toString()}`;
}

export async function createCloudGroup(state) {
  const res = await fetchWithTimeout('/api/groups', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state),
  });
  if (!res.ok) throw await parseError(res, 'Upload failed');
  return res.json(); // { groupId, organizerToken }
}

export async function fetchCloudGroup(groupId, organizerToken = '') {
  const headers = organizerToken ? { 'X-Organizer-Token': organizerToken } : {};
  const res = await fetchWithTimeout(`/api/groups/${encodeURIComponent(groupId)}`, { headers });
  if (!res.ok) throw await parseError(res, 'Fetch failed');
  return res.json();
}

export async function syncCloudGroup(groupId, organizerToken, state) {
  const res = await fetchWithTimeout(`/api/groups/${encodeURIComponent(groupId)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      'X-Organizer-Token': organizerToken,
    },
    body: JSON.stringify(state),
  });
  if (!res.ok) throw await parseError(res, 'Sync failed');
  return res.json();
}

export async function submitMemberAction(groupId, payload) {
  const res = await fetchWithTimeout(`/api/groups/${encodeURIComponent(groupId)}/member`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) throw await parseError(res, 'Member action failed');
  return res.json();
}

export async function setOrganizerRecoveryPin(groupId, organizerToken, pin) {
  const res = await fetchWithTimeout(`/api/groups/${encodeURIComponent(groupId)}/recovery`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Organizer-Token': organizerToken,
    },
    body: JSON.stringify({ action: 'set_pin', pin }),
  });
  if (!res.ok) throw await parseError(res, 'Failed to save PIN');
  return res.json();
}

export async function unlockOrganizerWithPin(groupId, pin) {
  const res = await fetchWithTimeout(`/api/groups/${encodeURIComponent(groupId)}/recovery`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'unlock', pin }),
  });
  if (!res.ok) throw await parseError(res, 'Unlock failed');
  return res.json(); // { ok, groupId, organizerToken }
}

export async function uploadReceiptToR2(groupId, file) {
  const res = await fetchWithTimeout(
    `/api/groups/${encodeURIComponent(groupId)}/receipts`,
    {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'image/jpeg' },
      body: file,
    },
    UPLOAD_TIMEOUT_MS
  );
  if (!res.ok) throw await parseError(res, 'Receipt upload failed');
  return res.json(); // { key, url }
}
