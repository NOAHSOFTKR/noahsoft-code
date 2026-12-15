// NS Account sign-in through the relay that serves this page (/v1/auth/*). The refresh token stays
// in an httpOnly cookie on the relay origin; this code only ever sees short-lived access tokens.

const PENDING_PAIR = 'cvp-pending-pair';

/** Sign-in works only against the relay that served this page (the cookie lives there). */
export function sameRelay(relayUrl: string): boolean {
  try { return new URL(relayUrl).origin === location.origin; } catch { return false; }
}

let available: Promise<boolean> | undefined;
export function loginAvailable(): Promise<boolean> {
  available ??= fetch('/v1/auth/config', { credentials: 'same-origin', cache: 'no-store' })
    .then(r => r.ok ? r.json() : undefined).then(b => b?.login === true).catch(() => false);
  return available;
}

let inflight: Promise<string | undefined> | undefined;
/** A fresh relay access token, or undefined when the user has to sign in again. */
export function refreshAccess(): Promise<string | undefined> {
  inflight ??= (async () => {
    try {
      const r = await fetch('/v1/auth/refresh', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!r.ok) return undefined;
      const body = await r.json() as { accessToken?: unknown };
      return typeof body.accessToken === 'string' && body.accessToken.startsWith('cvpr.') ? body.accessToken : undefined;
    } catch { return undefined; }
  })().finally(() => { inflight = undefined; });
  return inflight;
}

/** Leaves for the NS Account sign-in. A pairing link in progress survives the round trip in this tab only. */
export function startLogin(pendingPairLink?: string): void {
  if (pendingPairLink) sessionStorage.setItem(PENDING_PAIR, pendingPairLink);
  location.assign('/v1/auth/login');
}

export function takePendingPair(): string | undefined {
  const v = sessionStorage.getItem(PENDING_PAIR) ?? undefined;
  sessionStorage.removeItem(PENDING_PAIR);
  return v;
}

export async function logout(): Promise<void> {
  await fetch('/v1/auth/logout', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
}
