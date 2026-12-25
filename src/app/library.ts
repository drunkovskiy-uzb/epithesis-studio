import type { TriMesh } from '../core/types';
import { exportBinaryStl } from '../core/io/exportStl';
import { parseMesh } from '../core/io/importMesh';

export type LibraryKind = 'shape' | 'retention';

export interface LibraryItem {
  id: string;
  kind: LibraryKind;
  /** For shapes: which part of the face it restores. */
  part?: string;
  name: string;
  /** Binary STL, millimetres. */
  data: ArrayBuffer;
  addedAt: number;
}

const DB = 'epithesis-studio', STORE = 'library';

/**
 * The user's own library of anatomy shapes and retention parts. Lives in this
 * browser only (IndexedDB): nothing is uploaded, and nothing ships with the
 * app. Falls back to memory when storage is unavailable.
 */
export class Library {
  items: LibraryItem[] = [];
  persistent = false;
  private db: IDBDatabase | null = null;

  async open(): Promise<void> {
    try {
      this.db = await new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB, 1);
        req.onupgradeneeded = () => { req.result.createObjectStore(STORE, { keyPath: 'id' }); };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('blocked'));
      });
      this.items = await new Promise<LibraryItem[]>((resolve, reject) => {
        const req = this.db!.transaction(STORE).objectStore(STORE).getAll();
        req.onsuccess = () => resolve(req.result as LibraryItem[]);
        req.onerror = () => reject(req.error);
      });
      this.items.sort((a, b) => a.name.localeCompare(b.name));
      this.persistent = true;
    } catch {
      this.db = null;
      this.persistent = false;
    }
  }

  list(kind: LibraryKind, part?: string): LibraryItem[] {
    return this.items.filter((i) => i.kind === kind && (!part || !i.part || i.part === part));
  }

  async add(kind: LibraryKind, name: string, mesh: TriMesh, part?: string): Promise<LibraryItem> {
    const item: LibraryItem = { id: `${kind}:${name}`, kind, part, name, data: exportBinaryStl(mesh), addedAt: Date.now() };
    this.items = this.items.filter((i) => i.id !== item.id).concat(item).sort((a, b) => a.name.localeCompare(b.name));
    await this.tx((s) => s.put(item));
    return item;
  }

  async remove(id: string): Promise<void> {
    this.items = this.items.filter((i) => i.id !== id);
    await this.tx((s) => s.delete(id));
  }

  mesh(item: LibraryItem): TriMesh { return parseMesh(item.data, 'stl'); }

  private async tx(fn: (s: IDBObjectStore) => IDBRequest): Promise<void> {
    if (!this.db) return;
    try {
      await new Promise<void>((resolve, reject) => {
        const t = this.db!.transaction(STORE, 'readwrite');
        fn(t.objectStore(STORE));
        t.oncomplete = () => resolve();
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } catch { this.persistent = false; }
  }
}
