/** @jsxRuntime classic */
/** @jsx h */
/** @jsxFrag Fragment */
/** Hono middleware and request rendering for TinyTools. */
// deno-lint-ignore verbatim-module-syntax -- `h` is the classic JSX factory
import { h } from "./jsx-runtime.ts";
import { Hono as HonoBase } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { BlankEnv, Env } from "hono/types";
import type { HonoOptions } from "hono/hono-base";
import { HTTPException } from "hono/http-exception";
import { raw } from "hono/html";
import type { Child } from "hono/jsx";
import { contextStorage } from "hono/context-storage";
import { jsxRenderer } from "hono/jsx-renderer";

import {
  Components,
  Constants,
  generateHandlerHash,
  Handlers,
  imports,
  memoryAssets,
  memoryBuild,
  outsideHandlerDefinitions,
  setGeneratedFilenameHashLength,
  setGeneratedHandlerHashLength,
  setGeneratedStyleHashLength,
  Signals,
  sourcedCollections,
  Styles,
  Templates,
} from "./clientTools.ts";
import { getContextTitle } from "./titled.ts";
import { css } from "./scopedStyles.ts";
import {
  AssetTags,
  LIFECYCLE_RUNTIME_SENT_KEY,
  LifecycleTags,
} from "./components/AssetTags.tsx";
import {
  compactSource,
  defineLifecycleElement,
  lifecycleRuntimeFiles,
  lifecycleRuntimePath,
  lifecycleRuntimeScript,
} from "./lifecycleElement.ts";
import { NewPartial } from "./components/NewPartial.tsx";
import { ensureTrustedBuild, writeMissingHandler } from "./trustedBuild.ts";
import { signalRuntimeFiles } from "./signalModules.ts";
import { eventHandlerBody } from "./eventAttributes.ts";

const sourced = sourcedCollections(import.meta.url);

const ROUTE_LAYOUT_APPLIED_KEY = "tinyToolsRouteLayoutApplied";
/**
 * The dispatcher script a page loads at the end of its head once it binds a
 * handler. The lifecycle runtime follows it only when the page uses
 * lifecycle tags (see `lifecycleElement.ts`).
 */
export const runHandlerScript = [
  compactSource(runHandler.toString()),
  "const tiny = {runHandler};",
].join("\n");

/**
 * The base name of the runtime script file, `tt-runtime_<hash>`. The hash
 * is that of the script's content, computed like a handler bundle's, so any
 * change to the runtime is a new URL: browsers fetch it at once while the
 * old one may stay cached as an immutable asset.
 */
export function runtimeScriptFilename(): string {
  return `tt-runtime_${generateHandlerHash(runHandlerScript)}`;
}

/** The URL the runtime script is served at, beside the handler bundles. */
export function runtimeScriptPath(): string {
  return `/handlers/${runtimeScriptFilename()}.js`;
}

/** The props a `RouteLayoutComponent` is called with. */
export type RouteLayoutProps = { children: Child };
/** A layout callback; it may return the children unchanged. */
export type RouteLayoutComponent = (
  props: RouteLayoutProps,
  context: Context,
) => Child | Promise<Child>;

function createRouteLayout(
  LayoutComponent: RouteLayoutComponent,
  renderOnPartial: boolean,
): MiddlewareHandler {
  return jsxRenderer(
    // deno-lint-ignore no-explicit-any
    async ({ children, Layout, title, head, lang }: any, context) => {
      const partialNavigation = !!context.req.header("source-url");
      if (!partialNavigation) context.set(ROUTE_LAYOUT_APPLIED_KEY, true);
      await children;
      return (
        <Layout title={title} head={head} lang={lang}>
          {partialNavigation && !renderOnPartial
            ? children
            : LayoutComponent({ children }, context)}
        </Layout>
      );
    },
    { stream: true },
  );
}

/** Options for `tiny.middleware.core` and `tools: "core"`. */
export type ClientToolsOptions = {
  /** Send a Content-Security-Policy header. Defaults to true. */
  csp?: boolean;
  /** Generated filename hash length, clamped to 1-8. */
  generatedFilenameHashLength?: number;
  /** Handler filename hash length, clamped to 1-8. */
  generatedHandlerHashLength?: number;
  /** Style filename hash length, clamped to 1-8. */
  generatedStyleHashLength?: number;
  /** Runtime-specific static serving adapter; auto-detected when omitted. */
  // deno-lint-ignore no-explicit-any
  serveStatic?: (options: any) => MiddlewareHandler;
  /**
   * In production mode (no `--lazy`), check before the first request that
   * every handler and style file this server will name exists, and fall back
   * to lazy mode when any is missing. Defaults to true.
   */
  trustedBuildCheck?: boolean;
};

function createCspMiddleware(): MiddlewareHandler {
  const policy = Promise.all(
    [lifecycleRuntimeScript, eventHandlerBody].map(
      async (source) => {
        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(source),
        );
        return btoa(String.fromCharCode(...new Uint8Array(digest)));
      },
    ),
  ).then(([lifecycleHash, eventHash]) => {
    return `script-src 'self' 'sha256-${lifecycleHash}'; script-src-attr 'unsafe-hashes' 'sha256-${eventHash}'`;
  });
  return async (context, next) => {
    await next();
    context.header("Content-Security-Policy", await policy);
  };
}

async function resolveRendererChildren(children: Child): Promise<string> {
  try {
    const resolved = await children;
    return resolved == null || typeof resolved === "boolean"
      ? ""
      : await resolved.toString();
  } catch (error) {
    if (error instanceof Promise) {
      await error;
      return resolveRendererChildren(children);
    }
    throw error;
  }
}

async function detectServeStatic(): Promise<
  NonNullable<ClientToolsOptions["serveStatic"]>
> {
  // Chosen by runtime, not by which import succeeds: each adapter imports
  // anywhere, then fails on the first request outside its own runtime.
  if ("Deno" in globalThis) return (await import("hono/deno")).serveStatic;
  if ("Bun" in globalThis) return (await import("hono/bun")).serveStatic;
  try {
    // deno-lint-ignore no-explicit-any
    return (await import("@hono/node-server/serve-static" as any)).serveStatic;
  } catch { /* not available */ }
  throw new Error(
    "[tiny-tools] No serveStatic adapter found. " +
      "Pass serveStatic in options: tiny.middleware.core({ serveStatic })",
  );
}

function isImmutablePublicAssetPath(path: string): boolean {
  const normalizedPath = path.replaceAll("\\", "/");
  const relativePath = normalizedPath.startsWith("public/")
    ? normalizedPath.slice("public/".length)
    : normalizedPath.startsWith("/")
    ? normalizedPath.slice(1)
    : normalizedPath;
  return relativePath.startsWith("handlers/") ||
    relativePath.startsWith("styles/");
}

function isLikelyAssetRequestPath(path: string): boolean {
  const normalizedPath = path.split("?")[0]?.split("#")[0] ?? "";
  const segments = normalizedPath.split("/");
  if (segments.includes("api")) return false;
  return /\.[a-z0-9]{1,8}$/i.test(segments.at(-1) ?? "");
}

/** Handlers for the `<update>` head section of partial responses. */
export const headHandler = new sourced.Handlers({
  /** Moves the template's title, scripts and stylesheets into `<head>`, waiting for new stylesheets. */
  importIntoHead: async function (this: HTMLTemplateElement) {
    const head = this.content;
    if (head) {
      await Promise.all(
        Array.from(head.children).map((child) => {
          if (child.tagName === "TITLE") {
            globalThis.document.title = child.textContent ?? "";
            return;
          }
          if (child instanceof HTMLScriptElement && child.src) {
            const srcAttr = child.getAttribute("src");
            if (
              globalThis.document.head.querySelector(`script[src="${srcAttr}"]`)
            ) return;
          } else if (
            child instanceof HTMLLinkElement && child.rel === "stylesheet" &&
            child.href
          ) {
            const hrefAttr = child.getAttribute("href");
            if (
              globalThis.document.head.querySelector(
                `link[rel="stylesheet"][href="${hrefAttr}"]`,
              )
            ) return;
            return new Promise<void>((resolve, reject) => {
              child.onload = () => resolve();
              child.onerror = () =>
                reject(new Error(`Failed to load stylesheet: ${hrefAttr}`));
              globalThis.document.head.appendChild(child);
            });
          }
          globalThis.document.head.appendChild(child);
        }),
      );
      this.remove();
    }
  },
  /** Appends a partial response's body (templates and their triggers) to the document. */
  cacheRoute: function (this: HTMLTemplateElement) {
    for (const child of Array.from(this.content.children)) {
      document.body.appendChild(child);
    }
    this.remove();
  },
});

function createCoreMiddleware(
  options: ClientToolsOptions = {},
): MiddlewareHandler[] {
  if (options.generatedFilenameHashLength !== undefined) {
    setGeneratedFilenameHashLength(options.generatedFilenameHashLength);
  }
  if (options.generatedHandlerHashLength !== undefined) {
    setGeneratedHandlerHashLength(options.generatedHandlerHashLength);
  }
  if (options.generatedStyleHashLength !== undefined) {
    setGeneratedStyleHashLength(options.generatedStyleHashLength);
  }
  performance.mark("startup:appCreated");
  let staticMiddleware: MiddlewareHandler | undefined;
  return [
    (_context, next) => outsideHandlerDefinitions(next),
    async (_context, next) => {
      if (options.trustedBuildCheck !== false) await ensureTrustedBuild();
      return await next();
    },
    ...(options.csp === false ? [] : [createCspMiddleware()]),
    async (context, next) => {
      const runtimeFile = lifecycleRuntimeFiles.get(context.req.path) ??
        signalRuntimeFiles.get(context.req.path);
      if (runtimeFile !== undefined) {
        context.header("Content-Type", "application/javascript; charset=utf-8");
        context.header("Cache-Control", "public, max-age=31536000, immutable");
        return context.body(runtimeFile);
      }
      if (context.req.path !== runtimeScriptPath()) return await next();
      context.header("Content-Type", "application/javascript; charset=utf-8");
      context.header("Cache-Control", "public, max-age=31536000, immutable");
      return context.body(runHandlerScript);
    },
    async (context, next) => {
      if (memoryBuild && /^\/(handlers|styles)\//.test(context.req.path)) {
        const content = memoryAssets.get(context.req.path);
        if (content === undefined) return context.notFound();
        context.header(
          "Content-Type",
          context.req.path.startsWith("/handlers/")
            ? "application/javascript; charset=utf-8"
            : "text/css; charset=utf-8",
        );
        context.header("Cache-Control", "public, max-age=31536000, immutable");
        return context.body(content);
      }
      // A handler bundle first named on a request (so never checked by
      // `ensureTrustedBuild`) is written when a page first asks for it.
      if (context.req.path.startsWith("/handlers/")) {
        await writeMissingHandler(context.req.path);
      }
      if (!staticMiddleware) {
        const serveStatic = options.serveStatic ?? await detectServeStatic();
        staticMiddleware = serveStatic({
          root: "./public/",
          onFound: (path: string, context: Context) => {
            if (isImmutablePublicAssetPath(path)) {
              context.header(
                "Cache-Control",
                "public, max-age=31536000, immutable",
              );
            }
          },
          onNotFound: (path: string, context: Context) => {
            if (isImmutablePublicAssetPath(path)) {
              console.error(`Handler or style file not found: ${path}`);
            }
            if (isLikelyAssetRequestPath(context.req.path)) {
              throw new HTTPException(404);
            }
          },
        });
      }
      // Static builds request dynamic routes by their pattern (`/a/:id`)
      // for `ssgParams`; no file has that path.
      if (
        (context.env as Record<string, unknown> | undefined)
          ?.HONO_SSG_CONTEXT && /\/:|\*/.test(context.req.path)
      ) return await next();
      return staticMiddleware(context, next);
    },
    contextStorage(),
    async (context, next) => {
      context.set("accessedHandlerFiles", new Set<string>());
      context.set("accessedStyleFiles", new Set<string>());
      context.set("accessedLifecycleTags", new Set<string>());
      await next();
    },
    // deno-lint-ignore no-explicit-any
    jsxRenderer(async ({ children, title, head, lang }: any, context) => {
      title ??= getContextTitle(context);
      const routeLayoutApplied = context.get(ROUTE_LAYOUT_APPLIED_KEY) === true;
      const { fn } = await imports(headHandler);
      const evaluatedChildren = await children;
      const evaluatedBody = await resolveRendererChildren(evaluatedChildren);
      const callbackChildren = evaluatedChildren as string & {
        callbacks?: Parameters<typeof raw>[1];
      };
      const callbackBody = evaluatedBody as string & {
        callbacks?: Parameters<typeof raw>[1];
      };
      const callbacks = Array.from(
        new Set([
          ...(callbackChildren?.callbacks ?? []),
          ...(callbackBody.callbacks ?? []),
        ]),
      );
      const escapedBody = raw(callbackBody, callbacks);
      const body = callbacks.length
        ? Promise.resolve(escapedBody)
        : escapedBody;
      const accessedHandlerFiles = context.get("accessedHandlerFiles") as Set<
        string
      >;
      const accessedStyleFiles = context.get("accessedStyleFiles") as Set<
        string
      >;
      const accessedLifecycleTags = context.get("accessedLifecycleTags") as Set<
        string
      >;
      const handlerFiles = Array.from(accessedHandlerFiles);
      const styleFiles = Array.from(accessedStyleFiles);
      const lifecycleTags = Array.from(accessedLifecycleTags);
      accessedHandlerFiles.clear();
      accessedStyleFiles.clear();
      accessedLifecycleTags.clear();
      if (context.req.header("source-url")) {
        // Tag declarations sit at the top level, so they connect (and define)
        // in the same append as the templates, before any trigger fires.
        return (
          <update>
            <LifecycleTags tags={lifecycleTags} />
            <NewPartial onLoad={fn.importIntoHead}>
              {title !== undefined && <title>{title}</title>}
              <AssetTags
                accessedHandlerFiles={handlerFiles}
                accessedStyleFiles={styleFiles}
              />
            </NewPartial>
            <NewPartial onLoad={fn.cacheRoute}>{body}</NewPartial>
          </update>
        );
      }
      // Content streamed after the head needs no second copy of the runtime.
      if (lifecycleTags.length) context.set(LIFECYCLE_RUNTIME_SENT_KEY, true);
      return (
        <html lang={lang}>
          <head>
            {title !== undefined && <title>{title}</title>}
            <meta
              name="viewport"
              content="width=device-width, initial-scale=1"
            />
            {head}
            <AssetTags
              accessedHandlerFiles={handlerFiles}
              accessedStyleFiles={styleFiles}
              accessedLifecycleTags={lifecycleTags}
              defineWith="meta"
            />
            {(handlerFiles.length > 0 || lifecycleTags.length > 0) && (
              <script src={runtimeScriptPath()} />
            )}
            {lifecycleTags.length > 0 && <script src={lifecycleRuntimePath} />}
          </head>
          {routeLayoutApplied ? body : <body>{body}</body>}
        </html>
      );
    }, { stream: true, docType: true }),
  ];
}

/**
 * Options for `new tiny.Hono()`: Hono's own, plus `tools: "core"` to install
 * `tiny.middleware.core` with the `ClientToolsOptions` given.
 */
export type TinyHonoOptions<E extends Env = BlankEnv> =
  & HonoOptions<E>
  & ClientToolsOptions
  & { tools?: "core" };

class TinyHono<E extends Env = BlankEnv> extends HonoBase<E> {
  constructor(options: TinyHonoOptions<E> = {} as TinyHonoOptions<E>) {
    const {
      tools,
      csp,
      serveStatic,
      generatedFilenameHashLength,
      generatedHandlerHashLength,
      generatedStyleHashLength,
      ...honoOptions
    } = options;
    super(honoOptions as HonoOptions<E>);
    if (tools) {
      for (
        const middleware of createCoreMiddleware({
          csp,
          serveStatic,
          generatedFilenameHashLength,
          generatedHandlerHashLength,
          generatedStyleHashLength,
        })
      ) this.use(middleware);
    }
  }
}

/**
 * Runs the handlers named by the element's `tt-handler-<event.type>` attribute.
 * Loaded bundles register themselves on `globalThis.handlers`, so their
 * handlers run synchronously during dispatch (needed for `preventDefault()`,
 * `NavigateEvent.intercept()` and the like). A bundle that has not loaded yet
 * is imported, and its handler runs once it has. Handlers run in the order
 * listed: once one waits for its bundle, the ones after it wait too.
 *
 * A reference may name signals for its handler, `<bundle>.<handler>(<bundle>.<signal>,...)`
 * (`fn.signals.add(signal.count)`, `fn.recalculate(signal.total)`): each is
 * its bundle's member of that name, inside a root of its collection that
 * root's copy, and passed after the event. Every bundle
 * a reference names loads before its handler runs.
 *
 * Inside a root, those copies need the per-root runtime, which a page loads
 * only once it has a root: `tiny.waitForRoots`, which a signal bundle adds
 * (see `rootable` in signals.ts), gives what a handler there waits for.
 */
export function runHandler(
  el: HTMLElement | typeof globalThis,
  e: Event,
) {
  type Bundle = Record<string, (this: unknown, ...args: unknown[]) => unknown>;
  const registered = (name: string): Bundle | undefined =>
    (globalThis as { handlers?: Record<string, Bundle> }).handlers?.[name];
  // Set once a handler has to wait for its bundle; later handlers in the
  // list queue behind it, so they run in the attribute's order.
  let pending: Promise<unknown> | undefined;
  // Bundles imported here, in case one does not register itself.
  const imported: Record<string, Bundle> = {};
  const bundleOf = (name: string) => registered(name) ?? imported[name];
  // What a handler here waits for first: the per-root runtime, inside a root.
  const rootsFor = (signals: boolean) =>
    typeof tiny !== "undefined" && (tiny as {
      waitForRoots?(t: unknown, type: string, s: boolean): Promise<unknown>;
    }).waitForRoots?.(
      el === globalThis ? document.body : el,
      e.type,
      signals,
    );
  for (
    const reference of ((el === globalThis ? document.body : el as HTMLElement)
      .getAttribute("tt-handler-" + e.type) ?? "").split(" ")
  ) {
    const [, name, handler, list] =
      /^(\w+)\.([$\w]+)(?:\((.*)\))?$/.exec(reference) ?? [];
    if (!name) continue;
    const args = list ? list.split(",").map((arg) => arg.split(".")) : [];
    const names = [...new Set([name, ...args.map(([bundle]) => bundle)])];
    // Returns nothing, so a queued handler never waits on an async one.
    const run = () => {
      const bundle = bundleOf(name);
      if (typeof bundle?.[handler] === "function") {
        bundle[handler].call(
          el,
          e,
          ...args.map(([from, name]) => {
            const signal = bundleOf(from)[name] as unknown as {
              forInstance?(element: unknown): unknown;
            };
            return signal.forInstance ? signal.forInstance(el) : signal;
          }),
        );
      } else console.error(`Handler ${reference} not found in its bundle.`);
    };
    if (!pending && names.every(registered) && !rootsFor(args.length > 0)) {
      run();
    } else {
      // Re-checked at run time: an earlier link may have loaded the bundle.
      // Held in a variable so `deno publish` does not rewrite the URL as a
      // package-relative path.
      const load = (bundle: string): Promise<unknown> => {
        const url = `/handlers/${bundle}.js`;
        return bundleOf(bundle)
          ? Promise.resolve()
          : import(url).then((module) => imported[bundle] = module);
      };
      const ready = () =>
        Promise.all(names.map(load)).then(() => rootsFor(args.length > 0));
      pending = (pending ? pending.then(ready) : ready())
        .then(run)
        .catch((error) => console.error(`Handler ${reference} failed:`, error));
    }
  }
}

export type TinyApi = {
  readonly Hono: typeof TinyHono;
  readonly Handlers: typeof Handlers;
  readonly Constants: typeof Constants;
  readonly Signals: typeof Signals;
  readonly Templates: typeof Templates;
  readonly runHandler: typeof runHandler;
  /** Defines a custom tag as a lifecycle element; in the browser, part of the lifecycle runtime. */
  readonly defineLifecycleElement: typeof defineLifecycleElement;
  readonly Styles: typeof Styles;
  readonly css: typeof css;
  readonly imports: typeof imports;
  readonly Components: typeof Components;
  /**
   * This API with `sourceFileUrl` given to every `Handlers`, `Signals`,
   * `Styles` and `Templates`: `const tiny = optimized(import.meta.url)`.
   */
  readonly optimized: (sourceFileUrl: string | URL) => TinyApi;
  readonly middleware: {
    readonly core: (options?: ClientToolsOptions) => MiddlewareHandler[];
    readonly layout: (component: RouteLayoutComponent) => MiddlewareHandler;
    readonly partialLayout: (
      component: RouteLayoutComponent,
    ) => MiddlewareHandler;
  };
};

/**
 * `tiny` for one source file: `const tiny = optimized(import.meta.url)` at
 * the top of a file gives its `Handlers`, `Signals`, `Styles` and
 * `Templates` that file, so `--lazy` builds can tie their generated files to
 * it. Use it in place of passing `import.meta.url` to each collection, which
 * is deprecated.
 */
export function optimized(sourceFileUrl: string | URL): TinyApi {
  return { ...tiny, ...sourcedCollections(sourceFileUrl) };
}

/**
 * The package's API: `tiny.Hono`, the `Handlers`, `Signals`, `Styles` and
 * `Templates` collections, `imports`, components and middleware.
 */
export const tiny: TinyApi = {
  Hono: TinyHono,
  Handlers,
  Constants,
  Signals,
  Templates,
  Styles,
  css,
  imports,
  Components,
  optimized,
  runHandler,
  defineLifecycleElement,
  middleware: {
    core: createCoreMiddleware,
    layout: (component) => createRouteLayout(component, false),
    partialLayout: (component) => createRouteLayout(component, true),
  },
};
