import {
  MAX_TRUSTED_DEVICES,
  findTrusted,
  parseTrustRecord,
  withTrusted,
  withoutTrusted,
} from '@wirehop/web-core';
import type { TrustRecord } from '@wirehop/web-core';
import { TRUST_STORE, openDatabase, transact } from './storage.js';

/**
 * The devices this browser has paired with. Kept in IndexedDB, keyed by device id; held in
 * memory only when the browser refuses storage, in which case pairings last until reload.
 */
export class TrustStore {
  private records: TrustRecord[] = [];
  private stored = false;

  /** False when pairings will not survive a reload. */
  get persisted(): boolean {
    return this.stored;
  }

  async load(): Promise<void> {
    try {
      const database = await openDatabase();
      try {
        const all = await transact(
          database,
          TRUST_STORE,
          'readonly',
          (store) => store.getAll(undefined, MAX_TRUSTED_DEVICES) as IDBRequest<unknown[]>,
        );
        // Anything that does not validate is ignored: an unreadable record grants nothing.
        this.records = all
          .map(parseTrustRecord)
          .filter((record): record is TrustRecord => record !== undefined);
        this.stored = true;
      } finally {
        database.close();
      }
    } catch {
      this.stored = false;
    }
  }

  list(): readonly TrustRecord[] {
    return [...this.records].sort((a, b) => a.name.localeCompare(b.name));
  }

  find(deviceId: string): TrustRecord | undefined {
    return findTrusted(this.records, deviceId);
  }

  async add(record: TrustRecord): Promise<void> {
    const next = withTrusted(this.records, record);
    await this.write((store) => store.put(record, record.deviceId));
    this.records = next;
  }

  async remove(deviceId: string): Promise<void> {
    await this.write((store) => store.delete(deviceId));
    this.records = withoutTrusted(this.records, deviceId);
  }

  private async write<T>(run: (store: IDBObjectStore) => IDBRequest<T>): Promise<void> {
    if (!this.stored) return;
    const database = await openDatabase();
    try {
      await transact(database, TRUST_STORE, 'readwrite', run);
    } finally {
      database.close();
    }
  }
}
