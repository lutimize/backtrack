// Sessions are kept in this browser only (IndexedDB). Nothing is sent to a server.
import type { Sentence } from './core/transcript';
import type { Pin } from './core/backtrack';

export interface SavedSession {
  id: string;
  title: string;
  createdAt: number;
  source: 'demo' | 'file' | 'mic';
  sentences: Sentence[];
  covered: number;
  pins: Pin[];
}

const DB = 'backtrack';
const STORE = 'sessions';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => {
      db.close();
      resolve(req.result);
    };
    t.onerror = () => reject(t.error);
  });
}

export const saveSession = (s: SavedSession) => tx('readwrite', (st) => st.put(s)).then(() => undefined);
export const deleteSession = (id: string) => tx('readwrite', (st) => st.delete(id)).then(() => undefined);
export const listSessions = () =>
  tx<SavedSession[]>('readonly', (st) => st.getAll() as IDBRequest<SavedSession[]>).then((all) =>
    all.sort((a, b) => b.createdAt - a.createdAt),
  );
