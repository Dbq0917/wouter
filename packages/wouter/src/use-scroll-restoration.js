import { useRef, useIsomorphicLayoutEffect, useEvent } from "./react-deps.js";

// Version 1 of this module stored one scalar per path under `wouter_scroll_*`.
// Version 2 keeps a single, versioned table so entries can be timestamped and
// evicted without losing the rest of the history when one value is malformed.
const LEGACY_PREFIX = "wouter_scroll_";
const TABLE_KEY = "wouter_scroll_positions";
const TABLE_VERSION = 2;

const hasWindow = () =>
  typeof window !== "undefined" && typeof document !== "undefined";

// Used only when sessionStorage itself is unavailable (private mode, SSR, etc.).
const memoryStorage = {};

const getStorage = () => {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
};

const getItem = (key) => {
  const storage = getStorage();
  if (storage) {
    try {
      return storage.getItem(key);
    } catch {
      // fall through to the in-memory copy
    }
  }
  return memoryStorage[key] ?? null;
};

const setItem = (key, value) => {
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(key, value);
      memoryStorage[key] = value;
      return true;
    } catch {
      return false;
    }
  }
  memoryStorage[key] = value;
  return true;
};

const removeItem = (key) => {
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(key);
    } catch {
      // ignore
    }
  }
  delete memoryStorage[key];
};

const finiteNumber = (value) => {
  if (typeof value === "string" && value.trim() !== "") value = Number(value);
  return typeof value === "number" && isFinite(value) ? value : null;
};

const firstNumber = (...values) => {
  for (const value of values) {
    const number = finiteNumber(value);
    if (number !== null) return number;
  }
  return null;
};

const parseStoredValue = (raw) => {
  if (raw == null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // Legacy values were usually written as plain numbers.
  }

  const number = finiteNumber(Number(raw));
  if (number !== null) return number;

  const parts = raw.split(/[,;|]/).map((part) => Number(part.trim()));
  return parts.every((part) => finiteNumber(part) !== null) ? parts : raw;
};

const normalizeEntry = (value, now) => {
  if (value == null) return null;

  let x = null;
  let y = null;
  let at = null;

  if (typeof value === "number") {
    y = finiteNumber(value);
  } else if (typeof value === "string") {
    const parsed = parseStoredValue(value);
    if (typeof parsed !== "string") return normalizeEntry(parsed, now);
    y = finiteNumber(Number(value));
  } else if (Array.isArray(value)) {
    if (value.length > 1) {
      x = finiteNumber(value[0]);
      y = finiteNumber(value[1]);
    } else {
      y = finiteNumber(value[0]);
    }
  } else if (typeof value === "object") {
    const position = value.position;
    if (Array.isArray(position)) {
      x = finiteNumber(position[0]);
      y = finiteNumber(position[1]);
    } else if (position && typeof position === "object") {
      x = firstNumber(position.x, position.scrollX, position.left);
      y = firstNumber(position.y, position.scrollY, position.top);
    } else if (position != null) {
      y = finiteNumber(position);
    }

    x = firstNumber(x, value.x, value.scrollX, value.left);
    y = firstNumber(
      y,
      value.y,
      value.scrollY,
      value.top,
      value.scroll,
      value.position
    );
    at = firstNumber(
      value.at,
      value.timestamp,
      value.updatedAt,
      value.time,
      value.ts,
      value.date
    );
  }

  if (y === null) return null;
  const timestamp = at === null ? now : at;
  return { x: x === null ? 0 : x, y, at: timestamp, timestamp };
};

const isCanonicalEntry = (value) =>
  value &&
  typeof value === "object" &&
  !Array.isArray(value) &&
  finiteNumber(value.x) !== null &&
  finiteNumber(value.y) !== null &&
  firstNumber(value.at, value.timestamp) !== null;

const storageKeys = () => {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const keys = [];
    for (let i = 0; i < storage.length; i++) keys.push(storage.key(i));
    return keys.filter(Boolean);
  } catch {
    return [];
  }
};

// Older versions of this module may have used a different table key. A table
// is recognisable because it contains `entries`/`positions`, unlike legacy
// per-path values which only contain coordinates.
const findTable = () => {
  const raw = getItem(TABLE_KEY);
  if (raw) return { key: TABLE_KEY, raw };

  for (const key of storageKeys()) {
    if (key === TABLE_KEY || !/scroll/i.test(key)) continue;
    const candidate = getItem(key);
    if (!candidate || candidate[0] !== "{") continue;
    try {
      const parsed = JSON.parse(candidate);
      if (
        parsed &&
        typeof parsed === "object" &&
        (parsed.entries || parsed.positions)
      )
        return { key, raw: candidate };
    } catch {
      // ignore malformed candidates
    }
  }

  return null;
};

const readTable = (now = Date.now()) => {
  const found = findTable();
  let parsed = null;
  let changed = false;

  if (found) {
    try {
      parsed = JSON.parse(found.raw);
    } catch {
      parsed = null;
      changed = true;
    }
  }

  let source = parsed;
  if (parsed && parsed.version !== TABLE_VERSION) changed = true;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.entries && typeof parsed.entries === "object") {
      source = parsed.entries;
    } else if (parsed.positions && typeof parsed.positions === "object") {
      source = parsed.positions;
      changed = true;
    }
  }

  const table = { version: TABLE_VERSION, entries: {} };
  if (source && typeof source === "object" && !Array.isArray(source)) {
    for (const key of Object.keys(source)) {
      const entry = normalizeEntry(source[key], now);
      if (!entry) {
        changed = true;
        continue;
      }
      table.entries[key] = entry;
      if (!isCanonicalEntry(source[key])) changed = true;
    }
  } else if (found) {
    changed = true;
  }

  if (found && found.key !== TABLE_KEY) changed = true;
  return { table, changed };
};

const oldestKey = (entries) => {
  let oldest = null;
  for (const key of Object.keys(entries)) {
    if (oldest === null || entries[key].at < entries[oldest].at) oldest = key;
  }
  return oldest;
};

// Write the table, dropping the oldest entries until the storage quota allows
// the write (or there is nothing left to drop).
const persistTable = (table) => {
  for (let attempt = 0; attempt < 100; attempt++) {
    const serialized = JSON.stringify({
      version: TABLE_VERSION,
      entries: table.entries,
    });

    if (setItem(TABLE_KEY, serialized)) return true;

    const oldest = oldestKey(table.entries);
    if (oldest === null) {
      removeItem(TABLE_KEY);
      return setItem(
        TABLE_KEY,
        JSON.stringify({ version: TABLE_VERSION, entries: {} })
      );
    }
    delete table.entries[oldest];
  }

  return false;
};

const readPosition = (key, now = Date.now()) => {
  const { table, changed } = readTable(now);
  let entry = table.entries[key];
  let shouldWrite = changed;

  if (!entry) {
    const legacy = getItem(LEGACY_PREFIX + key);
    if (legacy != null) {
      entry = normalizeEntry(parseStoredValue(legacy), now);
      if (entry) {
        table.entries[key] = entry;
        shouldWrite = true;
      }
    }
  }

  if (shouldWrite) persistTable(table);
  return entry || null;
};

const savePosition = (key, position, now = Date.now()) => {
  const { table } = readTable(now);
  table.entries[key] = {
    x: position.x || 0,
    y: position.y,
    at: now,
    timestamp: now,
  };
  persistTable(table);

  // Keep the old per-path key readable by earlier versions of this module.
  setItem(LEGACY_PREFIX + key, String(position.y));
};

const readScrollPosition = () => {
  if (!hasWindow()) return { x: 0, y: 0 };
  return {
    x:
      window.scrollX ??
      window.pageXOffset ??
      document.documentElement.scrollLeft ??
      0,
    y:
      window.scrollY ??
      window.pageYOffset ??
      document.documentElement.scrollTop ??
      0,
  };
};

const writeScrollPosition = (position) => {
  if (!hasWindow()) return;
  try {
    window.scrollTo(position.x || 0, position.y || 0);
  } catch {
    // scrolling is not available (for example in older test runtimes)
  }
};

const currentUrlKey = (getKey) => {
  if (!hasWindow()) return getKey("/");

  const { pathname, search, hash = "" } = window.location;
  // Hash locations keep the route in the hash, not in the pathname.
  if (hash.startsWith("#/") || hash.startsWith("#!")) {
    return getKey("/" + hash.replace(/^#!?\//, "").replace(/^#!?/, ""));
  }

  return getKey(pathname + search + hash);
};

const targetKey = (to, getKey) => {
  if (typeof to !== "string" && to && typeof to === "object") {
    const path = (to.pathname || "") + (to.search || "") + (to.hash || "");
    return getKey(path || to.href || String(to));
  }
  return getKey(to);
};

const createManager = ({
  scrollToTop = true,
  getKey = (path) => path,
} = {}) => {
  let sequence = 0;
  let restoreSequence = 0;
  let currentKey = null;
  let lastScroll = { x: 0, y: 0 };
  let pending = null;
  let internalNavigation = 0;
  let installed = false;
  let cleanups = [];

  const onScroll = () => {
    lastScroll = readScrollPosition();
    if (currentKey) savePosition(currentKey, lastScroll);
  };

  const onPageHide = () => {
    lastScroll = readScrollPosition();
    if (currentKey) savePosition(currentKey, lastScroll);
  };

  const restore = (key, fallbackToTop) => {
    const token = ++restoreSequence;
    if (!hasWindow()) return;

    const position = readPosition(key);
    const callback = () => {
      if (token !== restoreSequence) return;
      if (position) writeScrollPosition(position);
      else if (fallbackToTop && scrollToTop)
        writeScrollPosition({ x: 0, y: 0 });
    };

    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(callback);
    else setTimeout(callback, 0);
  };

  const onLocationChange = () => {
    if (!currentKey) currentKey = currentUrlKey(getKey);

    const from = currentKey;
    const to = currentUrlKey(getKey);
    // With `history.scrollRestoration = "manual"` the scroll position is still
    // the source position when popstate fires, so it is safe (and more
    // accurate for direct History API calls) to read it here.
    const scroll = readScrollPosition();
    const isInternal =
      internalNavigation > 0 || (pending && pending.target === to);
    const skip = isInternal && pending && pending.skip && pending.target === to;

    if (from === to) {
      currentKey = to;
      lastScroll = readScrollPosition();
      return;
    }

    if (!isInternal) {
      // A direct History API call or Back/Forward navigation invalidates any
      // asynchronous navigation that is still waiting for its route check.
      sequence++;
      pending = null;
    }

    if (!skip) savePosition(from, scroll);

    currentKey = to;
    lastScroll = readScrollPosition();

    if (isInternal && pending) pending.eventSeen = true;
    if (!skip) restore(to, true);
  };

  const install = () => {
    if (installed || !hasWindow()) return;
    installed = true;

    try {
      if (history.scrollRestoration) history.scrollRestoration = "manual";
    } catch {
      // ignore unsupported browsers
    }

    currentKey = currentUrlKey(getKey);
    lastScroll = readScrollPosition();

    const locationEvents = [
      "popstate",
      "pushState",
      "replaceState",
      "hashchange",
    ];
    locationEvents.forEach((event) =>
      addEventListener(event, onLocationChange)
    );
    addEventListener("scroll", onScroll);
    addEventListener("pagehide", onPageHide);

    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden" || document.hidden)
        onPageHide();
    };
    if (typeof document.visibilityState !== "undefined")
      addEventListener("visibilitychange", onVisibilityChange);

    cleanups = [
      () => {
        locationEvents.forEach((event) =>
          removeEventListener(event, onLocationChange)
        );
        removeEventListener("scroll", onScroll);
        removeEventListener("pagehide", onPageHide);
        removeEventListener("visibilitychange", onVisibilityChange);
        installed = false;
      },
    ];

    // A reload of the same URL restores its last known position. This is
    // queued so a navigation that happens before the first frame can cancel it.
    restore(currentKey, false);
  };

  const handler = (navigate, to, options = {}) => {
    if (!installed) install();

    const id = ++sequence;
    const from = currentKey || currentUrlKey(getKey);
    const savedScroll = (lastScroll = readScrollPosition());
    const skip = !!options.skipScroll;
    pending = {
      id,
      from,
      target: targetKey(to, getKey),
      skip,
      eventSeen: false,
    };

    let result;
    internalNavigation++;
    try {
      result = navigate(to, options);
    } catch (error) {
      internalNavigation--;
      pending = null;
      throw error;
    }
    internalNavigation--;

    const finish = (value) => {
      if (!pending || pending.id !== id) return;

      const { from, target, skip, eventSeen } = pending;
      pending = null;

      if (id !== sequence || value === false || skip) return;
      if (eventSeen) return;

      // The navigation passed its route check (or completed synchronously):
      // remember where we came from, then restore the target page once.
      savePosition(from, savedScroll);
      currentKey = target;
      lastScroll = readScrollPosition();
      restore(target, true);
    };

    if (result && typeof result.then === "function")
      result.then(finish, () => {
        if (pending && pending.id === id) pending = null;
      });
    else finish(result);

    return result;
  };

  const dispose = () => {
    cleanups.forEach((cleanup) => cleanup());
    cleanups = [];
  };

  handler.dispose = dispose;
  return { handler, install, dispose };
};

/**
 * Returns an `aroundNav` handler that saves and restores scroll positions.
 *
 * Pass it to `<Router aroundNav={...}>`. Back/Forward, reloads and direct
 * History API calls are handled as well, and asynchronous navigation checks
 * that finish out of order are ignored.
 */
export const useScrollRestoration = (options) => {
  const manager = useRef(null);
  if (!manager.current) manager.current = createManager(options);

  useIsomorphicLayoutEffect(() => {
    manager.current.install();
    return () => manager.current?.dispose();
  }, []);

  return useEvent(manager.current.handler);
};

/**
 * Non-hook version of `useScrollRestoration`.
 */
let lastCreatedManager = null;
export const createScrollRestoration = (options) => {
  lastCreatedManager?.dispose();
  const manager = createManager(options);
  manager.install();
  lastCreatedManager = manager;
  return manager.handler;
};

/**
 * Composes several `aroundNav` handlers. The first handler wraps the next one,
 * matching the middleware-style `aroundNav` contract.
 */
export const composeAroundNav =
  (...handlers) =>
  (navigate, to, options) => {
    let chain = navigate;
    for (let i = handlers.length - 1; i >= 0; i--) {
      const next = chain;
      const handler = handlers[i];
      chain = (nextTo, nextOptions) => handler(next, nextTo, nextOptions);
    }
    return chain(to, options);
  };
