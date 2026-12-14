/**
 * Keeps a production (trusted-cache) server consistent with the build that
 * preceded it.
 *
 * A server started without `--lazy` trusts the cache the build wrote and never
 * builds a file. Whenever its own naming disagrees with the build's (a build
 * bug, a cache from an older package, a hand-edited `public/`), the pages it
 * serves name handler and style files that do not exist, and every feature
 * behind those files breaks silently. `checkTrustedBuild()` finds such names
 * up front; `ensureTrustedBuild()` (run by the core middleware before the
 * first request) falls back to lazy mode when it finds any, so the server
 * builds what it names instead of serving 404s.
 *
 * @module
 */

import { stat as fsStat } from "node:fs/promises";
import {
  cache,
  inModuleLoadContext,
  memoryBuild,
  registeredClientTools,
  registerSignalTextTools,
} from "./clientTools.ts";
import { bundleByFilename, handlerBundles } from "./clientFunctions.ts";
import { scopedStylesRegistry, styleBundleRegistry } from "./scopedStyles.ts";

/** What a server in this process would name, and which of it is missing. */
export type TrustedBuildCheck = {
  /** Whether the process was trusting the cache when checked. */
  trusted: boolean;
  /** Every handler bundle filename (no extension), sorted. */
  handlers: string[];
  /** Every style bundle filename (no extension), sorted. */
  styles: string[];
  /** Public paths (`handlers/x.js`, `styles/x.css`) that are not on disk. */
  missing: string[];
};

/** Define every collection, including ones defined while defining others. */
async function defineAll(): Promise<void> {
  await registerSignalTextTools();
  const done = new Set<unknown>();
  while (true) {
    const pending = [...registeredClientTools].filter((tools) =>
      !done.has(tools)
    );
    if (pending.length === 0) return;
    for (const tools of pending) {
      done.add(tools);
      // A definition already running may be waiting on the very request
      // that started this check; it names its bundles when it finishes.
      if (tools._definitionInProgress) continue;
      await tools.ensureDefined();
    }
  }
}

/**
 * Define every collection the app has imported, then list the handler and
 * style files this process would hand out and which of them `publicDir`
 * lacks. Run it in a process that imported the app the way the server does
 * (no `--lazy`) after a build, to check the two agree.
 */
export async function checkTrustedBuild(
  options: { publicDir?: string } = {},
): Promise<TrustedBuildCheck> {
  const publicDir = options.publicDir ?? "./public";
  const trusted = cache.trustCache;
  await defineAll();
  const handlers = [
    ...new Set([...handlerBundles].map((bundle) => bundle.filename)),
  ].sort();
  const styles = [...styleBundleRegistry.keys()].sort();
  const missing: string[] = [];
  if (!memoryBuild) {
    const paths = [
      ...handlers.map((name) => `handlers/${name}.js`),
      ...styles.map((name) => `styles/${name}.css`),
    ];
    const exists = await Promise.all(
      paths.map((path) =>
        fsStat(`${publicDir}/${path}`).then(() => true, () => false)
      ),
    );
    paths.forEach((path, index) => {
      if (!exists[index]) missing.push(path);
    });
  }
  return { trusted, handlers, styles, missing };
}

/**
 * Stop trusting the loaded cache and name everything from its content, as a
 * lazy build does. Returns whether the cache was trusted until now. Used by a
 * build started without `--lazy`, and by a server whose build check failed.
 */
export function stopTrustingCache(): boolean {
  if (!cache.stopTrusting()) return false;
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
  return true;
}

let trustedBuildCheck: Promise<void> | undefined;

/**
 * Once per process, in production mode: check that every file this server
 * will name exists. When any is missing, say so loudly and fall back to lazy
 * mode, which builds each file when a page first needs it.
 */
export function ensureTrustedBuild(
  options: { publicDir?: string } = {},
): Promise<void> {
  if (!cache.trustCache || memoryBuild) return Promise.resolve();
  // Run in the module-load context: defining collections may import, and a
  // request's context must not leak into later requests through it.
  return trustedBuildCheck ??= inModuleLoadContext(async () => {
    const { missing } = await checkTrustedBuild(options);
    if (missing.length === 0) return;
    console.error(
      `[tiny-tools] \x1b[31mThe build does not match this server:\x1b[0m ${missing.length} file(s) it would serve are missing:\n` +
        missing.slice(0, 20).map((path) => `  ${path}`).join("\n") +
        (missing.length > 20 ? `\n  ...and ${missing.length - 20} more` : "") +
        "\n[tiny-tools] Falling back to lazy mode: files are built when first needed.",
    );
    stopTrustingCache();
  });
}

/**
 * In production mode, write a handler bundle a page was handed but the build
 * never wrote (one created on a request, say). Returns whether it wrote one.
 */
export async function writeMissingHandler(
  requestPath: string,
  handlerDir = "./public/handlers",
): Promise<boolean> {
  const match = /^\/handlers\/([^/]+)\.js$/.exec(requestPath);
  if (!match || !cache.trustCache || memoryBuild) return false;
  const bundle = bundleByFilename(match[1]);
  if (!bundle || bundle.filename !== match[1]) return false;
  const path = `${handlerDir}/${match[1]}.js`;
  if (await fsStat(path).then(() => true, () => false)) return false;
  cache.beginChangeDetectionPass();
  try {
    await bundle.ensureWritten(handlerDir);
  } finally {
    cache.commitPendingSourceMtimes();
  }
  console.error(
    `[tiny-tools] \x1b[33mWrote a handler bundle the build missed:\x1b[0m ${path}`,
  );
  return true;
}
