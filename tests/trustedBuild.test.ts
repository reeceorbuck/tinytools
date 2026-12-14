/**
 * Production parity: a server started without `--lazy` after a build must
 * only name files that build wrote, and the same files a lazy server names.
 *
 * Each step runs in its own process, as a production start does: the build
 * imports the app trusting the cache the previous build left, then a server
 * process imports it trusting the new one. Regressions this guards against
 * (2026-12-14, tinytools 0.1.57 in production):
 * - a template rendered at build time kept the style names from the old
 *   cache, so the build wrote a bundle the server never asked for;
 * - object-form handlers referencing a deferred `tiny.Signals` collection
 *   hashed their name before those signals were defined, and the trusted
 *   server kept that name.
 */
import { assertEquals } from "@std/assert";

const directory = "./.test-build-output/trusted-parity";

const appSource = (greeting: string) =>
  `/** @jsxRuntime automatic */
/** @jsxImportSource @tinytools/hono-tools */
import { Handlers, imports, Signals, Templates } from "../../clientTools.ts";
import { buttonStyles } from "./button.ts";
// The library's own collections (Popover, Tooltip, DatePicker, ...).
import { CounterComponents } from "../../components/library/mod.ts";

// A template holding a component instance: its markup carries link ids.
export const counterTemplates = new Templates(import.meta.url, {
  counter: async () => {
    const { component } = await imports(CounterComponents);
    const counter = component.instance();
    return <counter.CounterDisplay />;
  },
});

export const rowTemplates = new Templates(import.meta.url, {
  row: async () => {
    const { styled } = await imports(buttonStyles);
    return <button class={styled.button}>${greeting}</button>;
  },
});

export const panelSignals = new Signals(import.meta.url, ({ Signal }) => ({
  open: new Signal(false),
}));

export const panelTools = new Handlers(import.meta.url, {
  close() {
    // @ts-ignore: a bare reference to a signal of this file
    open.value = false;
  },
});
`;

const buttonSource = (color: string) =>
  `import { Styles } from "../../clientTools.ts";
export const buttonStyles = new Styles(import.meta.url, {
  button: "color: ${color};",
});
`;

const buildScript = `import "./app.tsx";
import { buildScriptFiles } from "../../build.ts";
await buildScriptFiles();
`;

/** Import the app as a server does, and report what it would serve. */
const serverScript = `import "./app.tsx";
import { checkTrustedBuild } from "../../build.ts";
const result = await checkTrustedBuild();
console.log("RESULT " + JSON.stringify(result));
`;

/** Serve one page through the core middleware, as a production server does. */
const appServerScript = `/** @jsxRuntime automatic */
/** @jsxImportSource @tinytools/hono-tools */
import { panelTools } from "./app.tsx";
import { cache } from "../../clientTools.ts";
import { tiny } from "../../mod.ts";
async function Panel() {
  const { fn } = await tiny.imports(panelTools);
  return <button type="button" onClick={fn.close}>Close</button>;
}
const app = new tiny.Hono({ tools: "core" });
app.get("/", (context) => context.render(<Panel />));
const html = await (await app.request("/")).text();
const names = [...new Set(html.match(/app_[0-9a-f]{5}/g))];
const exist = await Promise.all(
  names.map((name) =>
    Deno.stat(\`public/handlers/\${name}.js\`).then(() => true, () => false)
  ),
);
console.log("PAGE " + JSON.stringify({ trusted: cache.trustCache, names, exist }));
`;

async function run(script: string, ...args: string[]) {
  const result = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-lock", "-A", script, ...args],
    cwd: directory,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const output = new TextDecoder().decode(result.stdout) +
    new TextDecoder().decode(result.stderr);
  assertEquals(result.code, 0, output);
  return output;
}

async function serve(...args: string[]) {
  const output = await run("server.ts", ...args);
  const line = output.split("\n").find((line) => line.startsWith("RESULT "));
  if (!line) throw new Error(`no result in:\n${output}`);
  return JSON.parse(line.slice("RESULT ".length)) as {
    trusted: boolean;
    handlers: string[];
    styles: string[];
    missing: string[];
  };
}

Deno.test({
  name:
    "a trusted server after a build names only files the build wrote, as a lazy server does",
  async fn() {
    await Deno.remove(directory, { recursive: true }).catch(() => {});
    await Deno.mkdir(directory, { recursive: true });
    try {
      await Deno.writeTextFile(`${directory}/build.ts`, buildScript);
      await Deno.writeTextFile(`${directory}/server.ts`, serverScript);
      await Deno.writeTextFile(`${directory}/button.ts`, buttonSource("red"));
      await Deno.writeTextFile(`${directory}/app.tsx`, appSource("Go"));
      // No cache yet: the first build falls back to lazy mode.
      await run("build.ts");
      const first = await serve();
      assertEquals(first.trusted, true);
      assertEquals(first.missing, []);

      // An edit to a style a template renders, then a production start:
      // the build trusts the cache the first build left.
      await Deno.writeTextFile(`${directory}/button.ts`, buttonSource("blue"));
      const output = await run("build.ts");
      assertEquals(output.includes("prod mode active"), true, output);
      const trusted = await serve();
      assertEquals(trusted.trusted, true);
      assertEquals(trusted.missing, []);

      // A lazy server (as in development) names exactly the same files.
      const lazy = await serve("--lazy");
      assertEquals(lazy.trusted, false);
      assertEquals(trusted.handlers, lazy.handlers);
      assertEquals(trusted.styles, lazy.styles);

      // A server whose build is missing a file it names falls back to
      // lazy mode instead of serving pages that reference it.
      const [name] = trusted.handlers.filter((name) => name.startsWith("app_"));
      await Deno.remove(`${directory}/public/handlers/${name}.js`);
      const broken = await serve();
      assertEquals(broken.missing, [`handlers/${name}.js`]);
      await Deno.writeTextFile(
        `${directory}/app-server.tsx`,
        appServerScript,
      );
      const page = await run("app-server.tsx");
      assertEquals(
        page.includes("The build does not match this server"),
        true,
        page,
      );
      const pageLine = page.split("\n").find((line) =>
        line.startsWith("PAGE ")
      )!;
      const served = JSON.parse(pageLine.slice("PAGE ".length));
      assertEquals(served.trusted, false);
      assertEquals(served.names.length > 0, true, pageLine);
      assertEquals(served.exist.every(Boolean), true, pageLine);
    } finally {
      if (!Deno.env.get("KEEP_FIXTURE")) {
        await Deno.remove(directory, { recursive: true }).catch(() => {});
      }
    }
  },
  sanitizeOps: false,
  sanitizeResources: false,
});
