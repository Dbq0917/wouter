import { AroundNavHandler, NavigateOptions } from "./router.js";
import { Path } from "./location-hook.js";

export interface ScrollRestorationOptions {
  /**
   * Scroll to the top when a navigation has no saved position.
   * @default true
   */
  scrollToTop?: boolean;

  /**
   * Produces the storage key for a path. Use this to ignore query strings or
   * normalize paths.
   * @default (path) => path
   */
  getKey?: (path: Path) => string;
}

export interface ScrollNavigateOptions extends NavigateOptions {
  /**
   * Skip scroll saving, restoration and the scroll-to-top fallback for this
   * navigation.
   */
  skipScroll?: boolean;
}

export type ScrollRestorationHandler = AroundNavHandler & {
  /** Removes the listeners installed by `createScrollRestoration`. */
  dispose?: () => void;
};

export function useScrollRestoration(
  options?: ScrollRestorationOptions
): ScrollRestorationHandler;

export function createScrollRestoration(
  options?: ScrollRestorationOptions
): ScrollRestorationHandler;

export function composeAroundNav(
  ...handlers: AroundNavHandler[]
): AroundNavHandler;
