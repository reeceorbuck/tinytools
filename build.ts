performance.mark("import:@tinytools/hono-tools/build:start");
/**
 * Build module for @tinytools/hono-tools
 *
 * Provides build functionality for client functions and scoped styles.
 * This module uses esbuild to transpile TypeScript handlers to JavaScript.
 *
 * @module
 */

import { getEsbuild } from "./esbuildInit.ts";
performance.mark("import:esbuild:done");
import {
  cache,
  memoryBuild,
  registeredClientTools,
  registerSignalTextTools,
  setGeneratedFilenameHashLength,
  setGeneratedHandlerHashLength,
  setGeneratedStyleHashLength,
} from "./clientTools.ts";
import { changedHandlerKeys, handlerBundles } from "./clientFunctions.ts";
performance.mark("import:clientFunctions:done");
import {
  changedStyleKeys,
  type ScopedStyleEntry,
  type ScopedStyleLayer,
  scopedStylesRegistry,
  styleBundleRegistry,
} from "./scopedStyles.ts";
performance.mark("import:scopedStyles:done");
import {
  mkdir,
  readFile,
  rm,
  stat as fsStat,
  writeFile,
} from "node:fs/promises";
import { readdir } from "node:fs/promises";

export {
  buildStaticSite,
  STATIC_PARTIALS_META,
  staticPageFile,
  staticSiteFetch,
  type StaticSiteOptions,
  type StaticSiteResult,
} from "./staticSite.ts";

const STYLE_LAYER_ORDER: ScopedStyleLayer[] = [
  "global",
  "unscoped",
  "limited",
  "normal",
  "important",
  "debug",
];

/** Builds a stylesheet from `styles`, each wrapped in its cascade layer. */
export function buildLayeredCssContent(styles: ScopedStyleEntry[]): string {
  const byLayer = new Map<ScopedStyleLayer, string[]>();

  for (const style of styles) {
    const current = byLayer.get(style.layer) ?? [];
    current.push(style.buildCssLayerContent());
    byLayer.set(style.layer, current);
  }

  // Every bundle states the order, so it holds whichever loads first.
  return [
    `@layer ${STYLE_LAYER_ORDER.join(", ")};`,
    ...STYLE_LAYER_ORDER.flatMap((layer) => {
      const layerContent = byLayer.get(layer);
      if (!layerContent || layerContent.length === 0) {
        return [];
      }

      return [`@layer ${layer} {${layerContent.join("\n")}}`];
    }),
  ].join("\n");
}

/** Options for the build process */
export interface BuildOptions {
  /** Directory containing client-side TypeScript files to transpile (user scripts) */
  clientDir?: string;
  /** Output directory for built files */
  publicDir?: string;
  /** Subdirectory for handler files (relative to publicDir) */
  handlerDir?: string;
  /** Subdirectory for style files (relative to publicDir) */
  stylesDir?: string;
  /**
   * Skip all cache and file-existence checks. Build everything unconditionally.
   * Ideal for hosted/isolated environments (e.g. V8 isolates) where no prior
   * build artifacts or cache exist.
   */
  fresh?: boolean;
  /**
   * Transpile user-provided client-side TypeScript files from `clientDir` into
   * `publicDir`. Defaults to `false`.
   */
  transpileClientFiles?: boolean;
  /** Set both handler and style hash lengths at once. */
  generatedFilenameHashLength?: number;
  /** Length of the hash fragment in handler filenames. */
  generatedHandlerHashLength?: number;
  /** Length of the hash fragment in style filenames. */
  generatedStyleHashLength?: number;
}

/**
 * Build every handler bundle to a JavaScript file.
 *
 * @param handlerDir Output directory for handler .js files
 * @param options.fresh If true, rewrite every bundle even if its file exists
 * @returns Bundle filenames (without extension) that were built or already existed
 */
export async function buildHandlers(
  handlerDir: string,
  options: { fresh?: boolean } = {},
): Promise<string[]> {
  cache.beginChangeDetectionPass();
  try {
    for (const bundle of handlerBundles) {
      await bundle.ensureWritten(handlerDir, options);
    }
  } finally {
    cache.commitPendingSourceMtimes();
  }
  return [...new Set([...handlerBundles].map((bundle) => bundle.filename))];
}

/**
 * Build all registered style bundles and individual global styles to CSS files.
 *
 * @param stylesDir Output directory for style .css files
 * @param options.fresh If true, skip file-existence checks — build everything unconditionally
 * @returns Array of style filenames (without extension) that were built or already existed
 */
export async function buildStyles(
  stylesDir: string,
  options: { fresh?: boolean } = {},
): Promise<string[]> {
  const { fresh = false } = options;

  const styleFiles = await Promise.all(
    [...styleBundleRegistry.entries()].map(
      async ([bundleFilename, styles]) => {
        const filePath = `${stylesDir}/${bundleFilename}.css`;

        if (!fresh) {
          const fileExists = await fsStat(filePath)
            .then(() => true)
            .catch(() => false);

          const anyStyleChanged = styles.some((style) => {
            const styleKey = style.sourceFileUrl
              ? `${style.sourceFileUrl}::${style.styleName}`
              : "";
            return styleKey && changedStyleKeys.has(styleKey);
          });

          if (fileExists && !anyStyleChanged) {
            return bundleFilename;
          }

          if (anyStyleChanged) {
            console.log(
              `Rebuilding style bundle ${bundleFilename} because a constituent style changed.`,
            );
          }
        }

        const cssContent = buildLayeredCssContent(styles);
        await writeFile(filePath, cssContent);
        console.log(
          `Style bundle written: ${filePath} (${styles.length} styles)`,
        );
        return bundleFilename;
      },
    ),
  );

  const globalStyleFiles = await Promise.all(
    [...scopedStylesRegistry.values()]
      .filter((style) => {
        for (const bundleStyles of styleBundleRegistry.values()) {
          if (bundleStyles.some((bs) => bs.filename === style.filename)) {
            return false;
          }
        }
        return true;
      })
      .map(async (style) => {
        const { filename, sourceFileUrl, styleName } = style;
        const filePath = `${stylesDir}/${filename}.css`;

        if (!fresh) {
          const fileExists = await fsStat(filePath)
            .then(() => true)
            .catch(() => false);

          const styleKey = sourceFileUrl
            ? `${sourceFileUrl}::${styleName}`
            : "";
          const styleChanged = styleKey && changedStyleKeys.has(styleKey);

          if (fileExists && !styleChanged) {
            return filename;
          }
        }

        const cssContent = buildLayeredCssContent([style]);
        await writeFile(filePath, cssContent);
        console.log(`Global style file written: ${filePath}`);
        return filename;
      }),
  );

  return [...styleFiles, ...globalStyleFiles];
}

/**
 * Scan a directory for .ts/.tsx files and transpile them to .js.
 *
 * @param clientDir Source directory containing TypeScript files
 * @param publicDir Output directory for transpiled .js files
 * @returns Array of built base filenames (without extension)
 */
export async function transpileClientDir(
  clientDir: string,
  publicDir: string,
): Promise<string[]> {
  let files: import("node:fs").Dirent[];
  try {
    files = (await readdir(clientDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .filter((entry) =>
        entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")
      );
  } catch {
    return [];
  }

  if (files.length === 0) return [];

  console.log(
    "User client files to process:",
    files.map((s) => s.name),
  );

  return Promise.all(
    files.map((entry) => transpileClientFile(entry.name, clientDir, publicDir)),
  );
}

/**
 * Remove handler and style files that are no longer registered.
 *
 * @param handlerDir Directory containing handler .js files
 * @param stylesDir Directory containing style .css files
 * @param validHandlerFiles Current valid handler filenames (without extension)
 * @param validStyleFiles Current valid style filenames (without extension)
 */
export async function cleanupStaleFiles(
  handlerDir: string,
  stylesDir: string,
  validHandlerFiles: Iterable<string>,
  validStyleFiles: Iterable<string>,
): Promise<void> {
  await removeUnlisted(handlerDir, ".js", new Set(validHandlerFiles));
  await removeUnlisted(stylesDir, ".css", new Set(validStyleFiles));
}

/** Remove every `<name><extension>` file in `directory` whose name is not in `keep`. */
async function removeUnlisted(
  directory: string,
  extension: string,
  keep: ReadonlySet<string>,
): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(extension)) continue;
    if (keep.has(entry.name.slice(0, -extension.length))) continue;
    console.log(`Removing stale file: ${directory}/${entry.name}`);
    await rm(`${directory}/${entry.name}`);
  }
}

/**
 * Builds all registered client functions and scoped styles to the public directory.
 * Stops the esbuild worker when done so the process can exit cleanly.
 *
 * @param options Build configuration options
 *
 * @example
 * ```ts
 * import { buildScriptFiles } from "@tinytools/hono-tools/build";
 *
 * // Build with default options (incremental, cache-aware)
 * await buildScriptFiles();
 *
 * // Fresh build for hosted environments (skip all cache/existence checks)
 * await buildScriptFiles({ fresh: true });
 *
 * // Include user client-side TypeScript transpilation
 * await buildScriptFiles({ transpileClientFiles: true });
 * ```
 */
export async function buildScriptFiles(options: BuildOptions = {}) {
  if (memoryBuild) {
    throw new Error(
      "[tiny-tools] Full builds are disabled with --none. Use tiny.imports() to generate assets in memory.",
    );
  }
  const {
    clientDir = "./client",
    publicDir = "./public",
    handlerDir = `${publicDir}/handlers`,
    stylesDir = `${publicDir}/styles`,
    fresh = false,
    transpileClientFiles: shouldTranspileClient = false,
  } = options;

  // --- Apply hash length overrides before any revalidation ---
  if (options.generatedFilenameHashLength !== undefined) {
    setGeneratedFilenameHashLength(options.generatedFilenameHashLength);
  }
  if (options.generatedHandlerHashLength !== undefined) {
    setGeneratedHandlerHashLength(options.generatedHandlerHashLength);
  }
  if (options.generatedStyleHashLength !== undefined) {
    setGeneratedStyleHashLength(options.generatedStyleHashLength);
  }

  performance.mark("startup:buildScriptFilesStart");
  performance.mark("buildScriptFiles:begin");

  await registerSignalTextTools();
  for (const tools of registeredClientTools) {
    await tools.ensureDefined();
  }

  // A build started without --lazy imported the app trusting the cache, so
  // every style and handler bundle took its cached name, and a source edited
  // since would keep its stale file. A build is what refreshes that cache:
  // hash everything from its content, as a lazy build does.
  if (cache.stopTrusting()) {
    for (const style of [...scopedStylesRegistry.values()]) {
      style.rehashFromContent();
    }
    for (const bundle of handlerBundles) bundle.forgetTrustedFilename();
    for (const tools of registeredClientTools) {
      const { oldBundleFilename, newBundleFilename } = tools
        .refreshStyleAssetMappings();
      if (oldBundleFilename && oldBundleFilename !== newBundleFilename) {
        styleBundleRegistry.delete(oldBundleFilename);
      }
    }
  }

  // --- Revalidation phase (skip in fresh mode — filenames are already determined) ---
  performance.mark("buildScriptFiles:revalidateStart");
  if (!fresh) {
    cache.beginChangeDetectionPass();

    for (const style of scopedStylesRegistry.values()) {
      await style.revalidate();
    }

    for (const tools of registeredClientTools) {
      const { oldBundleFilename, newBundleFilename } = tools
        .refreshStyleAssetMappings();
      if (
        oldBundleFilename && newBundleFilename &&
        oldBundleFilename !== newBundleFilename
      ) {
        styleBundleRegistry.delete(oldBundleFilename);
      }
    }
  }
  performance.mark("buildScriptFiles:revalidateEnd");

  // --- Ensure directories ---
  performance.mark("buildScriptFiles:mkdirStart");
  await mkdir(publicDir, { recursive: true });
  await mkdir(handlerDir, { recursive: true });
  await mkdir(stylesDir, { recursive: true });
  performance.mark("buildScriptFiles:mkdirEnd");

  // --- Log changes (non-fresh only) ---
  if (!fresh) {
    if (changedHandlerKeys.size > 0) {
      console.log("Handlers that changed this run:");
      for (const key of changedHandlerKeys) {
        console.log(`  ${key}`);
      }
    }
    if (changedStyleKeys.size > 0) {
      console.log("Styles that changed this run:");
      for (const key of changedStyleKeys) {
        console.log(`  ${key}`);
      }
    }
  }

  // --- Build handlers ---
  performance.mark("buildScriptFiles:handlersStart");
  const handlerFiles = await buildHandlers(handlerDir, { fresh });
  performance.mark("buildScriptFiles:handlersEnd");

  // --- Transpile client files (opt-in) ---
  performance.mark("buildScriptFiles:clientStart");
  const clientBuiltFiles = shouldTranspileClient
    ? await transpileClientDir(clientDir, publicDir)
    : [];
  performance.mark("buildScriptFiles:clientEnd");

  const allFiles = [...handlerFiles, ...clientBuiltFiles];
  console.log("Handler files: ", allFiles.length);

  // --- Build styles ---
  performance.mark("buildScriptFiles:stylesStart");
  const allStyleFiles = await buildStyles(stylesDir, { fresh });
  performance.mark("buildScriptFiles:stylesEnd");

  console.log("Style files: ", allStyleFiles.length);

  // --- Cleanup stale files (skip in fresh mode — nothing to remove) ---
  performance.mark("buildScriptFiles:cleanupStart");
  if (!fresh) {
    await cleanupStaleFiles(handlerDir, stylesDir, allFiles, allStyleFiles);
  }
  performance.mark("buildScriptFiles:cleanupEnd");

  // All handler and style artifacts for changed sources have been written,
  // so it's now safe to persist their source mtimes.
  if (!fresh) {
    cache.commitPendingSourceMtimes();
  }

  // --- Persist cache so subsequent prod runs can trust it ---
  cache.save();

  // --- Stop esbuild worker so the process can exit cleanly ---
  const esbuild = await getEsbuild();
  await esbuild.stop();

  performance.mark("buildScriptFiles:end");

  performance.measure(
    "buildScriptFiles:revalidate",
    "buildScriptFiles:revalidateStart",
    "buildScriptFiles:revalidateEnd",
  );
  performance.measure(
    "buildScriptFiles:mkdir",
    "buildScriptFiles:mkdirStart",
    "buildScriptFiles:mkdirEnd",
  );
  performance.measure(
    "buildScriptFiles:handlers",
    "buildScriptFiles:handlersStart",
    "buildScriptFiles:handlersEnd",
  );
  performance.measure(
    "buildScriptFiles:client",
    "buildScriptFiles:clientStart",
    "buildScriptFiles:clientEnd",
  );
  performance.measure(
    "buildScriptFiles:styles",
    "buildScriptFiles:stylesStart",
    "buildScriptFiles:stylesEnd",
  );
  performance.measure(
    "buildScriptFiles:cleanup",
    "buildScriptFiles:cleanupStart",
    "buildScriptFiles:cleanupEnd",
  );
  performance.measure(
    "buildScriptFiles:total",
    "buildScriptFiles:begin",
    "buildScriptFiles:end",
  );

  // Startup-level marks (measures are created by logStartupPerformanceSummary)
  performance.mark("startup:buildScriptFilesEnd");
}

async function transpileClientFile(
  fileName: string,
  clientDir: string,
  publicDir: string,
): Promise<string> {
  const inPath = `${clientDir}/${fileName}`;
  const outBaseName = fileName.replace(/\.(ts|tsx)$/i, "");
  const outPath = `${publicDir}/${outBaseName}.js`;

  const sourceStat = await fsStat(inPath);
  const sourceMtimeMs = sourceStat.mtime?.getTime() ?? null;

  const existingOutStat = await fsStat(outPath).catch(() => null);
  const outMtimeMs = existingOutStat?.mtime?.getTime() ?? null;

  // mtime-based cache: if output exists and is newer/equal to source, skip.
  if (
    sourceMtimeMs !== null && outMtimeMs !== null &&
    outMtimeMs >= sourceMtimeMs
  ) {
    // console.log(`Client script unchanged, skipping: ${outPath}`);
    return outBaseName;
  }

  const inputCode = await readFile(inPath, "utf-8");
  const esbuild = await getEsbuild();
  const loader = fileName.toLowerCase().endsWith(".tsx") ? "tsx" : "ts";
  const result = await esbuild.transform(inputCode, {
    loader,
    format: "esm",
    target: ["esnext"],
    sourcemap: false,
  });

  // Convert .ts/.tsx imports to .js (esbuild transform doesn't handle this)
  const outputCode = result.code.replace(
    /(from\s+["'])([^"']+)(\.tsx?)(["'])/g,
    "$1$2.js$4",
  );

  await writeFile(outPath, outputCode);
  console.log(`Client script written: ${outPath}`);
  return outBaseName;
}
