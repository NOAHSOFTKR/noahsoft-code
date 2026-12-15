// Device keys and paired hosts live in IndexedDB. The device private key is a
// non-extractable CryptoKey: page scripts can use it to sign but cannot export it.
import { generateIdentity, type IdentityKeyPair } from '../../src/remote/shared/crypto.js';
import type { DeviceCredentials } from '../../src/remote/shared/client.js';

const DB = 'cvp-remote';
const STORE = 'kv';

function db(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function get<T>(key: string): Promise<T | undefined> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const req = d.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function put(key: string, value: unknown): Promise<void> {
  const d = await db();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** One identity per browser profile. */
export async function deviceIdentity(): Promise<IdentityKeyPair> {
  const existing = await get<IdentityKeyPair>('identity');
  if (existing?.privateKey && existing.publicRaw) return existing;
  const created = await generateIdentity(false);
  await put('identity', created);
  return created;
}

export async function loadHosts(): Promise<DeviceCredentials[]> {
  return (await get<DeviceCredentials[]>('hosts')) ?? [];
}

export async function saveHost(creds: DeviceCredentials): Promise<void> {
  const hosts = (await loadHosts()).filter(h => h.hostId !== creds.hostId);
  await put('hosts', [...hosts, creds]);
}

export async function forgetHost(hostId: string): Promise<void> {
  await put('hosts', (await loadHosts()).filter(h => h.hostId !== hostId));
}

export async function updateToken(hostId: string, token: string): Promise<void> {
  await put('hosts', (await loadHosts()).map(h => h.hostId === hostId ? { ...h, token } : h));
}
