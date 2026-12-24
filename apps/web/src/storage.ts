/** The page's one IndexedDB database. Each store is a plain key-value table. */

const DATABASE = 'wirehop';
const VERSION = 2;
export const IDENTITY_STORE = 'identity';
export const TRUST_STORE = 'trusted';
const STORES = [IDENTITY_STORE, TRUST_STORE] as const;
export type StoreName = (typeof STORES)[number];

export function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, VERSION);
    request.onupgradeneeded = () => {
      // Version 1 had only the identity store. Existing keys are kept.
      for (const name of STORES) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
      }
    };
    request.onsuccess = () => {
      // Let a newer page version upgrade instead of blocking it.
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error('could not open storage'));
    request.onblocked = () => reject(new Error('storage is blocked by another tab'));
  });
}

export function transact<T>(
  database: IDBDatabase,
  storeName: StoreName,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = run(transaction.objectStore(storeName));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('storage transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('storage transaction aborted'));
  });
}
