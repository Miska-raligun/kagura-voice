// Local originals and editor recovery. Never send these blobs to the Agent workspace.
export async function localDraft<T>(key: string, value?: T | null): Promise<T | undefined> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open("kagura-visual", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("drafts");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction("drafts", value === undefined ? "readonly" : "readwrite"),
        s = tx.objectStore("drafts");
      const req = value === undefined ? s.get(key) : value === null ? s.delete(key) : s.put(value, key);
      tx.oncomplete = () => resolve(value === undefined ? req.result : undefined);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
