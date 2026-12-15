// Host-side trust store: the host identity key and the devices paired with it.
// The host is the authority for device trust; the relay only mirrors registrations.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { z } from 'zod';
import { readJson, writePrivateJson } from '../fsutil.js';
import { exportIdentityJwk, fingerprint, generateIdentity, importIdentityJwk, type IdentityKeyPair } from '../shared/crypto.js';
import { Capability } from '../shared/protocol.js';

export interface DeviceGrant { capabilities: Capability[]; sessions: '*' | string[] }
export interface DeviceRecord {
  deviceId: string;
  name: string;
  publicKey: string;
  fingerprint: string;
  grant: DeviceGrant;
  pairedAt: string;
  lastSeenAt?: string;
  revokedAt?: string;
}

const Grant = z.object({ capabilities: z.array(Capability).max(4), sessions: z.union([z.literal('*'), z.array(z.string().uuid()).max(100)]) });
const DevicesFile = z.object({
  version: z.literal(1),
  devices: z.array(z.object({
    deviceId: z.string().uuid(), name: z.string().max(100), publicKey: z.string().max(200), fingerprint: z.string().max(64), grant: Grant,
    pairedAt: z.string(), lastSeenAt: z.string().optional(), revokedAt: z.string().optional(),
  })),
});
const IdentityFile = z.object({ version: z.literal(1), hostId: z.string().uuid(), hostName: z.string().max(100), jwk: z.record(z.string(), z.unknown()) });

export const DEFAULT_GRANT: DeviceGrant = { capabilities: ['view', 'control', 'approve'], sessions: '*' };

export function parseGrant(text: string | undefined): DeviceGrant {
  if (!text) return { ...DEFAULT_GRANT, capabilities: [...DEFAULT_GRANT.capabilities] };
  const caps = text.split(',').map(s => s.trim()).filter(Boolean);
  const parsed = z.array(Capability).min(1).safeParse(caps);
  if (!parsed.success) throw new Error('권한에는 view, control, approve, admin 중 하나 이상이 필요합니다.');
  return { capabilities: [...new Set(parsed.data)], sessions: '*' };
}

export class HostIdentity {
  private constructor(readonly hostId: string, readonly hostName: string, readonly keys: IdentityKeyPair, readonly fingerprint: string) {}

  static async load(dir: string): Promise<HostIdentity> {
    const file = path.join(dir, 'host-identity.json');
    const raw = readJson(file);
    if (raw !== undefined) {
      const parsed = IdentityFile.safeParse(raw);
      if (!parsed.success) throw new Error(`호스트 식별 키 파일이 손상되었습니다: ${file}`);
      const keys = await importIdentityJwk(parsed.data.jwk as JsonWebKey);
      return new HostIdentity(parsed.data.hostId, parsed.data.hostName, keys, await fingerprint(keys.publicRaw));
    }
    const generated = await generateIdentity(true);
    const jwk = await exportIdentityJwk(generated);
    const hostId = randomUUID();
    const hostName = hostname().replace(/[^\w.-]/g, '-').slice(0, 60) || 'host';
    writePrivateJson(file, { version: 1, hostId, hostName, jwk });
    // Reload so the private key in memory is not extractable.
    const keys = await importIdentityJwk(jwk);
    return new HostIdentity(hostId, hostName, keys, await fingerprint(keys.publicRaw));
  }
}

export class DeviceStore {
  private devices = new Map<string, DeviceRecord>();
  private mtime = -1;
  constructor(private readonly dir: string) { this.reload(true); }
  private file() { return path.join(this.dir, 'devices.json'); }

  /** Picks up changes made by another process (e.g. `cvp remote revoke`). Revocations are never undone by a reload. */
  private reload(strict = false) {
    let mtime: number;
    try { mtime = fs.statSync(this.file()).mtimeMs; } catch { return; }
    if (mtime === this.mtime) return;
    this.mtime = mtime;
    const parsed = DevicesFile.safeParse(readJson(this.file()));
    if (!parsed.success) {
      if (strict) throw new Error(`기기 목록 파일이 손상되었습니다: ${this.file()}`);
      return;
    }
    const revoked = new Map([...this.devices.values()].filter(d => d.revokedAt).map(d => [d.deviceId, d.revokedAt!]));
    this.devices = new Map(parsed.data.devices.map(d => [d.deviceId, { ...d, revokedAt: d.revokedAt ?? revoked.get(d.deviceId) }]));
  }
  private save() {
    writePrivateJson(this.file(), { version: 1, devices: [...this.devices.values()] });
    try { this.mtime = fs.statSync(this.file()).mtimeMs; } catch { /* ignore */ }
  }

  /** Active (non-revoked) device. */
  get(deviceId: string): DeviceRecord | undefined {
    this.reload();
    const d = this.devices.get(deviceId);
    return d && !d.revokedAt ? d : undefined;
  }
  list(): DeviceRecord[] { this.reload(); return [...this.devices.values()]; }

  async add(name: string, publicKey: string, grant: DeviceGrant): Promise<DeviceRecord> {
    this.reload();
    for (const d of this.devices.values()) if (d.publicKey === publicKey && !d.revokedAt) throw new Error('이미 등록된 기기 키입니다.');
    const record: DeviceRecord = { deviceId: randomUUID(), name, publicKey, fingerprint: await fingerprint(publicKey), grant, pairedAt: new Date().toISOString() };
    this.devices.set(record.deviceId, record);
    this.save();
    return record;
  }

  revoke(deviceId: string): DeviceRecord {
    this.reload();
    const d = this.devices.get(deviceId);
    if (!d) throw new Error('기기를 찾을 수 없습니다.');
    if (!d.revokedAt) { d.revokedAt = new Date().toISOString(); this.save(); }
    return d;
  }

  touch(deviceId: string) {
    this.reload();
    const d = this.devices.get(deviceId);
    if (d) { d.lastSeenAt = new Date().toISOString(); try { this.save(); } catch { /* best effort */ } }
  }
}
