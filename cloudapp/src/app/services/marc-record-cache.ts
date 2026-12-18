import { tr } from '../i18n/i18n.service';
import type { MarcRecord } from '../models/types';

const DATABASE = 'alma-informes-marc-cache';
const STORE = 'records';
const MEMORY_LIMIT = 32 * 1024 * 1024;
const memory = new Map<string, Map<number, string>>();
let memoryBytes = 0;

async function openDatabase(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') return null;
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DATABASE, 1);
        let failed = false;
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => { if (failed) request.result.close(); else resolve(request.result); };
        request.onerror = request.onblocked = () => { failed = true; reject(new Error(tr('m588'))); };
    });
}

/** One immutable member snapshot, shared by discovery, preview, export and SFTP recovery. */
export class MarcRecordCache {
    private count = 0;
    private constructor(readonly id: string, private database: IDBDatabase | null) {}

    static async create(keepId?: string | string[]): Promise<MarcRecordCache> {
        await MarcRecordCache.prune(keepId).catch(() => undefined);
        const id = Date.now() + '_' + Math.random().toString(36).slice(2);
        let database: IDBDatabase | null;
        try { database = await openDatabase(); } catch { database = null; }
        const cache = new MarcRecordCache(id, database);
        if (database) {
            try { await cache.transact('readwrite', store => store.put({ count: 0 }, id + ':meta')); }
            catch (error) { database.close(); throw error; }
        }
        else memory.set(id, new Map());
        return cache;
    }

    /** Clean abandoned snapshots after a day, retaining the active SFTP recovery snapshot. */
    static async prune(keepId?: string | string[]): Promise<void> {
        const keep = new Set(typeof keepId === 'string' ? [keepId] : keepId || []);
        const expired = (id: string) => !keep.has(id) && Number(id.split('_')[0]) < Date.now() - 86400000;
        for (const id of [...memory.keys()]) {
            if (expired(id)) await (await MarcRecordCache.open(id)).remove();
        }
        const database = await openDatabase();
        if (!database) return;
        const helper = new MarcRecordCache('', database);
        try {
            const keys = await helper.transact<IDBValidKey[]>('readonly', store => store.getAllKeys());
            for (const key of keys) {
                if (typeof key !== 'string' || !key.endsWith(':meta')) continue;
                const id = key.slice(0, -5);
                if (!expired(id)) continue;
                const meta = await helper.transact<{ count: number }>('readonly', store => store.get(key));
                if (meta) {
                    const cache = new MarcRecordCache(id, database);
                    cache.count = meta.count;
                    await cache.deleteEntries();
                }
            }
        } finally { database.close(); }
    }

    static async open(id: string): Promise<MarcRecordCache | null> {
        if (memory.has(id)) {
            const cache = new MarcRecordCache(id, null);
            cache.count = memory.get(id).size;
            return cache;
        }
        const database = await openDatabase();
        if (!database) return null;
        const cache = new MarcRecordCache(id, database);
        try {
            const meta = await cache.transact<{ count: number }>('readonly', store => store.get(id + ':meta'));
            if (!meta) { database.close(); return null; }
            cache.count = meta.count;
            return cache;
        } catch (error) { database.close(); throw error; }
    }

    private transact<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        return new Promise((resolve, reject) => {
            const tx = this.database.transaction(STORE, mode);
            const request = action(tx.objectStore(STORE));
            tx.oncomplete = () => resolve(request.result);
            tx.onabort = tx.onerror = () => reject(new Error(tr('m588')));
        });
    }

    async put(index: number, records: MarcRecord[]): Promise<void> {
        this.count = Math.max(this.count, index + 1);
        if (this.database) {
            await this.transact('readwrite', store => {
                store.put(records, this.id + ':' + index);
                return store.put({ count: Math.max(this.count, index + 1) }, this.id + ':meta');
            });
        } else {
            const serialized = JSON.stringify(records);
            const entries = memory.get(this.id);
            const extra = 2 * (serialized.length - (entries.get(index)?.length || 0));
            if (memoryBytes + extra > MEMORY_LIMIT) throw new Error(tr('m589'));
            entries.set(index, serialized);
            memoryBytes += extra;
        }
    }

    async get(index: number): Promise<MarcRecord[] | null> {
        if (this.database) return (await this.transact<MarcRecord[]>('readonly', store => store.get(this.id + ':' + index))) ?? null;
        const value = memory.get(this.id)?.get(index);
        return value === undefined ? null : JSON.parse(value);
    }

    async remove(): Promise<void> {
        if (this.database) {
            try { await this.deleteEntries(); } finally { this.close(); }
        } else {
            memory.get(this.id)?.forEach(value => { memoryBytes -= value.length * 2; });
            memory.delete(this.id);
        }
    }

    private async deleteEntries(): Promise<void> {
        for (let offset = 0; offset < this.count; offset += 200) {
            await this.transact('readwrite', store => {
                for (let i = offset; i < Math.min(offset + 200, this.count); i++) store.delete(this.id + ':' + i);
                return offset + 200 >= this.count ? store.delete(this.id + ':meta') : store.get(this.id + ':meta');
            });
        }
        if (!this.count) await this.transact('readwrite', store => store.delete(this.id + ':meta'));
    }

    close(): void { this.database?.close(); }
}
