/**
 * Scoped styles for @tinytools/hono-tools.
 *
 * A `tiny.Styles` collection turns each `css` block into a {@link ScopedStyleImpl}
 * whose generated class name is a content hash. The CSS is emitted inside an
 * `@scope` rule so a style only reaches the elements below the one carrying
 * its class: by default every element its component renders, stopping at the
 * root of any child component. This module holds the style registries and the
 * scope helpers (`setCustomScope`); bundling lives in `clientTools.ts` and
 * `build.ts`.
 *
 * @module
 */

import {
  cache,
  emptySourceFileCacheEntry,
  generateStyleHash,
  normalizeSourceFileUrl,
} from "./clientTools.ts";
import { COMPONENT_ROOT_ATTRIBUTE } from "./componentScope.ts";

export const SCOPE_BOUNDARY_CLASS = "sb";
const GLOBAL_SCOPE_BOUNDARY_TOKEN = "global";

export type ClassNameValue = string | null | undefined | false;

/** Joins class names into one `class` value, without falsy ones or repeats. */
export function mergeClassNames(...classNames: ClassNameValue[]): string {
  const classes = classNames
    .filter((className): className is string => typeof className === "string")
    .flatMap((className) => className.split(/\s+/))
    .filter(Boolean);

  return [...new Set(classes)].join(" ");
}

export type ScopedStyleBoundaryMode =
  | "boundary"
  | "component"
  | "selectors"
  | "none";

export type ScopedStyleContentMode = "scope-root" | "direct";

export type ScopedStyleLayer =
  | "global"
  | "unscoped"
  | "limited"
  | "normal"
  | "important"
  | "debug";

export interface ScopedStyleOptions {
  layer?: ScopedStyleLayer;
}

export interface ScopedStyleScopeConfig {
  mode: ScopedStyleBoundaryMode;
  selectors?: string[];
}

export interface ScopedStyleDefinition {
  css: string;
  scope: ScopedStyleScopeConfig;
  contentMode?: ScopedStyleContentMode;
  layer?: ScopedStyleLayer;
}

export type ScopedStyleInput = string | ScopedStyleDefinition;

/**
 * A plain `css` block reaches every element its component renders and stops
 * at the root of any child component (`[data-tc]`).
 */
const defaultScopeConfig: ScopedStyleScopeConfig = { mode: "component" };

export function normalizeCssWhitespace(cssContent: string): string {
  return cssContent.replace(/\s+/g, " ").trim();
}

function createScopedStyleDefinition(
  cssContent: string,
  scope: ScopedStyleScopeConfig,
  options: ScopedStyleOptions = {},
  contentMode: ScopedStyleContentMode = "scope-root",
): ScopedStyleDefinition {
  return {
    css: cssContent,
    scope,
    contentMode,
    layer: options.layer,
  };
}

function normalizeSelectors(selectors: string[] | undefined): string[] {
  const normalized = (selectors ?? [])
    .map((selector) => selector.trim())
    .filter(Boolean);

  if (normalized.length === 0) {
    throw new Error(
      "Scoped style selector boundary requires at least one selector.",
    );
  }

  return normalized;
}

function normalizeScopeConfig(
  scope: ScopedStyleScopeConfig | undefined,
): ScopedStyleScopeConfig {
  const mode = scope?.mode ?? defaultScopeConfig.mode;
  if (mode === "selectors") {
    return {
      mode,
      selectors: normalizeSelectors(scope?.selectors),
    };
  }

  return { mode };
}

export function scopedTo(
  cssContent: string,
  selectors: string[],
  options: ScopedStyleOptions = {},
): ScopedStyleDefinition {
  return createScopedStyleDefinition(cssContent, {
    mode: "selectors",
    selectors,
  }, options);
}

export function unscoped(
  cssContent: string,
  options: ScopedStyleOptions = {},
): ScopedStyleDefinition {
  return createScopedStyleDefinition(cssContent, { mode: "none" }, options);
}

/**
 * Wraps CSS with a scope other than the default (the rendering component's
 * own markup): `toSelectors`, `toBoundary`, `direct` (content emitted
 * directly inside `@scope`) or `unscoped`. `toComponent` spells the default
 * out, to pass options such as a layer.
 */
export const setCustomScope: {
  toSelectors: typeof scopedTo;
  toComponent(
    cssContent: string,
    options?: ScopedStyleOptions,
  ): ScopedStyleDefinition;
  toBoundary(
    cssContent: string,
    options?: ScopedStyleOptions,
  ): ScopedStyleDefinition;
  direct(
    cssContent: string,
    options?: ScopedStyleOptions,
  ): ScopedStyleDefinition;
  unscoped: typeof unscoped;
} = {
  toSelectors: scopedTo,
  /**
   * The default scope, spelled out: the style reaches every element the
   * component renders, including other styled elements, and stops at the
   * root of any child component. A plain `css` block is the same; use this
   * to pass options such as a layer.
   */
  toComponent(
    cssContent: string,
    options: ScopedStyleOptions = {},
  ): ScopedStyleDefinition {
    return createScopedStyleDefinition(
      cssContent,
      { mode: "component" },
      options,
    );
  },
  /**
   * Scope to the next styled element: the style stops at any element with a
   * style of its own (`.sb`), in the same component or a child one, as well
   * as at a child component's root.
   */
  toBoundary(
    cssContent: string,
    options: ScopedStyleOptions = {},
  ): ScopedStyleDefinition {
    return createScopedStyleDefinition(
      cssContent,
      { mode: "boundary" },
      options,
    );
  },
  /**
   * The default scope, with the content emitted directly inside `@scope`
   * rather than wrapped in `:scope { … }`, for at-rules such as `@keyframes`.
   */
  direct(
    cssContent: string,
    options: ScopedStyleOptions = {},
  ): ScopedStyleDefinition {
    return createScopedStyleDefinition(
      cssContent,
      { mode: "component" },
      options,
      "direct",
    );
  },
  unscoped,
};

export function normalizeScopedStyleInput(
  input: ScopedStyleInput,
): {
  cssContent: string;
  scope: ScopedStyleScopeConfig;
  contentMode: ScopedStyleContentMode;
  layer: ScopedStyleLayer | undefined;
} {
  if (typeof input === "string") {
    return {
      cssContent: input,
      scope: { ...defaultScopeConfig },
      contentMode: "scope-root",
      layer: undefined,
    };
  }

  return {
    cssContent: input.css,
    scope: normalizeScopeConfig(input.scope),
    contentMode: input.contentMode ?? "scope-root",
    layer: input.layer,
  };
}

function serializeScopeConfig(scope: ScopedStyleScopeConfig): string {
  if (scope.mode === "selectors") {
    return `${scope.mode}:${(scope.selectors ?? []).join("|")}`;
  }
  return scope.mode;
}

/**
 * Interface for style implementations stored in the registry.
 * @internal
 */
export interface ScopedStyleEntry {
  styleName: string;
  cssContent: string;
  filename: string;
  sourceFileUrl?: string;
  scope: ScopedStyleScopeConfig;
  contentMode: ScopedStyleContentMode;
  layer: ScopedStyleLayer;
  buildCssLayerContent(): string;
  buildCssContent(): string;
  revalidate(): Promise<boolean>;
  /** Take the filename the content hashes to, ignoring the cache. */
  rehashFromContent(): boolean;
}

/** Every scoped style, keyed by its generated filename (class name). */
export const scopedStylesRegistry: Map<string, ScopedStyleEntry> = new Map();

/**
 * Style bundles for the build process, keyed by bundle filename. Each
 * `tiny.Styles` instance registers one bundle holding its own styles.
 */
export const styleBundleRegistry: Map<string, ScopedStyleEntry[]> = new Map();

/** `sourceFileUrl::styleName` keys of styles whose filename changed this run. */
export const changedStyleKeys: Set<string> = new Set();

/**
 * Type for the tracked scoped styles - each style returns a class name string.
 * Usage: class={styled.myStyle}
 */
export type TrackedScopedStyles<T> = {
  [K in keyof T]: string;
};

/**
 * Helper type to extend all ScopedStyles in an object.
 * Transforms { foo: ScopedStyleImpl } to { foo: string }
 * Also includes helper methods for class composition.
 */
export type ActivateScopedStyles<T> =
  & TrackedScopedStyles<T>
  & {
    mergeClasses(...classNames: ClassNameValue[]): string;
  };

/**
 * Template literal tag for writing CSS with interpolation support.
 * Use this with the Styles constructor for a better authoring experience.
 *
 * @example
 * ```tsx
 * const padding = 16;
 * const myStyle = css`
 *   padding: ${padding}px;
 *   color: blue;
 * `;
 *
 * const styles = new tiny.Styles({
 *   myStyle,
 * });
 * ```
 */
export function css(
  strings: TemplateStringsArray,
  ...values: unknown[]
): string {
  const cssContent = strings.reduce((acc, str, i) => {
    return acc + str + (values[i] ?? "");
  }, "");

  return normalizeCssWhitespace(cssContent);
}

/**
 * Internal implementation of a scoped style.
 * @internal
 */
export class ScopedStyleImpl {
  styleName: string;
  cssContent: string;
  filename: string;
  sourceFileUrl?: string;
  scope: ScopedStyleScopeConfig;
  contentMode: ScopedStyleContentMode;
  layer: ScopedStyleLayer;
  private occurrenceIndex = 0;
  private hashInput: string = "";
  private cleanupReferenceFilename: string = "";

  constructor(
    styleName: string,
    cssContent: string,
    sourceFileUrl?: string,
    scope: ScopedStyleScopeConfig = defaultScopeConfig,
    layer?: ScopedStyleLayer,
    contentMode: ScopedStyleContentMode = "scope-root",
  ) {
    const normalizedSourceFileUrl = normalizeSourceFileUrl(sourceFileUrl);
    const normalizedScope = normalizeScopeConfig(scope);
    const resolvedLayer = layer ??
      (normalizedScope.mode === "none"
        ? "unscoped"
        : normalizedScope.mode === "selectors"
        ? "limited"
        : "normal");
    const hashInput = `${cssContent}::${
      serializeScopeConfig(normalizedScope)
    }::content:${contentMode}::${
      normalizedSourceFileUrl ?? ""
    }::layer:${resolvedLayer}`;

    // Get the occurrence index for this name in this file (0 for first, 1 for second, etc.)
    const occurrenceIndex = normalizedSourceFileUrl
      ? cache.getNextOccurrenceIndex(
        normalizedSourceFileUrl,
        styleName,
        "style",
      )
      : 0;

    let cachedFilename: string | undefined;
    if (normalizedSourceFileUrl) {
      cachedFilename = cache.getCachedStyle(
        normalizedSourceFileUrl,
        styleName,
        occurrenceIndex,
      );
    }

    // Outside a trusted build the content decides, like a handler bundle's
    // hash: css interpolated from another module changes it without
    // touching this source file's mtime. The cached name is kept only so
    // its stale bundle can be cleaned up.
    const resolvedFilename = cache.trustCache && cachedFilename
      ? cachedFilename
      : `${styleName}_${generateStyleHash(hashInput)}`;

    if (normalizedSourceFileUrl) {
      cache.files[normalizedSourceFileUrl] ??= emptySourceFileCacheEntry();

      cache.setCachedStyle(
        normalizedSourceFileUrl,
        styleName,
        occurrenceIndex,
        resolvedFilename,
      );
      cache.registerStyleForSource(normalizedSourceFileUrl, this);
    }

    this.styleName = styleName;
    this.cssContent = cssContent;
    this.filename = resolvedFilename;
    this.sourceFileUrl = normalizedSourceFileUrl;
    this.scope = normalizedScope;
    this.contentMode = contentMode;
    this.layer = resolvedLayer;
    this.occurrenceIndex = occurrenceIndex;
    this.hashInput = hashInput;
    this.cleanupReferenceFilename = cachedFilename ?? resolvedFilename;

    scopedStylesRegistry.set(this.filename, this);
  }

  get cleanupFilenameForCurrentBuild(): string {
    return this.cleanupReferenceFilename;
  }

  get staleFilenameForCleanup(): string | undefined {
    return this.cleanupReferenceFilename !== this.filename
      ? this.cleanupReferenceFilename
      : undefined;
  }

  markCurrentFilenameAsClean(): void {
    this.cleanupReferenceFilename = this.filename;
  }

  buildCssLayerContent(): string {
    const scopeEnd = this.buildScopeEndSelector();
    const content = this.contentMode === "direct"
      ? this.cssContent
      : `:scope {${this.cssContent}}`;
    return `@scope (.${this.filename}) to (${scopeEnd}) {${content}}`;
  }

  buildCssContent(): string {
    const layerStart = `@layer ${this.layer} {`;
    const layerEnd = "}";
    return `${layerStart}${this.buildCssLayerContent()}${layerEnd}`;
  }

  private buildScopeEndSelector(): string {
    const scopeSelectors = this.scope.mode === "boundary"
      ? [`.${SCOPE_BOUNDARY_CLASS}`]
      : this.scope.mode === "component"
      ? [`[${COMPONENT_ROOT_ATTRIBUTE}]`]
      : this.scope.mode === "selectors"
      ? [...(this.scope.selectors ?? [])]
      : [];

    scopeSelectors.push(
      `[data-scope-boundary~="${this.filename}"]`,
      `[data-scope-boundary~="${GLOBAL_SCOPE_BOUNDARY_TOKEN}"]`,
    );

    return [...new Set(scopeSelectors)].join(", ");
  }

  /**
   * Deferred validation. Called at request time via `ensureBuilt()`. If
   * the source file mtime has changed, re-hashes this style and eagerly
   * revalidates every sibling handler and scoped style registered
   * against the same source file. This guarantees that all artifacts
   * owned by the source file are consistent before `_doEnsureBuilt`
   * commits the source mtime, even when those siblings live in other
   * `ClientTools` instances the current request never engages.
   *
   * Returns true if this style's filename changed (which feeds the
   * bundle refresh logic in `_doEnsureBuilt`).
   */
  async revalidate(): Promise<boolean> {
    if (!this.sourceFileUrl) return false;
    if (cache.isStyleProcessedThisPass(this)) return false;
    cache.markStyleProcessedThisPass(this);

    const mtimeChanged = cache.checkAndTrackMtimeChange(this.sourceFileUrl);
    const filenameChanged = this._revalidateSelf(mtimeChanged);

    if (mtimeChanged) {
      // Fan out to every other artifact registered against the same
      // source file. The per-pass processed sets on the cache manager
      // guarantee termination.
      const { revalidateSourceFileSiblings } = await import(
        "./clientFunctions.ts"
      );
      await revalidateSourceFileSiblings(this.sourceFileUrl);
    }

    return filenameChanged;
  }

  /**
   * Take the filename this style's content hashes to, as a lazy build does
   * on construction. Used when a build stops trusting the cache it loaded.
   */
  rehashFromContent(): boolean {
    return this._revalidateSelf(true);
  }

  /** Inner revalidate step for just this style. */
  private _revalidateSelf(mtimeChanged: boolean): boolean {
    if (!this.sourceFileUrl) return false;
    if (!mtimeChanged) return false;

    const newFilename = `${this.styleName}_${
      generateStyleHash(this.hashInput)
    }`;
    if (newFilename === this.filename) {
      // Filename unchanged, but still ensure the cache entry exists
      // (it may have been cleared by resetHashDependentState)
      cache.setCachedStyle(
        this.sourceFileUrl,
        this.styleName,
        this.occurrenceIndex,
        this.filename,
      );
      return false;
    }

    const oldFilename = this.filename;
    // Remove old registry entry
    scopedStylesRegistry.delete(oldFilename);

    this.filename = newFilename;
    scopedStylesRegistry.set(this.filename, this);

    // Update cache
    cache.setCachedStyle(
      this.sourceFileUrl,
      this.styleName,
      this.occurrenceIndex,
      this.filename,
    );

    changedStyleKeys.add(`${this.sourceFileUrl}::${this.styleName}`);
    console.log(
      `Style ${this.styleName} filename changed: ${oldFilename} -> ${this.filename}`,
    );
    return true;
  }
}

/**
 * Revalidate a single sibling style impl during an eager cross-artifact
 * pass. Exported for `clientFunctions.ts` so the handler-side
 * `revalidateSourceFileSiblings` helper can await each style sibling
 * without repeating the impl-type cast at every call site.
 */
export async function revalidateScopedStyleSibling(
  impl: unknown,
): Promise<void> {
  if (!impl || typeof impl !== "object") return;
  const styleImpl = impl as ScopedStyleImpl;
  if (cache.isStyleProcessedThisPass(styleImpl)) return;
  await styleImpl.revalidate();
}
