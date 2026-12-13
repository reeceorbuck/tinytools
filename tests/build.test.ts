/**
 * Tests for buildScriptFiles functionality.
 *
 * These tests verify:
 * - Only changed script files are rebuilt
 * - Imports are correctly updated when dependent files change
 * - Files that shouldn't change are not rebuilt
 * - Cleanup of orphaned files works correctly
 *
 * Run with: deno test --allow-all tests/build.test.ts
 */

import { assertEquals, assertExists, assertNotEquals } from "@std/assert";
import { buildScriptFiles } from "../build.ts";
import { pathToFileURL } from "node:url";
import {
  changedHandlerKeys,
  filesWithChangedHandlers,
  handlerBundles,
  handlers,
  resetImportRegistries,
} from "../clientFunctions.ts";
import {
  changedStyleKeys,
  SCOPE_BOUNDARY_CLASS,
  scopedStylesRegistry,
  setCustomScope,
  styleBundleRegistry,
} from "../scopedStyles.ts";
import {
  cache,
  Handlers,
  imports,
  normalizeSourceFileUrl,
  Styles,
} from "../clientTools.ts";
import { registeredClientTools } from "../clientTools.ts";
import { css } from "../scopedStyles.ts";

Deno.test({
  name:
    "handler builds emit executable shorthand methods and function expressions",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const definitions = {
      method(this: { value: number }, amount: number) {
        return this.value + amount;
      },
      async asyncMethod(this: { value: number }, amount: number) {
        return await Promise.resolve(this.value + amount);
      },
      expression: function (this: { value: number }, amount: number) {
        return this.value + amount;
      },
      arrow: (amount: number) => amount + 2,
    };
    const tools = new Handlers(import.meta.url, definitions);
    const bundle = tools._handlerDefinitions.get("method")!.bundle;
    const code = await bundle.buildCode();
    assertEquals(code.includes("=>"), true);
    try {
      const module = await import(
        `data:text/javascript,${encodeURIComponent(code)}`
      );
      const registered = (globalThis as unknown as {
        handlers: Record<string, Record<string, unknown>>;
      }).handlers[bundle.filename];
      for (const name of Object.keys(definitions)) {
        assertEquals(await module[name].call({ value: 2 }, 3), 5);
        // Registered on evaluation, for synchronous dispatch by runHandler.
        assertEquals(registered[name], module[name]);
      }
    } finally {
      Reflect.deleteProperty(globalThis, "handlers");
    }
  },
});

// ============================================================================
// Test Utilities
// ============================================================================

const TEST_PUBLIC_DIR = "./.test-build-output";
const TEST_HANDLER_DIR = `${TEST_PUBLIC_DIR}/handlers`;
const TEST_STYLES_DIR = `${TEST_PUBLIC_DIR}/styles`;
const TEST_CLIENT_DIR = "./.test-client-src";

/** Clean up test directories */
async function cleanupTestDirs() {
  try {
    await Deno.remove(TEST_PUBLIC_DIR, { recursive: true });
  } catch {
    // Directory doesn't exist, that's fine
  }
  try {
    await Deno.remove(TEST_CLIENT_DIR, { recursive: true });
  } catch {
    // Directory doesn't exist, that's fine
  }
}

/** Set up the performance marks that buildScriptFiles expects */
function setupPerformanceMarks() {
  // Clear any existing marks
  performance.clearMarks();
  performance.clearMeasures();

  // Create the marks that buildScriptFiles expects
  performance.mark("startup:begin");
  performance.mark("startup:importsComplete");
  performance.mark("startup:appCreated");
  performance.mark("startup:routesRegistered");
}

/** Reset the global registries to a clean state */
function resetRegistries() {
  cache.resetHashDependentState();
  // Tests exercise the lazy-mode rebuild path. A persisted cache on disk can
  // otherwise leave the shared cache in trustCache=true mode, which skips all
  // mtime/revalidation work and breaks assertions that depend on detecting
  // source changes.
  (cache as { trustCache: boolean }).trustCache = false;
  handlers.clear();
  handlerBundles.clear();
  scopedStylesRegistry.clear();
  styleBundleRegistry.clear();
  changedHandlerKeys.clear();
  filesWithChangedHandlers.clear();
  changedStyleKeys.clear();
  registeredClientTools.clear();
  resetImportRegistries();
}

/** Build script files with test setup (sets up performance marks) */
function buildForTest(
  options: Parameters<typeof buildScriptFiles>[0] = {},
) {
  setupPerformanceMarks();
  return buildScriptFiles(options);
}

/** Read file content if it exists, null otherwise */
async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await Deno.readTextFile(path);
  } catch {
    return null;
  }
}

/** Check if file exists */
async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Get file mtime */
async function getFileMtime(path: string): Promise<number | null> {
  try {
    const stat = await Deno.stat(path);
    return stat.mtime?.getTime() ?? null;
  } catch {
    return null;
  }
}

/** List files in a directory */
async function listFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (entry.isFile) {
        files.push(entry.name);
      }
    }
  } catch {
    // Directory doesn't exist
  }
  return files.sort();
}

// ============================================================================
// Test Suite: Basic buildScriptFiles behavior
// ============================================================================

Deno.test({
  name: "buildScriptFiles - creates handler files for registered handlers",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a handler using ClientTools
    new Handlers(import.meta.url, {
      testHandler(this: HTMLElement) {
        console.log("test");
      },
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify handler files were created
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    assertEquals(handlerFiles[0].startsWith("build_test_"), true);
    assertEquals(handlerFiles[0].endsWith(".js"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - creates style files for registered styles",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a style using ClientTools
    const testStyle = css`
      color: blue;
    `;
    new Styles(import.meta.url, { testStyle });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify style files were created
    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(styleFiles.length, 1);
    assertEquals(styleFiles[0].endsWith(".css"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Incremental rebuilds - skip unchanged files
// ============================================================================

Deno.test({
  name: "buildScriptFiles - skips rebuilding unchanged handler files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a handler
    new Handlers(import.meta.url, {
      unchangedHandler(this: HTMLElement) {
        console.log("unchanged");
      },
    });

    // First build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Get the handler file info
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    const handlerPath = `${TEST_HANDLER_DIR}/${handlerFiles[0]}`;
    const originalContent = await readFileOrNull(handlerPath);
    const originalMtime = await getFileMtime(handlerPath);

    assertExists(originalContent);
    assertExists(originalMtime);

    // Wait a bit to ensure mtime would differ if file was rewritten
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Second build (nothing changed)
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify file was not rewritten (same content)
    const newContent = await readFileOrNull(handlerPath);
    assertEquals(newContent, originalContent);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - rewrites handler file when source mtime changes but filename stays the same",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    new Handlers(import.meta.url, {
      refreshOnSourceChange(this: HTMLElement) {
        console.log("fresh output", this.tagName);
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    const handlerPath = `${TEST_HANDLER_DIR}/${handlerFiles[0]}`;

    await Deno.writeTextFile(handlerPath, "stale-output");

    const sourceKey = normalizeSourceFileUrl(import.meta.url);
    assertExists(sourceKey);
    assertExists(cache.files[sourceKey]);
    cache.files[sourceKey].mtimeMs = 0;

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const rebuiltContent = await readFileOrNull(handlerPath);
    assertExists(rebuiltContent);
    assertNotEquals(rebuiltContent, "stale-output");
    assertEquals(rebuiltContent.includes("fresh output"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - does not persist cache mtime until after handler rebuild succeeds",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    new Handlers(import.meta.url, {
      cacheMtimeCommitCheck(this: HTMLElement) {
        console.log("commit-check", this.tagName);
      },
    });

    const sourceKey = normalizeSourceFileUrl(import.meta.url);
    assertExists(sourceKey);

    // Simulate a prior-detection-only state: cache mtime still at 0 so the
    // current source is considered changed. If the cache committed mtime
    // at detection time, this entry would already match the source mtime.
    cache.files[sourceKey] ??= {
      mtimeMs: 0,
      handlers: {},
      styles: {},
    };
    cache.files[sourceKey].mtimeMs = 0;

    // Detect the change without building anything yet.
    const detected = cache.checkAndTrackMtimeChange(sourceKey);
    assertEquals(detected, true);
    assertEquals(
      cache.files[sourceKey].mtimeMs,
      0,
      "detection must not persist the new mtime",
    );

    // Now run a full build — only after this should the mtime be committed.
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    assertNotEquals(cache.files[sourceKey].mtimeMs, 0);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - each Handlers instance in a file is its own bundle",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Two instances on the SAME source file, as in a file exporting several
    // `new tiny.Handlers(import.meta.url, ...)` for different routes.
    const first = new Handlers(import.meta.url, {
      firstSharedHandler(this: HTMLElement) {
        console.log("first", this.tagName);
      },
    });
    const second = new Handlers(import.meta.url, {
      secondSharedHandler(this: HTMLElement) {
        console.log("second", this.tagName);
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const firstFile = first._handlerFilenames.get("firstSharedHandler")!;
    const secondFile = second._handlerFilenames.get("secondSharedHandler")!;
    assertNotEquals(firstFile, secondFile);
    assertEquals(
      await listFiles(TEST_HANDLER_DIR),
      [
        `${firstFile}.js`,
        `${secondFile}.js`,
      ].sort(),
    );

    // Changing one bundle leaves its sibling's URL (and browser cache) alone.
    first._handlerDefinitions.get("firstSharedHandler")!.fn = function () {
      console.log("edited");
    };
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });
    assertNotEquals(
      first._handlerFilenames.get("firstSharedHandler"),
      firstFile,
    );
    assertEquals(
      second._handlerFilenames.get("secondSharedHandler"),
      secondFile,
    );
    assertEquals(
      await fileExists(`${TEST_HANDLER_DIR}/${firstFile}.js`),
      false,
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - skips rebuilding unchanged style files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a style
    const unchangedStyle = css`
      background: red;
    `;
    new Styles(import.meta.url, { unchangedStyle });

    // First build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Get the style file info
    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(styleFiles.length, 1);
    const stylePath = `${TEST_STYLES_DIR}/${styleFiles[0]}`;
    const originalContent = await readFileOrNull(stylePath);

    assertExists(originalContent);

    // Wait a bit
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Second build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify file content unchanged
    const newContent = await readFileOrNull(stylePath);
    assertEquals(newContent, originalContent);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Import updates on dependency changes
// ============================================================================

Deno.test({
  name:
    "buildScriptFiles - generates imports for handlers from same source file",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create multiple handlers in the same "file" (using same import.meta.url)
    // The import registry will track all handlers from the same source file
    new Handlers(import.meta.url, {
      sharedHelper() {
        return "shared result";
      },
      consumerHandler(this: HTMLElement) {
        // This handler is defined in the same file as sharedHelper
        // The import registry should include sharedHelper
        console.log("consumer");
      },
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Both handlers share one bundle that exports each by name
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    const content = await readFileOrNull(
      `${TEST_HANDLER_DIR}/${handlerFiles[0]}`,
    );
    assertExists(content);
    assertEquals(
      content.includes("export function sharedHelper(") &&
        content.includes("export function consumerHandler("),
      true,
      `Expected named exports in:\n${content}`,
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Cleanup of orphaned files
// ============================================================================

Deno.test({
  name: "buildScriptFiles - removes orphaned handler files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create directories and a fake orphaned handler file
    await Deno.mkdir(TEST_HANDLER_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_HANDLER_DIR}/orphanedHandler_abc123.js`,
      "// orphaned file",
    );

    // Register a different handler
    new Handlers(import.meta.url, {
      activeHandler(this: HTMLElement) {
        console.log("active");
      },
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify orphaned file was removed
    const orphanExists = await fileExists(
      `${TEST_HANDLER_DIR}/orphanedHandler_abc123.js`,
    );
    assertEquals(
      orphanExists,
      false,
      "Orphaned handler file should be removed",
    );

    // Verify active handler file exists
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    assertEquals(handlerFiles[0].startsWith("build_test_"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - removes orphaned style files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create directories and a fake orphaned style file
    await Deno.mkdir(TEST_STYLES_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_STYLES_DIR}/orphanedStyle_xyz789.css`,
      "/* orphaned style */",
    );

    // Register a different style
    const activeStyle = css`
      color: green;
    `;
    new Styles(import.meta.url, { activeStyle });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify orphaned file was removed
    const orphanExists = await fileExists(
      `${TEST_STYLES_DIR}/orphanedStyle_xyz789.css`,
    );
    assertEquals(orphanExists, false, "Orphaned style file should be removed");

    // Verify active style file exists
    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(styleFiles.length, 1);
    assertEquals(styleFiles[0].endsWith(".css"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Multiple handlers and styles
// ============================================================================

Deno.test({
  name: "buildScriptFiles - handles multiple handlers and styles together",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register multiple handlers and styles
    const buttonStyle = css`
      padding: 10px;
    `;
    const formStyle = css`
      margin: 20px;
    `;
    new Handlers(import.meta.url, {
      clickHandler(this: HTMLElement) {
        console.log("click");
      },
      submitHandler(this: HTMLFormElement) {
        console.log("submit");
      },
    });
    new Styles(import.meta.url, { buttonStyle, formStyle });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Both handlers live in one bundle
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    const content = await readFileOrNull(
      `${TEST_HANDLER_DIR}/${handlerFiles[0]}`,
    );
    assertEquals(content?.includes("clickHandler"), true);
    assertEquals(content?.includes("submitHandler"), true);

    // Verify all style files were created
    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(styleFiles.length, 1);
    assertEquals(styleFiles[0].endsWith(".css"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Client file transpilation
// ============================================================================

Deno.test({
  name: "buildScriptFiles - transpiles client TypeScript files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create a test client file
    await Deno.mkdir(TEST_CLIENT_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/testClient.ts`,
      `
const greeting: string = "Hello";
export function sayHello(): void {
  console.log(greeting);
}
      `.trim(),
    );

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    // Verify client file was transpiled
    const clientJsExists = await fileExists(`${TEST_PUBLIC_DIR}/testClient.js`);
    assertEquals(clientJsExists, true);

    // Verify it's valid JavaScript (no TypeScript syntax)
    const content = await readFileOrNull(`${TEST_PUBLIC_DIR}/testClient.js`);
    assertExists(content);
    assertEquals(content!.includes(": string"), false);
    assertEquals(content!.includes(": void"), false);
    assertEquals(content!.includes("sayHello"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - skips unchanged client files based on mtime",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create a test client file
    await Deno.mkdir(TEST_CLIENT_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/mtimeTest.ts`,
      `export const x = 1;`,
    );

    // First build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    const outputPath = `${TEST_PUBLIC_DIR}/mtimeTest.js`;
    const firstMtime = await getFileMtime(outputPath);
    assertExists(firstMtime);

    // Wait to ensure mtime would differ
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Second build without changing source
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    // Mtime should be the same (file wasn't rewritten)
    const secondMtime = await getFileMtime(outputPath);
    assertEquals(secondMtime, firstMtime);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - rebuilds client files when source changes",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create initial client file
    await Deno.mkdir(TEST_CLIENT_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/changingFile.ts`,
      `export const version = 1;`,
    );

    // First build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    const outputPath = `${TEST_PUBLIC_DIR}/changingFile.js`;
    const firstContent = await readFileOrNull(outputPath);
    assertExists(firstContent);
    assertEquals(firstContent!.includes("version = 1"), true);

    // Wait to ensure mtime differs
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Update source file
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/changingFile.ts`,
      `export const version = 2;`,
    );

    // Second build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    // Content should be updated
    const secondContent = await readFileOrNull(outputPath);
    assertExists(secondContent);
    assertEquals(secondContent!.includes("version = 2"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - converts .ts imports to .js in client files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create client files with internal imports
    await Deno.mkdir(TEST_CLIENT_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/utils.ts`,
      `export const helper = () => "help";`,
    );
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/main.ts`,
      `import { helper } from "./utils.ts";\nexport const result = helper();`,
    );

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    // Check main.js has .js import, not .ts
    const mainContent = await readFileOrNull(`${TEST_PUBLIC_DIR}/main.js`);
    assertExists(mainContent);
    assertEquals(mainContent!.includes(`from "./utils.js"`), true);
    assertEquals(mainContent!.includes(`from "./utils.ts"`), false);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Directory creation
// ============================================================================

Deno.test({
  name: "buildScriptFiles - creates output directories if they don't exist",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Verify directories don't exist
    assertEquals(await fileExists(TEST_PUBLIC_DIR), false);
    assertEquals(await fileExists(TEST_HANDLER_DIR), false);
    assertEquals(await fileExists(TEST_STYLES_DIR), false);

    // Register something to build
    new Handlers(import.meta.url, {
      dirTestHandler() {
        console.log("test");
      },
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Verify directories were created
    assertEquals(await fileExists(TEST_PUBLIC_DIR), true);
    assertEquals(await fileExists(TEST_HANDLER_DIR), true);
    assertEquals(await fileExists(TEST_STYLES_DIR), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Handler file content validation
// ============================================================================

Deno.test({
  name: "buildScriptFiles - generates valid ES module for handlers",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a handler
    new Handlers(import.meta.url, {
      esModuleHandler(this: HTMLElement, e: Event) {
        console.log("event", e);
      },
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Get the handler file content
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);
    const module = await import(
      pathToFileURL(`${Deno.cwd()}/${TEST_HANDLER_DIR}/${handlerFiles[0]}`).href
    );
    assertEquals(typeof module.esModuleHandler, "function");

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Style file content validation
// ============================================================================

Deno.test({
  name: "buildScriptFiles - generates scoped CSS for styles",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a style
    const scopedStyle = css`
      color: purple;
      font-size: 16px;
    `;
    new Styles(import.meta.url, { scopedStyle });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Get the style file content
    const styleFiles = await listFiles(TEST_STYLES_DIR);
    const styleFile = styleFiles[0];
    assertExists(styleFile);

    const content = await readFileOrNull(`${TEST_STYLES_DIR}/${styleFile}`);
    assertExists(content);

    // Should contain @scope with :scope wrapper, ending at component roots
    assertEquals(content!.includes("@scope"), true);
    assertEquals(content!.includes("to ([data-tc], "), true);
    assertEquals(content!.includes(`.${SCOPE_BOUNDARY_CLASS}`), false);
    assertEquals(
      content!.includes('[data-scope-boundary~="scopedStyle_'),
      true,
    );
    assertEquals(content!.includes('[data-scope-boundary~="global"]'), true);
    assertEquals(content!.includes(":scope"), true);
    assertEquals(content!.includes("color: purple"), true);
    assertEquals(content!.includes("font-size: 16px"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - emits one @layer block per layer per css file",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    new Styles(import.meta.url, {
      boundaryA: setCustomScope.toBoundary(css`
        color: purple;
      `),
      boundaryB: css`
        font-size: 16px;
      `,
      selectorA: setCustomScope.toSelectors(
        css`
          border: 1px solid red;
        `,
        [".stop"],
      ),
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const styleFiles = await listFiles(TEST_STYLES_DIR);
    const styleFile = styleFiles[0];
    assertExists(styleFile);

    const content = await readFileOrNull(`${TEST_STYLES_DIR}/${styleFile}`);
    assertExists(content);

    const limitedLayers = (content!.match(/@layer\s+limited\s*\{/g) ?? [])
      .length;
    const normalLayers = (content!.match(/@layer\s+normal\s*\{/g) ?? [])
      .length;

    assertEquals(limitedLayers, 1);
    assertEquals(normalLayers, 1);
    assertEquals(content!.includes("color: purple"), true);
    assertEquals(content!.includes("font-size: 16px"), true);
    assertEquals(content!.includes("border: 1px solid red"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Empty registries
// ============================================================================

Deno.test({
  name: "buildScriptFiles - handles empty registries gracefully",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Build with nothing registered
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Directories should exist but be empty
    assertEquals(await fileExists(TEST_HANDLER_DIR), true);
    assertEquals(await fileExists(TEST_STYLES_DIR), true);
    assertEquals((await listFiles(TEST_HANDLER_DIR)).length, 0);
    assertEquals((await listFiles(TEST_STYLES_DIR)).length, 0);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Filename hashing consistency
// ============================================================================

Deno.test({
  name:
    "buildScriptFiles - same handler code produces same filename across builds",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register a handler
    const handlerFn = function (this: HTMLElement) {
      console.log("consistent");
    };
    new Handlers(import.meta.url, {
      consistentHandler: handlerFn,
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const handlerFiles1 = await listFiles(TEST_HANDLER_DIR);
    const filename1 = handlerFiles1[0];

    // Clean up and reset
    await cleanupTestDirs();
    resetRegistries();

    // Register the same handler again
    new Handlers(import.meta.url, {
      consistentHandler: handlerFn,
    });

    // Build again
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const handlerFiles2 = await listFiles(TEST_HANDLER_DIR);
    const filename2 = handlerFiles2[0];

    // Filenames should be identical
    assertEquals(filename1, filename2);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: TSX client files
// ============================================================================

Deno.test({
  name: "buildScriptFiles - transpiles .tsx client files",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create a .tsx client file
    await Deno.mkdir(TEST_CLIENT_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_CLIENT_DIR}/component.tsx`,
      `
const Component = () => {
  return <div>Hello</div>;
};
export default Component;
      `.trim(),
    );

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
      transpileClientFiles: true,
    });

    // Verify .tsx was transpiled to .js
    const jsExists = await fileExists(`${TEST_PUBLIC_DIR}/component.js`);
    assertEquals(jsExists, true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Missing client directory
// ============================================================================

Deno.test({
  name: "buildScriptFiles - handles missing client directory gracefully",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Don't create the client directory
    new Handlers(import.meta.url, {
      noClientDirHandler() {
        console.log("test");
      },
    });

    // Build should not throw
    await buildForTest({
      clientDir: TEST_CLIENT_DIR, // doesn't exist
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Handler should still be built
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 1);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Cross-file imports and dependency tracking
// ============================================================================

Deno.test({
  name:
    "buildScriptFiles - builds handlers with external imports via .import()",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create a shared utility using a fake external URL
    const externalUrl = "file:///fake/external/source.ts";
    const sharedTools = new Handlers(externalUrl, {
      externalUtility() {
        return "external result";
      },
    });

    // Create a consumer in a different file that imports the external tools
    const _consumerTools = new Handlers(import.meta.url, async () => {
      const { fn } = await imports(sharedTools);
      return {
        consumerFunction(this: HTMLElement) {
          console.log("consuming external", fn.externalUtility);
        },
      };
    });

    // Build
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Both handlers should be built
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(handlerFiles.length, 2);

    const externalFile = handlerFiles.find((f) => f.startsWith("source_"));
    const consumerFile = handlerFiles.find((f) => f.startsWith("build_test_"));
    assertExists(externalFile);
    assertExists(consumerFile);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - changedHandlerKeys affects rebuild decisions",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // First build a handler
    new Handlers(import.meta.url, {
      dependentHandler(this: HTMLElement) {
        console.log("version 1");
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Get original file list
    const files1 = await listFiles(TEST_HANDLER_DIR);
    assertEquals(files1.length, 1);
    const originalFile = files1[0];
    const _originalContent = await readFileOrNull(
      `${TEST_HANDLER_DIR}/${originalFile}`,
    );

    // Now reset and rebuild without changes - should skip rebuild
    resetRegistries();

    new Handlers(import.meta.url, {
      dependentHandler(this: HTMLElement) {
        console.log("version 1");
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // File should exist and have same content (not rebuilt)
    const files2 = await listFiles(TEST_HANDLER_DIR);
    assertEquals(files2.length, 1);
    assertEquals(files2[0], originalFile);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - same handler name with different code uses hash from code",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // When using a URL that doesn't exist (forcing fresh hash calculation),
    // different code should produce different hashes
    const fakeUrl1 = "file:///test/unique/path1.ts";
    new Handlers(fakeUrl1, {
      hashedHandler(this: HTMLElement) {
        console.log("version 1");
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const files1 = await listFiles(TEST_HANDLER_DIR);
    assertEquals(files1.length, 1);
    const filename1 = files1[0];

    await cleanupTestDirs();
    resetRegistries();

    // Use a different fake URL to force fresh hash calculation
    const fakeUrl2 = "file:///test/unique/path2.ts";
    new Handlers(fakeUrl2, {
      hashedHandler(this: HTMLElement) {
        console.log("version 2 - different code");
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const files2 = await listFiles(TEST_HANDLER_DIR);
    assertEquals(files2.length, 1);
    const filename2 = files2[0];

    // Filenames should be different because code changed (different hash)
    assertEquals(filename1 !== filename2, true);
    // Bundles are named after their source file
    assertEquals(filename1.startsWith("path1_"), true);
    assertEquals(filename2.startsWith("path2_"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - same style name with different content uses hash from content",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Use fake URLs to force fresh hash calculation
    const fakeUrl1 = "file:///test/unique/style1.ts";
    const hashedStyle1 = css`
      color: red;
    `;
    new Styles(fakeUrl1, { hashedStyle: hashedStyle1 });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const files1 = await listFiles(TEST_STYLES_DIR);
    assertEquals(files1.length, 1);
    const filename1 = files1[0];

    await cleanupTestDirs();
    resetRegistries();

    // Different fake URL
    const fakeUrl2 = "file:///test/unique/style2.ts";
    const hashedStyle2 = css`
      color: blue;
      font-size: 20px;
    `;
    new Styles(fakeUrl2, { hashedStyle: hashedStyle2 });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const files2 = await listFiles(TEST_STYLES_DIR);
    assertEquals(files2.length, 1);
    const filename2 = files2[0];

    // Filenames should be different because CSS changed (different hash)
    assertEquals(filename1 !== filename2, true);
    // But both should start with the style name
    assertEquals(filename1.startsWith("style1_"), true);
    assertEquals(filename2.startsWith("style2_"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Build output isolation
// ============================================================================

Deno.test({
  name: "buildScriptFiles - only outputs files for registered items",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Register specific handlers and styles
    const onlyStyle = css`
      color: only;
    `;
    new Handlers(import.meta.url, {
      onlyHandler() {
        console.log("only");
      },
    });
    new Styles(import.meta.url, { onlyStyle });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Should have exactly one handler and one style
    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    const styleFiles = await listFiles(TEST_STYLES_DIR);

    assertEquals(handlerFiles.length, 1);
    assertEquals(styleFiles.length, 1);
    assertEquals(handlerFiles[0].startsWith("build_test_"), true);
    assertEquals(styleFiles[0].endsWith(".css"), true);

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - preserves non-js files in handler directory",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create handler directory with a non-js file (should be preserved)
    await Deno.mkdir(TEST_HANDLER_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_HANDLER_DIR}/readme.txt`,
      "This file should not be deleted",
    );
    await Deno.writeTextFile(
      `${TEST_HANDLER_DIR}/.hidden`,
      "Hidden file",
    );

    // Register a handler
    new Handlers(import.meta.url, {
      preserveTestHandler() {
        console.log("test");
      },
    });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Check that non-js files are preserved
    const readmeExists = await fileExists(`${TEST_HANDLER_DIR}/readme.txt`);
    const hiddenExists = await fileExists(`${TEST_HANDLER_DIR}/.hidden`);
    assertEquals(readmeExists, true, "readme.txt should be preserved");
    assertEquals(hiddenExists, true, ".hidden should be preserved");

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name: "buildScriptFiles - preserves non-css files in styles directory",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    // Create styles directory with a non-css file (should be preserved)
    await Deno.mkdir(TEST_STYLES_DIR, { recursive: true });
    await Deno.writeTextFile(
      `${TEST_STYLES_DIR}/readme.md`,
      "# Styles Documentation",
    );

    // Register a style
    const preserveTestStyle = css`
      color: test;
    `;
    new Styles(import.meta.url, { preserveTestStyle });

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    // Check that non-css files are preserved
    const readmeExists = await fileExists(`${TEST_STYLES_DIR}/readme.md`);
    assertEquals(readmeExists, true, "readme.md should be preserved");

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: Multiple ClientTools instances with same names in same file
// ============================================================================

Deno.test({
  name:
    "buildScriptFiles - multiple ClientTools with same handler name in same file get distinct filenames",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    const fakeUrl = "file:///test/duplicate-names/handlers.ts";

    // Two instances in the same "file", same handler name, different content
    const tools1 = new Handlers(fakeUrl, {
      clickHandler(this: HTMLElement) {
        console.log("first handler");
      },
    });

    const tools2 = new Handlers(fakeUrl, {
      clickHandler(this: HTMLElement) {
        console.log("second handler - different");
      },
    });

    // Both should have distinct filenames
    const filename1 = [...tools1._handlerFilenames.values()][0];
    const filename2 = [...tools2._handlerFilenames.values()][0];
    assertNotEquals(
      filename1,
      filename2,
      "Two handlers with the same name but different content should get different filenames",
    );

    // Build should produce two handler files
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const handlerFiles = await listFiles(TEST_HANDLER_DIR);
    assertEquals(
      handlerFiles.length,
      2,
      "Should produce two distinct handler files",
    );

    // Both are named after their source file
    assertEquals(handlerFiles[0].startsWith("handlers_"), true);
    assertEquals(handlerFiles[1].startsWith("handlers_"), true);
    assertNotEquals(
      handlerFiles[0],
      handlerFiles[1],
      "Handler files should have different hashes",
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - multiple ClientTools with same style name in same file get distinct filenames",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    const fakeUrl = "file:///test/duplicate-names/styles.ts";

    const style1 = css`
      background: green;
    `;
    const style2 = css`
      background: orange;
    `;

    // Two instances in the same "file", same style name, different content
    const tools1 = new Styles(fakeUrl, { buttonStyle: style1 });

    const tools2 = new Styles(fakeUrl, { buttonStyle: style2 });

    // Both should have distinct individual style filenames
    const styleImpl1 = [...tools1._styles.values()][0];
    const styleImpl2 = [...tools2._styles.values()][0];
    assertNotEquals(
      styleImpl1.filename,
      styleImpl2.filename,
      "Two styles with the same name but different content should get different filenames",
    );

    // Build should produce two style bundle files
    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(
      styleFiles.length,
      2,
      "Should produce two distinct style bundle files",
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - refreshes bundled style filename when a constituent style filename changes",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    const fakeUrl = "file:///test/style-bundle-refresh.tsx";
    const tools = new Styles(fakeUrl, {
      panel: css`
        color: blue;
      `,
    });

    const originalBundleFilename = tools._styleFilenames.get("panel");
    assertExists(originalBundleFilename);

    const styleImpl = tools._styles.get("panel");
    assertExists(styleImpl);
    styleImpl.filename = "panel_changed";
    changedStyleKeys.add(`${fakeUrl}::panel`);

    await buildForTest({
      clientDir: TEST_CLIENT_DIR,
      publicDir: TEST_PUBLIC_DIR,
      handlerDir: TEST_HANDLER_DIR,
      stylesDir: TEST_STYLES_DIR,
    });

    const refreshedBundleFilename = tools._styleFilenames.get("panel");
    assertExists(refreshedBundleFilename);
    assertNotEquals(
      refreshedBundleFilename,
      originalBundleFilename,
      "The bundle filename should change when a constituent style filename changes",
    );

    const styleFiles = await listFiles(TEST_STYLES_DIR);
    assertEquals(
      styleFiles.includes(`${refreshedBundleFilename}.css`),
      true,
      "The rebuilt bundle CSS file should be written using the refreshed filename",
    );
    assertEquals(
      styleFiles.includes(`${originalBundleFilename}.css`),
      false,
      "The stale bundle CSS file should be cleaned up",
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - only trusted builds take a cached style filename without hashing",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    const fakeUrl = `file:///test/stale-style-cache-${crypto.randomUUID()}.tsx`;

    // Manually plant a stale cache entry (simulates a previous algorithm version)
    cache.files[fakeUrl] = {
      mtimeMs: 0,
      handlers: {},
      styles: {
        panel: ["panel_deadbe"],
      },
    };

    // A trusted (production) build takes the cached filename without
    // hashing. Stale algorithm caches are wiped by the hashAlgorithm version
    // check when the cache is loaded from disk.
    (cache as { trustCache: boolean }).trustCache = true;
    try {
      const trusted = new Styles(fakeUrl, {
        panel: css`
          color: hotpink;
        `,
      });
      assertEquals(
        trusted.generatedStyleNames.get("panel"),
        "panel_deadbe",
        "A trusted build should take the cached filename",
      );
    } finally {
      (cache as { trustCache: boolean }).trustCache = false;
    }

    // Lazy builds hash the content, since css interpolated from another
    // module can change without the source file's mtime.
    cache.resetTransientState();
    const lazy = new Styles(fakeUrl, {
      panel: css`
        color: hotpink;
      `,
    });
    assertNotEquals(
      lazy.generatedStyleNames.get("panel"),
      "panel_deadbe",
      "A lazy build should not take a cached filename the content doesn't match",
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

Deno.test({
  name:
    "buildScriptFiles - query params on source module URLs do not change style hashes",
  async fn() {
    await cleanupTestDirs();
    resetRegistries();

    const baseUrl =
      `file:///test/query-normalization-${crypto.randomUUID()}.tsx`;
    const toolsA = new Styles(`${baseUrl}?v=123`, {
      panel: css`
        color: chartreuse;
      `,
    });

    const styleA = toolsA.generatedStyleNames.get("panel");
    assertExists(styleA);

    resetRegistries();

    const toolsB = new Styles(`${baseUrl}?v=456`, {
      panel: css`
        color: chartreuse;
      `,
    });

    assertEquals(
      toolsB.generatedStyleNames.get("panel"),
      styleA,
      "Cache-busting query params should not affect generated style hashes",
    );

    await cleanupTestDirs();
  },
  sanitizeOps: false,
  sanitizeResources: false,
});

// ============================================================================
// Test Suite: a build started without --lazy
// ============================================================================

Deno.test({
  name:
    "a build without --lazy rebuilds styles and handlers edited since the last build",
  async fn() {
    const directory = `${TEST_PUBLIC_DIR}/trusted-build`;
    await Deno.remove(directory, { recursive: true }).catch(() => {});
    await Deno.mkdir(directory, { recursive: true });
    /** The app's one source file, as it stands at `version`. */
    const writeApp = (color: string, greeting: string) =>
      Deno.writeTextFile(
        `${directory}/app.ts`,
        `import { Handlers, Styles } from "../../clientTools.ts";
import { css } from "../../scopedStyles.ts";
new Styles(import.meta.url, { card: css\`color: ${color};\` });
new Handlers(import.meta.url, {
  greet(this: HTMLElement) {
    this.textContent = "${greeting}";
  },
});
`,
      );
    await Deno.writeTextFile(
      `${directory}/build.ts`,
      `import "./app.ts";
import { buildScriptFiles } from "../../build.ts";
await buildScriptFiles();
`,
    );
    /** Build the app the way a production start does: no flag. */
    const build = async () => {
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--no-lock", "-A", "build.ts"],
        cwd: directory,
        stdout: "piped",
        stderr: "piped",
      }).output();
      const output = new TextDecoder().decode(result.stdout) +
        new TextDecoder().decode(result.stderr);
      assertEquals(result.code, 0, output);
      return output;
    };
    /** Every file the build wrote to `dir`, joined. */
    const contents = async (dir: string) => {
      const texts: string[] = [];
      for (const name of await listFiles(`${directory}/public/${dir}`)) {
        texts.push(
          await Deno.readTextFile(`${directory}/public/${dir}/${name}`),
        );
      }
      return texts.join("\n");
    };
    try {
      await writeApp("red", "first");
      // No cache yet: this one falls back to lazy mode and writes it.
      await build();
      const first = await contents("styles");
      assertEquals(first.includes("color: red"), true, first);

      await writeApp("blue", "second");
      const output = await build();
      // The second run starts trusting the cache the first one wrote.
      assertEquals(output.includes("prod mode active"), true, output);
      const styles = await contents("styles");
      assertEquals(styles.includes("color: blue"), true, styles);
      assertEquals(styles.includes("color: red"), false, styles);
      const handlerCode = await contents("handlers");
      assertEquals(handlerCode.includes("second"), true);
      assertEquals(handlerCode.includes("first"), false);

      // The cache now names the rebuilt files, for the server to trust.
      const saved = JSON.parse(
        await Deno.readTextFile(`${directory}/.cache/clientToolsCache.json`),
      );
      const entry = Object.entries(saved.files).find(([file]) =>
        file.endsWith("app.ts")
      )?.[1] as {
        handlers: Record<string, string[]>;
        styles: Record<string, string[]>;
      };
      assertExists(entry);
      const [cardFile] = entry.styles.card;
      assertEquals(
        styles.includes(`.${cardFile})`),
        true,
        `${cardFile} not in ${styles}`,
      );
      const handlerNames = await listFiles(`${directory}/public/handlers`);
      // Indexes without a bundle are left as null.
      const bundleNames = entry.handlers["#bundle"].filter(Boolean);
      assertEquals(bundleNames.length > 0, true);
      for (const name of bundleNames) {
        assertEquals(
          handlerNames.includes(`${name}.js`),
          true,
          `${name} not in ${handlerNames}`,
        );
      }
    } finally {
      await Deno.remove(directory, { recursive: true }).catch(() => {});
    }
  },
  sanitizeOps: false,
  sanitizeResources: false,
});
