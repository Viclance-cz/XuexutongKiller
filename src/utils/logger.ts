import type {
  FsmState,
  ILogger,
  LogEntry,
  LogLevel,
  LogQueryOptions,
  PlatformId,
} from '@/types/contracts';

const DB_NAME = 'xcz_learning_assistant_db';
const DB_VERSION = 1;
const STORE_NAME = 'logs';
const MAX_STORED_ENTRIES = 2000;

const memoryRingBuffer: LogEntry[] = [];
let memorySeq = 1;

function canAccessExtensionIdb(): boolean {
  if (typeof indexedDB === 'undefined') return false;
  // Service Worker global scope belongs to the extension origin
  if (typeof document === 'undefined') return true;
  return typeof location !== 'undefined' && location.protocol === 'chrome-extension:';
}

function pushToMemoryFallback(entry: Omit<LogEntry, 'id'>): LogEntry {
  const item: LogEntry = { ...entry, id: memorySeq++ };
  memoryRingBuffer.push(item);
  if (memoryRingBuffer.length > 500) {
    memoryRingBuffer.splice(0, memoryRingBuffer.length - 500);
  }
  return item;
}

function openLogsDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, {
          keyPath: 'id',
          autoIncrement: true,
        });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('level', 'level', { unique: false });
        store.createIndex('module', 'module', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('Failed to open IndexedDB'));
  });
}

async function pruneOldEntries(db: IDBDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const countReq = store.count();

    countReq.onsuccess = () => {
      const excess = countReq.result - MAX_STORED_ENTRIES;
      if (excess <= 0) {
        resolve();
        return;
      }
      let deleted = 0;
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || deleted >= excess) {
          resolve();
          return;
        }
        cursor.delete();
        deleted++;
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Cursor prune failed'));
    };
    countReq.onerror = () => reject(countReq.error ?? new Error('Count logs failed'));
  });
}

export async function appendLogToIdb(entry: Omit<LogEntry, 'id'>): Promise<void> {
  if (!canAccessExtensionIdb()) {
    pushToMemoryFallback(entry);
    return;
  }

  let db: IDBDatabase | null = null;
  try {
    db = await openLogsDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).add(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Log write failed'));
    });
    await pruneOldEntries(db);
  } catch {
    pushToMemoryFallback(entry);
  } finally {
    db?.close();
  }
}

export async function queryLogsFromIdb(options: LogQueryOptions = {}): Promise<LogEntry[]> {
  const { level, module, limit = 200, sinceTimestamp } = options;

  if (!canAccessExtensionIdb()) {
    return memoryRingBuffer
      .filter((item) => {
        if (level && item.level !== level) return false;
        if (module && item.module !== module) return false;
        if (sinceTimestamp && item.timestamp < sinceTimestamp) return false;
        return true;
      })
      .slice(-limit);
  }

  let db: IDBDatabase | null = null;
  try {
    db = await openLogsDb();
    const entries = await new Promise<LogEntry[]>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const collected: LogEntry[] = [];
      const cursorReq = store.openCursor(null, 'prev');

      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor || collected.length >= limit) {
          resolve(collected.reverse());
          return;
        }
        const value = cursor.value as LogEntry;
        const matchesLevel = !level || value.level === level;
        const matchesModule = !module || value.module === module;
        const matchesSince = !sinceTimestamp || value.timestamp >= sinceTimestamp;
        if (matchesLevel && matchesModule && matchesSince) {
          collected.push(value);
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error ?? new Error('Log query failed'));
    });
    return entries;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export async function clearLogsInIdb(): Promise<void> {
  memoryRingBuffer.length = 0;
  if (!canAccessExtensionIdb()) return;

  let db: IDBDatabase | null = null;
  try {
    db = await openLogsDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db!.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('Clear logs failed'));
    });
  } finally {
    db?.close();
  }
}

export function formatLogsAsJson(entries: LogEntry[]): string {
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      count: entries.length,
      entries,
    },
    null,
    2,
  );
}

export function formatLogsAsText(entries: LogEntry[]): string {
  return entries
    .map((entry) => {
      const iso = new Date(entry.timestamp).toISOString();
      const ctxParts = [entry.module, entry.platform, entry.fsmState].filter(Boolean).join('/');
      const detailStr =
        entry.details && Object.keys(entry.details).length > 0
          ? ` | ${JSON.stringify(entry.details)}`
          : '';
      return `[${iso}] [${entry.level}] [${ctxParts}] ${entry.message}${detailStr}`;
    })
    .join('\n');
}

function dispatchLogEntry(entry: Omit<LogEntry, 'id'>): void {
  if (canAccessExtensionIdb()) {
    void appendLogToIdb(entry);
    return;
  }

  pushToMemoryFallback(entry);
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    try {
      chrome.runtime.sendMessage({ type: 'LOG_APPEND', payload: entry }, () => {
        // Ignore runtime.lastError if service worker is sleeping or extension reloaded
        void chrome.runtime.lastError;
      });
    } catch {
      // No-op in isolated fallback
    }
  }
}

export interface LoggerDefaults {
  platform?: PlatformId;
  getFsmState?: () => FsmState;
}

export function createLogger(moduleName: string, defaults?: LoggerDefaults): ILogger {
  const emit = (level: LogLevel, message: string, details?: Record<string, unknown>): void => {
    const entry: Omit<LogEntry, 'id'> = {
      timestamp: Date.now(),
      level,
      module: moduleName,
      platform: defaults?.platform,
      fsmState: defaults?.getFsmState?.(),
      message,
      details,
    };

    const prefix = `[Viclance][${moduleName}][${level}]`;
    if (level === 'ERROR') {
      // 在 Service Worker / 扩展页中调用 console.error 会被 Chrome 误报为扩展崩溃红标，降级输出 console.warn；IndexedDB 仍完整保留 ERROR 级别
      if (canAccessExtensionIdb()) {
        console.warn(prefix, message, details ?? '');
      } else {
        console.error(prefix, message, details ?? '');
      }
    } else if (level === 'WARN') {
      console.warn(prefix, message, details ?? '');
    } else if (level === 'DEBUG') {
      console.debug(prefix, message, details ?? '');
    } else {
      console.info(prefix, message, details ?? '');
    }

    dispatchLogEntry(entry);
  };

  return {
    debug: (message, details) => emit('DEBUG', message, details),
    info: (message, details) => emit('INFO', message, details),
    warn: (message, details) => emit('WARN', message, details),
    error: (message, details) => emit('ERROR', message, details),
  };
}
