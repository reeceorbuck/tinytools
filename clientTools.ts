/**
 * Client tools for @tinytools/hono-tools.
 *
 * Defines the `tiny.Handlers`, `tiny.Signals` and `tiny.Styles`
 * collections, the `tiny.imports()` call that resolves them for a request, and
 * the on-disk cache that keeps generated asset filenames stable across
 * restarts. Handler bundling is in `clientFunctions.ts`, style scoping in
 * `scopedStyles.ts`, and the full build in `build.ts`.
 *
 * @module
 */

import type { JSX } from "./jsx-runtime.ts";
import {
  type ActivateScopedStyles,
  changedStyleKeys,
  mergeClassNames,
  normalizeCssWhitespace,
  normalizeScopedStyleInput,
  SCOPE_BOUNDARY_CLASS,
  ScopedStyleImpl,
  type ScopedStyleInput,
  styleBundleRegistry,
} from "./scopedStyles.ts";
import { tryGetContext } from "hono/context-storage";
import { AsyncLocalStorage } from "node:async_hooks";
import { pathToFileURL } from "node:url";
import type { Context } from "hono";
import { raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import {
  type EvaluationSeed,
  hearRootReads,
  inRoot,
  type InstanceSeed,
  type InternalSignalTools,
  type PersistedSignal,
  type ReadonlySignal,
  rootSignals,
  type Signal,
  type SignalAccessors,
  signalClasses,
  type SignalConstant,
  type SignalConstants,
  type SignalDefinitions,
  type SignalInputs,
  type SignalKind,
  signalKind,
  type SignalStorage,
  type SignalTools,
  type SignalValue,
  type SignalValues,
} from "./signals.ts";
import {
  createHandlerReferences,
  createSignalMutatorReferences,
  createSignalReferences,
  type HandlerReference,
  type HandlerReferences,
  type SignalMutators,
  type SignalOrigin,
  type SignalReferences,
  type SignalRendering,
} from "./eventAttributes.ts";

// Import shared registries from registry modules
import {
  bundleByFilename,
  changedHandlerKeys,
  type ClientFunctionImpl,
  filesWithChangedHandlers,
  getImportRegistry,
  HandlerBundle,
} from "./clientFunctions.ts";
import {
  automaticLifecycleIs,
  lifecycleHandlerNeedsProxy,
} from "./lifecycleBindings.ts";
import {
  COMPONENT_ROOT_ATTRIBUTE,
  inlineComponent,
  isMarkup,
  isTransparent,
  markedComponent,
  markOnlyRoot,
  markResult,
} from "./componentScope.ts";
import { lifecycleRuntimePath } from "./lifecycleElement.ts";
import {
  instanceRuntime,
  persistPrelude,
  rootablePrelude,
  signalToolsPrelude,
} from "./signalModules.ts";
import {
  checkDefinitionImports,
  importCallSite,
  type ImportedCollection,
  trackImports,
  unusedImports,
} from "./importUsage.ts";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  mkdir,
  readdir,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";

// ============================================================================
// Cache Management (combined for both functions and styles)
// ============================================================================

/**
 * Bump this when the hash algorithm changes to auto-invalidate caches.
 * History: 1 = Java-style 32-bit, 2 = FNV-1a 64-bit
 */
const HASH_ALGORITHM_VERSION = 2;

/** On-disk cache format. Version 4 stores handler filenames per bundle, not per handler. */
type ClientToolsCache = {
  version: 4;
  hashConfig: {
    handlerHashLength: number;
    styleHashLength: number;
    hashAlgorithm?: number;
  };
  files: Record<string, SourceFileCacheEntry>;
};

/** Generated filenames recorded for one source file, each ordered by instantiation. */
export type SourceFileCacheEntry = {
  mtimeMs: number;
  /** Bundle filenames under the `#bundle` key: `[filename, ...]` per bundle index. */
  handlers: Record<string, string[]>;
  /** Style filenames by style name: `[filename, ...]` per occurrence index. */
  styles: Record<string, string[]>;
};

/** A cache entry for a source file that has not been built yet. */
export function emptySourceFileCacheEntry(): SourceFileCacheEntry {
  return { mtimeMs: 0, handlers: {}, styles: {} };
}

const CACHE_DIR = "./.cache";
const CACHE_PATH = `${CACHE_DIR}/clientToolsCache.json`;
export const memoryBuild = process.argv.slice(2).includes("--none");
export const memoryAssets = new Map<string, string>();

export type NoContextToolUsageTracker = {
  readonly accessedHandlerFiles: Set<string>;
  readonly accessedStyleFiles: Set<string>;
  /** Custom tags rendered with lifecycle handlers, for `AssetTags` to declare. */
  readonly accessedLifecycleTags: Set<string>;
};

export interface ToolResolutionTarget {
  readonly _handlerFilenames: ReadonlyMap<string, string>;
  readonly _handlerDefinitions: ReadonlyMap<string, ClientFunctionImpl>;
  readonly _styleFilenames: ReadonlyMap<string, string>;
  readonly _styles: ReadonlyMap<string, ScopedStyleImpl>;
}

type ToolResolutionMode = "function" | "style";
type ToolUsageType = "handler" | "style";

let activeNoContextToolUsageTracker: NoContextToolUsageTracker | undefined;

export function createNoContextToolUsageTracker(): NoContextToolUsageTracker {
  return {
    accessedHandlerFiles: new Set<string>(),
    accessedStyleFiles: new Set<string>(),
    accessedLifecycleTags: new Set<string>(),
  };
}

function recordNoContextUsage(
  type: "handler" | "style",
  filename: string,
): void {
  if (!activeNoContextToolUsageTracker) return;
  if (type === "handler") {
    activeNoContextToolUsageTracker.accessedHandlerFiles.add(`${filename}.js`);
    return;
  }
  activeNoContextToolUsageTracker.accessedStyleFiles.add(`${filename}.css`);
}

/**
 * Records a handler file (`<bundle>.js`, possibly with a query) as one the
 * current render needs, for the request when one is active and otherwise for
 * the no-context tracker, so `AssetTags` emits a module script for it.
 */
export function recordHandlerFile(file: string): void {
  const context = tryGetContext<{
    Variables: { accessedHandlerFiles: Set<string> };
  }>();
  if (context) {
    context.get("accessedHandlerFiles")?.add(file);
    return;
  }
  activeNoContextToolUsageTracker?.accessedHandlerFiles.add(file);
}

/**
 * Records that the current render has a `<tagName>` element with lifecycle
 * handlers, for the request when one is active and otherwise for the
 * no-context tracker, so `AssetTags` declares the tag ahead of the markup
 * and the lifecycle runtime defines it (see `lifecycleElement.ts`).
 */
export function recordLifecycleTag(tagName: string): void {
  // A custom tag, or `is` name and extended tag (`custom-button:button`).
  if (!/^[a-z][.0-9_a-z-]*-[.0-9_a-z-]*(:[a-z][a-z0-9]*)?$/.test(tagName)) {
    throw new TypeError(
      `"${tagName}" is not a valid custom element name; it needs a hyphen and lower-case letters.`,
    );
  }
  const context = tryGetContext<{
    Variables: { accessedLifecycleTags: Set<string> };
  }>();
  if (context) {
    context.get("accessedLifecycleTags")?.add(tagName);
    return;
  }
  activeNoContextToolUsageTracker?.accessedLifecycleTags.add(tagName);
}

export function resolveToolAccessFromChain(
  toolsChain: readonly ToolResolutionTarget[],
  mode: ToolResolutionMode,
  prop: PropertyKey,
  onUsage?: (type: ToolUsageType, filename: string) => void,
): unknown {
  if (mode === "style" && prop === "mergeClasses") {
    return (...classNames: Array<string | null | undefined | false>) =>
      mergeClassNames(...classNames);
  }

  if (typeof prop !== "string") return undefined;

  for (let i = toolsChain.length - 1; i >= 0; i--) {
    const tools = toolsChain[i];
    const filenames = mode === "function"
      ? tools._handlerFilenames
      : tools._styleFilenames;

    if (!filenames.has(prop)) continue;

    const filename = filenames.get(prop);
    if (filename) {
      onUsage?.(mode === "function" ? "handler" : "style", filename);
    }

    // `<bundle>.<name>`, what `tt-handler-*` attributes carry.
    if (mode === "function") {
      return tools._handlerDefinitions.get(prop)?.reference;
    }

    const styleImpl = tools._styles.get(prop);
    if (!styleImpl) return undefined;
    return `${styleImpl.filename} ${SCOPE_BOUNDARY_CLASS}`;
  }

  return undefined;
}

export async function withNoContextToolUsageTracker<T>(
  tracker: NoContextToolUsageTracker,
  run: () => Promise<T> | T,
): Promise<T> {
  const previousTracker = activeNoContextToolUsageTracker;
  activeNoContextToolUsageTracker = tracker;
  try {
    return await run();
  } finally {
    activeNoContextToolUsageTracker = previousTracker;
  }
}

/**
 * Length of generated hash fragments used in client function/style filenames.
 * Increase this if your project grows and you want a lower collision risk.
 */
export const GENERATED_FILENAME_HASH_LENGTH = 5;
export const GENERATED_HANDLER_HASH_LENGTH = 5;
export const GENERATED_STYLE_HASH_LENGTH = 5;

const MAX_GENERATED_FILENAME_HASH_LENGTH = 8;
let generatedHandlerHashLength = GENERATED_HANDLER_HASH_LENGTH;
let generatedStyleHashLength = GENERATED_STYLE_HASH_LENGTH;

function clampGeneratedFilenameHashLength(value: number): number {
  return Math.max(
    1,
    Math.min(MAX_GENERATED_FILENAME_HASH_LENGTH, Math.trunc(value)),
  );
}

export function setGeneratedFilenameHashLength(length: number): void {
  setGeneratedHandlerHashLength(length);
  setGeneratedStyleHashLength(length);
}

export function setGeneratedHandlerHashLength(length: number): void {
  const previous = generatedHandlerHashLength;
  if (!Number.isFinite(length)) {
    generatedHandlerHashLength = GENERATED_HANDLER_HASH_LENGTH;
  } else {
    generatedHandlerHashLength = clampGeneratedFilenameHashLength(length);
  }

  if (previous !== generatedHandlerHashLength) {
    cache.resetHashDependentState();
  }
}

export function setGeneratedStyleHashLength(length: number): void {
  const previous = generatedStyleHashLength;
  if (!Number.isFinite(length)) {
    generatedStyleHashLength = GENERATED_STYLE_HASH_LENGTH;
  } else {
    generatedStyleHashLength = clampGeneratedFilenameHashLength(length);
  }

  if (previous !== generatedStyleHashLength) {
    cache.resetHashDependentState();
  }
}

function getCurrentHashConfig(): ClientToolsCache["hashConfig"] {
  return {
    handlerHashLength: generatedHandlerHashLength,
    styleHashLength: generatedStyleHashLength,
    hashAlgorithm: HASH_ALGORITHM_VERSION,
  };
}

function getHashLength(kind: "handler" | "style"): number {
  return kind === "handler"
    ? generatedHandlerHashLength
    : generatedStyleHashLength;
}

/** Full 64-bit FNV-1a hash as 16 hex characters. */
export function generateFullHash(str: string): string {
  const input = new TextEncoder().encode(str);
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;

  for (const byte of input) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & 0xffffffffffffffffn;
  }

  return hash.toString(16).padStart(16, "0");
}

export function generateHash(
  str: string,
  kind: "handler" | "style" = "style",
): string {
  return generateFullHash(str).slice(0, getHashLength(kind));
}

export function generateHandlerHash(str: string): string {
  return generateHash(str, "handler");
}

export function generateStyleHash(str: string): string {
  return generateHash(str, "style");
}

/**
 * Base URL for the current working directory, used to produce portable
 * relative paths. `pathToFileURL` gives `file:///home/…` on POSIX, where
 * prefixing `file:///` by hand would give `file:////home/…`, which no
 * `import.meta.url` starts with.
 */
const CWD_URL = pathToFileURL(`${process.cwd()}/`);

export function normalizeSourceFileUrl(
  sourceFileUrl: string | URL | undefined,
): string | undefined {
  if (!sourceFileUrl) return undefined;

  const raw = typeof sourceFileUrl === "string"
    ? sourceFileUrl
    : sourceFileUrl.toString();

  try {
    const url = new URL(raw);
    url.search = "";
    url.hash = "";
    const absolute = url.toString();

    // Convert to cwd-relative path so the cache is portable across machines
    const cwdStr = CWD_URL.toString();
    if (absolute.startsWith(cwdStr)) {
      return absolute.slice(cwdStr.length);
    }
    return absolute;
  } catch {
    // Reject values that don't look like file paths (e.g. "true" from import.meta.main)
    const cleaned = raw.replace(/[?#].*$/, "");
    if (!/[/\\.]/.test(cleaned)) {
      return undefined;
    }
    return cleaned;
  }
}

/**
 * The readable prefix of a generated filename for an instance with no source
 * file: the first name it defines and what it defines (`resetType_handler`,
 * `size_signal`, `button_style`), or just the kind when it defines none.
 */
export function unsourcedFilenameBase(
  firstName: string | undefined,
  kind: "handler" | "signal" | "template" | "style",
): string {
  const name = firstName?.replace(/\W/g, "_");
  return name ? `${name}_${kind}` : kind;
}

let notedUnsourced = false;

/**
 * The source file only lets `--lazy` builds track each file's assets, so a
 * missing or unusable one is reported in that mode alone, once.
 */
function noteUnsourced(kind: string, sourceFileUrl: string | URL | undefined) {
  if (
    notedUnsourced || cache.trustCache || memoryBuild ||
    normalizeSourceFileUrl(sourceFileUrl)
  ) {
    return;
  }
  notedUnsourced = true;
  console.warn(
    `[tiny-tools] \x1b[33mNote:\x1b[0m a tiny.${kind} collection has no source file URL${
      sourceFileUrl === undefined
        ? ""
        : ` (received ${JSON.stringify(String(sourceFileUrl))})`
    }. ` +
      "Lazy mode cannot clean up the assets it replaces when its source changes. " +
      "Create it from `optimized(import.meta.url)` to enable that.",
  );
}

/**
 * Set by `sourcedConstructor()` for the whole of a construction it sourced,
 * since `Signals` checks again in its `Handlers` constructor.
 */
let sourcedByOptimized = false;
const notedDirectSources = new Set<string>();

/**
 * Passing `import.meta.url` to a collection is deprecated in favor of
 * `optimized(import.meta.url)`, which passes it for every collection in the
 * file. Reported once per file, outside trusted builds.
 */
function noteDirectSource(
  kind: string,
  sourceFileUrl: string | URL | undefined,
) {
  if (
    sourcedByOptimized || cache.trustCache ||
    !(typeof sourceFileUrl === "string" || sourceFileUrl instanceof URL)
  ) {
    return;
  }
  const file = normalizeSourceFileUrl(sourceFileUrl) ?? String(sourceFileUrl);
  if (notedDirectSources.has(file)) return;
  notedDirectSources.add(file);
  console.warn(
    `[tiny-tools] \x1b[33mDeprecated:\x1b[0m new tiny.${kind}(import.meta.url, ...) in ${file}. ` +
      "Create the file's collections from `const tiny = optimized(import.meta.url)` " +
      `and leave the URL out: \`new tiny.${kind}(...)\`.`,
  );
}

/**
 * Splits a collection's arguments, `(definition)` or
 * `(import.meta.url, definition)`, into the source file and the definition.
 */
function sourceAndDefinition<Definition>(
  kind: string,
  args: readonly unknown[],
): [sourceFileUrl: string | URL | undefined, definition: Definition] {
  const [sourceFileUrl, definition] = args.length > 1
    ? args as [string | URL | undefined, Definition]
    : [undefined, args[0] as Definition];
  noteDirectSource(kind, sourceFileUrl);
  noteUnsourced(kind, sourceFileUrl);
  return [sourceFileUrl, definition];
}

function getFilenameHashFragment(filename: string): string {
  return filename.split("_").at(-1) ?? filename;
}

// ==========================================================================
// Cache manager for ClientTools.
// ==========================================================================

/**
 * Cache manager for ClientTools.
 * Handles loading, saving, and mtime tracking for client functions and scoped styles.
 */
class ClientToolsCacheManager {
  private dirty = false;
  private flushScheduled = false;
  private sourceFileMtimeMemo = new Map<string, number | null>();
  private filesWithMtimeChange = new Set<string>();

  /**
   * Per-source registry of every `ScopedStyleImpl` constructed against the
   * source file URL. When any style in a source file is observed to have
   * changed, every sibling style is revalidated before the source mtime is
   * committed to the cache, even when those siblings live in other `Styles`
   * instances sharing the same `import.meta.url`.
   */
  private stylesBySource = new Map<string, Set<unknown>>();

  /**
   * Handler/style impls already revalidated in the current detection
   * pass. Cleared by {@link beginChangeDetectionPass}. Used to short
   * circuit recursive sibling iteration so that each artifact is
   * processed at most once per pass regardless of which sibling started
   * the chain.
   */
  private processedHandlersThisPass = new WeakSet<object>();
  private processedStylesThisPass = new WeakSet<object>();

  /**
   * Refcount of in-flight change-detection passes. Concurrent callers
   * (e.g. `Promise.all` over multiple ClientTools' `ensureBuilt()`)
   * share a single logical pass: only the first call clears per-pass
   * state, and only the last call committing the pass persists source
   * mtimes. Without this, parallel passes would wipe each other's
   * `filesWithMtimeChange` + processed sets mid-fanout, causing sibling
   * handlers to observe `mtimeChanged=false` and skip filename
   * recomputation — leaving stale `.js` files on disk.
   */
  private passDepth = 0;

  /** Tracks instantiation order per file per name per kind (handler/style) */
  private nameOccurrences = new Map<string, number>();

  private hashConfig: ClientToolsCache["hashConfig"] = getCurrentHashConfig();

  /** When true, skip all file stat checks and trust cached filenames.
   *  This is the default. Pass --lazy to disable. */
  readonly trustCache: boolean;

  files: ClientToolsCache["files"] = {};

  constructor() {
    const lazyMode = process.argv.slice(2).includes("--lazy");
    this.trustCache = !lazyMode && !memoryBuild;

    if (memoryBuild) {
      console.log(
        "[tiny-tools] none mode active - generated assets stay in memory",
      );
      return;
    }

    // Load the cache from disk
    try {
      const text = readFileSync(CACHE_PATH, "utf-8");
      const parsed = JSON.parse(text);

      if (
        parsed && parsed.version === 4 && parsed.files &&
        typeof parsed.files === "object" && parsed.hashConfig
      ) {
        const loaded = parsed as ClientToolsCache;
        const loadedHashConfig = {
          handlerHashLength: clampGeneratedFilenameHashLength(
            loaded.hashConfig.handlerHashLength,
          ),
          styleHashLength: clampGeneratedFilenameHashLength(
            loaded.hashConfig.styleHashLength,
          ),
          hashAlgorithm: loaded.hashConfig.hashAlgorithm,
        };

        generatedHandlerHashLength = loadedHashConfig.handlerHashLength;
        generatedStyleHashLength = loadedHashConfig.styleHashLength;
        const current = getCurrentHashConfig();

        if (
          loadedHashConfig.handlerHashLength === current.handlerHashLength &&
          loadedHashConfig.styleHashLength === current.styleHashLength &&
          (loaded.hashConfig.hashAlgorithm ?? 0) === HASH_ALGORITHM_VERSION
        ) {
          this.hashConfig = loadedHashConfig;
          this.files = loaded.files;
        }
      }
    } catch (e) {
      // deno-lint-ignore no-explicit-any
      if ((e as any)?.code === "ENOENT") {
        // no cache file yet — expected on first run
      } else {
        console.warn("[tiny-tools] failed to load cache:", e);
      }
    }

    if (this.trustCache && Object.keys(this.files).length === 0) {
      console.warn(
        "[tiny-tools] prod mode active but no valid cache found. " +
          "Run a build first. Falling back to lazy mode.",
      );
      (this as { trustCache: boolean }).trustCache = false;
    }

    if (this.trustCache) {
      console.log(
        "[tiny-tools] \x1b[32mprod mode active\x1b[0m — cached handlers trusted, no builds will run during requests",
      );
    } else {
      console.log(
        "[tiny-tools] \x1b[33mlazy mode active\x1b[0m — handlers will be built/revalidated on demand",
      );
    }
  }

  /**
   * Stop trusting the loaded cache, as a build must: the app was imported in
   * production mode, so its styles and handler bundles took their cached
   * names, which are stale for any source edited since. Returns whether the
   * cache was trusted until now.
   */
  stopTrusting(): boolean {
    if (!this.trustCache) return false;
    (this as { trustCache: boolean }).trustCache = false;
    return true;
  }

  /** Clear cached hash-dependent filenames after hash config changes. */
  resetHashDependentState(): void {
    this.files = {};
    this.hashConfig = getCurrentHashConfig();
    this.resetTransientState();
    this.markDirty();
  }

  /**
   * Forget everything a process restart would forget: instantiation
   * counters, mtime memos, per-pass trackers and sibling registries. The
   * persisted `files` map and hash config are kept, as they are reloaded
   * from disk. Used by tests to simulate `deno --watch` restarting the
   * server.
   */
  resetTransientState(): void {
    this.sourceFileMtimeMemo.clear();
    this.filesWithMtimeChange.clear();
    this.nameOccurrences.clear();
    this.stylesBySource.clear();
    this.processedHandlersThisPass = new WeakSet();
    this.processedStylesThisPass = new WeakSet();
    this.passDepth = 0;
  }

  /**
   * Begin a change-detection pass. Refcounted: nested/concurrent callers
   * participate in the same logical pass so that per-pass state
   * (`filesWithMtimeChange`, processed sets, mtime memo) is cleared
   * exactly once on entry and preserved for every participant until the
   * matching {@link commitPendingSourceMtimes} drops the count to zero.
   */
  beginChangeDetectionPass(): void {
    if (this.passDepth === 0) {
      this.sourceFileMtimeMemo.clear();
      this.filesWithMtimeChange.clear();
      changedHandlerKeys.clear();
      filesWithChangedHandlers.clear();
      changedStyleKeys.clear();
      this.processedHandlersThisPass = new WeakSet();
      this.processedStylesThisPass = new WeakSet();
    }
    this.passDepth++;
  }

  /**
   * Get the next occurrence index for a name in a file.
   * Each call increments the counter, so call exactly once per ClientTools instance per name.
   */
  getNextOccurrenceIndex(
    sourceFileUrl: string,
    name: string,
    kind: "handler" | "style" | "bundle",
  ): number {
    const key = `${kind}::${sourceFileUrl}::${name}`;
    const index = this.nameOccurrences.get(key) ?? 0;
    this.nameOccurrences.set(key, index + 1);
    return index;
  }

  /** Read a cached handler filename by instantiation index */
  getCachedHandler(
    sourceFileUrl: string,
    fnName: string,
    index: number,
  ): string | undefined {
    return this.files[sourceFileUrl]?.handlers[fnName]?.[index];
  }

  /** Write a cached handler filename at the given instantiation index */
  setCachedHandler(
    sourceFileUrl: string,
    fnName: string,
    index: number,
    filename: string,
  ): void {
    const entry = this.files[sourceFileUrl];
    if (!entry) return;
    entry.handlers[fnName] ??= [];
    entry.handlers[fnName][index] = filename;
    this.markDirty();
  }

  /** Read a cached style filename by instantiation index */
  getCachedStyle(
    sourceFileUrl: string,
    styleName: string,
    index: number,
  ): string | undefined {
    return this.files[sourceFileUrl]?.styles[styleName]?.[index];
  }

  /** Write a cached style filename at the given instantiation index */
  setCachedStyle(
    sourceFileUrl: string,
    styleName: string,
    index: number,
    filename: string,
  ): void {
    const entry = this.files[sourceFileUrl];
    if (!entry) return;
    entry.styles[styleName] ??= [];
    entry.styles[styleName][index] = filename;
    this.markDirty();
  }

  /** Mark the cache as dirty and schedule a flush to disk */
  markDirty(): void {
    if (this.trustCache || memoryBuild) return;
    this.dirty = true;
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (!this.dirty || this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => {
      this.flushScheduled = false;
      if (!this.dirty) return;
      this._writeSync();
    });
  }

  /** Synchronously persist the current cache state to disk. */
  save(): void {
    this._writeSync();
  }

  private _writeSync(): void {
    if (memoryBuild) return;
    try {
      mkdirSync(CACHE_DIR, { recursive: true });
      const data: ClientToolsCache = {
        version: 4,
        hashConfig: this.hashConfig,
        files: this.files,
      };
      // Atomic write: write to temp file then rename, so a watcher restart
      // mid-write can't corrupt the cache.
      const tmp = `${CACHE_PATH}.tmp`;
      writeFileSync(tmp, JSON.stringify(data, null, 2));
      renameSync(tmp, CACHE_PATH);
      this.dirty = false;
    } catch (e) {
      console.warn("[tiny-tools] failed to write cache:", e);
    }
  }

  /** Get the mtime of a source file (memoized) */
  getSourceFileMtimeMs(sourceFileUrl: string): number | null {
    if (memoryBuild) return null;
    if (this.trustCache) {
      return this.files[sourceFileUrl]?.mtimeMs ?? null;
    }
    const memo = this.sourceFileMtimeMemo.get(sourceFileUrl);
    if (memo !== undefined) return memo;
    try {
      // Resolve relative paths (produced by normalizeSourceFileUrl) back to
      // absolute file:// URLs so statSync can find them.
      const url = sourceFileUrl.startsWith("file://")
        ? new URL(sourceFileUrl)
        : new URL(sourceFileUrl, CWD_URL);
      const stat = statSync(url);
      const value = stat.mtime ? stat.mtime.getTime() : null;
      this.sourceFileMtimeMemo.set(sourceFileUrl, value);
      return value;
    } catch {
      this.sourceFileMtimeMemo.set(sourceFileUrl, null);
      return null;
    }
  }

  /**
   * Check whether the source file's mtime differs from the cached mtime.
   *
   * This does NOT persist the new mtime. The cache mtime is only updated
   * via {@link commitSourceMtime} once the dependent build artifact has
   * actually been rewritten, so a crash or early exit mid-rebuild cannot
   * leave the cache claiming the source is up to date while the generated
   * `.js`/`.css` file on disk is still stale.
   */
  checkAndTrackMtimeChange(sourceFileUrl: string): boolean {
    if (this.trustCache) return false;

    // If we already detected a change for this file this run, return true
    if (this.filesWithMtimeChange.has(sourceFileUrl)) {
      return true;
    }

    const sourceMtimeMs = this.getSourceFileMtimeMs(sourceFileUrl);
    if (sourceMtimeMs === null) return false;

    const existingEntry = this.files[sourceFileUrl];
    if (!existingEntry) {
      // New file - create entry (with mtimeMs left at 0 until a rebuild
      // commits the real value) and mark as changed.
      this.files[sourceFileUrl] = emptySourceFileCacheEntry();
      this.markDirty();
      this.filesWithMtimeChange.add(sourceFileUrl);
      return true;
    }

    if (existingEntry.mtimeMs !== sourceMtimeMs) {
      // mtime differs - track the change but leave the persisted mtime
      // untouched until commitSourceMtime() is called post-rebuild.
      this.filesWithMtimeChange.add(sourceFileUrl);
      return true;
    }

    return false;
  }

  /**
   * Persist the current source file mtime to the cache. Call this only
   * after every artifact dependent on the source file has been
   * successfully rewritten (or confirmed up to date on disk) for the
   * current source mtime.
   */
  commitSourceMtime(sourceFileUrl: string): void {
    if (this.trustCache) return;
    const entry = this.files[sourceFileUrl];
    if (!entry) return;
    const sourceMtimeMs = this.getSourceFileMtimeMs(sourceFileUrl);
    if (sourceMtimeMs === null) return;
    if (entry.mtimeMs === sourceMtimeMs) return;
    entry.mtimeMs = sourceMtimeMs;
    this.markDirty();
  }

  /**
   * Commit mtimes for every source file that was detected as changed in
   * the current detection pass and clear the pending set. Safe because
   * `revalidateAndBuild` / `revalidate` eagerly iterate every sibling
   * artifact for a source file as soon as a change is detected, so by
   * the time we reach this call every on-disk artifact for each pending
   * source is guaranteed to be fresh.
   *
   * Refcounted counterpart to {@link beginChangeDetectionPass}: only the
   * final call of a concurrent batch actually persists mtimes so that
   * siblings still running in parallel cannot see a committed mtime
   * mid-pass and incorrectly skip rebuilds.
   */
  commitPendingSourceMtimes(): void {
    if (this.trustCache) return;
    if (this.passDepth > 0) {
      this.passDepth--;
      if (this.passDepth > 0) return;
    }
    for (const sourceFileUrl of this.filesWithMtimeChange) {
      this.commitSourceMtime(sourceFileUrl);
    }
    this.filesWithMtimeChange.clear();
  }

  /** Register a `ScopedStyleImpl` with the source-file sibling index. */
  registerStyleForSource(sourceFileUrl: string, impl: object): void {
    let set = this.stylesBySource.get(sourceFileUrl);
    if (!set) {
      set = new Set();
      this.stylesBySource.set(sourceFileUrl, set);
    }
    set.add(impl);
  }

  /** Every style impl registered against the given source file URL. */
  getStylesForSource(sourceFileUrl: string): ReadonlySet<unknown> {
    return this.stylesBySource.get(sourceFileUrl) ?? EMPTY_SET;
  }

  /** True if the handler impl has already been revalidated this pass. */
  isHandlerProcessedThisPass(impl: object): boolean {
    return this.processedHandlersThisPass.has(impl);
  }

  /** Mark a handler impl as revalidated for the current pass. */
  markHandlerProcessedThisPass(impl: object): void {
    this.processedHandlersThisPass.add(impl);
  }

  /** True if the style impl has already been revalidated this pass. */
  isStyleProcessedThisPass(impl: object): boolean {
    return this.processedStylesThisPass.has(impl);
  }

  /** Mark a style impl as revalidated for the current pass. */
  markStyleProcessedThisPass(impl: object): void {
    this.processedStylesThisPass.add(impl);
  }
}

const EMPTY_SET: ReadonlySet<unknown> = new Set();

/**
 * Directory (relative to the app's CWD) where handler `.js` files are
 * written by the lazy-mode revalidate path. Matches the hardcoded path
 * used by `ClientToolsClass._doEnsureBuilt` — kept in one place so that
 * eager cross-artifact sibling iteration (e.g. a style detecting a source
 * change and forcing its sibling handlers to rewrite) can use the same
 * output directory without duplicating the string.
 */
export const DEFAULT_HANDLER_DIR = "./public/handlers";

/** Directory (relative to the app's CWD) where style bundles are written by the lazy-mode path. */
export const DEFAULT_STYLES_DIR = "./public/styles";

/**
 * Prefixed to the hash behind style bundle filenames; change it when the
 * emitted CSS changes shape, so stale bundles are not reused (v2 states the
 * layer order in every bundle).
 */
const STYLE_BUNDLE_FORMAT = "v2:";

/** Shared cache instance for all client tools */
export const cache = new ClientToolsCacheManager();

export const registeredClientTools: Set<AnyClientToolsInstance> = new Set();

// deno-lint-ignore no-explicit-any
type AnyFunction = (...args: any[]) => any;

/** The empty object type, used where a collection defines no handlers, styles or signals. */
type Empty = Record<never, never>;

// ============================================================================
// Type Definitions
// ============================================================================

/** Collections whose handler slot holds something other than handlers. */
type NotHandlers =
  | { readonly _isSignals: true }
  | { readonly _isTemplates: true };

/** Extract functions type from a ClientTools instance */
type ExtractFunctions<T> = T extends NotHandlers ? Empty
  // deno-lint-ignore no-explicit-any
  : T extends ClientToolsClass<infer F, any, any> ? F
  : Empty;

/** Extract styles type from a ClientTools instance (excludes global styles) */
type ExtractStyles<T> = T extends NotHandlers ? Empty
  // deno-lint-ignore no-explicit-any
  : T extends ClientToolsClass<any, infer S, any> ? S
  : Empty;

type ReservedStyledKey = "mergeClasses" | "run";

type ForbidReservedStyledKeys<T extends Record<string, ScopedStyleInput>> =
  & T
  & {
    [K in Extract<keyof T, ReservedStyledKey>]?: never;
  };

/** Resolved handlers, styles, and the current request context. */
export type ImportedTools<
  TFunctions,
  TStyles,
  TSignals = Empty,
  TConstants = Empty,
  TTemplates = Empty,
  TComponents = Empty,
  TRoots = Empty,
> = {
  /**
   * The values of every imported `tiny.Constants`, merged. Inside a Handlers
   * or Signals definition, code that ships to the browser reads them as
   * `constants` (named exactly that): the bundle declares a copy.
   */
  readonly constants: TConstants;
  readonly fn: HandlerReferences<TFunctions>;
  readonly signal: SignalReferences<TSignals>;
  /**
   * The clones of every imported `tiny.Templates` collection. In a handler,
   * `template.name()` is a `DocumentFragment` to insert; while rendering it
   * is the same markup as raw HTML, so a page can show the first instance of
   * what handlers add later.
   */
  readonly template: TTemplates;
  /**
   * Every component of the imported `tiny.Components` collections, by
   * name, and `component.instance()` to make one linked instance of each.
   */
  readonly component: TComponents & ComponentLinker<TComponents>;
  /**
   * Makes the one element it wraps a root of the one signal collection this
   * call imports: inside it, the collection's signals are that root's own
   * copy. `<SignalRoot><patient-picker>…</patient-picker></SignalRoot>`.
   * A copy that also uses page-wide collections is a component of its own,
   * whose `tiny.imports()` holds just the collection it roots. A collection
   * imported `withInputs()` seeds the root from its seed, and a `seed` prop
   * seeds it directly.
   */
  readonly SignalRoot: TRoots;
  readonly styled: ActivateScopedStyles<TStyles>;
  readonly c: Context;
};

// deno-lint-ignore no-explicit-any
type AnyClientToolsInstance = ClientToolsClass<any, any, any>;

type ExtractSignals<T> = T extends { readonly _isSignals: true }
  // deno-lint-ignore no-explicit-any
  ? T extends ClientToolsClass<infer Functions, any, any> ? Functions : Empty
  : Empty;

/** The root of a `tiny.Signals` import; nothing for other tools. */
type ExtractRoots<T> = T extends {
  readonly _isSignals: true;
  readonly InstanceRoot: InstanceRootComponent<infer Seed>;
} ? InstanceRootComponent<Seed>
  : never;

/** `true` when `T` is a union of more than one member. */
type IsUnion<T, U = T> = T extends unknown ? [U] extends [T] ? false : true
  : never;

/**
 * What `SignalRoot` is for a call whose collections' roots are `Roots`: the
 * one collection's, or, for none or several, a type that can't be rendered.
 */
type RootOf<Roots> = [Roots] extends [never] ? NoSignalRoot
  : true extends IsUnion<Roots> ? NoSignalRoot
  : Roots;

/** `SignalRoot` of a call that imports no signal collection, or several. */
type NoSignalRoot = {
  readonly "SignalRoot roots the one signal collection its tiny.imports() holds: give each copy a component of its own importing just that one":
    never;
};

/** Type-only: the definitions of a `tiny.Signals` collection. */
declare const signalDefinitions: unique symbol;

/** The values of a `tiny.Constants` import; nothing for other tools. */
type ExtractConstants<T> = T extends ConstantsClass<infer Values> ? Values
  : Empty;

/** The clones of a `tiny.Templates` import; nothing for other tools. */
type ExtractTemplates<T> = T extends { readonly _isTemplates: true }
  // deno-lint-ignore no-explicit-any
  ? T extends ClientToolsClass<infer Clones, any, any> ? Clones : Empty
  : Empty;

/** A collection `tiny.imports()` accepts. */
type Importable =
  | AnyClientToolsInstance
  | ConstantsClass<SignalConstants>
  | AnyComponents;

/**
 * A `tiny.imports()` argument: a collection, or a list of them imported as
 * one (a barrel), which may hold lists of its own. Typed one level deep, as
 * a recursive type is too deep for TypeScript to check constructors with.
 */
type ImportArgument =
  | Importable
  | readonly (Importable | readonly Importable[])[];

/** The collections an argument stands for: a list's members, flattened. */
type Members<T> = T extends readonly (infer Item)[] ? Members<Item> : T;

type HandlerFactory<T extends Record<string, AnyFunction>> = () =>
  | T
  | Promise<T>;

/** What `tiny.imports(...tools)` resolves to. */
type ImportsOf<TTools extends readonly ImportArgument[]> = ImportedTools<
  UnionToIntersection<ExtractFunctions<Members<TTools[number]>>>,
  UnionToIntersection<ExtractStyles<Members<TTools[number]>>>,
  UnionToIntersection<ExtractSignals<Members<TTools[number]>>>,
  UnionToIntersection<ExtractConstants<Members<TTools[number]>>>,
  UnionToIntersection<ExtractTemplates<Members<TTools[number]>>>,
  UnionToIntersection<ExtractComponents<Members<TTools[number]>>>,
  RootOf<ExtractRoots<Members<TTools[number]>>>
>;

/** The tools given to `tiny.Handlers(tools, factory)`, as a list. */
type ToolList<TTools> = TTools extends readonly ImportArgument[] ? TTools
  : [TTools];

/** A handler factory given its tools: `({ signal }) => ({ ... })`. */
type ImportingHandlerFactory<
  T extends Record<string, AnyFunction>,
  // deno-lint-ignore no-explicit-any
  Imported = any,
> = (imported: Imported) => T | Promise<T>;

type HandlerDefinitionScope = {
  owner: AnyClientToolsInstance;
  dependencies: Map<string, ClientFunctionImpl>;
  /** Merged `tiny.Constants` values; absent until the definition imports one. */
  constants?: Record<string, SignalConstant>;
  active: boolean;
  /**
   * Set while `owner` renders template markup: `tiny.imports()` behaves as
   * outside a definition, but the owner still counts as the caller for
   * circular definition checks.
   */
  rendering?: boolean;
  /**
   * Each `tiny.imports()` of the definition and what it imported, checked
   * against the shipped source once it is defined. Absent in prod mode.
   */
  imports?: { site: string; collections: ImportedCollection[] }[];
};

const handlerDefinitionScope = new AsyncLocalStorage<HandlerDefinitionScope>();

/**
 * The async context of module load, before any request: templates render in
 * it so a collection first needed during a request still renders as if
 * outside one, recording its assets for itself rather than for that page.
 */
const requestFreeContext = AsyncLocalStorage.snapshot();

/**
 * Runs `fn` outside any handler definition. Deno (2.9.8) hands requests the
 * async context of the last dynamic `import()`, so a request could otherwise
 * start inside a definition still in progress and import into it.
 */
export function outsideHandlerDefinitions<T>(fn: () => T): T {
  return handlerDefinitionScope.exit(fn);
}

/**
 * Runs `fn` in the async context of module load. Work that may dynamically
 * import, such as compiling a bundle, runs here so that context, not a
 * definition's or a request's, is the one Deno passes on.
 */
export function inModuleLoadContext<T>(fn: () => T): T {
  return requestFreeContext(fn);
}

// deno-lint-ignore no-explicit-any
type UnionToIntersection<U> = (U extends any ? (arg: U) => void : never) extends
  ((arg: infer I) => void) ? I : never;

// ============================================================================
// Constants
// ============================================================================

/**
 * Plain values for `tiny.imports()`. Code that ships to the browser cannot
 * close over module values, so a Handlers or Signals definition imports them
 * and reads them as `constants`: the bundle declares a JSON copy, and the
 * server uses the same copy, so both sides see identical data.
 */
class ConstantsClass<Values extends SignalConstants> {
  /** A JSON copy of the values passed in. */
  readonly values: Values;

  /**
   * Takes a plain object of JSON values; it keeps a copy, so later changes
   * to the object have no effect.
   */
  constructor(values: Values) {
    if (!values || typeof values !== "object" || Array.isArray(values)) {
      throw new TypeError("tiny.Constants takes a plain object of values.");
    }
    for (const [name, value] of Object.entries(values)) {
      if (JSON.stringify(value) === undefined) {
        throw new TypeError(
          `Constant '${name}' must be a JSON value, not ${typeof value}.`,
        );
      }
    }
    this.values = JSON.parse(JSON.stringify(values));
  }
}

/** Merges `sets` into `target`, rejecting a key that is defined twice. */
function mergeConstants(
  target: Record<string, SignalConstant>,
  sets: readonly ConstantsClass<SignalConstants>[],
): Record<string, SignalConstant> {
  for (const set of sets) {
    for (const [name, value] of Object.entries(set.values)) {
      if (Object.hasOwn(target, name)) {
        throw new Error(`Duplicate imported constant '${name}'.`);
      }
      target[name] = value;
    }
  }
  return target;
}

/** The module-level declaration a bundle needs for `constants`, if any. */
function constantsDeclaration(
  constants: Record<string, SignalConstant> | undefined,
): string {
  return constants ? `const constants = ${JSON.stringify(constants)};\n` : "";
}

// ============================================================================
// ClientTools Factory Class
// ============================================================================

/**
 * Options for creating a ClientTools instance.
 */
export interface ClientToolsOptions<
  TFunctions extends Record<string, AnyFunction> = Empty,
  TStyles extends Record<string, ScopedStyleInput> = Empty,
> {
  /** Client functions to define */
  functions?: TFunctions;
  /** Scoped styles to define */
  styles?: ForbidReservedStyledKeys<TStyles>;
}

/**
 * Constructor interface for ClientTools that enables type inference from options.
 * @internal Used only by Handlers and Styles constructors.
 */
interface ClientToolsConstructor {
  /** Create an empty ClientTools instance */
  new (sourceFileUrl: string | URL): ClientToolsClass<Empty, Empty, Empty>;

  /** Create a ClientTools instance with options - types are inferred from the options */
  new <
    TFunctions extends Record<string, AnyFunction> = Empty,
    TStyles extends Record<string, ScopedStyleInput> = Empty,
  >(
    sourceFileUrl: string | URL,
    options: ClientToolsOptions<TFunctions, TStyles>,
  ): ClientToolsClass<TFunctions, TStyles, Empty>;
}

/**
 * Create a file's collections from `const tiny = optimized(import.meta.url)`
 * to give them their source file. It only lets `--lazy` builds tie generated
 * files to that file, so they can remove the ones an edit replaces; without
 * it files are named after the first name defined
 * (`resetType_handler_<hash>`). Passing `import.meta.url` as the first
 * argument does the same, but is deprecated.
 */
interface HandlersConstructor {
  /** An async (or sync) definition that may import other tools. */
  new <TFunctions extends Record<string, AnyFunction>>(
    factory: HandlerFactory<TFunctions>,
  ): ClientToolsClass<TFunctions, Record<never, never>, Record<never, never>>;
  /** Handlers that need nothing from other tools. */
  new <TFunctions extends Record<string, AnyFunction> = Empty>(
    functions: TFunctions,
  ): ClientToolsClass<TFunctions, Empty, Empty>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <TFunctions extends Record<string, AnyFunction>>(
    sourceFileUrl: string | URL,
    factory: HandlerFactory<TFunctions>,
  ): ClientToolsClass<TFunctions, Record<never, never>, Record<never, never>>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <TFunctions extends Record<string, AnyFunction> = Empty>(
    sourceFileUrl: string | URL,
    functions: TFunctions,
  ): ClientToolsClass<TFunctions, Empty, Empty>;
  /**
   * Handlers given the tools before them, one or an array, imported as
   * `tiny.imports(...tools)` would: `new tiny.Handlers(counter, ({ signal })
   * => ({ add() { signal.count.value++; } }))` or `new tiny.Handlers([base,
   * counter], ({ signal, fn }) => ...)`. Destructure what the handlers use
   * under its own name (`signal`, `fn`, `constants`): those names are what
   * the browser bundle resolves.
   */
  new <
    const TTools extends
      | Importable
      | readonly [ImportArgument, ...ImportArgument[]],
    TFunctions extends Record<string, AnyFunction>,
  >(
    tools: TTools,
    factory: ImportingHandlerFactory<TFunctions, ImportsOf<ToolList<TTools>>>,
  ): ClientToolsClass<TFunctions, Record<never, never>, Record<never, never>>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <
    const TTools extends
      | Importable
      | readonly [ImportArgument, ...ImportArgument[]],
    TFunctions extends Record<string, AnyFunction>,
  >(
    sourceFileUrl: string | URL,
    tools: TTools,
    factory: ImportingHandlerFactory<TFunctions, ImportsOf<ToolList<TTools>>>,
  ): ClientToolsClass<TFunctions, Record<never, never>, Record<never, never>>;
}

/** A `tiny.Signals` collection; `Deferred` marks the async definition form. */
type SignalsCollection<
  Definitions extends SignalDefinitions,
  Deferred extends boolean,
  Persisted extends PropertyKey = never,
> = ClientToolsClass<SignalAccessors<Definitions>, Empty, Empty> & {
  readonly _isSignals: true;
  readonly [signalDefinitions]?: Definitions;
  /**
   * Marks a root of the collection, which gets its own copy of the
   * collection's signals: `<fieldset tt-instance={collection.instanceKey}>`.
   * Its signals bound anywhere inside it resolve to that copy. One element
   * can root several collections by listing their keys separated by spaces.
   */
  readonly instanceKey: string;
  /**
   * A `tt-seed` value that starts a root's new copy from `values` instead of
   * the factory's initial values, so it begins as the server rendered it:
   * `<fieldset tt-instance={c.instanceKey} tt-seed={c.seed({ shade: "B1" })}>`.
   * Only writable signals are accepted. A copy resumed on the same element
   * keeps its own values. A root of several collections holds each one's
   * seed under its key in its one `tt-seed`, as nested `InstanceRoot`s write
   * it.
   */
  seed(
    values: [keyof InstanceSeed<Definitions>] extends [never] ? never
      : InstanceSeed<Definitions>,
  ): string;
  /**
   * Makes the one element it wraps, or the one a wrapped component returns,
   * a root of the collection, with `tt-instance` and, given `seed` values,
   * `tt-seed`:
   * `<c.InstanceRoot seed={{ shade: "B1" }}><fieldset>…</fieldset></c.InstanceRoot>`.
   * A `withInputs()` collection seeds it from its own seed.
   * `SignalRoot` is the same for the one collection a `tiny.imports()`
   * call imports.
   */
  readonly InstanceRoot: InstanceRootComponent<
    [keyof InstanceSeed<Definitions>] extends [never] ? never
      : InstanceSeed<Definitions>
  >;
  /**
   * Runs the factory on the server with `inputs` written to its writable
   * signals and returns every signal's value, so initial markup can be
   * rendered by the same computations the browser runs. Each call builds a
   * fresh graph; nothing is shared between calls. A collection with an async
   * definition resolves it first, so the result is a promise.
   *
   * With `seed` (the object given to `seed()`), the values are those of a
   * root's copy started from it, so a seeded root renders its first text
   * from the same computeds.
   */
  evaluateUsingInitialValues(
    inputs?: SignalInputs<Definitions, Persisted>,
    seed?: EvaluationSeed<Definitions>,
  ): Deferred extends true ? Promise<SignalValues<Definitions>>
    : SignalValues<Definitions>;
  /**
   * This collection, for `tiny.imports()`, with the server's initial values
   * evaluated from `inputs` and `seed` as `evaluateUsingInitialValues` does:
   * `tiny.imports(wageSignals.withInputs({ netProduction }))`. The imported
   * signals' `.initial` and live text placed as a child then start from
   * those values. It changes nothing in the browser: a seeded root still
   * needs its `tt-seed`, which its `InstanceRoot` (or `SignalRoot`)
   * writes, and its `seed()` gives from `seed` when called with no values:
   * `<li tt-instance={box.instanceKey} tt-seed={box.seed()}>`. Anywhere else
   * it is the collection itself.
   */
  withInputs(
    inputs?: SignalInputs<Definitions, Persisted>,
    seed?: EvaluationSeed<Definitions>,
  ):
    & SignalsCollection<Definitions, Deferred, Persisted>
    & SeededWithInputs<Definitions>;
  /**
   * `withInputs(undefined, seed)`: this collection, for `tiny.imports()`,
   * with the copy its `SignalRoot` roots started from `seed`, on the server
   * and in the browser: `tiny.imports(noteSignals.withSeed(saved))`. With no
   * seed, or an empty one, it is the collection as it is.
   */
  withSeed(
    seed?: EvaluationSeed<Definitions>,
  ):
    & SignalsCollection<Definitions, Deferred, Persisted>
    & SeededWithInputs<Definitions>;
  /**
   * This collection, for a `tiny.Components` factory's `tiny.imports()`,
   * rooted in each instance of the component: every copy
   * `component.instance()` makes gets its own copy of its signals.
   * Collections imported without it stay page-wide:
   * `tiny.imports(pageSignals, groupSignals.withRoot(), boxSignals.withRoot())`.
   * One that another marked collection reads by value (`signal.recolor` as a
   * dependency) is instead the level around it, which the copies one
   * `component.instance(n)` makes share.
   *
   * Anywhere else it throws: root a collection in markup from a component of
   * its own whose `tiny.imports()` holds just that collection, wrapping the
   * markup in `<SignalRoot>`.
   */
  withRoot(): SignalsCollection<Definitions, Deferred, Persisted>;
};

/**
 * What `withInputs()` adds to a collection: `seed()` takes no values, and
 * then seeds a root from the seed `withInputs()` was given.
 */
type SeededWithInputs<_Definitions extends SignalDefinitions> = {
  /** The `tt-seed` of a root, from `withInputs()`'s seed. */
  seed(): string;
};

/**
 * Both overloads take `(tools) => ...` so a factory's parameters get the same
 * contextual type whichever overload TypeScript tries first; an async
 * definition simply ignores the parameter.
 */
/**
 * The type of a signal made from an initial value: a lone literal widens
 * (`Signal<number>`, not `Signal<0>`), a union of literals given with `as`
 * is kept (`"B1" as "B1" | "A1"`).
 */
type WidenedValue<Value, All = Value> = Value extends boolean ? boolean
  : Value extends number ? number
  : Value extends string ? [All] extends [Value] ? string : Value
  : Value;

type ValueSignals<Values extends Record<string, SignalValue>> = {
  [Name in keyof Values]: Signal<WidenedValue<Values[Name]>>;
};

/**
 * What `define` returns in `tiny.Signals(tools, define)`. Its entries are not
 * constrained here, as a narrower constraint stops `this` being inferred in
 * its computeds: `ShapeSignals` types an invalid entry `never`, and the
 * definition rejects it when it runs.
 */
type SignalShape = Record<string, unknown>;

/**
 * Each built signal as it is, each function a computed of its result, each
 * initial value a writable signal.
 */
type ShapeSignals<Shape extends SignalShape> = {
  [Name in keyof Shape]: Shape[Name] extends SignalDefinitions[string]
    ? Shape[Name]
    : Shape[Name] extends () => infer Value ? ReadonlySignal<Value>
    : Shape[Name] extends SignalValue ? Signal<WidenedValue<Shape[Name]>>
    : never;
};

/** The builders `define` receives in `tiny.Signals(tools, define)`. */
type ShapeTools = SignalTools;

/** A factory's definitions as the collection exports them. */
type Exported<Definitions> = Definitions extends SignalDefinitions ? Definitions
  : never;

/**
 * `define` in `tiny.Signals(tools, define)`: given what `tools` import and
 * the signal builders, and `this` in its computeds is its own signals.
 */
type ShapeDefinition<
  TTools extends Importable | readonly ImportArgument[],
  Shape extends SignalShape,
> = (
  imported: DefinitionImports<ImportsOf<ToolList<TTools>>> & ShapeTools,
) => Shape & ThisType<ShapeSignals<Shape>>;

/**
 * What may follow a `tiny.Signals` factory, definition or values.
 * `persist` keeps writable signals in browser storage, by name:
 * `{ persist: { savedStops: { local: "app.savedStops" } } }`. Only the page's
 * copy is kept: a root's copy starts from the initial value or its seed. It
 * is for data
 * only the browser has: the server renders a persisted signal's initial
 * value and cannot be given another (`evaluateUsingInitialValues` and
 * `withInputs` take no input for it), and an element that must show the
 * restored value as soon as it connects fires itself
 * (`onConnect={[fn.signals.subscribe(signal.savedStops), fn.fireSelfSignal]}`).
 */
export type SignalsOptions<Persisted extends PropertyKey = never> = {
  readonly persist?: { readonly [Name in Persisted]: SignalStorage };
};

/**
 * Inside a definition, another collection's signal. Read by value (or listed
 * as a dependency) from inside an instance of the definition's collection,
 * it is that of the instance around it: a root of its collection enclosing
 * this one's, or else the page's. `.all` holds the values of its roots'
 * copies inside this instance's root.
 */
type InDefinition<S> = S extends ReadonlySignal<infer Value> ? S & {
    readonly all: ReadonlySignal<Value[]>;
    readonly initialValue: Value;
  }
  : S;

/** What a definition imports, its signals as `InDefinition` gives them. */
type DefinitionImports<Imported> = Imported extends
  { readonly signal: infer References } ?
    & Omit<Imported, "signal">
    & {
      readonly signal: {
        readonly [Name in keyof References]: InDefinition<References[Name]>;
      };
    }
  : Imported;

/** What `tiny.Signals` returns when `persist` names `Names`, which it cannot. */
type PersistError<Names extends string> = {
  readonly persistError:
    `Only writable signals can be persisted, not: ${Names}`;
};

/** The names `persist` may list: a collection's writable signals. */
type PersistableName<Definitions extends SignalDefinitions> =
  & keyof SignalInputs<Definitions>
  & string;

interface SignalsConstructor {
  /**
   * An async definition that imports handlers and constants, then returns
   * the factory: `async () => { const { fn, constants } = await
   * tiny.imports(helpers, defaults); return ({ Signal }) => ({ ... }); }`.
   * Only the factory ships to the browser, where `fn.helper` becomes an
   * import of that handler and `constants` a copy of the imported values; on
   * the server `fn.helper` calls the handler directly. The factory may
   * reference `fn` and `constants` (named exactly that), nothing else from
   * the definition, so any other capture fails at definition time instead
   * of in the browser.
   */
  new <
    Definitions extends SignalDefinitions,
    const Persisted extends PersistableName<Exported<Definitions>> = never,
  >(
    definition: (
      tools: SignalTools,
    ) => Promise<(tools: SignalTools) => Definitions>,
    options?: SignalsOptions<Persisted>,
  ): SignalsCollection<Exported<Definitions>, true, Persisted>;
  /** A factory that needs nothing from module scope. */
  new <
    Definitions extends SignalDefinitions,
    const Persisted extends PersistableName<Exported<Definitions>> = never,
  >(
    factory: (tools: SignalTools) => Definitions,
    options?: SignalsOptions<Persisted>,
  ): SignalsCollection<Exported<Definitions>, false, Persisted>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <Definitions extends SignalDefinitions>(
    sourceFileUrl: string | URL,
    definition: (
      tools: SignalTools,
    ) => Promise<(tools: SignalTools) => Definitions>,
  ): SignalsCollection<Exported<Definitions>, true>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <Definitions extends SignalDefinitions>(
    sourceFileUrl: string | URL,
    factory: (tools: SignalTools) => Definitions,
  ): SignalsCollection<Exported<Definitions>, false>;
  /**
   * One writable signal per initial value: `new tiny.Signals({ count: 0 })`.
   * Use a factory for `Computed` or `Trigger`.
   */
  new <
    Values extends Record<string, SignalValue>,
    const Persisted extends PersistableName<ValueSignals<Values>> = never,
  >(
    values: Values,
    options?: SignalsOptions<Persisted>,
  ): SignalsCollection<ValueSignals<Values>, false, Persisted>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <Values extends Record<string, SignalValue>>(
    sourceFileUrl: string | URL,
    values: Values,
  ): SignalsCollection<ValueSignals<Values>, false>;
  /**
   * Signals reading the tools before them, one or an array, imported as
   * `tiny.imports(...tools)` would: `new tiny.Signals(counter, ({ signal })
   * => ({ isEven: () => signal.count.value % 2 === 0 }))`. Each function
   * returned becomes a `Computed`, each initial value a writable signal, and
   * a signal already built is kept, so `define` may also take `Signal`,
   * `Computed`, `Trigger` and `signalsFrom`. A computed written as a method
   * reads the collection's own signals as `this`:
   * `{ areas: [], summary() { return this.areas.value.join(", "); } }`.
   * As in a handler, destructure `signal`, `fn` and `constants` by those
   * names. Read from inside a root of this collection, another collection's
   * signal is its copy in the root around it, or else the page's, and
   * `signal.x.all` holds the values of its roots inside this one.
   */
  new <
    const TTools extends
      | Importable
      | readonly [ImportArgument, ...ImportArgument[]],
    Shape extends SignalShape,
  >(
    tools: TTools,
    define: ShapeDefinition<TTools, Shape>,
  ): SignalsCollection<Exported<ShapeSignals<Shape>>, true>;
  /**
   * As `(tools, define)`, with options. The options do not mention the
   * shape, as that would stop `this` in its computeds being inferred, so a
   * `persist` entry that is not a writable signal makes the result a
   * `PersistError` instead (and the constructor throws).
   */
  new <
    const TTools extends
      | Importable
      | readonly [ImportArgument, ...ImportArgument[]],
    Shape extends SignalShape,
    const Persisted extends string = never,
  >(
    tools: TTools,
    define: ShapeDefinition<TTools, Shape>,
    options: SignalsOptions<Persisted>,
  ): [Persisted] extends [PersistableName<Exported<ShapeSignals<Shape>>>]
    ? SignalsCollection<Exported<ShapeSignals<Shape>>, true, Persisted>
    : PersistError<
      Exclude<Persisted, PersistableName<Exported<ShapeSignals<Shape>>>>
    >;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <
    const TTools extends
      | Importable
      | readonly [ImportArgument, ...ImportArgument[]],
    Shape extends SignalShape,
  >(
    sourceFileUrl: string | URL,
    tools: TTools,
    define: ShapeDefinition<TTools, Shape>,
  ): SignalsCollection<Exported<ShapeSignals<Shape>>, true>;
}

interface StylesConstructor {
  // Overloads without sourceFileUrl (styles as first arg)
  new <
    TStyles extends Record<string, ScopedStyleInput> = Empty,
  >(
    styles: ForbidReservedStyledKeys<TStyles>,
  ): ClientToolsClass<Empty, TStyles, Empty>;

  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <
    TStyles extends Record<string, ScopedStyleInput> = Empty,
  >(
    sourceFileUrl: string | URL | undefined,
    styles: ForbidReservedStyledKeys<TStyles>,
  ): ClientToolsClass<Empty, TStyles, Empty>;
}

/**
 * Unified factory for creating both client functions and scoped styles.
 * Use `new tiny.Handlers(url, fns)` for event handlers and
 * `new tiny.Styles(url, styles)` for scoped CSS.
 *
 * @example
 * ```ts
 * import { Hono } from "hono";
 * import { tiny, css } from "@tinytools/hono-tools";
 *
 * const buttonStyle = css`
 *   background: blue;
 *   color: white;
 * `;
 *
 * const routeHandlers = new tiny.Handlers({
 *   handleClick(e: MouseEvent) {
 *     console.log("Clicked", e);
 *   },
 * });
 *
 * const routeStyles = new tiny.Styles({ buttonStyle });
 *
 * // Create app with middleware
 * const app = new Hono()
 *   .use(...tiny.middleware.core());
 *
 * // In route handlers
 * app.get("/", async (c) => {
 *   const { fn, styled } = await tiny.imports(routeHandlers, routeStyles);
 *   return c.render(
 *     <button class={styled.buttonStyle} onClick={fn.handleClick}>
 *       Click me
 *     </button>
 *   );
 * });
 * ```
 */
export class ClientToolsClass<
  AccumulatedFunctions = Empty,
  AccumulatedStyles = Empty,
  AccumulatedGlobalStyles = Empty,
> {
  private static readonly RESERVED_FUNCTION_KEYS = new Set<string>(["run"]);
  private static readonly RESERVED_STYLED_KEYS = new Set<string>([
    "mergeClasses",
    "run",
  ]);

  protected sourceFileUrl: string;
  /** Maps fnName -> filename for all handlers added via defineFunction() or import() */
  private handlerFilenames = new Map<string, string>();
  /** Stores ClientFunctionImpl instances for all handlers in this factory */
  private _clientFunctions = new Map<string, ClientFunctionImpl>();
  /** Maps styleName -> filename for all styles added via defineStyles() */
  private styleFilenames = new Map<string, string>();
  /** Stores ScopedStyleImpl instances for all styles in this factory */
  private _scopedStyles = new Map<string, ScopedStyleImpl>();
  /** The style names this instance defines. */
  private _ownStyleNames = new Set<string>();
  /** Previous bundle filename derived from cached constituent style hashes. */
  private _staleOwnBundleFilename?: string;
  /** Whether the on-disk reconciliation prune has run yet for this instance. */
  private _stalePruneDone = false;
  /** Whether ensureBuilt() has already run */
  private _ensureBuiltPromise: Promise<void> | null = null;
  private _definitionReady = true;
  private _definitionPromise: Promise<void> | undefined;
  private _definitionInitializer?: (
    scope: HandlerDefinitionScope,
  ) => Promise<void>;
  private _definitionWaits = new Set<AnyClientToolsInstance>();
  /** The browser module holding this instance's own handlers. */
  private _bundle?: HandlerBundle;
  /** Construction order within the source file; keys the bundle's cache entry. */
  protected _bundleIndex: number;

  /** Stateful bundles (Signals) are unique per instance even when sources match. */
  protected get stateful(): boolean {
    return false;
  }

  /** What this instance's bundle holds, naming it when it has no source file. */
  protected get bundleKind(): "handler" | "signal" | "template" {
    return "handler";
  }

  /** Declares the `constants` a factory definition imported. */
  private _constantsPrelude = "";

  /** Module-level code emitted ahead of this instance's handlers. */
  protected get bundlePrelude(): string {
    return this._constantsPrelude;
  }

  /** Stylesheets the markup this instance's bundle carries needs. */
  protected get bundleStyleFiles(): Iterable<string> {
    return [];
  }

  /** Runtime modules (`tt-*.js`) the bundle's prelude imports. */
  protected get bundleRuntimeFiles(): Iterable<string> {
    return [];
  }

  /** Runtime modules the bundle imports only when it needs them. */
  protected get bundleLazyRuntimeFiles(): Iterable<string> {
    return [];
  }

  /** The prelude's graph, whose signals a Signals bundle exports. */
  protected get bundleMembers(): string | undefined {
    return undefined;
  }

  private _waitsFor(
    target: AnyClientToolsInstance,
    seen = new Set<AnyClientToolsInstance>(),
  ): boolean {
    if (this === target) return true;
    if (seen.has(this)) return false;
    seen.add(this);
    return [...this._definitionWaits].some((dependency) =>
      dependency._waitsFor(target, seen)
    );
  }

  /** Whether this collection's deferred definition has started but not finished. */
  get _definitionInProgress(): boolean {
    return !this._definitionReady && this._definitionPromise !== undefined;
  }

  async ensureDefined(): Promise<void> {
    if (this._definitionReady) return;
    const context = handlerDefinitionScope.getStore();
    const caller = context && (context.active || context.rendering)
      ? context.owner
      : undefined;
    if (caller && this._waitsFor(caller)) {
      throw new Error(
        `Circular handler definition dependency: ${caller.sourceFileUrl} -> ${this.sourceFileUrl}`,
      );
    }
    caller?._definitionWaits.add(this);
    try {
      this._definitionPromise ??= Promise.resolve().then(() =>
        handlerDefinitionScope.run({
          owner: this,
          dependencies: new Map(),
          active: true,
        }, async () => {
          const scope = handlerDefinitionScope.getStore()!;
          try {
            await this._definitionInitializer!(scope);
            this._definitionReady = true;
          } finally {
            scope.active = false;
          }
        })
      );
      await this._definitionPromise;
    } finally {
      caller?._definitionWaits.delete(this);
    }
  }

  protected defineFactory(
    factory: HandlerFactory<Record<string, AnyFunction>>,
  ): void {
    this.defineDeferred(async (scope) => {
      const functions = await factory();
      if (
        !functions || typeof functions !== "object" ||
        Object.values(functions).some((value) => typeof value !== "function")
      ) {
        throw new TypeError(
          "Handlers factory must return an object of handler functions.",
        );
      }
      if (scope.imports) {
        checkDefinitionImports(
          scope.imports,
          Object.values(functions).map(String).join("\n"),
        );
      }
      this._constantsPrelude = constantsDeclaration(scope.constants);
      this._processFunctions(functions, scope.dependencies);
      await this._bundle?.pruneDependencies();
      this._refreshHandlerFilenames();
    });
  }

  /** Defers this instance's handlers to `initializer`, run by `ensureDefined`. */
  protected defineDeferred(
    initializer: (scope: HandlerDefinitionScope) => Promise<void>,
  ): void {
    this._definitionReady = false;
    this._definitionInitializer = initializer;
  }

  private _refreshHandlerFilenames(): void {
    for (const [name, instance] of this._clientFunctions) {
      this.handlerFilenames.set(name, instance.filename);
    }
  }

  constructor(
    sourceFileUrl: string | URL | undefined,
    // deno-lint-ignore no-explicit-any
    options?: ClientToolsOptions<any, any>,
  ) {
    this.sourceFileUrl = normalizeSourceFileUrl(sourceFileUrl) ??
      (typeof sourceFileUrl === "string"
        ? sourceFileUrl
        : sourceFileUrl?.toString() ?? "");
    this._bundleIndex = cache.getNextOccurrenceIndex(
      this.sourceFileUrl,
      "",
      "bundle",
    );
    registeredClientTools.add(this);
    if (options?.functions) this._processFunctions(options.functions);
    if (options?.styles) this._processStyles(options.styles);
    // After all styles are processed, bundle scoped styles into one file
    this._finalizeStyleBundle();
  }

  /** Internal helper to process function definitions */
  protected _processFunctions<T extends Record<string, AnyFunction>>(
    fns: T,
    dependencies?: ReadonlyMap<string, ClientFunctionImpl>,
  ): void {
    const registry = getImportRegistry(this.sourceFileUrl);
    for (const [fnName, fn] of Object.entries(fns)) {
      if (ClientToolsClass.RESERVED_FUNCTION_KEYS.has(fnName)) {
        throw new Error(
          `Cannot define function '${fnName}': this key is reserved by fn API.`,
        );
      }

      this._bundle ??= new HandlerBundle({
        sourceFileUrl: this.sourceFileUrl,
        index: this._bundleIndex,
        stateful: this.stateful,
        kind: this.bundleKind,
        dependencies,
        prelude: this.bundlePrelude,
        styleFiles: this.bundleStyleFiles,
        runtimeFiles: this.bundleRuntimeFiles,
        lazyFiles: this.bundleLazyRuntimeFiles,
        members: this.bundleMembers,
      });
      const instance = this._bundle.add(fnName, fn);
      registry.set(fnName, instance);
      this._clientFunctions.set(fnName, instance);
    }
    this._refreshHandlerFilenames();
  }

  /**
   * The style bundle's filename prefix: the source file's name, or without
   * one the first style's (`button_style`).
   */
  private get styleBundleBase(): string {
    const urlPath = this.sourceFileUrl.replace(/\\/g, "/");
    return urlPath.split("/").pop()?.replace(/\.[^.]+$/, "") ||
      unsourcedFilenameBase([...this._ownStyleNames][0], "style");
  }

  /**
   * After all own scoped styles are collected, compute a bundle filename
   * from the sorted individual filenames and register the bundle.
   */
  private _finalizeStyleBundle(): void {
    if (this._ownStyleNames.size === 0) return;

    const ownStyles = [...this._scopedStyles.entries()]
      .filter(([name]) => this._ownStyleNames.has(name));

    if (ownStyles.length === 0) return;

    const sortedStyleHashes = ownStyles
      .map(([, s]) => getFilenameHashFragment(s.filename))
      .sort();
    const sortedCleanupStyleHashes = ownStyles
      .map(([, s]) => getFilenameHashFragment(s.cleanupFilenameForCurrentBuild))
      .sort();

    const baseName = this.styleBundleBase;
    const bundleFilename = `${baseName}_${
      generateStyleHash(STYLE_BUNDLE_FORMAT + sortedStyleHashes.join(","))
    }`;
    const staleBundleFilename = `${baseName}_${
      generateStyleHash(
        STYLE_BUNDLE_FORMAT + sortedCleanupStyleHashes.join(","),
      )
    }`;
    this._staleOwnBundleFilename = staleBundleFilename !== bundleFilename
      ? staleBundleFilename
      : undefined;

    // Register the bundle
    styleBundleRegistry.set(bundleFilename, ownStyles.map(([, s]) => s));

    // Update only own scoped style entries to point to the bundle filename
    for (const styleName of this._ownStyleNames) {
      this.styleFilenames.set(styleName, bundleFilename);
    }
  }

  /**
   * Recompute the bundle filename after any constituent style filename
   * changes.
   * @internal
   */
  refreshStyleAssetMappings(): {
    oldBundleFilename?: string;
    newBundleFilename?: string;
  } {
    const firstOwnStyleName = this._ownStyleNames.values().next().value as
      | string
      | undefined;
    const oldBundleFilename = firstOwnStyleName
      ? this.styleFilenames.get(firstOwnStyleName)
      : undefined;

    if (this._ownStyleNames.size > 0) {
      this._finalizeStyleBundle();
    }

    const newBundleFilename = firstOwnStyleName
      ? this.styleFilenames.get(firstOwnStyleName)
      : undefined;

    return { oldBundleFilename, newBundleFilename };
  }

  /**
   * Deferred validation and build for all handlers and styles in this instance.
   * Called by tiny.imports(). Skips entirely in prod mode.
   * Subsequent calls return the same promise (idempotent).
   */
  async ensureBuilt(): Promise<void> {
    await this.ensureDefined();
    this._refreshHandlerFilenames();
    if (cache.trustCache) return;
    if (this._ensureBuiltPromise) return this._ensureBuiltPromise;
    const buildPromise = this._doEnsureBuilt();
    this._ensureBuiltPromise = buildPromise;
    try {
      await buildPromise;
    } finally {
      if (this._ensureBuiltPromise === buildPromise) {
        this._ensureBuiltPromise = null;
      }
    }
  }

  private async _doEnsureBuilt(): Promise<void> {
    const handlerDir = DEFAULT_HANDLER_DIR;
    const stylesDir = DEFAULT_STYLES_DIR;

    cache.beginChangeDetectionPass();

    // Write every bundle these handlers live in, along with everything those
    // bundles import.
    const bundles = new Set(
      [...this._clientFunctions.values()].map((impl) => impl.bundle),
    );
    for (const bundle of bundles) {
      await bundle.ensureWritten(handlerDir);
    }
    this._refreshHandlerFilenames();

    // Capture old filenames before revalidation so we can clean up stale
    // files AND so we can detect filename shifts that happened indirectly
    // via sibling fanout (where the outer revalidate() call returns false
    // because the style/handler was already processed earlier in the pass
    // as a sibling of another artifact sharing the same source file).
    const oldScopedStyleFilenames = new Map<string, string>();
    for (const [name, impl] of this._scopedStyles) {
      oldScopedStyleFilenames.set(name, impl.filename);
    }

    // Revalidate all scoped styles
    let anyStyleChanged = false;
    for (const [, impl] of this._scopedStyles) {
      const changed = await impl.revalidate();
      if (changed) {
        anyStyleChanged = true;
      }
    }

    // Detect filename changes that occurred via sibling fanout. A style
    // revalidated as a sibling of another artifact (e.g. when foo's
    // revalidate fans out to bar in the same source file) will have its
    // `filename` mutated, but the outer revalidate() call for that style
    // returns false because it sees the style is already processed for
    // this pass. Without this check, anyStyleChanged would stay false and
    // the bundle filename — recomputed from per-style filename fragments —
    // would never refresh, producing stale (non-unique) bundle names.
    if (!anyStyleChanged) {
      for (const [name, oldFilename] of oldScopedStyleFilenames) {
        const impl = this._scopedStyles.get(name);
        if (impl && impl.filename !== oldFilename) {
          anyStyleChanged = true;
          break;
        }
      }
    }

    // A sibling in another instance (such as a handler bundle from the same
    // source) can rename an own style in an earlier pass, before this
    // instance builds. Its bundle is then still the one built for the old
    // name, which the style keeps until the bundle is rebuilt.
    if (!anyStyleChanged) {
      anyStyleChanged = [...this._ownStyleNames].some((name) =>
        this._scopedStyles.get(name)?.staleFilenameForCleanup !== undefined
      );
    }

    // If any own style changed, re-finalize the bundle
    if (anyStyleChanged && this._ownStyleNames.size > 0) {
      const { oldBundleFilename, newBundleFilename } = this
        .refreshStyleAssetMappings();

      if (
        oldBundleFilename && newBundleFilename &&
        oldBundleFilename !== newBundleFilename
      ) {
        styleBundleRegistry.delete(oldBundleFilename);
        if (!memoryBuild) {
          await rm(`${stylesDir}/${oldBundleFilename}.css`).catch(
            () => {},
          );
        }
      }
    }

    // Build style bundle CSS files
    if (this._ownStyleNames.size > 0) {
      const ownStyles = [...this._scopedStyles.entries()]
        .filter(([name]) => this._ownStyleNames.has(name));
      if (ownStyles.length > 0) {
        const bundleFilename = this.styleFilenames.get(
          ownStyles[0][0],
        );
        if (bundleFilename) {
          await this._ensureStyleBundleBuilt(
            stylesDir,
            bundleFilename,
            ownStyles.map(([, s]) => s),
          );
        }

        if (
          this._staleOwnBundleFilename &&
          this._staleOwnBundleFilename !== bundleFilename
        ) {
          if (!memoryBuild) {
            await rm(`${stylesDir}/${this._staleOwnBundleFilename}.css`)
              .catch(() => {});
          }
          this._staleOwnBundleFilename = undefined;
        }

        if (bundleFilename && !this._stalePruneDone) {
          await this._pruneStaleOwnBundleFiles(stylesDir, bundleFilename);
          this._stalePruneDone = true;
        }

        for (const [, style] of ownStyles) {
          style.markCurrentFilenameAsClean();
        }
      }
    }

    // Every artifact for each source file whose mtime changed has been
    // eagerly revalidated inside `revalidateAndBuild` / `revalidate`
    // (including siblings that live in other `ClientTools` instances),
    // so it is now safe to persist their source mtimes.
    cache.commitPendingSourceMtimes();
  }

  private async _ensureStyleBundleBuilt(
    stylesDir: string,
    bundleFilename: string,
    styles: ScopedStyleImpl[],
  ): Promise<void> {
    if (memoryBuild) {
      const assetPath = `/styles/${bundleFilename}.css`;
      if (!memoryAssets.has(assetPath)) {
        const { buildLayeredCssContent } = await import("./build.ts");
        memoryAssets.set(assetPath, buildLayeredCssContent(styles));
      }
      return;
    }
    const filePath = `${stylesDir}/${bundleFilename}.css`;
    const fileExists = await fsStat(filePath).then(() => true).catch(
      () => false,
    );

    const anyChanged = styles.some((style) => {
      const styleKey = style.sourceFileUrl
        ? `${style.sourceFileUrl}::${style.styleName}`
        : "";
      return styleKey && changedStyleKeys.has(styleKey);
    });

    if (fileExists && !anyChanged) return;

    const { buildLayeredCssContent } = await import("./build.ts");
    await mkdir(stylesDir, { recursive: true });
    const cssContent = buildLayeredCssContent(styles);
    await writeFile(filePath, cssContent);
    console.log(
      `Style bundle written: ${filePath} (${styles.length} styles)`,
    );
  }

  /**
   * Reconcile the styles directory against this instance's current bundle
   * filename. Deletes any `${baseName}_*.css` files that don't match the
   * current bundle. Catches stale bundles left behind by interrupted dev
   * runs, hash-config changes, or any earlier edit whose cleanup did not
   * complete. Runs once per instance per process.
   */
  private async _pruneStaleOwnBundleFiles(
    stylesDir: string,
    currentBundleFilename: string,
  ): Promise<void> {
    if (memoryBuild) return;
    if (this._ownStyleNames.size === 0) return;
    const prefix = `${this.styleBundleBase}_`;
    let entries: string[];
    try {
      entries = await readdir(stylesDir);
    } catch {
      return;
    }
    const currentFile = `${currentBundleFilename}.css`;
    await Promise.all(
      entries.map(async (entry) => {
        if (!entry.startsWith(prefix) || !entry.endsWith(".css")) return;
        if (entry === currentFile) return;
        // Skip if another registered bundle owns this filename (e.g. an
        // imported instance whose source happens to share the same baseName).
        const withoutExt = entry.slice(0, -".css".length);
        if (styleBundleRegistry.has(withoutExt)) return;
        await rm(`${stylesDir}/${entry}`).catch(() => {});
        console.log(`Pruned stale style bundle: ${stylesDir}/${entry}`);
      }),
    );
  }

  /** Internal helper to process style definitions */
  private _processStyles<T extends Record<string, ScopedStyleInput | string>>(
    styles: T,
  ): void {
    for (const [styleName, styleInput] of Object.entries(styles)) {
      if (ClientToolsClass.RESERVED_STYLED_KEYS.has(styleName)) {
        throw new Error(
          `Cannot define style '${styleName}': this key is reserved by styled API.`,
        );
      }

      const { cssContent, scope, contentMode, layer } =
        normalizeScopedStyleInput(
          styleInput,
        );
      const normalizedCss = normalizeCssWhitespace(cssContent);

      const instance = new ScopedStyleImpl(
        styleName,
        normalizedCss,
        this.sourceFileUrl,
        scope,
        layer,
        contentMode,
      );

      (this as Record<string, unknown>)[styleName] = instance;
      this.styleFilenames.set(styleName, instance.filename);
      this._scopedStyles.set(styleName, instance);
      this._ownStyleNames.add(styleName);
    }
  }

  /**
   * Get the handler filenames map (for internal use by middleware).
   * @internal
   */
  get _handlerFilenames(): ReadonlyMap<string, string> {
    this._refreshHandlerFilenames();
    return this.handlerFilenames;
  }

  get _handlerDefinitions(): ReadonlyMap<string, ClientFunctionImpl> {
    return this._clientFunctions;
  }

  /**
   * Get the style filenames map (for internal use by middleware).
   * @internal
   */
  get _styleFilenames(): ReadonlyMap<string, string> {
    return this.styleFilenames;
  }

  /**
   * Get the scoped styles map (for internal use by middleware).
   * @internal
   */
  get _styles(): ReadonlyMap<string, ScopedStyleImpl> {
    return this._scopedStyles;
  }

  get run(): AccumulatedFunctions {
    if (!this._definitionReady) {
      throw new Error(
        "Handler definitions are not ready. Await tools.ensureDefined() before accessing tools.run.",
      );
    }
    return Object.fromEntries(
      [...this._clientFunctions].map(([name, instance]) => [name, instance.fn]),
    ) as AccumulatedFunctions;
  }

  /**
   * Get generated scoped style class names without requiring request context.
   * Useful for attributes like data-scope-boundary where only class strings are needed.
   */
  get generatedStyleNames(): ReadonlyMap<
    Extract<keyof AccumulatedStyles, string>,
    string
  > {
    const result = new Map<Extract<keyof AccumulatedStyles, string>, string>();
    for (const styleName of this._scopedStyles.keys()) {
      const styleImpl = this._scopedStyles.get(styleName)!;
      result.set(
        styleName as Extract<keyof AccumulatedStyles, string>,
        styleImpl.filename,
      );
    }
    return result;
  }
}

/**
 * @internal Base class constructor — use `Handlers` or `Styles` instead.
 */
export const ClientTools: ClientToolsConstructor =
  ClientToolsClass as ClientToolsConstructor;

class HandlersClass extends ClientToolsClass<Empty, Empty, Empty> {
  /**
   * `(functions)` or `(import.meta.url, functions)`; either may be a factory.
   * Tools between them, one or an array (`(import.meta.url, [a, b],
   * factory)`), are imported for the factory and passed to it, as
   * `tiny.imports(a, b)` would.
   */
  constructor(...args: unknown[]) {
    const sourced = args.length > 1 &&
      (args[0] === undefined || typeof args[0] === "string" ||
        args[0] instanceof URL);
    const sourceFileUrl = sourced ? args[0] as string | URL : undefined;
    const rest = sourced ? args.slice(1) : args;
    if (rest.length > 2) {
      throw new TypeError(
        "tiny.Handlers takes its tools as one argument: an array for several, ([a, b], factory).",
      );
    }
    // An array lists the tools; an array inside it is imported as one.
    const tools =
      (rest.length < 2
        ? []
        : Array.isArray(rest[0])
        ? rest[0]
        : [rest[0]]) as ImportArgument[];
    let functions = rest.at(-1) as
      | Record<string, AnyFunction>
      | HandlerFactory<Record<string, AnyFunction>>
      | ImportingHandlerFactory<Record<string, AnyFunction>>;
    noteDirectSource("Handlers", sourceFileUrl);
    noteUnsourced("Handlers", sourceFileUrl);
    if (rest.length > 1) {
      if (typeof functions !== "function") {
        throw new TypeError(
          "tiny.Handlers(tools, factory) needs a factory: ({ signal }) => ({ ... }).",
        );
      }
      // Taken now, while the definition's own line is on the stack.
      const site = cache.trustCache ? undefined : importCallSite();
      const define = functions as ImportingHandlerFactory<
        Record<string, AnyFunction>
      >;
      functions = async () => define(await importsAt(site, tools));
    }
    if (typeof functions === "function") {
      super(sourceFileUrl);
      this.defineFactory(
        functions as HandlerFactory<Record<string, AnyFunction>>,
      );
      return;
    }
    super(sourceFileUrl, { functions });
  }
}

// ============================================================================
// Lifecycle elements
// ============================================================================

/**
 * Module-level code defining `tags` through the lifecycle runtime, for a
 * template bundle whose markup holds upgraded elements: a clone may land on
 * a page that never declared them, and so may not have the runtime yet, in
 * which case the bundle imports it first. Skipped where no document exists.
 */
function lifecycleDefinitionsPrelude(tags: Iterable<string>): string {
  const unique = [...new Set(tags)];
  if (!unique.length) return "";
  return `if (typeof document !== "undefined") {
  if (!tiny.defineLifecycleElement) {
    // Not a literal, so the bundler leaves the import to the browser.
    const __tiny_lifecycle_runtime = ${JSON.stringify(lifecycleRuntimePath)};
    await import(__tiny_lifecycle_runtime);
  }
${
    unique.map((tag) =>
      `  tiny.defineLifecycleElement(${JSON.stringify(tag)});`
    ).join("\n")
  }
}`;
}

type SignalFactory = (tools: SignalTools) => SignalDefinitions;

/** The async form: imports handlers, then resolves to the factory. */
type SignalDefinition = () => Promise<SignalFactory>;

const AsyncFunction = (async () => {}).constructor;

/**
 * Builds a handler from source text. Handlers ship to the browser as source,
 * so values that differ per handler (like a signal name) must be spliced in rather than
 * captured by a closure. Free variables resolve in the emitted bundle module.
 */
function handlerFromSource(source: string): AnyFunction {
  return new Function(`return ${source}`)() as AnyFunction;
}

/**
 * Split a factory with one simple parameter, like `({ Signal }) => {...}` or
 * `function (tools) {...}`, into that parameter and the same function with an
 * empty parameter list. Returns undefined for any other shape (several
 * parameters, defaults, rest parameters, async functions).
 */
function splitFactory(
  source: string,
): { parameter: string; body: string } | undefined {
  const trimmed = source.trim();
  const bare = /^([$A-Z_a-z][$\w]*)\s*=>/.exec(trimmed);
  if (bare) {
    return {
      parameter: bare[1],
      body: `() =>${trimmed.slice(bare[0].length)}`,
    };
  }
  const header = trimmed.startsWith("(")
    ? "("
    : /^function\b[^(]*\(/.exec(trimmed)?.[0];
  if (!header) return undefined;
  const open = header.length - 1;
  let depth = 0;
  for (let index = open; index < trimmed.length; index++) {
    const char = trimmed[index];
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth--;
    else if (depth === 1 && (char === "," || char === "=" || char === ".")) {
      return undefined;
    } else if ("'\"`/".includes(char)) return undefined;
    if (depth === 0) {
      return {
        parameter: trimmed.slice(open + 1, index).trim(),
        body: `${trimmed.slice(0, open)}()${trimmed.slice(index + 1)}`,
      };
    }
  }
  return undefined;
}

/** Module-level names every Signals bundle may use. */
const SIGNAL_BUNDLE_RESERVED = ["fn", "signal", "stored", "constants"];

/**
 * Rebuilds the factory from its source with only what the browser bundle
 * declares in scope: `fn` and `constants` when the definition imported them.
 * A module-scope capture is then a ReferenceError here instead of a bundle
 * that fails to load in the browser.
 */
function compileSignalFactory(
  factory: SignalFactory,
  scope: {
    references?: Record<string, AnyFunction>;
    constants?: Record<string, SignalConstant>;
    /** Other collections' signals, for a definition that imports them. */
    signal?: object;
  } = {},
): SignalFactory {
  const names: string[] = [];
  const values: unknown[] = [];
  if (scope.signal) {
    names.push("signal");
    values.push(scope.signal);
  }
  if (scope.references) {
    names.push("fn");
    values.push(scope.references);
  }
  if (scope.constants) {
    names.push("constants");
    values.push(JSON.parse(JSON.stringify(scope.constants)));
  }
  try {
    return new Function(...names, `"use strict";\nreturn (${factory});`)(
      ...values,
    ) as SignalFactory;
  } catch (error) {
    throw new TypeError(
      `Signals factory must be an arrow function or function expression: ${
        (error as Error).message
      }`,
    );
  }
}

/**
 * The factory for `new tiny.Signals({ count: 0 })`: one writable signal per
 * value, built by `signalsFrom` from the values inlined as JSON.
 */
function valuesFactory(values: Record<string, SignalValue>): SignalFactory {
  if (!values || typeof values !== "object" || Array.isArray(values)) {
    throw new TypeError(
      "tiny.Signals takes a factory or an object of initial values.",
    );
  }
  for (const [name, value] of Object.entries(values)) {
    const valid = value === null || typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (Array.isArray(value) && value.every((item) => typeof item === "string"));
    if (!valid) {
      throw new TypeError(
        `Signal '${name}' needs a string, finite number, boolean, null or string array; use the factory form for anything else.`,
      );
    }
  }
  return new Function(
    `return ({ signalsFrom }) => signalsFrom(${JSON.stringify(values)});`,
  )() as SignalFactory;
}

/** The builders a `tiny.Signals(tools, define)` definition may take. */
const SHAPE_BUILDERS = ["Trigger", "signalsFrom"];

/**
 * The factory for `new tiny.Signals(tools, ({ signal }) => ({ ... }))`: the
 * definition's source called with what it imports and the signal builders,
 * each function it returns becoming a `Computed` (`this` is the collection's
 * own signals) and each initial value a writable `Signal`; anything already
 * built (a `Signal`, `Computed` or `Trigger`) is kept. Its source is what
 * ships, so `signal`, `fn` and `constants` resolve as in a handler, and only
 * the builders it names are imported in the browser.
 */
function importedShapeFactory(
  define: AnyFunction,
  imported: ReadonlySet<string>,
): SignalFactory {
  const source = define.toString();
  const builders = SHAPE_BUILDERS.filter((name) =>
    new RegExp(`\\b${name}\\b`).test(source)
  );
  const tools = ["Signal", "Computed", "shapeSignals", ...builders];
  const given = [...imported, "Signal", "Computed", ...builders];
  try {
    return new Function(`return ({ ${tools.join(", ")} }) => {
  return shapeSignals((${source})({ ${given.join(", ")} }), Signal, Computed);
};`)() as SignalFactory;
  } catch (error) {
    throw new TypeError(
      `tiny.Signals(tools, define) needs define to be an arrow function or function expression: ${
        (error as Error).message
      }`,
    );
  }
}

/** Calls a compiled factory, explaining a module-scope capture. */
function runSignalFactory(
  factory: SignalFactory,
  tools: SignalTools,
): SignalDefinitions {
  try {
    const definitions = factory(tools) as SignalDefinitions;
    // Signals are EventTargets.
    for (const [name, signal] of Object.entries(definitions ?? {})) {
      if (signal instanceof EventTarget) {
        (signal as ReadonlySignal<unknown>).name ??= name;
      }
    }
    return definitions;
  } catch (error) {
    const name = error instanceof ReferenceError &&
      /^(.+) is not defined$/.exec(error.message)?.[1];
    if (!name) throw error;
    if (name === "fn" || name === "constants") {
      throw new TypeError(
        `Signals factory references '${name}', which only an async definition that imports it provides: ` +
          "new tiny.Signals(async () => { const { fn, constants } = await tiny.imports(helpers, values); return ({ Signal }) => ({ ... }); }).",
      );
    }
    throw new TypeError(
      `Signals factory references '${name}', which does not exist in the browser bundle. ` +
        "Import module-scope values as constants: const { constants } = await tiny.imports(new tiny.Constants({ ... })).",
    );
  }
}

/**
 * Runs the factory server-side (values inert) to validate it and list its
 * signals, each with its kind.
 */
function signalKinds(factory: SignalFactory): Map<string, SignalKind> {
  const tools = signalClasses(false);
  const definitions = runSignalFactory(factory, tools);
  if (
    !definitions || typeof definitions !== "object" ||
    definitions instanceof Promise ||
    Object.values(definitions).some((value) => !(value instanceof tools.Signal))
  ) {
    throw new TypeError(
      "Signals factory must synchronously return an object of Signal or Computed instances.",
    );
  }
  return new Map(
    Object.entries(definitions).map((
      [name, signal],
    ) => [name, signalKind(signal)]),
  );
}

/** Whether `value` is a plain object, as `tiny.Signals` options are. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The `persist` option as the bundle is told of it, by signal name, checked
 * for its shape. Which signals it may name is checked once the factory has
 * run (`checkPersisted`).
 */
function persistedSignals(
  options: Record<string, unknown>,
): Record<string, PersistedSignal> {
  const unknown = Object.keys(options).filter((key) => key !== "persist");
  if (unknown.length) {
    throw new TypeError(
      `Unknown tiny.Signals option${unknown.length > 1 ? "s" : ""}: ${
        unknown.join(", ")
      }.`,
    );
  }
  const persist = options.persist ?? {};
  if (!isPlainObject(persist)) {
    throw new TypeError(
      "tiny.Signals' persist option maps signal names to storage: { name: { local: key } }.",
    );
  }
  return Object.fromEntries(
    Object.entries(persist).map(([name, storage]) => {
      const { local, session, sync, ...rest } = isPlainObject(storage)
        ? storage
        : {} as Record<string, unknown>;
      const key = local ?? session;
      if (
        Object.keys(rest).length || (local === undefined) ===
          (session === undefined) ||
        typeof key !== "string" || !key ||
        (sync !== undefined && (typeof sync !== "boolean" || session))
      ) {
        throw new TypeError(
          `Cannot persist '${name}': give { local: key }, { local: key, sync: true } or { session: key }.`,
        );
      }
      return [name, {
        area: local === undefined ? "session" : "local",
        key,
        ...(sync ? { sync } : {}),
      }];
    }),
  );
}

/** Throws unless every persisted signal is a writable one. */
function checkPersisted(
  persisted: Record<string, PersistedSignal>,
  kinds: ReadonlyMap<string, SignalKind>,
): void {
  for (const name of Object.keys(persisted)) {
    const problem = !kinds.has(name)
      ? "it is not defined in this collection"
      : kinds.get(name) !== "writable"
      ? "only writable signals can be persisted"
      : undefined;
    if (problem) throw new TypeError(`Cannot persist '${name}': ${problem}.`);
  }
}

/**
 * The `fn` an async definition's factory sees on the server: each imported
 * handler called directly. Signals of other collections are read through
 * `signal` only in the `(tools, define)` form, which builds their graphs on
 * the server (`signalsProvided`); an async definition cannot import them.
 */
function serverReferences(
  dependencies: ReadonlyMap<string, ClientFunctionImpl>,
  signalsProvided = false,
): Record<string, AnyFunction> {
  const references: Record<string, AnyFunction> = Object.create(null);
  for (const [key, instance] of dependencies) {
    if (key.startsWith("signal:")) {
      // Read through `signal`, from the graphs `SignalUpstream` builds.
      if (signalsProvided) continue;
      throw new TypeError(
        `A Signals definition can import handlers only; '${
          key.slice(7)
        }' is a signal of another collection.`,
      );
    }
    references[key] = function (this: unknown, ...args: unknown[]) {
      return Reflect.apply(instance.fn, this, args);
    };
  }
  return references;
}

/**
 * Turns `(tools, define)` into an async definition: it imports `tools` and
 * returns `define` as a factory (see `importedShapeFactory`), recording the
 * signals collections among them in `upstream`.
 */
function importingDefinition(
  [tools, define]: unknown[],
  upstream: SignalUpstream,
): SignalDefinition {
  if (typeof define !== "function" || define instanceof AsyncFunction) {
    throw new TypeError(
      "tiny.Signals(tools, define) needs a synchronous define: ({ signal }) => ({ total: () => ... }).",
    );
  }
  // An array lists the tools; an array inside it is imported as one.
  const list = (Array.isArray(tools) ? tools : [tools]) as ImportArgument[];
  const imported = new Set<string>();
  for (const tool of list.flatMap(membersOf)) {
    if (rootedImports.has(tool as object)) {
      throw new TypeError(
        "A tiny.Signals collection imports another as it is: new tiny.Signals(groupSignals, ...). " +
          rootOutsideImports,
      );
    }
    const collection = signalInputs.get(tool as AnyClientToolsInstance)
      ?.collection ?? tool;
    if (collection instanceof SignalsClass) {
      upstream.collections.push(collection);
      imported.add("signal");
    } else if (collection instanceof ConstantsClass) {
      imported.add("constants");
    } else if (
      collection instanceof TemplatesClass ||
      collection instanceof Components
    ) {
      throw new TypeError(
        "tiny.Signals(tools, define) imports signals, handlers and constants only.",
      );
    } else {
      imported.add("fn");
    }
  }
  const factory = importedShapeFactory(define as AnyFunction, imported);
  // Taken now, while the definition's own line is on the stack.
  const site = cache.trustCache ? undefined : importCallSite();
  return async () => {
    await importsAt(site, list);
    return factory;
  };
}

/**
 * The `signal` a factory reading other collections sees on the server: the
 * signals of their graphs for the current run. Each resolves where it is
 * read (see `currentRoot` in signals.ts): inside a root's copy as the copy
 * of the root around it, which on the server is the page's, and its `.all`
 * empty, as the server resolves no roots.
 */
function upstreamSignals(upstream: SignalUpstream): object {
  return new Proxy(Object.create(null), {
    get(_, name) {
      return upstream.current[name as string];
    },
  });
}

/** What each `collection.withInputs()` stands for, for `tiny.imports()`. */
const signalInputs = new WeakMap<object, SignalEvaluation>();

/**
 * What each `collection.withRoot()` stands for, for `tiny.imports()`: the
 * import it marks, a collection or a `withInputs()` one, to root in each
 * instance of the `tiny.Components` collection whose factory imports it.
 */
const rootedImports = new WeakMap<object, object>();

/** `item` marked by `withRoot()`, as `withInputs()` marks it with inputs. */
function rootedImport<T extends object>(item: T): T {
  const marked: T = new Proxy(item, {
    get: (target, property) => {
      if (property === "withRoot") return () => marked;
      const value = Reflect.get(target, property, target);
      const bound = typeof value === "function" ? value.bind(target) : value;
      // Inputs given after `withRoot()` keep the mark.
      return property === "withInputs" || property === "withSeed"
        ? (...args: unknown[]) => rootedImport(bound(...args))
        : bound;
    },
  });
  rootedImports.set(marked, item);
  return marked;
}

/** An import without its `withRoot()` mark. */
function unmarked<T>(item: T): T {
  return (rootedImports.get(item as object) ?? item) as T;
}

/** What `withRoot()` is for, for the errors where it is not. */
const rootOutsideImports =
  "collection.withRoot() roots a collection in each instance of a tiny.Components collection, so it goes in a tiny.imports() in one's factory. To root a collection in markup, give each copy a component of its own whose tiny.imports() holds just that collection, and wrap its markup in <SignalRoot>.";

/** The error for a `withRoot()` import in a handler definition. */
const rootInDefinition =
  `A handler definition imports collections as they are. ${rootOutsideImports}`;

/** The error for a `withRoot()` import outside a component's factory. */
const rootOutsideComponent =
  `This tiny.imports() is not in a tiny.Components factory. ${rootOutsideImports}`;

/** `InstanceRoot`: wraps the element, or a component returning one, it makes a root of a level. */
export type InstanceRootComponent<Seed> = (
  props: { seed?: Seed; children: JSX.Element },
) => JSX.Element;

/**
 * An `InstanceRoot` for the collection `key`: `tt-instance`, and `tt-seed`
 * from the `seed` prop or else `fallback()`.
 */
function instanceRoot(
  key: string,
  fallback?: () => Record<string, unknown> | undefined,
): InstanceRootComponent<Record<string, unknown>> {
  return inlineComponent(
    (props: { seed?: Record<string, unknown>; children: JSX.Element }) => {
      const values = props.seed ?? fallback?.();
      // An element rooting several collections lists each key, and its one
      // `tt-seed` holds each one's values under its key.
      return markOnlyRoot(props.children, (own, tag) => {
        const keys = own("tt-instance")?.split(" ").filter(Boolean) ?? [];
        const seed = own("tt-seed");
        // A lifecycle element, as binding onConnect makes one, so its
        // instance is parked when it is removed: a plain tag becomes a
        // customized built-in. One whose `is` has no hyphen can't be one,
        // and is a root all the same.
        const is = automaticLifecycleIs(tag, "connect", own("is"));
        lifecycleHandlerNeedsProxy(tag, "connect", is ?? own("is"));
        return {
          ...(is ? { is } : {}),
          "tt-instance": [...new Set([...keys, key])].join(" "),
          ...(values
            ? {
              "tt-seed": JSON.stringify({
                ...(seed ? JSON.parse(seed) : {}),
                [key]: values,
              }),
            }
            : {}),
        };
      }, "InstanceRoot") as JSX.Element;
    },
  );
}

type SignalEvaluation = {
  collection: SignalsClass;
  inputs: Record<string, unknown>;
  seed?: Record<string, unknown>;
};

/**
 * The collections whose signals a `tiny.Signals(tools, define)` collection
 * reads. Each server run of its factory first builds their graphs, with the
 * inputs `tiny.imports()` gave them in `evaluations`, into `current`, which
 * the factory's `signal` reads.
 */
type SignalUpstream = {
  collections: SignalsClass[];
  current: Record<string, unknown>;
  evaluations?: ReadonlyMap<SignalsClass, SignalEvaluation>;
};

class SignalsClass extends HandlersClass {
  protected override get stateful(): boolean {
    return true;
  }

  protected override get bundleKind(): "signal" {
    return "signal";
  }

  #prelude: {
    code: string;
    files: string[];
    lazyFiles: string[];
    graph: string;
  };
  #kinds: ReadonlyMap<string, SignalKind>;
  /** The compiled factory; set once an async definition has resolved. */
  #compiled: { factory?: SignalFactory };
  #deferred: boolean;

  #upstream: SignalUpstream;
  /** The signals kept in browser storage, which take no server input. */
  #persisted: ReadonlySet<string>;
  /**
   * `(factory)` or `(import.meta.url, factory)`; either may be plain values.
   * Tools between them, one or an array (`(import.meta.url, [a, b],
   * define)`), are imported and passed to `define`, which returns computeds
   * as functions and writable signals as values.
   */
  constructor(...args: unknown[]) {
    const upstream: SignalUpstream = { collections: [], current: {} };
    // Options follow a factory or an object of values, never tools: those
    // are collections, and a define after them is a function.
    const last = args.at(-1);
    const before = args.at(-2);
    const options = args.length > 1 && isPlainObject(last) &&
        (typeof before === "function" || isPlainObject(before))
      ? last
      : undefined;
    if (options) args = args.slice(0, -1);
    const persisted = options ? persistedSignals(options) : {};
    const sourced = args.length > 1 &&
      (args[0] === undefined || typeof args[0] === "string" ||
        args[0] instanceof URL);
    const rest = sourced ? args.slice(1) : args;
    if (rest.length > 2) {
      throw new TypeError(
        "tiny.Signals takes its tools as one argument: an array for several, ([a, b], define).",
      );
    }
    if (rest.length === 2) {
      args = [
        sourced ? args[0] : undefined,
        importingDefinition(rest, upstream),
      ];
    }
    const [sourceFileUrl, given] = sourceAndDefinition<
      SignalFactory | SignalDefinition | Record<string, SignalValue>
    >("Signals", args);
    const factoryOrDefinition = typeof given === "function"
      ? given
      : valuesFactory(given);
    const deferred = factoryOrDefinition instanceof AsyncFunction;
    if (deferred && factoryOrDefinition.length > 0) {
      throw new TypeError(
        "An async Signals definition takes no parameters: it imports handlers and returns the factory.",
      );
    }
    const compiled: { factory?: SignalFactory } = deferred ? {} : {
      factory: compileSignalFactory(factoryOrDefinition as SignalFactory),
    };
    const prelude = {
      code: "",
      files: [] as string[],
      lazyFiles: [] as string[],
      graph: "",
    };
    const kinds = new Map<string, SignalKind>();
    const owner: { collection?: SignalsClass } = {};
    super(sourceFileUrl, async () => {
      const scope = handlerDefinitionScope.getStore()!;
      let factory = factoryOrDefinition as SignalFactory;
      if (deferred) {
        factory = await (factoryOrDefinition as SignalDefinition)();
        if (
          typeof factory !== "function" || factory instanceof AsyncFunction
        ) {
          throw new TypeError(
            "An async Signals definition must resolve to a synchronous factory: return ({ Signal }) => ({ ... }).",
          );
        }
        if (scope.imports) {
          checkDefinitionImports(scope.imports, factory.toString());
          // Checked: the accessors this returns are generated, not shipped.
          scope.imports = undefined;
        }
        const imported = upstream.collections.length > 0;
        const run = compileSignalFactory(factory, {
          references: serverReferences(scope.dependencies, imported),
          constants: scope.constants,
          signal: imported ? upstreamSignals(upstream) : undefined,
        });
        compiled.factory = imported
          ? (tools) => {
            upstream.current = Object.assign(
              {},
              ...upstream.collections.map((collection) =>
                collection._graph(upstream.evaluations)
              ),
            );
            return run(tools);
          }
          : run;
      }
      const signals = signalKinds(compiled.factory!);
      checkPersisted(persisted, signals);
      kinds.clear();
      signals.forEach((kind, name) => kinds.set(name, kind));
      const names = [...signals.keys()];
      const declarations = constantsDeclaration(scope.constants);
      // Module-level names in the bundle must not collide with signal exports.
      const taken = new Set([...names, ...SIGNAL_BUNDLE_RESERVED]);
      const free = (base: string) => {
        let name = base;
        for (let index = 2; taken.has(name); index++) name = `${base}${index}`;
        taken.add(name);
        return name;
      };
      // Bind the toolkit to the factory's own parameter, importing only the
      // runtime modules it names, and run its body once:
      // `import { SignalInstance as Signal } from "./tt-signal_….js";`
      // followed by `const signals = (() => {...})();`. Factories of other
      // shapes are called with the whole toolkit instead.
      const instanceKey = owner.collection!.instanceKey;
      const split = splitFactory(factory.toString());
      const parameterNames = split?.parameter.match(/[$A-Z_a-z][$\w]*/g) ??
        [];
      let graph: string;
      let tools: ReturnType<typeof signalToolsPrelude>;
      /** The expression building the factory's signals once. */
      let build: string;
      if (split && !parameterNames.some((name) => taken.has(name))) {
        parameterNames.forEach((name) => taken.add(name));
        graph = free("signals");
        tools = signalToolsPrelude(split.parameter);
        prelude.code = declarations + tools.code;
        build = `(${split.body})()`;
      } else {
        const define = free("defineSignals");
        graph = free("signals");
        tools = signalToolsPrelude(undefined);
        prelude.code = declarations + tools.code + "\n" +
          `const ${define} = ${factory};`;
        build = `${define}(${tools.tools})`;
      }
      prelude.files = tools.files;
      // Built once for the page, and again for each root of the collection.
      const builder = free("buildSignals");
      const roots = rootablePrelude(
        free("rootable"),
        graph,
        builder,
        instanceKey,
      );
      // Reading another collection's `.all` builds that collection's group
      // as this one loads, so it needs the per-root runtime at once.
      const readsAll = /\.all\b/.test(factory.toString());
      prelude.code = [
        prelude.code,
        readsAll ? instanceRuntime.code : "",
        `const ${builder} = () => ${build};`,
        `const ${graph} = ${builder}();`,
        roots.code,
      ].filter(Boolean).join("\n");
      prelude.files = [
        ...new Set([
          ...prelude.files,
          roots.file,
          ...(readsAll ? [instanceRuntime.file] : []),
        ]),
      ];
      prelude.lazyFiles = readsAll ? [] : [instanceRuntime.file];
      // Each signal without a name is named after its key, as on the server.
      prelude.code +=
        `\nfor (const [name, signal] of Object.entries(${graph})) ` +
        `if (signal instanceof EventTarget) signal.name ??= name;`;
      if (Object.keys(persisted).length) {
        const persist = persistPrelude(
          free("persistSignals"),
          graph,
          persisted,
        );
        prelude.code += `\n${persist.code}`;
        prelude.files = [...prelude.files, persist.file];
      }
      prelude.graph = graph;
      // Each signal is a member of the bundle, so it can be referenced like
      // a handler; the bundle exports the signal itself (see `members`).
      return Object.fromEntries(names.map((name) => {
        const property = /^[$A-Z_a-z][$\w]*$/.test(name)
          ? `.${name}`
          : `[${JSON.stringify(name)}]`;
        return [
          name,
          handlerFromSource(`function () {
            return ${graph}${property};
          }`),
        ];
      }));
    });
    this.#kinds = kinds;
    this.#persisted = new Set(Object.keys(persisted));
    this.#prelude = prelude;
    owner.collection = this;
    this.#compiled = compiled;
    this.#deferred = deferred;
    this.#upstream = upstream;
  }

  /**
   * Identifies this collection's instance roots. Derived from the source file
   * and construction order rather than the bundle filename, which hashes the
   * code this key is compiled into.
   */
  get instanceKey(): string {
    const baseName = this.sourceFileUrl.replace(/\\/g, "/").split("/").pop()
      ?.replace(/\.[^.]+$/, "").replace(/\W/g, "_") || "signals";
    // The index goes first: FNV-1a barely changes the leading digits, the
    // ones kept, for a difference in the last bytes, so `url#0` and `url#1`
    // gave every collection of a file the same key.
    return `${baseName}_${
      generateHandlerHash(`${this._bundleIndex}#${this.sourceFileUrl}`)
    }`;
  }

  /** What the signal `name` is (see `signalKind`), once the factory has run. */
  _kind(name: string): SignalKind | undefined {
    return this.#kinds.get(name);
  }

  #rootReads?: [string, "value" | "all"][];

  /**
   * How this collection reads the collections it imports from inside one of
   * its roots, by their `instanceKey`: by value (or listed as a dependency),
   * which makes that collection's instance the one around this one's, or
   * through `.all`, which makes this one's the one around its instances.
   * Learned from one detached server build, which runs its computeds once.
   */
  _rootReads(): readonly [string, "value" | "all"][] {
    if (this.#rootReads) return this.#rootReads;
    const imported = new Set(
      this.#upstream.collections.map((collection) => collection.instanceKey),
    );
    const reads: [string, "value" | "all"][] = [];
    const previous = hearRootReads((rootable, how) => {
      if (imported.has(rootable.key)) reads.push([rootable.key, how]);
    });
    try {
      inRoot(null, () => this.#build({}));
    } catch {
      // A factory that cannot run on the server reads nothing here.
    } finally {
      hearRootReads(previous);
    }
    return this.#rootReads = reads;
  }

  seed(values: Record<string, unknown>): string {
    return JSON.stringify({ [this.instanceKey]: values });
  }

  get InstanceRoot(): InstanceRootComponent<Record<string, unknown>> {
    return this._instanceRoot();
  }

  /** `InstanceRoot`, seeded by `fallback`. */
  _instanceRoot(
    fallback?: () => Record<string, unknown> | undefined,
  ): InstanceRootComponent<Record<string, unknown>> {
    return instanceRoot(this.instanceKey, fallback);
  }

  /**
   * `evaluateUsingInitialValues()` for a collection already defined, with
   * the inputs `tiny.imports()` gave the collections it reads.
   */
  _initialValues(
    inputs: Record<string, unknown> = {},
    seed?: Record<string, unknown>,
    evaluations?: ReadonlyMap<SignalsClass, SignalEvaluation>,
  ): Record<string, unknown> {
    this.#upstream.evaluations = evaluations;
    try {
      return this.#evaluate(inputs, seed);
    } finally {
      this.#upstream.evaluations = undefined;
    }
  }

  /** A fresh graph of this collection's signals, for one that reads them. */
  _graph(
    evaluations?: ReadonlyMap<SignalsClass, SignalEvaluation>,
  ): Record<string, unknown> {
    this.#upstream.evaluations = evaluations;
    try {
      return this.#build(evaluations?.get(this)?.inputs ?? {}).graph;
    } finally {
      this.#upstream.evaluations = undefined;
    }
  }

  withRoot(): this {
    return rootedImport(this);
  }

  withInputs(
    inputs: Record<string, unknown> = {},
    seed?: Record<string, unknown>,
  ): this {
    // `seed()` with no values seeds a root from `seed`: the values of the
    // collection's own signals among it.
    const own = () => {
      const { graph } = this.#build(inputs);
      return Object.fromEntries(
        Object.entries(seed ?? {}).filter(([name]) =>
          Object.hasOwn(graph, name)
        ),
      );
    };
    const seeds = {
      seed: (values?: Record<string, unknown>) => this.seed(values ?? own()),
      get InstanceRoot() {
        return root;
      },
    };
    const root = this._instanceRoot(seed ? own : undefined);
    // Members run on the collection, so its private fields stay reachable.
    const withInputs = new Proxy(this, {
      get: (target, property) => {
        if (property === "seed" || property === "InstanceRoot") {
          return seeds[property];
        }
        // Marked with its inputs, not as the bare collection.
        if (property === "withRoot") return () => rootedImport(withInputs);
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    signalInputs.set(withInputs, { collection: this, inputs, seed });
    return withInputs;
  }

  withSeed(seed?: Record<string, unknown>): this {
    // An empty seed starts nothing, so its root needs no `tt-seed`.
    const values = seed && Object.keys(seed).length ? seed : undefined;
    return this.withInputs(undefined, values);
  }

  evaluateUsingInitialValues(
    inputs: Record<string, unknown> = {},
    seed?: Record<string, unknown>,
  ): Record<string, unknown> | Promise<Record<string, unknown>> {
    if (this.#deferred) {
      return this.ensureDefined().then(() => this.#evaluate(inputs, seed));
    }
    return this.#evaluate(inputs, seed);
  }

  /** Runs the factory with `inputs` written to its writable signals. */
  #build(
    inputs: Record<string, unknown>,
  ): { tools: InternalSignalTools; graph: SignalDefinitions } {
    const tools: InternalSignalTools = signalClasses(true);
    const factory = this.#compiled.factory!;
    const graph = runSignalFactory(factory, tools);
    // As in the bundle: a root of the collection gets a fresh build.
    rootSignals(
      graph,
      () =>
        runSignalFactory(factory, signalClasses(true)) as ReturnType<
          Parameters<typeof rootSignals>[1]
        >,
      this.instanceKey,
    );
    for (const [name, value] of Object.entries(inputs)) {
      if (!Object.hasOwn(graph, name)) {
        throw new TypeError(
          `Signal '${name}' is not defined in this collection.`,
        );
      }
      if (this.#persisted.has(name)) {
        throw new TypeError(
          `Signal '${name}' is persisted in the browser, so the server cannot set it.`,
        );
      }
      // Assigning to a computed signal throws: only writable signals are inputs.
      (graph[name] as { value: unknown }).value = value;
    }
    return { tools, graph };
  }

  #evaluate(
    inputs: Record<string, unknown>,
    seed?: Record<string, unknown>,
  ): Record<string, unknown> {
    const { graph } = this.#build(inputs);
    // A root's copy started from `seed`, as its `tt-seed` starts it; `.all`
    // sees no roots on the server.
    for (const [name, value] of Object.entries(seed ?? {})) {
      if (signalKind(graph[name]) !== "writable") {
        throw new TypeError(
          `Cannot seed '${name}': it is not a writable signal of this collection.`,
        );
      }
      (graph[name] as { value: unknown }).value = value;
    }
    return Object.fromEntries(
      Object.entries(graph).map((
        [name, signal],
      ) => [name, (signal as { value: unknown }).value]),
    );
  }

  protected override get bundlePrelude(): string {
    return this.#prelude.code;
  }

  protected override get bundleRuntimeFiles(): Iterable<string> {
    return this.#prelude.files;
  }

  protected override get bundleLazyRuntimeFiles(): Iterable<string> {
    return this.#prelude.lazyFiles;
  }

  protected override get bundleMembers(): string {
    return this.#prelude.graph;
  }
}

class StylesClass extends ClientToolsClass<Empty, Empty, Empty> {
  constructor(
    sourceFileUrlOrStyles:
      | string
      | URL
      | undefined
      | Record<string, ScopedStyleInput>,
    stylesArg?: Record<string, ScopedStyleInput>,
  ) {
    // Detect whether first arg is the styles object (no sourceFileUrl provided)
    const firstArgIsStyles = sourceFileUrlOrStyles !== null &&
      sourceFileUrlOrStyles !== undefined &&
      typeof sourceFileUrlOrStyles === "object" &&
      !(sourceFileUrlOrStyles instanceof URL);

    if ((firstArgIsStyles && stylesArg !== undefined) || arguments.length > 2) {
      throw new TypeError("tiny.Styles does not accept constructor options.");
    }

    const sourceFileUrl = firstArgIsStyles
      ? undefined
      : sourceFileUrlOrStyles as string | URL | undefined;
    const styles =
      (firstArgIsStyles ? sourceFileUrlOrStyles : stylesArg) as Record<
        string,
        ScopedStyleInput
      >;

    noteDirectSource("Styles", sourceFileUrl);
    noteUnsourced("Styles", sourceFileUrl);
    super(sourceFileUrl, { styles });
  }
}

// ============================================================================
// Templates
// ============================================================================

/** What a `tiny.Templates` entry renders: a JSX element, possibly async. */
type TemplateDefinitions = Record<string, () => unknown>;

/** Values for the `$[name]` placeholders of a template's markup. */
export type TemplateParams = Readonly<Record<string, string | undefined>>;

/**
 * A clone of a template. In the browser it is a `DocumentFragment` to
 * insert; on the server it is the markup as raw HTML to render. The type
 * covers both so one handler definition serves both sides.
 */
export type TemplateFragment = DocumentFragment & HtmlEscapedString;

/** What to do with a clone child matching one already in the target. */
export type TemplateMergeExisting =
  | "substitute"
  | "match"
  | "substitute(append)"
  | "match(append)"
  | "substitute(prepend)"
  | "match(prepend)";

/** How `merge` places a clone's children in `#id` (see `partialMergeContent`). */
export type TemplateMerge = {
  /** The element the children go into. */
  readonly id: string;
  /** For a child whose `id` (or `match-id`) is in the target; `substitute` by default. */
  readonly existing?: TemplateMergeExisting;
  /** For a child with no match; `append` by default. */
  readonly new?: "append" | "prepend" | "ignore";
  /** For a child matching only by `groupName`. */
  readonly group?: TemplateMergeExisting;
  /** Marks the children as a group, matched to the target's children of it. */
  readonly groupName?: string;
  /** Space-separated ids of the children to place them before, nearest first. */
  readonly insertBefore?: string;
};

/** One clone function per template, under the entry's name. */
export type TemplateClones<Definitions> = {
  readonly [Name in keyof Definitions]:
    & ((params?: TemplateParams) => TemplateFragment)
    & {
      /**
       * Adds a clone to the end of the element `#id`, as `<PartialAppend>`
       * would: a child whose `id` is already there replaces it in place.
       * `template.row.append("rows", { index })`. Browser only, as are the
       * other ways of placing a clone.
       */
      append(id: string, params?: TemplateParams): void;
      /** Adds a clone to the start of `#id`, as `append` adds to its end. */
      prepend(id: string, params?: TemplateParams): void;
      /** Replaces the children of `#id` with a clone, as `<PartialReplace>`. */
      replace(id: string, params?: TemplateParams): void;
      /**
       * Merges a clone's children into `#id` as `partialMergeContent` does,
       * matching each by `id` (or `match-id`) and then by group: `{ id,
       * existing: "match", new: "prepend", groupName: "searched" }`.
       */
      merge(details: TemplateMerge, params?: TemplateParams): void;
      /**
       * Puts a clone whose markup is a partial (`<PartialReplace>`,
       * `<PartialDelete id="$[id]">`) in the page, where the partial applies.
       */
      insert(params?: TemplateParams): void;
      /**
       * `<bundle>.<name>`: names the clone for the browser, as
       * `BuildFromTemplate`'s `template` prop or a `data-template`
       * attribute. Reading it while rendering records the bundle for the
       * page, so the clone is there when the browser asks for it.
       */
      readonly reference: string;
    };
};

/** A template's markup and the assets it was rendered with. */
export type RenderedTemplate = {
  readonly markup: string;
  /** Handler bundle files (`<bundle>.js`) the markup binds to. */
  readonly handlerFiles: readonly string[];
  /** Style bundle files (`<bundle>.css`) the markup's classes come from. */
  readonly styleFiles: readonly string[];
  /** Custom tags in the markup that `UpgradeCustomElement` gave lifecycle handlers. */
  readonly lifecycleTags: readonly string[];
};

/** A `tiny.Templates` collection. */
type TemplatesCollection<Definitions extends TemplateDefinitions> =
  & ClientToolsClass<TemplateClones<Definitions>, Empty, Empty>
  & {
    readonly _isTemplates: true;
    /** The rendered template of `name`, once the collection is defined. */
    rendered(name: keyof Definitions & string): RenderedTemplate | undefined;
  };

interface TemplatesConstructor {
  /**
   * Markup rendered once on the server and shipped in a bundle, for handlers
   * to clone: `new tiny.Templates({ row: () => <Row /> })`.
   * Each entry renders when the collection is first needed, with every
   * handler and stylesheet its markup used recorded, so a page loading a
   * handler that imports the collection also gets those stylesheets.
   */
  new <Definitions extends TemplateDefinitions>(
    templates: Definitions,
  ): TemplatesCollection<Definitions>;
  /** @deprecated Create the collection from `optimized(import.meta.url)` and leave the URL out. */
  new <Definitions extends TemplateDefinitions>(
    sourceFileUrl: string | URL,
    templates: Definitions,
  ): TemplatesCollection<Definitions>;
}

/** Renders a JSX result to its markup, as the core renderer does. */
async function renderToMarkup(child: unknown): Promise<string> {
  try {
    const resolved = await child;
    return resolved == null || typeof resolved === "boolean"
      ? ""
      : String(await (resolved as { toString(): unknown }).toString());
  } catch (error) {
    if (error instanceof Promise) {
      await error;
      return renderToMarkup(child);
    }
    throw error;
  }
}

/** A `tt-link` holding an id `newLinkId` minted. */
const MINTED_LINK = / tt-link="[^"]*=link-[0-9a-f]{16}/;

/**
 * `markup` with each minted link id replaced by one counted from 1, in order
 * of appearance. A template's markup is part of its bundle's content, and so
 * of its filename, which every process must compute alike: a build and the
 * server after it. Random ids gave each process its own name. Every clone
 * swaps these for fresh ids anyway (see `templateCloneSource`).
 */
function stableLinkIds(markup: string): string {
  const ids = new Map<string, string>();
  return markup.replace(
    / tt-link="[^"]*"/g,
    (attribute) =>
      attribute.replace(/=link-[0-9a-f]{16}/g, (id) => {
        let stable = ids.get(id);
        if (!stable) {
          stable = `=link-${(ids.size + 1).toString(16).padStart(16, "0")}`;
          ids.set(id, stable);
        }
        return stable;
      }),
  );
}

/**
 * The browser source of one clone function. `markup` is spliced in as a
 * string literal, so the function has no free variables and runs unchanged
 * on the server, where it returns the markup. Params are text: escaped, so
 * a value is never parsed as markup, in an attribute or between tags.
 *
 * Each clone is a new copy of every `tiny.Components` instance the markup
 * made with `component.instance()`: the link ids those minted (see
 * `newLinkId`) are swapped for fresh ones, the same one throughout a clone,
 * so a copy's parts and a group's copies stay linked to each other but not
 * to another clone's. Ids named with `instance(id)` are kept, as they are
 * meant to join the copy already on the page.
 */
function templateCloneSource(markup: string): string {
  const relink = MINTED_LINK.test(markup)
    ? `
  const links = {};
  markup = markup.replace(/ tt-link="[^"]*"/g, (attribute) =>
    attribute.replace(/=link-[0-9a-f]{16}/g, (id) =>
      links[id] ??= "=link-" + Array.from(
        crypto.getRandomValues(new Uint8Array(8)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("")));`
    : "";
  return `function (params) {
  let markup = ${JSON.stringify(markup)};${relink}
  if (params) {
    markup = markup.replace(
      /\\$\\[([^\\]]+)\\]/g,
      (_placeholder, key) =>
        Object.hasOwn(params, key)
          ? String(params[key] ?? "").replace(
            /[&<>"']/g,
            (ch) => "&#" + ch.charCodeAt(0) + ";",
          )
          : "",
    );
  }
  if (typeof document === "undefined") return markup;
  const template = document.createElement("template");
  template.innerHTML = markup;
  return template.content.cloneNode(true);
}`;
}

/**
 * Module-level code declaring a template bundle's clone functions, as the
 * properties of `members`, which the bundle exports. Each places its clone
 * itself, with the partial insert handler (`partialReplace` or
 * `partialMergeContent`, imported as `templatePlacers` names them) a partial
 * of the same kind would run: `template.row.append("rows", { index })` adds a row to
 * `#rows` as `<PartialAppend id="rows">` would, and `insert` puts a clone
 * whose markup is itself a partial in the page, where that partial applies.
 */
/**
 * The partial handlers a template bundle imports to place its clones, by the
 * names it binds them to.
 */
const templatePlacers = {
  partialReplace: "__tinyPartialReplace",
  partialMergeContent: "__tinyPartialMergeContent",
} as const;

function templateClonesPrelude(
  markups: ReadonlyMap<string, string>,
): { code: string; members: string } {
  // Module-level names in the bundle must not collide with its exports or
  // the partial handlers it imports.
  const taken = new Set([
    ...markups.keys(),
    "templateStyles",
    ...Object.values(templatePlacers),
  ]);
  const free = (base: string) => {
    let name = base;
    for (let index = 2; taken.has(name); index++) name = `${base}${index}`;
    taken.add(name);
    return name;
  };
  const members = free("templates");
  const placeable = free("placeable");
  const entries = [...markups].map(([name, markup]) =>
    `${JSON.stringify(name)}: ${placeable}(${templateCloneSource(markup)})`
  );
  return {
    members,
    code: `function ${placeable}(clone) {
  // A partial's template holding the clone, applied by the handler a
  // partial runs on load. Imported, so it applies at once.
  const place = (insert, id, attributes, params) => {
    const partial = document.createElement("template");
    partial.setAttribute("for-partial-id", id);
    for (const [name, value] of Object.entries(attributes)) {
      if (value != null) partial.setAttribute(name, value);
    }
    partial.content.append(clone(params));
    insert.call(partial);
  };
  const merge = (details, params) =>
    place(${templatePlacers.partialMergeContent}, details.id, {
      existing: details.existing ?? "substitute",
      new: details.new ?? "append",
      group: details.group,
      "group-name": details.groupName,
      "insert-before": details.insertBefore,
    }, params);
  clone.insert = (params) => {
    document.body.append(clone(params));
  };
  clone.append = (id, params) => merge({ id, new: "append" }, params);
  clone.prepend = (id, params) => merge({ id, new: "prepend" }, params);
  clone.replace = (id, params) =>
    place(${templatePlacers.partialReplace}, id, {}, params);
  clone.merge = merge;
  return clone;
}
const ${members} = {
${entries.join(",\n")}
};`,
  };
}

/**
 * Module-level code adding the stylesheets the templates need to the head,
 * for a template bundle that reaches a page the server did not prepare for
 * it. Links the server already emitted are left alone.
 */
function templateStylesPrelude(styleFiles: Iterable<string>): string {
  const hrefs = [...new Set(styleFiles)].map((file) => `/styles/${file}`);
  if (!hrefs.length) return "";
  return `const templateStyles = ${JSON.stringify(hrefs)};
if (typeof document !== "undefined") {
  for (const href of templateStyles) {
    if (document.head.querySelector(\`link[rel="stylesheet"][href="\${href}"]\`)) {
      continue;
    }
    document.head.append(
      Object.assign(document.createElement("link"), { rel: "stylesheet", href }),
    );
  }
}
`;
}

/** Strips the extension `tiny.imports()` adds when recording asset usage. */
function assetName(file: string): string {
  return file.replace(/\.(js|css)$/, "");
}

class TemplatesClass extends ClientToolsClass<Empty, Empty, Empty> {
  readonly _isTemplates = true as const;

  protected override get bundleKind(): "template" {
    return "template";
  }

  #rendered = new Map<string, RenderedTemplate>();
  #prelude = "";
  #styleFiles = new Set<string>();
  /** The per-root runtime, when the markup holds a root (see `instanceRuntime`). */
  #runtimeFiles: string[] = [];
  /** The prelude's object of clone functions, which the bundle exports. */
  #members = "templates";

  /** `(templates)` or `(import.meta.url, templates)`. */
  constructor(...args: unknown[]) {
    const [sourceFileUrl, templates] = sourceAndDefinition<
      TemplateDefinitions
    >("Templates", args);
    if (
      !templates || typeof templates !== "object" ||
      Object.values(templates).some((entry) => typeof entry !== "function")
    ) {
      throw new TypeError(
        "tiny.Templates takes an object of functions returning JSX.",
      );
    }
    super(sourceFileUrl);
    this.defineDeferred(async (scope) => {
      const functions: Record<string, AnyFunction> = {};
      const dependencies = new Map<string, ClientFunctionImpl>();
      const lifecycleTags = new Set<string>();
      for (const [name, define] of Object.entries(templates)) {
        const tracker = createNoContextToolUsageTracker();
        // Rendered outside any request, so `tiny.imports()` gives real
        // references and records the assets they resolve to here; the owner
        // still counts as the caller for circular definition checks.
        const markup = stableLinkIds(
          await withNoContextToolUsageTracker(
            tracker,
            () =>
              requestFreeContext(() =>
                handlerDefinitionScope.run(
                  { ...scope, active: false, rendering: true },
                  () => renderToMarkup(define()),
                )
              ),
          ),
        );
        const rendered: RenderedTemplate = {
          markup,
          handlerFiles: [...tracker.accessedHandlerFiles],
          styleFiles: [...tracker.accessedStyleFiles],
          lifecycleTags: [...tracker.accessedLifecycleTags],
        };
        this.#rendered.set(name, rendered);
        for (const file of rendered.styleFiles) this.#styleFiles.add(file);
        // Upgraded elements in the markup need their tags defined wherever a
        // clone lands, so this bundle defines them itself when it loads.
        for (const tag of rendered.lifecycleTags) lifecycleTags.add(tag);
        // The bundles the markup binds to are dependencies of this one: its
        // filename follows theirs, and a page preloads them alongside it.
        for (const file of rendered.handlerFiles) {
          const impl = bundleByFilename(file)?.functions.values().next().value;
          if (impl) dependencies.set(`markup:${assetName(file)}`, impl);
        }
        functions[name] = handlerFromSource(templateCloneSource(markup));
      }
      // A clone holding a root is resolved by the handler that inserts it,
      // so the copies it gets need the per-root runtime already loaded.
      // A clone places itself with the handlers a partial would run. The
      // bundle imports them, so placing is synchronous on any page.
      // Imported here, as that module imports this one.
      const { partialInsertHandlers } = await inModuleLoadContext(() =>
        import("./handlers/partialInsertHandlers.ts")
      );
      await partialInsertHandlers.ensureDefined();
      for (const [name, binding] of Object.entries(templatePlacers)) {
        dependencies.set(
          binding,
          partialInsertHandlers._handlerDefinitions.get(name)!,
        );
      }
      const holdsRoot = [...this.#rendered.values()].some(({ markup }) =>
        /\stt-(instance|link)=/.test(markup)
      );
      this.#runtimeFiles = holdsRoot ? [instanceRuntime.file] : [];
      const clones = templateClonesPrelude(
        new Map(
          [...this.#rendered].map(([name, { markup }]) => [name, markup]),
        ),
      );
      this.#members = clones.members;
      this.#prelude = [
        holdsRoot ? instanceRuntime.code : "",
        templateStylesPrelude(this.#styleFiles),
        lifecycleDefinitionsPrelude(lifecycleTags),
        clones.code,
      ].filter(Boolean).join("\n");
      this._processFunctions(functions, dependencies);
    });
  }

  protected override get bundlePrelude(): string {
    return this.#prelude;
  }

  protected override get bundleStyleFiles(): Iterable<string> {
    return this.#styleFiles;
  }

  protected override get bundleRuntimeFiles(): Iterable<string> {
    return this.#runtimeFiles;
  }

  protected override get bundleMembers(): string {
    return this.#members;
  }

  /** The rendered template of `name`, once defined. */
  rendered(name: string): RenderedTemplate | undefined {
    return this.#rendered.get(name);
  }
}

/**
 * Markup rendered once on the server and shipped in a bundle, for handlers to
 * clone as `template.name()`: `new tiny.Templates({ row: () => <Row /> })`.
 */
export const Templates: TemplatesConstructor =
  TemplatesClass as unknown as TemplatesConstructor;

/**
 * A collection of functions that run in the browser, imported as `fn.*` and
 * bound to JSX event attributes: `new tiny.Handlers({ open() { ... } })`, or
 * an async factory that imports other tools first.
 */
export const Handlers: HandlersConstructor =
  HandlersClass as unknown as HandlersConstructor;

/**
 * A `tiny.Handlers` collection of these functions. An exported collection
 * states it, as JSR does not infer the types of a published module:
 * `export const tools: Handlers<{ open: (this: HTMLElement) => void }> =
 * new tiny.Handlers(import.meta.url, { open() { ... } })`. The handlers'
 * docs go on the type's members, where `fn.open` finds them.
 */
export type Handlers<TFunctions extends Record<string, AnyFunction>> =
  ClientToolsClass<TFunctions, Empty, Empty>;

/**
 * Reactive values shared across the page, imported as `signal.*`:
 * `new tiny.Signals({ count: 0 })`, or a factory building `Signal`s and
 * `Computed`s.
 */
export const Signals: SignalsConstructor =
  SignalsClass as unknown as SignalsConstructor;

/**
 * Scoped CSS blocks, imported as `styled.*`: each becomes a hashed class
 * name emitted inside an `@scope` rule:
 * ``new tiny.Styles({ card: css`padding: 16px;` })``.
 */
export const Styles: StylesConstructor =
  StylesClass as unknown as StylesConstructor;

/**
 * `collection` given `sourceFileUrl` first, unless a call passes its own.
 * Kept in this file so `importCallSite()` skips the trap's frame.
 */
export function sourcedConstructor<
  T extends abstract new (...args: never[]) => unknown,
>(
  collection: T,
  sourceFileUrl: string | URL,
): T {
  return new Proxy(collection, {
    construct: (target, args) => {
      if (typeof args[0] === "string" || args[0] instanceof URL) {
        return Reflect.construct(target, args);
      }
      sourcedByOptimized = true;
      try {
        return Reflect.construct(target, [sourceFileUrl, ...args]);
      } finally {
        sourcedByOptimized = false;
      }
    },
  });
}

/**
 * The collections given `sourceFileUrl`, as `optimized()` gives them, for
 * the package's own modules, which cannot import `tiny`.
 */
export function sourcedCollections(sourceFileUrl: string | URL): {
  readonly Handlers: typeof Handlers;
  readonly Signals: typeof Signals;
  readonly Styles: typeof Styles;
  readonly Templates: typeof Templates;
} {
  return {
    Handlers: sourcedConstructor(Handlers, sourceFileUrl),
    Signals: sourcedConstructor(Signals, sourceFileUrl),
    Styles: sourcedConstructor(Styles, sourceFileUrl),
    Templates: sourcedConstructor(Templates, sourceFileUrl),
  };
}

// ============================================================================
// Components with instances
// ============================================================================

type AnySignalsCollection = AnyClientToolsInstance & {
  readonly _isSignals: true;
  readonly instanceKey: string;
};

/**
 * One instance of an imported `tiny.Components` component, made on its own by
 * `component.Box.instance()`: the component itself, to render as `<Box />`,
 * with `signal` references to the signals its factory exposes, acting on it
 * from anywhere on the page, whether or not `<Box />` itself is rendered: an
 * element using one carries the instance's `tt-link`, as its own root does.
 */
export type Instance<TSignals, Props, Result> =
  & Part<Props, Result>
  & {
    readonly signal: SignalReferences<TSignals>;
  };

/**
 * One part of a copy from `component.instance()`, to render as
 * `<box.Box />`. A `class` is added to its root's own
 * (`<box.Box class={styled.wide} />`); the component never sees it. The
 * signals it acts on are the copy's, `box.signal`.
 */
export type Part<Props, Result> = (props: Props & { class?: string }) => Result;

/**
 * A `tiny.Components` component as `tiny.imports()` returns it under `component`:
 * each `instance()` is a new instance of it.
 */
export type ImportedComponent<Name extends string, TSignals, Props, Result> = {
  readonly name: Name;
  instance(): Instance<TSignals, Props, Result>;
};

// deno-lint-ignore no-explicit-any
type AnyImportedComponent = ImportedComponent<string, any, any, any>;

/**
 * One copy of the imported components: a part of each, by name, and
 * `signal`, the signals they expose, acting on this copy.
 */
export type ComponentInstances<TComponents> =
  & {
    -readonly [
      Name in keyof TComponents as Name extends "signal" ? never : Name
    ]: TComponents[Name] extends
      ImportedComponent<string, infer _TSignals, infer Props, infer Result>
      ? Part<Props, Result>
      : never;
  }
  & {
    readonly signal: TComponents extends { readonly signal: infer TSignals }
      ? TSignals
      : SignalReferences<Empty>;
  };

/** `component.instance()` of a `tiny.imports()`. */
export type ComponentLinker<TComponents> = {
  /**
   * One copy of the imported components: a part of each, by name, all
   * sharing one instance of their signals wherever they sit on the page,
   * so a box and its button are parts of one box. Name the copy and use its
   * parts and signals by dot, so go-to-definition reaches them:
   * `const box = component.instance()`, then `<box.Box />` and
   * `box.signal.press`.
   */
  instance(): ComponentInstances<TComponents>;
  /**
   * `repeat` copies made together: each has its own copy of the collections
   * the factory roots, except those another of them reads by value, which
   * the copies share, so two boxes keep their own colour but share a
   * recolor. `const [one, two] = component.instance(2)`. An instance made
   * alone reads those from a root around it, a `<SignalRoot>` of the
   * shared collection, or else the page's.
   */
  instance(repeat: number): ComponentInstances<TComponents>[];
  /**
   * The copy named `id`: every `instance(id)` with the same `id`, in any
   * request, is one copy, so parts rendered later (a row a server update
   * inserts, say) join the copy the page already shows. Name it for what
   * it belongs to, as two places sharing a name share their values:
   * `component.instance("recalls-selection")`.
   */
  instance(id: string): ComponentInstances<TComponents>;
};

declare const exposedBrand: unique symbol;

/**
 * The `signal` list of a `tiny.Components` collection, stated rather than inferred, for
 * an exported component's type (JSR does not infer the types of a published
 * module). `Signals` are the exposed signals as their collection defines
 * them: `ExposedSignals<{ open: Signal<boolean> }>`.
 */
export type ExposedSignals<Signals extends SignalDefinitions = Empty> =
  & readonly (
    & HandlerReference<string, unknown>
    & SignalOrigin<Partial<SignalAccessors<Signals>>>
  )[]
  & { readonly [exposedBrand]?: SignalAccessors<Signals> };

/**
 * The signals named by a `signal` list, by name: each reference's own entry
 * in its collection, so the editor still goes to its definition.
 */
type ListedSignals<References extends readonly unknown[]> =
  [References[number]] extends [never] ? Empty
    : UnionToIntersection<
      References[number] extends SignalOrigin<infer Entry>
        ? Exclude<Entry, undefined>
        : never
    >;

/** The signals a factory's components expose, from its `signal` list. */
type ExposedBy<TComponents> = TComponents extends
  { readonly signal: infer List }
  ? typeof exposedBrand extends keyof List
    ? Exclude<List[typeof exposedBrand], undefined>
  : List extends readonly unknown[] ? ListedSignals<List>
  : Empty
  : Empty;

/** How a component given as a function or as markup renders, if it is one. */
function renderOf(value: unknown): ComponentPart["render"] | undefined {
  if (typeof value === "function") return value as ComponentPart["render"];
  if (isMarkup(value)) return () => value;
}

/**
 * Binds the signals of one request's `tiny.imports()` to the instance with
 * these `tt-link` tokens.
 */
type SignalSource = (links?: string) => SignalReferences<unknown>;

/**
 * Each signal reference from a request's `tiny.imports()`, by its name, and
 * the collection defining it.
 */
const signalSources = new WeakMap<
  object,
  { name: string; source: SignalSource; collection?: SignalsClass }
>();

/** The exposed names each component has been warned about (see below). */
const warnedExposures = new WeakMap<object, Set<string>>();

/**
 * Warns, while developing, of each signal a component's `signal` list
 * exposes from a collection its factory does not root: every instance's
 * `signal.name` is then the page's one signal, which is rarely meant.
 */
function warnPageWideExposures(
  component: object,
  list: unknown,
  rooted: ReadonlySet<SignalsClass>,
): void {
  const warned = warnedExposures.get(component) ??
    warnedExposures.set(component, new Set()).get(component)!;
  for (const reference of Array.isArray(list) ? list : []) {
    const found = signalSources.get(reference);
    if (
      !found?.collection || rooted.has(found.collection) ||
      warned.has(found.name)
    ) continue;
    warned.add(found.name);
    console.warn(
      `[tiny-tools] A tiny.Components collection exposes '${found.name}' on each instance, but its factory imports the collection defining it ('${found.collection.instanceKey}') without withRoot(), so every instance shares the page's one. Import it with .withRoot() to give each instance its own.`,
    );
  }
}

/**
 * The levels of the signal collections a `tiny.Components` factory
 * roots: its instance roots carry the innermost, and the copies made
 * together share the enclosing ones. `rooted` are those it imports with
 * `withRoot()`, whose levels come from how they read one another.
 */
const componentsScope = new AsyncLocalStorage<
  { leaves: Set<string>; enclosing: Set<string>; rooted: Set<SignalsClass> }
>();

/**
 * One component of a factory, and the signals its factory exposes: the same
 * map for each of that factory's components.
 */
type ComponentPart = {
  render: (props: Record<string, unknown>) => unknown;
  exposed: Map<string, SignalSource>;
};

/** The signals a factory's `signal` list exposes, by name. */
function exposedSignals(list: unknown): Map<string, SignalSource> {
  const exposed = new Map<string, SignalSource>();
  if (list === undefined) return exposed;
  for (const reference of Array.isArray(list) ? list : [undefined]) {
    const found = signalSources.get(reference);
    if (!found) {
      throw new TypeError(
        "The `signal` of a tiny.Components collection lists signals from a tiny.imports() in its factory: signal: [signal.press].",
      );
    }
    exposed.set(found.name, found.source);
  }
  return exposed;
}

/**
 * Components whose linked instances other code renders and drives. Like
 * `tiny.Signals`, it takes a factory; the factory imports what the component
 * renders with and returns its components by name, each a function or JSX,
 * and under `signal` the signals other code may drive on each instance:
 * `{ signal: [signal.press], ColorBox: () => <div /> }`. Signals it leaves
 * out, or all of them without a `signal` list, stay internal. Each
 * component is separate, sharing only the factory's imports.
 * `tiny.imports()` of it runs the factory for the request and returns
 * `component.ColorBox`, and `component.instance()` gives one copy of each
 * component to render as `<box.ColorBox />` (its root links into that
 * instance of the innermost level of every collection it roots) and drive
 * through `box.signal`.
 *
 * The collections it roots are those the factory imports with `withRoot()`,
 * `tiny.imports(pageSignals, groupSignals.withRoot(), boxSignals.withRoot())`.
 * Every other collection it uses stays page-wide. Of those marked, one read
 * by value (or listed as a dependency) by another is the level around it,
 * shared by the copies one `component.instance(n)` makes; the rest are each
 * copy's own.
 */
export class Components<TComponents extends AnyComponentParts> {
  /** The factory passed in, run by each `tiny.imports()` of the component. */
  readonly factory: () => TComponents | Promise<TComponents>;

  /**
   * Takes the factory that imports what the components render with and
   * returns them by name, with the signals they expose.
   */
  constructor(factory: () => TComponents | Promise<TComponents>) {
    if (typeof factory !== "function") {
      throw new TypeError(
        "tiny.Components takes only its factory. Each instance roots the collections the factory imports with withRoot(): tiny.imports(boxSignals.withRoot()).",
      );
    }
    this.factory = factory;
  }
}

/**
 * Adds the levels of the collections a `tiny.Components` factory
 * imports with `withRoot()` to `levels`: each is one, a leaf (each copy's
 * own) unless another of them reads it by value, which makes it the level
 * around that one, or it reads another's `.all`, which makes it the level
 * around that one's instances.
 */
async function rootedLevels(
  rooted: readonly SignalsClass[],
  levels: { leaves: Set<string>; enclosing: Set<string> },
): Promise<void> {
  if (!rooted.length) return;
  await Promise.all(rooted.map((collection) => collection.ensureDefined()));
  const keys = new Set(rooted.map((collection) => collection.instanceKey));
  for (const collection of rooted) {
    levels.leaves.add(collection.instanceKey);
    for (const [key, how] of collection._rootReads()) {
      if (!keys.has(key)) continue;
      levels.enclosing.add(how === "value" ? key : collection.instanceKey);
    }
  }
}

/**
 * What a `tiny.Components` factory returns: its components, by name,
 * each a plain function or JSX, and under `signal` the signals they expose.
 */
type AnyComponentParts = Record<
  string,
  // deno-lint-ignore no-explicit-any
  ((props: any) => unknown) | JSX.Element | ExposedSignals<any>
>;

type AnyComponents = Components<AnyComponentParts>;

/**
 * The `component` of a `tiny.imports()` of `tiny.Components` collections: each
 * component by name, and `signal`, the signals they expose, acting on
 * whichever instance or enclosing element the element using them sits in,
 * rather than on one instance.
 */
type ExtractComponents<T> = T extends Components<infer TComponents> ?
    & {
      readonly [
        // `keyof TComponents` (not `& string`) keeps each name linked to the
        // factory's entry, for the editor's go to definition.
        Name in keyof TComponents as Name extends "signal" ? never : Name
      ]: TComponents[Name] extends (props: infer Props) => infer Result
        ? ImportedComponent<
          Name & string,
          ExposedBy<TComponents>,
          Props,
          Result
        >
        : TComponents[Name] extends JSX.Element ? ImportedComponent<
            Name & string,
            ExposedBy<TComponents>,
            Empty,
            JSX.Element
          >
        : never;
    }
    & { readonly signal: SignalReferences<ExposedBy<TComponents>> }
  : Empty;

/**
 * A new link id. Random, not counted per request: cached routes share one
 * document, where a repeated id would join unrelated instances, and a
 * server-wide count would show how much the server has rendered.
 */
function newLinkId(): string {
  // A template clone swaps these for fresh ones (see `templateCloneSource`),
  // as does a client route's (`cloneClientRoute`).
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return `link-${
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")
  }`;
}

/** The link ids of one copy from `component.instance()`, and of its group. */
type CopyLink = { group: string; copy: string };

/** A part to render, and the `tt-link` tokens its root carries. */
type LinkedPart = {
  part: Part<Record<string, unknown>, unknown>;
  links?: string;
};

/** Each factory's exposed signals, with the links they act on. */
type ExposingFactories = Map<Map<string, SignalSource>, string | undefined>;

/** The `component` of a request's `tiny.imports()`. */
function linkableComponents(
  components: (ComponentPart & {
    name: string;
    instanceKeys: string;
    enclosing: string[];
  })[],
): Record<string, unknown> & ComponentLinker<unknown> {
  const makers = new Map<
    string,
    {
      exposed: Map<string, SignalSource>;
      make: (link?: CopyLink) => LinkedPart;
    }
  >();
  const imported: Record<string, unknown> = Object.fromEntries(
    components.map(({ name, render, exposed, instanceKeys, enclosing }) => {
      if (name === "instance") {
        throw new TypeError(
          "A tiny.Components collection can't name a component 'instance': component.instance() makes the instances.",
        );
      }
      const leaves = instanceKeys.split(" ").filter(Boolean);
      const make = (link?: CopyLink): LinkedPart => {
        // A copy's parts share every level, and the copies made together
        // share the outer ones. Alone, an instance links only the innermost
        // levels, and takes the outer ones from the element it sits in.
        const copy = link?.copy ?? newLinkId();
        const links = [
          ...(link ? enclosing.map((level) => `${level}=${link.group}`) : []),
          ...leaves.map((level) => `${level}=${copy}`),
        ].join(" ") || undefined;
        // A transparent part is the caller's markup, so its styles reach in.
        const attributes: Record<string, string> = {
          ...(isTransparent(render)
            ? {}
            : { [COMPONENT_ROOT_ATTRIBUTE]: name }),
          ...(links ? { "tt-link": links } : {}),
        };
        // Named after the component, for stack traces and devtools.
        const part = {
          [name]: ({ class: className, ...props }: Record<string, unknown>) =>
            markResult(
              render(props),
              className
                ? { ...attributes, class: String(className) }
                : attributes,
              props,
            ),
        }[name];
        return { part: markedComponent(part), links };
      };
      const component: AnyImportedComponent = {
        name,
        instance: () => {
          const { part, links } = make();
          return Object.assign(part, {
            signal: instanceSignals(exposed, links),
          });
        },
      };
      makers.set(name, { exposed, make });
      return [name, component];
    }),
  );
  const unlinked: ExposingFactories = new Map(
    [...makers.values()].map(({ exposed }) => [exposed, undefined]),
  );
  const instances = (group: string, copy: number) => {
    const link = { group, copy: `${group}.${copy}` };
    // A factory's parts in one copy carry the same links.
    const linked: ExposingFactories = new Map();
    const parts = Object.fromEntries(
      [...makers].map(([name, { exposed, make }]) => {
        const { part, links } = make(link);
        linked.set(exposed, links);
        return [name, part];
      }),
    );
    return Object.assign(parts, { signal: exposedReferences(linked) });
  };
  return Object.assign(imported, {
    signal: exposedReferences(unlinked),
    instance: ((repeat?: number | string) => {
      if (typeof repeat === "string") {
        // A link id is one token of `tt-link`'s `<level>=<id>` list.
        if (!/^[\w.:-]+$/.test(repeat)) {
          throw new TypeError(
            `component.instance(id) takes letters, digits and _ . : - for its id, not "${repeat}".`,
          );
        }
        return instances(repeat, 0);
      }
      const group = newLinkId();
      if (repeat === undefined) return instances(group, 0);
      if (!Number.isInteger(repeat) || repeat < 0) {
        throw new TypeError(
          `component.instance(repeat) takes a whole number of copies, not ${repeat}.`,
        );
      }
      return Array.from(
        { length: repeat },
        (_, copy) => instances(group, copy),
      );
    }) as ComponentLinker<unknown>["instance"],
  });
}

/**
 * References to the signals each factory exposes, bound to the links beside
 * it, or, with none, resolving by ancestry. A name two factories imported
 * together both expose has no one instance to act on.
 */
function exposedReferences(
  factories: ExposingFactories,
): SignalReferences<unknown> {
  const bound = [...factories].map(([exposed, links]) => ({
    exposed,
    signal: instanceSignals(exposed, links) as Record<string, unknown>,
  }));
  return new Proxy({}, {
    get(_target, name) {
      if (typeof name !== "string") return undefined;
      const exposing = bound.filter(({ exposed }) => exposed.has(name));
      if (exposing.length > 1) {
        throw new TypeError(
          `Two components imported together both expose signal.${name}: import each in its own tiny.imports() to say which one it is.`,
        );
      }
      return exposing[0]?.signal[name];
    },
  }) as SignalReferences<unknown>;
}

/**
 * One instance's references to the signals its component exposes, carrying
 * its `links`, or, with none, references resolving by ancestry.
 */
function instanceSignals(
  exposed: Map<string, SignalSource>,
  links?: string,
): SignalReferences<unknown> {
  const bound = new Map<SignalSource, SignalReferences<unknown>>();
  return new Proxy({}, {
    get(_target, name) {
      const source = typeof name === "string" ? exposed.get(name) : undefined;
      if (!source) return undefined;
      if (!bound.has(source)) bound.set(source, source(links));
      return (bound.get(source) as Record<string, unknown>)[name as string];
    },
  }) as SignalReferences<unknown>;
}

/**
 * A `tiny.imports()` argument as the unused-import report names it, with the
 * names it provides (a `tiny.Components` collection's once its factory
 * has run).
 */
function describeImport(
  item: object,
  componentNames: readonly string[] = [],
): ImportedCollection {
  const fileOf = (url: string) =>
    decodeURIComponent(url.split(/[?#]/)[0].split("/").pop() ?? url);
  let kind: string;
  let names: string[];
  let file: string | undefined;
  let accessor: string | undefined;
  if (item instanceof ConstantsClass) {
    [kind, names, accessor] = [
      "Constants",
      Object.keys(item.values),
      "constants",
    ];
  } else if (item instanceof Components) {
    [kind, names] = ["Components", [...componentNames]];
  } else {
    const tool = item as AnyClientToolsInstance;
    [kind, accessor] = tool instanceof SignalsClass
      ? ["Signals", "signal"]
      : tool instanceof TemplatesClass
      ? ["Templates", "template"]
      : tool instanceof StylesClass
      ? ["Styles", "styled"]
      : ["Handlers", "fn"];
    names = [
      ...(tool instanceof StylesClass
        ? tool._styles.keys()
        : tool._handlerDefinitions.keys()),
    ];
    file = fileOf(
      (tool as unknown as { sourceFileUrl: string }).sourceFileUrl ?? "",
    );
  }
  const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ", …" : "");
  return {
    key: item,
    label: `${kind}${file ? ` in ${file}` : ""} (${shown || "nothing"})`,
    names,
    accessors: accessor ? [accessor] : [],
  };
}

/** The collections an argument stands for: a list's members, flattened. */
function membersOf(argument: ImportArgument): Importable[] {
  return Array.isArray(argument)
    ? argument.flatMap(membersOf)
    : [argument as Importable];
}

/**
 * The collection an import stands for: a `withInputs()` or `withRoot()`
 * one's own.
 */
function collectionOf(item: Importable): Importable {
  const own = unmarked(item);
  return signalInputs.get(own as AnyClientToolsInstance)?.collection ?? own;
}

/**
 * A `tiny.imports()` argument as the unused-import report names it, each
 * collection described by `describe`: a list is one import, used once any
 * of its members is.
 */
function describeArgument(
  argument: ImportArgument,
  describe: (item: Importable) => ImportedCollection,
): ImportedCollection {
  if (!Array.isArray(argument)) {
    return describe(collectionOf(argument as Importable));
  }
  const described = membersOf(argument).map((member) =>
    describe(collectionOf(member))
  );
  const names = [...new Set(described.flatMap(({ names }) => names))];
  const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ", …" : "");
  return {
    key: importKey(argument),
    label: `List of ${described.length} collection${
      described.length === 1 ? "" : "s"
    } (${shown || "nothing"})`,
    names,
    accessors: [...new Set(described.flatMap(({ accessors }) => accessors))],
  };
}

/** Ids for `importKey`, one per collection. */
const collectionIds = new WeakMap<object, number>();
let nextCollectionId = 0;
/** `importKey`'s key for each set of members, by their ids. */
const listKeys = new Map<string, object>();

/**
 * What identifies an argument in the unused-import report across calls: a
 * collection itself, or one key per set of members for a list, so a list
 * written inline is the same import on every request.
 */
function importKey(argument: ImportArgument): object {
  if (!Array.isArray(argument)) return collectionOf(argument as Importable);
  const ids = membersOf(argument).map((member) => {
    const collection = collectionOf(member);
    let id = collectionIds.get(collection);
    if (id === undefined) {
      collectionIds.set(collection, id = nextCollectionId++);
    }
    return id;
  }).join(",");
  let key = listKeys.get(ids);
  if (!key) listKeys.set(ids, key = {});
  return key;
}

/**
 * Throws when two collections of one list define the same name: a list is
 * imported as one namespace, where the last would otherwise silently win.
 * Components are left to their own checks.
 */
function checkListClashes(given: readonly ImportArgument[]): void {
  for (const argument of given) {
    if (!Array.isArray(argument)) continue;
    const owners = new Map<string, ImportedCollection>();
    const seen = new Set<object>();
    for (const member of membersOf(argument)) {
      const collection = collectionOf(member);
      if (collection instanceof Components || seen.has(collection)) {
        continue;
      }
      seen.add(collection);
      const described = describeImport(collection);
      for (const name of described.names) {
        const path = `${described.accessors[0]}.${name}`;
        const other = owners.get(path);
        if (other) {
          throw new TypeError(
            `${path} is defined by two collections of one tiny.imports() list: ${other.label} and ${described.label}. A list is one namespace: rename one, or pass them as separate arguments so the last one wins.`,
          );
        }
        owners.set(path, described);
      }
    }
  }
}

/** The tool in `chain` that provides `name`, as the proxies resolve it: the last. */
function providerOf<Tool extends ToolResolutionTarget>(
  chain: readonly Tool[],
  filenames: (tool: Tool) => ReadonlyMap<string, string>,
  name: PropertyKey,
): Tool | undefined {
  if (typeof name !== "string") return undefined;
  return chain.findLast((tool) => filenames(tool).has(name));
}

/** Values for `tiny.imports()`, read as `constants`. See {@link ConstantsClass}. */
export const Constants: new <Values extends SignalConstants>(
  values: Values,
) => ConstantsClass<Values> = ConstantsClass;

/**
 * The request's context and empty tools, as `c`. Throws outside a request.
 */
export async function imports(): Promise<ImportedTools<Empty, Empty>>;
/**
 * Resolves these collections for the current request or definition:
 * `const { fn, signal, styled, template, constants, c } = await
 * tiny.imports(handlers, styles)`. When several define the same name the
 * last one wins. Only the bundles accessed through the result are recorded
 * for the request and emitted by `AssetTags`.
 *
 * A list of collections is imported as one, a barrel:
 * `export const noteTools = [dialogTools, templateTools] as const`, then
 * `tiny.imports(noteTools, styles)`. Its members share one namespace, so
 * two defining the same name throw, and the unused-import report counts the
 * list as used once any member is.
 */
export async function imports<
  const TTools extends [ImportArgument, ...ImportArgument[]],
>(
  ...tools: TTools
): Promise<ImportsOf<TTools>>;
export function imports(
  ...given: ImportArgument[]
): Promise<
  ImportedTools<unknown, unknown, unknown, unknown, unknown, unknown>
> {
  // Where the call is, for the unused-import report: taken before the first
  // await, while the caller is still on the stack.
  return importsAt(cache.trustCache ? undefined : importCallSite(), given);
}

/** `tiny.imports(...given)`, reporting unused imports against `site`. */
async function importsAt(
  site: string | undefined,
  given: readonly ImportArgument[],
): Promise<
  ImportedTools<unknown, unknown, unknown, unknown, unknown, unknown>
> {
  const evaluations = new Map<SignalsClass, SignalEvaluation>();
  const members = given.flatMap(membersOf);
  const components = members.filter((item) => item instanceof Components);
  const imported = [
    ...new Set(
      members.filter((item) => !(item instanceof Components)).map(
        (item) => {
          const evaluation = signalInputs.get(
            unmarked(item) as AnyClientToolsInstance,
          );
          if (evaluation) evaluations.set(evaluation.collection, evaluation);
          return collectionOf(item);
        },
      ),
    ),
  ] as (AnyClientToolsInstance | ConstantsClass<SignalConstants>)[];
  const constantSets = imported.filter((item) =>
    item instanceof ConstantsClass
  );
  const tools = imported.filter((item): item is AnyClientToolsInstance =>
    !(item instanceof ConstantsClass)
  );
  const definition = handlerDefinitionScope.getStore();
  // The collections marked `withRoot()`, rooted in each instance of the
  // component whose factory this call is in.
  const marked = [
    ...new Set(
      members.filter((item) => rootedImports.has(item))
        .map((item) => collectionOf(item) as SignalsClass),
    ),
  ];
  if (marked.length) {
    if (definition?.active) throw new TypeError(rootInDefinition);
    const component = componentsScope.getStore();
    if (!component) throw new TypeError(rootOutsideComponent);
    for (const collection of marked) component.rooted.add(collection);
  }
  if (definition?.active) {
    if (components.length) {
      throw new Error(
        "Components cannot be imported inside a handler definition; import their signals collection instead.",
      );
    }
    if (imported.length === 0) {
      throw new Error(
        "Handler definitions require explicit tools in tiny.imports().",
      );
    }
    if (constantSets.length > 0) {
      mergeConstants(definition.constants ??= {}, constantSets);
    }
    await Promise.all(tools.map((tool) => tool.ensureDefined()));
    if (!cache.trustCache) checkListClashes(given);
    if (site) {
      (definition.imports ??= []).push({
        site,
        collections: given.map((argument) =>
          describeArgument(argument, (item) => describeImport(item))
        ),
      });
    }
    const references: Record<string, AnyFunction> = Object.create(null);
    const signalReferences: Record<string, unknown> = Object.create(null);
    const templateReferences: Record<string, AnyFunction> = Object.create(
      null,
    );
    for (const tool of tools) {
      for (const [name, instance] of tool._handlerDefinitions) {
        const isSignal = tool instanceof SignalsClass;
        const isTemplate = tool instanceof TemplatesClass;
        const dependencyName = isSignal
          ? `signal:${name}`
          : isTemplate
          ? `template:${name}`
          : name;
        if (definition.dependencies.has(dependencyName)) {
          throw new Error(
            `Duplicate imported handler '${name}' in handler definition.`,
          );
        }
        definition.dependencies.set(dependencyName, instance);
        const unavailable = () =>
          new Error(
            `Handler '${name}' cannot be called during server-side definition. Call it inside a returned handler.`,
          );
        if (isTemplate) {
          // On the server a clone is the markup; `raw` keeps it unescaped.
          templateReferences[name] = Object.defineProperties(
            function (params?: TemplateParams) {
              if (definition.active) throw unavailable();
              return raw(instance.fn(params));
            },
            {
              reference: { get: () => instance.reference },
              ...Object.fromEntries(
                ["append", "prepend", "replace", "merge", "insert"].map(
                  (method) => [method, {
                    value: () => {
                      throw new Error(
                        `template.${name}.${method}() places the clone in the page, so it runs in the browser only.`,
                      );
                    },
                  }],
                ),
              ),
            },
          );
          continue;
        }
        if (isSignal) {
          Object.defineProperty(signalReferences, name, {
            enumerable: true,
            get() {
              if (definition.active) throw unavailable();
              return instance.fn();
            },
          });
          continue;
        }
        references[name] = function (this: unknown, ...args: unknown[]) {
          if (definition.active) throw unavailable();
          return Reflect.apply(instance.fn, this, args);
        };
      }
    }
    const unsupported = () => {
      throw new Error(
        "Handler definitions support only fn from tiny.imports(); request tools are unavailable.",
      );
    };
    return {
      constants: JSON.parse(JSON.stringify(definition.constants ?? {})),
      signal: signalReferences as SignalReferences<unknown>,
      template: templateReferences,
      component: {} as ComponentLinker<unknown>,
      get SignalRoot() {
        return unsupported();
      },
      fn: new Proxy(references, {
        get(target, property) {
          if (
            typeof property !== "string" || !Object.hasOwn(target, property)
          ) {
            throw new Error(
              `Unknown definition handler '${
                String(property)
              }'. Rendering helpers are not available inside handler definitions.`,
            );
          }
          return target[property];
        },
      }) as unknown as HandlerReferences<unknown>,
      get styled() {
        return unsupported();
      },
      get c() {
        return unsupported();
      },
    };
  }
  const context = tryGetContext<{
    Variables: {
      accessedHandlerFiles: Set<string>;
      accessedStyleFiles: Set<string>;
    };
  }>();
  if (!context && imported.length === 0 && components.length === 0) {
    throw new Error(
      "tiny.imports() requires at least one TinyTools instance when no Hono request context is active.",
    );
  }
  await Promise.all(tools.map((tool) => tool.ensureBuilt()));
  if (!cache.trustCache) checkListClashes(given);
  /** Marks a collection as read, once the call's collections are known. */
  let use: (key: object | undefined) => void = () => {};
  const recordUsage = (type: ToolUsageType, filename: string) => {
    if (!context) {
      recordNoContextUsage(type, filename);
      return;
    }
    const key = type === "handler"
      ? "accessedHandlerFiles"
      : "accessedStyleFiles";
    const files = context.get(key) as Set<string> | undefined;
    files?.add(filename + (type === "handler" ? ".js" : ".css"));
  };
  const handlerTools = tools.filter((tool) =>
    !(tool instanceof SignalsClass) && !(tool instanceof TemplatesClass)
  );
  const handlers = new Proxy({}, {
    get: (_target, property) => {
      use(providerOf(handlerTools, (tool) => tool._handlerFilenames, property));
      return resolveToolAccessFromChain(
        handlerTools,
        "function",
        property,
        recordUsage,
      );
    },
  });
  const signals = tools.filter((tool) => tool instanceof SignalsClass);
  const templates = tools.filter((tool) => tool instanceof TemplatesClass);
  const rendering = signals.length
    ? await signalRendering(signals, evaluations, recordUsage)
    : undefined;
  // Rendering a template puts its markup on the page, so the page needs the
  // assets the markup was rendered with, as if it had rendered them itself.
  const template = new Proxy({}, {
    get: (_target, property) => {
      if (typeof property !== "string") return undefined;
      for (let i = templates.length - 1; i >= 0; i--) {
        const rendered = templates[i].rendered(property);
        const instance = templates[i]._handlerDefinitions.get(property);
        if (!rendered || !instance) continue;
        use(templates[i]);
        const clone = (params?: TemplateParams) => {
          for (const file of rendered.handlerFiles) recordHandlerFile(file);
          for (const file of rendered.styleFiles) {
            recordUsage("style", assetName(file));
          }
          for (const tag of rendered.lifecycleTags) recordLifecycleTag(tag);
          return raw(instance.fn(params));
        };
        // Naming the clone for the browser means the page must load its
        // bundle, whose own code adds the stylesheets and tags the markup needs.
        return Object.defineProperty(clone, "reference", {
          get: () => {
            recordUsage("handler", instance.filename);
            return instance.reference;
          },
        });
      }
      return undefined;
    },
  });
  const styled = new Proxy({}, {
    get: (_target, property) => {
      use(providerOf(tools, (tool) => tool._styleFilenames, property));
      return resolveToolAccessFromChain(tools, "style", property, recordUsage);
    },
  });
  const resolveSignal = (name: string) => {
    // Unlike handlers, a signal name in two collections is never an
    // override: each element would silently bind to the last one.
    const owners = signals.filter((tool) => tool._handlerFilenames.has(name));
    if (owners.length > 1) {
      throw new Error(
        `Ambiguous signal '${name}': it is defined by the collections ${
          owners.map((tool) => `'${tool.instanceKey}'`).join(" and ")
        }. Import those collections in separate tiny.imports() calls.`,
      );
    }
    use(owners[0]);
    return resolveToolAccessFromChain(signals, "function", name, recordUsage);
  };
  // Each collection's InstanceRoot, seeded as the collection was imported.
  const rootOf = (owner: SignalsClass) => {
    use(owner);
    const evaluation = evaluations.get(owner);
    return (evaluation?.seed
      ? owner.withInputs(evaluation.inputs, evaluation.seed)
      : owner).InstanceRoot;
  };
  // Roots the one collection the call imports: a copy is a component of its
  // own, importing just the collection it roots. Checked as it renders, so a
  // call with several collections that never renders it is fine.
  const SignalRoot = inlineComponent(
    (props: { seed?: Record<string, unknown>; children: JSX.Element }) => {
      if (signals.length !== 1) {
        throw new TypeError(
          signals.length
            ? `<SignalRoot> roots the one signal collection its tiny.imports() holds, and this one holds ${
              signals.map((tool) => `'${tool.instanceKey}'`).join(" and ")
            }. Give each copy a component of its own whose tiny.imports() holds just the collection it roots.`
            : "<SignalRoot>: this tiny.imports() holds no signal collection to root.",
        );
      }
      return rootOf(signals[0])(props);
    },
  );
  const source: SignalSource = (links) =>
    createSignalReferences(resolveSignal, rendering, links);
  const references = createSignalReferences(resolveSignal, rendering);
  // Remembers where each reference came from, for a factory's `signal` list.
  const signal = new Proxy(references, {
    get(target, name, receiver) {
      const reference = Reflect.get(target, name, receiver);
      if (
        typeof name === "string" && reference && typeof reference === "object"
      ) {
        signalSources.set(reference, {
          name,
          source,
          collection: signals.find((tool) => tool._handlerFilenames.has(name)),
        });
      }
      return reference;
    },
  });
  const factoryParts = await Promise.all(
    (components as AnyComponents[]).map((component) => {
      const levels = {
        leaves: new Set<string>(),
        enclosing: new Set<string>(),
        rooted: new Set<SignalsClass>(),
      };
      return componentsScope.run(levels, async () => {
        const { signal: list, ...parts } = await component.factory() ?? {};
        await rootedLevels([...levels.rooted], levels);
        if (!cache.trustCache) {
          warnPageWideExposures(component, list, levels.rooted);
        }
        // Every component of the factory shares its one list.
        const exposed = exposedSignals(list);
        return Object.entries(parts).map(([name, value]) => {
          const render = renderOf(value);
          if (!render) {
            throw new TypeError(
              `A tiny.Components factory returns its components by name, each a function or JSX, and under \`signal\` the signals they expose: '${name}' is neither.`,
            );
          }
          return {
            render,
            exposed,
            name,
            owner: component,
            // A level another rooted collection's instances sit inside
            // (see `rootedLevels`) is not one of the innermost.
            instanceKeys: [...levels.leaves].filter((key) =>
              !levels.enclosing.has(key)
            ).join(" "),
            enclosing: [...levels.enclosing],
          };
        });
      });
    }),
  ).then((lists) => lists.flat());
  let constants = mergeConstants({}, constantSets);
  let component = linkableComponents(factoryParts);
  if (site) {
    const componentOwners = new Map<string, object>(
      factoryParts.map(({ name, owner }) => [name, owner]),
    );
    const exposingOwners = new Set(
      factoryParts.filter(({ exposed }) => exposed.size)
        .map(({ owner }) => owner),
    );
    const track = trackImports(
      site,
      given.map((argument) =>
        describeArgument(
          argument,
          (item) =>
            item instanceof Components
              ? describeImport(
                item,
                [
                  ...(exposingOwners.has(item) ? ["signal"] : []),
                  ...factoryParts.filter((part) => part.owner === item)
                    .map(({ name }) => name),
                ],
              )
              : describeImport(item),
        )
      ),
    );
    // A collection read marks the arguments it came in: itself, or the
    // lists holding it.
    const argumentsOf = new Map<object, object[]>();
    for (const argument of given) {
      for (const member of membersOf(argument)) {
        const key = collectionOf(member);
        argumentsOf.set(key, [
          ...argumentsOf.get(key) ?? [],
          importKey(argument),
        ]);
      }
    }
    use = (key) => {
      for (const argument of (key && argumentsOf.get(key)) ?? []) {
        track(argument);
      }
    };
    constants = new Proxy(constants, {
      get(target, name, receiver) {
        if (typeof name === "string") {
          use(constantSets.find((set) => Object.hasOwn(set.values, name)));
        }
        return Reflect.get(target, name, receiver);
      },
    });
    // A part read from the linker, or from the copies it makes, is a read
    // of the component that defines it; `signal`, of each that exposes some.
    const parts = <Parts extends object>(made: Parts): Parts =>
      new Proxy(made, {
        get(target, name, receiver) {
          if (name === "signal") exposingOwners.forEach(use);
          else if (typeof name === "string") use(componentOwners.get(name));
          return Reflect.get(target, name, receiver);
        },
      });
    const linker = component;
    component = parts(
      {
        ...linker,
        instance: ((repeat?: number) => {
          const made = linker.instance(repeat as number);
          return Array.isArray(made) ? made.map(parts) : parts(made);
        }) as ComponentLinker<unknown>["instance"],
      } as typeof linker,
    );
  }
  return {
    constants,
    signal,
    fn: createHandlerReferences(
      (name) => (handlers as Record<string, unknown>)[name],
      signalMutators(recordUsage),
    ),
    template,
    component,
    SignalRoot,
    styled: styled as ActivateScopedStyles<unknown>,
    get c(): Context {
      if (!context) {
        throw new Error("tiny.imports() has no active Hono request context.");
      }
      return context;
    },
  };
}

/**
 * Defines every registered collection now, so each definition's unused
 * `tiny.imports()` arguments are warned about at startup rather than when a
 * page first loads it (`--lazy` defines on demand). Does nothing in prod mode.
 * Call it in the background once the app's modules are imported.
 */
export async function checkDefinitionImportsNow(): Promise<void> {
  if (cache.trustCache) return;
  for (const tools of [...registeredClientTools]) {
    await tools.ensureDefined();
  }
  const found = unusedImports().filter(({ definition }) => definition);
  console.log(
    found.length
      ? `[tiny-tools] ${found.length} definition(s) import what they never use (warned above).`
      : "[tiny-tools] No unused tiny.imports() in definitions.",
  );
}

/**
 * Registers `signalBindingTools` for a build when the app defines a `tiny.Signals`
 * collection, since a signal placed as a JSX child renders with its
 * `setTextContent`. Otherwise it is loaded only by the first `tiny.imports()`
 * of a signal, after the build, so its bundle would be missing from a fresh
 * build. An app without signals never loads it.
 */
export async function registerSignalTextTools(): Promise<void> {
  for (const tools of registeredClientTools) {
    if (tools instanceof SignalsClass) {
      await import("./handlers/signals.ts");
      return;
    }
  }
}

/**
 * Implements `signal.name.initial` and a signal reference placed as a JSX
 * child, which renders the initial value inside `<signal-text
 * onConnect={signal.name.subscribe} onSignal={fn.setTextContent}>`, so the text is there
 * before any script runs and follows each change after; a custom element is
 * inline, like a span.
 * Both must be synchronous to sit inline in JSX, so `signalBindingTools` is built
 * here, ahead of any use. Both modules are loaded lazily: they import this one.
 */
async function signalRendering(
  signals: readonly SignalsClass[],
  evaluations: ReadonlyMap<SignalsClass, SignalEvaluation>,
  recordUsage: (type: ToolUsageType, filename: string) => void,
): Promise<SignalRendering> {
  const [handlerModule, { jsx }] = await Promise.all([
    import("./handlers/signals.ts"),
    import("./jsx-runtime.ts"),
  ]);
  const { signalBindingTools, signalSyncTools, signalActionTools } =
    handlerModule;
  await Promise.all(
    [signalBindingTools, signalSyncTools, signalActionTools].map((tools) =>
      tools.ensureBuilt()
    ),
  );
  mutatorTools = [signalSyncTools, signalActionTools];
  const mutators = signalMutators(recordUsage);
  const fn = createHandlerReferences<
    Record<"setTextContent" | "setBound" | "checkSelected", unknown>
  >(
    (name) =>
      resolveToolAccessFromChain(
        [signalBindingTools],
        "function",
        name,
        recordUsage,
      ),
    mutators,
  );
  // Each collection's factory runs once per tiny.imports(), on first use.
  const initialValues = new Map<SignalsClass, Record<string, unknown>>();
  const initial = (name: string) => {
    const owner = signals.findLast((tool) => tool._handlerFilenames.has(name))!;
    if (!initialValues.has(owner)) {
      const evaluation = evaluations.get(owner);
      initialValues.set(
        owner,
        owner._initialValues(
          evaluation?.inputs,
          evaluation?.seed,
          evaluations,
        ),
      );
    }
    return initialValues.get(owner)![name];
  };
  return {
    initial,
    kind: (name) =>
      signals.findLast((tool) => tool._handlerFilenames.has(name))!._kind(
        name,
      ) ?? "writable",
    text: (subscribe, initialText) =>
      jsx("signal-text", {
        onConnect: subscribe,
        onSignal: fn.setTextContent,
        // Written as setTextContent writes it.
        children: `${initialText}`,
        // A JSXNode renders like the Element JSX expressions are typed as.
      }) as unknown as JSX.Element,
    setter: () => fn.setBound as object,
    selectCheck: () => fn.checkSelected as object,
    mutators,
  };
}

/**
 * The collections the `fn.signals` handlers live in: `signalSyncTools`
 * (`subscribe`, `update`) and `signalActionTools` (the rest). Loaded and
 * built with the other signal tools by the first `tiny.imports()` of a
 * signal, which comes before any signal reference a handler could be given.
 */
let mutatorTools: AnyClientToolsInstance[] | undefined;

/**
 * `fn.signals` for one `tiny.imports()`: each handler is named after the
 * bundle it lives in, which the page then loads.
 */
function signalMutators(
  recordUsage: (type: ToolUsageType, filename: string) => void,
): SignalMutators {
  return createSignalMutatorReferences((mutator) => {
    if (!mutatorTools) {
      throw new TypeError(
        `fn.signals.${mutator} takes signal references from tiny.imports(), such as signal.count.`,
      );
    }
    return resolveToolAccessFromChain(
      mutatorTools,
      "function",
      mutator,
      recordUsage,
    ) as string;
  });
}

/** Type alias for external use - represents a ClientTools instance */
// deno-lint-ignore no-explicit-any
export type ClientTools<F = any, S = any, G = any> = ClientToolsClass<F, S, G>;

/** Export for use in build process to check if handlers have dependencies that changed */
export { changedHandlerKeys };
