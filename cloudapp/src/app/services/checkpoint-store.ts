import { tr } from '../i18n/i18n.service';
/** IndexedDB holds member snapshots and staged files without localStorage's small quota. */
const DB_NAME = 'alma-informes-recovery';
const STORE_NAME = 'checkpoints';
const LEGACY_KEY = 'alma_informes_generation_checkpoint';
async function openDatabase(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined')
        return null;
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
        request.onerror = () => reject(new Error(tr("m406")));
        request.onblocked = () => reject(new Error(tr("m407")));
        request.onsuccess = () => resolve(request.result);
    });
}
async function transaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await openDatabase();
    if (!database)
        throw new Error(tr("m408"));
    return new Promise<T>((resolve, reject) => {
        const tx = database.transaction(STORE_NAME, mode);
        const request = operation(tx.objectStore(STORE_NAME));
        tx.oncomplete = () => { database.close(); resolve(request.result); };
        tx.onabort = tx.onerror = () => { database.close(); reject(new Error(tr("m409"))); };
    });
}
export async function readCheckpoint<T>(): Promise<T | null> {
    if (typeof indexedDB !== 'undefined') {
        const value = await transaction('readonly', store => store.get('active'));
        if (value)
            return value as T;
    }
    const raw = localStorage.getItem(LEGACY_KEY);
    return raw ? JSON.parse(raw) as T : null;
}
export async function writeCheckpoint<T>(checkpoint: T): Promise<void> {
    if (typeof indexedDB !== 'undefined') {
        await transaction('readwrite', store => store.put(checkpoint, 'active'));
        return;
    }
    try {
        localStorage.setItem(LEGACY_KEY, JSON.stringify(checkpoint));
    }
    catch {
        throw new Error(tr("m410"));
    }
}
export async function deleteCheckpoint(): Promise<void> {
    if (typeof indexedDB !== 'undefined')
        await transaction('readwrite', store => store.delete('active'));
    localStorage.removeItem(LEGACY_KEY);
}
