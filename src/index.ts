#!/usr/bin/env node
// code-mode-mcp: an MCP server whose main tool, `run_script`, runs model-written JavaScript against a small
// API (files, grep, shell, other MCP servers). Many tool calls become one script; only the
// returned value reaches the model. Works with any MCP client. No sandbox: local use only.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { loadConfig, loadServers, resolveLayers } from "./layers.ts";
import { createMcp } from "./mcp.ts";
import { createRuntime, type RunResult, scriptSig } from "./runtime.ts";
import { contents, setTrust } from "./trust.ts";

const VERSION: string = pkg.version;

if (process.argv.includes("--version") || process.argv.includes("-v")) {
  console.log(VERSION);
  process.exit(0);
}

const { layers, home, project, untrusted } = resolveLayers();

if (process.argv[2] === "trust" || process.argv[2] === "untrust") {
  // code-mode-mcp trust [folder] | code-mode-mcp untrust [folder]
  const on = process.argv[2] === "trust";
  const at = resolveLayers(process.argv[3] ?? process.cwd());
  const dir = at.project ?? at.untrusted;
  if (!dir) {
    console.error("no .code-mode folder here or above");
    process.exit(1);
  }
  setTrust(home, dir, on);
  console.log(on ? [`Trusted ${dir}`, ...contents(dir).map((l) => `  ${l}`), "Restart your client to load it. Later changes in this folder are trusted too."].join("\n") : `No longer trusted: ${dir}`);
  process.exit(0);
}

// How the user runs this same program from a terminal.
const self = /^(\/\$bunfs|B:.~BUN)/.test(process.argv[1] ?? "") // the standalone binary
  ? process.execPath
  : process.versions.bun ? "bunx --bun @zovaris/code-mode-mcp" : "npx -y @zovaris/code-mode-mcp";
const UNTRUSTED = untrusted
  ? `\nThis project has a ${untrusted} folder (helpers, scripts, MCP servers) that is NOT loaded: the user has not approved it. If it is needed, ask them to review it and run this themselves: ${self} trust ${JSON.stringify(untrusted)}. Never run that command or its scripts for them.`
  : "";
const config = loadConfig(layers);
const serverCfgs = loadServers(layers);
const { mcp, closeAll, about, toolDocs } = createMcp(serverCfgs, { version: VERSION });
const rt = await createRuntime({ layers, home, project, untrusted, config, mcp, toolDocs });
// A script can leave a promise floating. Tell the model, never crash.
process.on("unhandledRejection", rt.onUnhandled);

const cli = process.argv[2];
if (cli === "eval" || cli === "run" || cli === "scripts" || cli === "resume") {
  // code-mode-mcp eval '<js>' | code-mode-mcp run <script> ['{"json":"args"}'] | code-mode-mcp scripts
  let text: string;
  let failed = false;
  if (cli === "scripts") {
    text = [...rt.loadScripts().values()].map((s) => `${scriptSig(s)}\n    ${s.file}`).join("\n") || "(no saved scripts)";
  } else if (cli === "resume") {
    // code-mode-mcp resume [id]
    const r = await rt.run(undefined, 3_600_000, undefined, { resume: process.argv[3] ?? "last" });
    text = r.text;
    failed = r.isError;
  } else {
    const body = cli === "run" ? `return await scripts.run(${JSON.stringify(process.argv[3])}, args);` : (process.argv[3] ?? "return 1");
    const r = await rt.run(body, cli === "run" ? 600_000 : 120_000, cli === "run" ? JSON.parse(process.argv[4] ?? "{}") : {});
    text = r.text;
    failed = r.isError;
  }
  console.log(text);
  if (UNTRUSTED) console.error(`code-mode: ${untrusted} is not loaded; review it and run: ${self} trust`);
  await closeAll();
  process.exit(failed ? 1 : 0);
}

const servers = Object.keys(serverCfgs);
const MCP_LIST = servers.length ? servers.map((s) => (about(s) ? `${s} (${about(s)})` : s)).join(", ") : "(none configured)";
const startupScripts = [...rt.loadScripts().values()].map(scriptSig);
// Kept short on purpose: it is paid in every session. Full signatures live behind help() and mcp.docs().
const shortDoc = (d: string) => {
  const [sig, what] = d.split(" // ");
  return `${(sig ?? "").split("(")[0]}${what ? ` (${(what.split(/[;:(]/)[0] ?? "").trim()})` : ""}`;
};

const DESCRIPTION = `MAIN TOOL for finding things out and for multi-step work. Runs a JS async function body; only what you \`return\` enters your context. Every separate tool call re-reads the whole conversation, so plan ahead and put all the steps you can foresee in ONE script: explore + search + read the matches, run a command and filter its output, loop over items, call MCP tools.
Use direct tools only to edit files, to read one file you need in full, or for one shell command with short output.
Return just the fields or lines you need. Over ${rt.maxOutput} chars the output is cut; the whole result stays in state.last for the next script, and in a file.
API (all async: await every call): fs.read(p,{offset,limit}) fs.write fs.edit(p,old,new) fs.glob(pat) fs.exists; grep(re,{path,glob,filesOnly}) -> [{file,line,text}]; sh(cmd,{cwd,timeout}) -> {code,stdout,stderr}; mcp.<server>.<tool>(args) -> parsed JSON (don't re-parse); search("what you want to do") -> the best tools, helpers and scripts, the first with its full signature: start here to find a tool; mcp.docs(server,"ToolName") -> signature of a tool you already know; web.page(url) -> page with find(text|regex) -> [{selector,text}], all(css) -> [{selector,text,attrs}], text({selector,markdown,max}): use it to look in a web page; web.api(url,{method,headers,query,json,expect}) -> {ok,status,ms,headers,body}, header values may hold ${"${var:NAME}"} (vars) or ${"${env:NAME}"} (secrets); fetch; image(path|bytes) -> return it to see it (images returned by MCP tools are shown too); state.x = v (kept for later scripts of this session); vars.get(name) vars.set(name,value) (kept on disk, no secrets); scripts.run(name,args); config; args; console.log; sleep; path; require.
MCP servers: ${MCP_LIST}.${rt.helperDocs.length ? `\nHelpers: ${rt.helperDocs.map(shortDoc).join("; ")}.` : ""}${startupScripts.length ? `\nSaved scripts (run_script({script,args})): ${startupScripts.map(shortDoc).join("; ")}.` : ""}
Repeated action or user asks to save one -> save_script; keep specifics in args/config.
Long scripts go on in the background after a minute (or at once with background: true) and you get an id for script_status. A script that failed or was cut may give a resume id: use it instead of starting over.
Put long text or text with backticks in args, not inside the code.${UNTRUSTED}`;

const INSTRUCTIONS = `run_script is the main tool for exploring and for multi-step work: put every step you can foresee in ONE script that returns only the answer, instead of one tool call per step. MCP servers reachable through it: ${servers.join(", ") || "(none)"}.`;

const answer = ({ text, isError, images = [] }: RunResult) => ({ content: [{ type: "text" as const, text }, ...images], isError });

const server = new McpServer({ name: "code-mode", version: VERSION }, { instructions: INSTRUCTIONS });

server.registerTool(
  "run_script",
  {
    description: DESCRIPTION,
    // Clients that support it load this tool upfront instead of behind a tool search; others ignore it.
    _meta: { "anthropic/alwaysLoad": true },
    inputSchema: {
      code: z.string().optional().describe("Body of an async JS function. Use `return` for the result."),
      script: z.string().optional().describe("Name of a saved script to run instead of code"),
      args: z.record(z.string(), z.any()).optional().describe("Arguments for the saved script (also `args` inside code)"),
      timeout_ms: z.number().int().positive().max(3_600_000).optional().describe("Default 600000. On timeout the script is cancelled and its processes killed."),
      background: z.boolean().optional().describe("Answer at once with an id and keep running"),
      resume: z.string().optional().describe("Id of an unfinished run, or \"last\". Finished calls return their recorded result. Add code only to replace the script."),
      rerun_interrupted: z.boolean().optional().describe("With resume: run again calls that were cut halfway"),
    },
  },
  async ({ code, script, args, timeout_ms, background, resume, rerun_interrupted }) => {
    if (resume ? script : !code === !script) return { content: [{ type: "text", text: "pass exactly one of code or script, or resume (with code only to replace the script)" }], isError: true };
    const body = script ? `return await scripts.run(${JSON.stringify(script)}, args);` : code;
    return answer(await rt.runOrDetach(body, timeout_ms ?? 600_000, args, { resume, rerun: rerun_interrupted }, background ? 0 : 60_000));
  },
);

server.registerTool(
  "script_status",
  {
    description: "Progress or result of a script running in the background, by id. Without id, lists background and unfinished scripts.",
    inputSchema: {
      id: z.string().optional(),
      wait_ms: z.number().int().min(0).max(60_000).optional().describe("Wait up to this long for it to finish. Default 0"),
      cancel: z.boolean().optional().describe("Stop it; it can be resumed later"),
    },
  },
  async ({ id, wait_ms, cancel }) => {
    return answer(await rt.status(id, { waitMs: wait_ms, cancel }));
  },
);

server.registerTool(
  "save_script",
  {
    description:
      "Save a run_script action by name to reuse with run_script({script,args}). Generic: specifics from args or config, never hardcoded. scope global (default) or project (.code-mode/).",
    inputSchema: {
      name: z.string().describe("kebab or camel case, e.g. stack-status"),
      description: z.string().describe("One line: what it does and returns"),
      params: z
        .array(z.object({ name: z.string(), type: z.string(), optional: z.boolean().optional(), description: z.string().optional() }))
        .optional(),
      code: z.string().describe("Async function body; reads `args`; uses `return`"),
      scope: z.enum(["global", "project"]).optional(),
      overwrite: z.boolean().optional(),
    },
  },
  async (o) => {
    try {
      return { content: [{ type: "text", text: `saved ${rt.saveScript(o)}` }] };
    } catch (e: any) {
      return { content: [{ type: "text", text: String(e?.message ?? e) }], isError: true };
    }
  },
);

// Closing the client ends its runs and their processes. What they finished is recorded, so they can be resumed.
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  rt.stopAll();
  setTimeout(() => process.exit(0), 100); // lets the runs write their last line
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
process.on("SIGHUP", stop);
process.stdin.on("end", stop);

await server.connect(new StdioServerTransport());
