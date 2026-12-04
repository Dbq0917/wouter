import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, renderHook } from "@testing-library/react";
import {
  Link,
  Router,
  useLocation,
  type AroundNavHandler,
} from "../src/index.js";
import { memoryLocation } from "../src/memory-location.js";
import {
  composeAroundNav,
  createScrollRestoration,
  useScrollRestoration,
} from "../src/use-scroll-restoration.js";

const TABLE_KEY = "wouter_scroll_positions";
const raf = () => new Promise((resolve) => requestAnimationFrame(resolve));

const setScroll = (y: number) =>
  Object.defineProperty(window, "scrollY", {
    value: y,
    writable: true,
    configurable: true,
  });

const readTable = () => JSON.parse(sessionStorage.getItem(TABLE_KEY) || "{}");

let restorations: Array<() => void> = [];

beforeEach(() => {
  sessionStorage.clear();
  setScroll(0);
});

afterEach(() => {
  cleanup();
  restorations.forEach((dispose) => dispose());
  restorations = [];
});

describe("scroll restoration", () => {
  test("stores the source position and restores the target", async () => {
    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;
    setScroll(120);

    const { hook } = memoryLocation({ path: "/" });
    const App = () => {
      const restore = useScrollRestoration();
      return (
        <Router hook={hook} aroundNav={restore}>
          <Link href="/detail" data-testid="link">
            Detail
          </Link>
        </Router>
      );
    };

    const { getByTestId } = render(<App />);
    act(() => getByTestId("link").click());

    expect(sessionStorage.getItem("wouter_scroll_/")).toBe("120");
    expect(readTable().entries["/"]).toMatchObject({ x: 0, y: 120 });

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  test("keeps Back and Forward positions on separate entries", async () => {
    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;

    const restore = createScrollRestoration();
    restorations.push(restore.dispose!);

    history.replaceState(null, "", "/list");
    setScroll(100);
    history.pushState(null, "", "/detail");

    setScroll(250);
    history.back();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    window.dispatchEvent(new PopStateEvent("popstate"));

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenLastCalledWith(0, 100);
    expect(readTable().entries["/detail"]).toMatchObject({ y: 250 });

    history.forward();
    window.dispatchEvent(new PopStateEvent("popstate"));

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenLastCalledWith(0, 250);
  });

  test("restores the same URL after a reload", async () => {
    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;
    sessionStorage.setItem("wouter_scroll_/", "90");

    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });

    expect(scrollTo).toHaveBeenLastCalledWith(0, 90);
    expect(readTable()).toMatchObject({
      version: 2,
      entries: { "/": { x: 0, y: 90, at: expect.any(Number) } },
    });
  });

  test("fills and writes back fields from legacy coordinate entries", async () => {
    sessionStorage.setItem(
      TABLE_KEY,
      JSON.stringify({ "/ordered": [12, 340] })
    );

    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });

    const table = readTable();
    expect(table.version).toBe(2);
    expect(table.entries["/ordered"]).toMatchObject({ x: 12, y: 340 });
    expect(table.entries["/ordered"].at).toEqual(expect.any(Number));
  });

  test("evicts the oldest entry when storage is full", () => {
    const originalStorage = window.sessionStorage;
    const values = new Map<string, string>([
      [
        TABLE_KEY,
        JSON.stringify({
          version: 1,
          entries: {
            "/old": { y: 10, at: 1000 },
            "/new": { y: 20, at: 2000 },
          },
        }),
      ],
    ]);
    let writes = 0;
    const fullStorage = {
      get length() {
        return values.size;
      },
      key: (index: number) => Array.from(values.keys())[index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key === TABLE_KEY && writes++ === 0)
          throw new DOMException("quota", "QuotaExceededError");
        values.set(key, value);
      },
      removeItem: () => {
        throw new DOMException("blocked", "SecurityError");
      },
      clear: () => values.clear(),
    };
    Object.defineProperty(window, "sessionStorage", {
      value: fullStorage,
      configurable: true,
    });

    try {
      const restore = createScrollRestoration();
      restorations.push(restore.dispose!);

      const navigate = (to: string) => history.pushState(null, "", to);
      act(() => {
        restore(navigate, "/target", {});
      });
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }

    const table = JSON.parse(values.get(TABLE_KEY)!);
    expect(table.entries["/old"]).toBeUndefined();
    expect(table.entries["/new"]).toMatchObject({ y: 20 });
    expect(writes).toBeGreaterThan(0);
  });

  test("ignores an async navigation that finishes after a newer one", async () => {
    const { hook } = memoryLocation({ path: "/" });

    const App = () => {
      const [location, navigate] = useLocation();
      return (
        <Router
          hook={hook}
          aroundNav={composeAroundNav(
            ((next, to, options) =>
              new Promise<void>((resolve) =>
                setTimeout(() => {
                  next(to, options);
                  resolve();
                }, (options as any)?.delay)
              )) as AroundNavHandler
          )}
        >
          <span data-testid="location">{location}</span>
          <button
            data-testid="slow"
            onClick={() => navigate("/slow", { delay: 40 } as any)}
          />
          <button
            data-testid="fast"
            onClick={() => navigate("/fast", { delay: 5 } as any)}
          />
        </Router>
      );
    };

    const { getByTestId } = render(<App />);
    act(() => getByTestId("slow").click());
    act(() => getByTestId("fast").click());

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(getByTestId("location").textContent).toBe("/fast");
  });

  test("a direct History navigation cancels a pending route check", async () => {
    const { hook } = memoryLocation({ path: "/" });

    const App = () => {
      const [, navigate] = useLocation();
      return (
        <Router
          hook={hook}
          aroundNav={
            ((next, to, options) =>
              new Promise<void>((resolve) =>
                setTimeout(() => {
                  next(to, options);
                  resolve();
                }, (options as any)?.delay)
              )) as AroundNavHandler
          }
        >
          <button
            data-testid="slow"
            onClick={() => navigate("/slow", { delay: 40 } as any)}
          />
        </Router>
      );
    };

    const { getByTestId } = render(<App />);
    act(() => getByTestId("slow").click());
    act(() => {
      window.history.pushState(null, "", "/direct");
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
    });

    expect(window.location.pathname).toBe("/direct");
  });

  test("normalizes every supported legacy entry shape", async () => {
    sessionStorage.setItem(
      TABLE_KEY,
      JSON.stringify({
        version: 1,
        entries: {
          "/scalar": 100,
          "/string": "80",
          "/short-array": [60],
          "/array": [5, 40],
          "/position-array": { position: [8, 30] },
          "/position-object": { position: { x: 3, y: 20 } },
          "/position-scalar": { position: 10 },
          "/invalid-string": "not-a-number",
          "/broken": null,
        },
      })
    );

    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });

    const entries = readTable().entries;
    expect(entries["/scalar"]).toMatchObject({ x: 0, y: 100 });
    expect(entries["/string"]).toMatchObject({ x: 0, y: 80 });
    expect(entries["/short-array"]).toMatchObject({ x: 0, y: 60 });
    expect(entries["/array"]).toMatchObject({ x: 5, y: 40 });
    expect(entries["/position-array"]).toMatchObject({ x: 8, y: 30 });
    expect(entries["/position-object"]).toMatchObject({ x: 3, y: 20 });
    expect(entries["/position-scalar"]).toMatchObject({ x: 0, y: 10 });
    expect(entries["/invalid-string"]).toBeUndefined();
    expect(entries["/broken"]).toBeUndefined();
  });

  test("migrates comma and non-decimal legacy coordinates", async () => {
    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;

    history.replaceState(null, "", "/comma");
    sessionStorage.setItem("wouter_scroll_/comma", "12,34");
    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenLastCalledWith(12, 34);

    history.replaceState(null, "", "/hex");
    sessionStorage.setItem("wouter_scroll_/hex", "0x10");
    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenLastCalledWith(0, 16);
  });

  test("reads tables stored under an older table key", async () => {
    sessionStorage.setItem("wouter_scroll_bad", "{not-json");
    sessionStorage.setItem(
      "wouter_scroll_state",
      JSON.stringify({ entries: { "/": { y: 70 } } })
    );

    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;
    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });

    expect(scrollTo).toHaveBeenLastCalledWith(0, 70);
    expect(readTable().entries["/"]).toMatchObject({ x: 0, y: 70 });
  });

  test("reads positions aliases and survives malformed table data", async () => {
    sessionStorage.setItem(
      TABLE_KEY,
      JSON.stringify({
        version: 2,
        positions: { "/": { x: 0, y: 55, at: 1 } },
      })
    );

    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });
    expect(readTable().entries["/"]).toMatchObject({ y: 55 });

    sessionStorage.setItem(TABLE_KEY, "{not-json");
    sessionStorage.setItem("wouter_scroll_/", "44");
    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });
    expect(readTable().entries["/"]).toMatchObject({ y: 44 });
  });

  test("falls back to in-memory storage when sessionStorage is missing", () => {
    const originalStorage = window.sessionStorage;
    Object.defineProperty(window, "sessionStorage", {
      value: undefined,
      configurable: true,
    });

    try {
      const restore = createScrollRestoration();
      restorations.push(restore.dispose!);
      act(() => {
        restore(() => {}, "/memory", {});
      });
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }
  });

  test("does not throw when storage rejects every write", () => {
    const originalStorage = window.sessionStorage;
    const values = new Map<string, string>();
    const brokenStorage = {
      get length() {
        return values.size;
      },
      key: (index: number) => Array.from(values.keys())[index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    };
    Object.defineProperty(window, "sessionStorage", {
      value: brokenStorage,
      configurable: true,
    });

    try {
      const restore = createScrollRestoration();
      restorations.push(restore.dispose!);
      expect(() =>
        act(() => {
          restore(() => {}, "/full", {});
        })
      ).not.toThrow();
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }
  });

  test("handles storage accessors and methods that throw", () => {
    const originalStorage = window.sessionStorage;
    Object.defineProperty(window, "sessionStorage", {
      get() {
        throw new Error("blocked");
      },
      configurable: true,
    });

    try {
      expect(() => createScrollRestoration()).not.toThrow();
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }

    const brokenStorage = {
      get length() {
        throw new Error("blocked length");
      },
      key: () => null,
      getItem: () => {
        throw new Error("blocked read");
      },
      setItem: () => {
        throw new Error("blocked write");
      },
      removeItem: () => {
        throw new Error("blocked remove");
      },
      clear: () => {},
    };
    Object.defineProperty(window, "sessionStorage", {
      value: brokenStorage,
      configurable: true,
    });

    try {
      expect(() => createScrollRestoration()).not.toThrow();
      expect(() => {
        renderHook(() => useScrollRestoration());
      }).not.toThrow();
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }
  });

  test("saves on scroll, pagehide and visibility changes", () => {
    renderHook(() => useScrollRestoration());

    setScroll(30);
    window.dispatchEvent(new Event("scroll"));
    expect(readTable().entries["/"]).toMatchObject({ y: 30 });

    setScroll(40);
    window.dispatchEvent(new Event("pagehide"));
    expect(readTable().entries["/"]).toMatchObject({ y: 40 });

    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    Object.defineProperty(document, "hidden", {
      value: true,
      configurable: true,
    });
    setScroll(50);
    window.dispatchEvent(new Event("visibilitychange"));
    expect(readTable().entries["/"]).toMatchObject({ y: 50 });
    if (originalHidden)
      Object.defineProperty(document, "hidden", originalHidden);
  });

  test("skipScroll leaves storage untouched", () => {
    sessionStorage.setItem(
      TABLE_KEY,
      JSON.stringify({ version: 2, entries: {} })
    );
    const { hook } = memoryLocation({ path: "/" });

    const App = () => {
      const restore = useScrollRestoration();
      return (
        <Router hook={hook} aroundNav={restore}>
          <Link href="/next" skipScroll data-testid="link">
            Next
          </Link>
        </Router>
      );
    };

    const { getByTestId } = render(<App />);
    act(() => getByTestId("link").click());
    expect(readTable().entries).toEqual({});
  });

  test("ignores failed and rejected route checks", async () => {
    const restore = createScrollRestoration();
    restorations.push(restore.dispose!);

    expect(() =>
      act(() => {
        restore(
          () => {
            throw new Error("check failed");
          },
          "/explode",
          {}
        );
      })
    ).toThrow("check failed");

    restore(() => Promise.resolve(false), "/denied", {});
    restore(() => Promise.reject(new Error("rejected")), "/rejected", {});
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(readTable().entries || {}).not.toHaveProperty("/denied");
    expect(readTable().entries || {}).not.toHaveProperty("/rejected");
  });

  test("gives up after repeated quota failures", () => {
    const originalStorage = window.sessionStorage;
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 101; i++)
      entries["/entry-" + i] = { x: 0, y: i, at: i, timestamp: i };
    const values = new Map<string, string>([
      [TABLE_KEY, JSON.stringify({ version: 2, entries })],
    ]);
    const fullStorage = {
      get length() {
        return values.size;
      },
      key: (index: number) => Array.from(values.keys())[index] ?? null,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    };
    Object.defineProperty(window, "sessionStorage", {
      value: fullStorage,
      configurable: true,
    });

    try {
      const restore = createScrollRestoration();
      restorations.push(restore.dispose!);
      expect(() =>
        act(() => {
          restore(() => {}, "/too-many", {});
        })
      ).not.toThrow();
    } finally {
      Object.defineProperty(window, "sessionStorage", {
        value: originalStorage,
        configurable: true,
      });
    }
  });

  test("falls back when requestAnimationFrame and scrollTo are unavailable", async () => {
    const scrollTo = mock(() => {
      throw new Error("blocked scroll");
    });
    window.scrollTo = scrollTo;
    sessionStorage.setItem("wouter_scroll_/", "15");

    const originalRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = undefined as any;
    try {
      renderHook(() => useScrollRestoration());
    } finally {
      globalThis.requestAnimationFrame = originalRaf;
    }

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(scrollTo).toHaveBeenCalledWith(0, 15);
  });

  test("uses URL objects as target keys", () => {
    const getKey = mock((path: string) => path);
    const restore = createScrollRestoration({ getKey });
    restorations.push(restore.dispose!);

    act(() => {
      restore(() => {}, new URL("https://wouter.dev/url?x=1#h") as any, {});
    });

    expect(getKey).toHaveBeenCalledWith("/url?x=1#h");
  });

  test("uses hash locations as storage keys", async () => {
    const scrollTo = mock(() => {});
    window.scrollTo = scrollTo;
    history.replaceState(null, "", "/foo?bar#/app");
    sessionStorage.setItem("wouter_scroll_/app", "25");

    renderHook(() => useScrollRestoration());

    await act(async () => {
      await raf();
    });
    expect(scrollTo).toHaveBeenLastCalledWith(0, 25);
  });
});
