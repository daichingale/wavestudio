(() => {
  'use strict';
  let database;

  function connect() {
    database ??= new Promise((resolve, reject) => {
      const request = indexedDB.open('WaveStudio-recovery', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('projects');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    return database;
  }

  async function access(mode, operation) {
    const db = await connect();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction('projects', mode);
      const request = operation(transaction.objectStore('projects'));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error ?? Error('自動保存が中断されました。'));
    });
  }

  const scope = location.pathname.replace(/\/(?:index|WaveStudio)\.html$/, '/') || '/';
  globalThis.WaveRecovery = {
    read: () => access('readonly', store => store.get(scope)),
    write: (project, updated) => access('readwrite', store => store.put({ project, updated }, scope)),
    clear: () => access('readwrite', store => store.delete(scope)),
  };
})();
