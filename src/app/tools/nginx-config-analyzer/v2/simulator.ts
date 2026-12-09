// simulator.ts — NGINX request flow simulator
//
// Follows the order NGINX itself handles a request in:
//  1. listen       servers that listen on the request's port (scheme default or host:port)
//  2. server_name  exact name → longest leading wildcard (*.a.com, .a.com) → longest
//                  trailing wildcard (www.*) → first matching regex in file order →
//                  the port's default_server, or the first server listening on it
//  3. server-level rewrite module directives (return, rewrite, if, set, break), in order
//  4. location     exact (=) → longest prefix; ^~ stops there → nested locations of that
//                  prefix → regex locations in file order → the longest prefix
//  5. location-level rewrite directives; a changed URI (rewrite without flag or `last`)
//                  restarts step 4, at most 10 times
//  6. access (internal, limit_except, allow/deny) and the content handler
//                  (proxy_pass and friends, try_files, root/alias)
//
// It cannot see the file system, the client address or request headers other than Host,
// so results that depend on them are reported with lower confidence.

import type {
  SimulatorRequest,
  SimulatorResult,
  NginxBlock,
  NginxDirective,
  MatchConfidence,
  ParseResult,
} from "./types.ts";
import {
  getServerBlocks,
  getDirectives,
  getChildBlocks,
  getEffectiveHeaders,
  getUpstreamBlocks,
  findInheritedDirective,
} from "./parser.ts";

// ─── CONTEXT ──────────────────────────────────────────────────────────────────

interface Ctx {
  scheme:      "http" | "https";
  host:        string;   // lowercased, no port
  hostHeader:  string;   // as typed
  port:        number;
  method:      string;
  requestUri:  string;   // raw target, query included
  uri:         string;   // normalized path, changes with rewrites
  args:        string;
  uriChanged:  boolean;
  captures:    string[];
  vars:        Record<string, string>;
  serverName:  string;
  steps:       string[];
  warnings:    string[];
  confidence:  MatchConfidence;
}

const RANK: Record<MatchConfidence, number> = { definite: 2, probable: 1, uncertain: 0 };

function lower(ctx: Ctx, to: MatchConfidence): void {
  if (RANK[to] < RANK[ctx.confidence]) ctx.confidence = to;
}

function warn(ctx: Ctx, message: string, to: MatchConfidence = "probable"): void {
  if (!ctx.warnings.includes(message)) ctx.warnings.push(message);
  lower(ctx, to);
}

function at(x: { file: string; line: number }): string {
  return x.file ? `${x.file}:${x.line}` : `line ${x.line}`;
}

export function unquote(s: string): string {
  if (s.length >= 2 && (s[0] === '"' || s[0] === "'") && s[s.length - 1] === s[0]) {
    return s.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return s;
}

/** NGINX normalizes the path before matching: percent-decoding, merged slashes, . and .. */
export function normalizeUri(raw: string): string | null {
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { /* keep malformed escapes as typed */ }
  decoded = decoded.replace(/\/{2,}/g, "/");
  const parts = decoded.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    const last = i === parts.length - 1;
    if (seg === ".") { if (last) out.push(""); continue; }
    if (seg === "..") {
      if (out.length === 0) return null;   // above the root: NGINX answers 400
      out.pop();
      if (last) out.push("");
      continue;
    }
    out.push(seg);
  }
  return "/" + out.join("/");
}

function createCtx(req: SimulatorRequest): Ctx {
  const hostHeader = req.host.trim();
  const hm = hostHeader.match(/^(\[[^\]]+\]|[^:]*)(?::(\d+))?$/);
  const host = (hm?.[1] ?? hostHeader).toLowerCase().replace(/\.$/, "");
  const port = hm?.[2] ? Number(hm[2]) : req.scheme === "https" ? 443 : 80;

  let target = req.path.trim() || "/";
  if (!target.startsWith("/")) target = "/" + target;
  const q = target.indexOf("?");
  const rawPath = q >= 0 ? target.slice(0, q) : target;
  const args = q >= 0 ? target.slice(q + 1) : "";

  return {
    scheme: req.scheme, host, hostHeader, port,
    method: (req.method || "GET").toUpperCase(),
    requestUri: target,
    uri: normalizeUri(rawPath) ?? rawPath,
    args, uriChanged: false, captures: [], vars: {}, serverName: "",
    steps: [], warnings: [], confidence: "definite",
  };
}

// ─── VARIABLES ────────────────────────────────────────────────────────────────

function lookupVar(name: string, ctx: Ctx): string | undefined {
  if (name in ctx.vars) return ctx.vars[name];
  switch (name) {
    case "scheme":         return ctx.scheme;
    case "host":           return ctx.host || ctx.serverName;
    case "http_host":      return ctx.hostHeader;
    case "server_port":    return String(ctx.port);
    case "request_uri":    return ctx.requestUri;
    case "uri":
    case "document_uri":   return ctx.uri;
    case "args":
    case "query_string":   return ctx.args;
    case "is_args":        return ctx.args ? "?" : "";
    case "request_method": return ctx.method;
    case "server_name":    return ctx.serverName;
  }
  if (name.startsWith("arg_")) {
    for (const pair of ctx.args.split("&")) {
      const [k, v = ""] = pair.split("=");
      if (k === name.slice(4)) return v;
    }
    return "";
  }
  return undefined;
}

/** Substitute $var, ${var} and $1..$9; unknown variables stay as typed */
function subst(text: string, ctx: Ctx, unknown?: Set<string>): string {
  return unquote(text).replace(/\$(?:\{(\w+)\}|(\d)|(\w+))/g, (all, braced, digit, plain) => {
    if (digit !== undefined) return ctx.captures[Number(digit)] ?? "";
    const name = (braced ?? plain) as string;
    const v = lookupVar(name, ctx);
    if (v === undefined) { unknown?.add(name); return all; }
    return v;
  });
}

function substOrWarn(text: string, ctx: Ctx): string {
  const unknown = new Set<string>();
  const out = subst(text, ctx, unknown);
  if (unknown.size > 0) {
    warn(ctx, `Value depends on ${[...unknown].map((v) => "$" + v).join(", ")}, which the simulator cannot know.`);
  }
  return out;
}

function setCaptures(ctx: Ctx, m: RegExpExecArray): void {
  ctx.captures = Array.from(m, (c) => c ?? "");
  for (const [k, v] of Object.entries(m.groups ?? {})) ctx.vars[k] = v ?? "";
}

/** PCRE pattern → JS RegExp. Returns null (and warns) when JS cannot compile it */
function toRegex(pattern: string, caseless: boolean, ctx: Ctx): RegExp | null {
  let p = unquote(pattern).replace(/\(\?P</g, "(?<");
  let flags = caseless ? "i" : "";
  if (p.startsWith("(?i)")) { p = p.slice(4); flags = "i"; }
  try {
    return new RegExp(p, flags);
  } catch {
    warn(ctx, `Regex ${pattern} uses PCRE syntax the simulator cannot run; it was treated as not matching.`, "uncertain");
    return null;
  }
}

// ─── SERVER SELECTION ─────────────────────────────────────────────────────────

interface Listen {
  addr:          string;
  port:          number | null;   // null for unix sockets
  ssl:           boolean;
  quic:          boolean;
  defaultServer: boolean;
  raw:           string;
}

interface ServerInfo {
  block:   NginxBlock;
  listens: Listen[];
  names:   string[];
}

function parseListen(d: NginxDirective): Listen {
  const first = unquote(d.values[0] ?? "");
  const params = d.values.slice(1).map((v) => v.toLowerCase());
  let addr = "*";
  let port: number | null = 80;
  let m: RegExpMatchArray | null;
  if (first.startsWith("unix:")) port = null;
  else if (/^\d+$/.test(first)) port = Number(first);
  else if ((m = first.match(/^(\[[^\]]*\]|[^:[\]]+):(\d+)$/))) { addr = m[1]; port = Number(m[2]); }
  else addr = first;   // address only: port 80
  return {
    addr, port,
    ssl:  params.includes("ssl"),
    quic: params.includes("quic"),
    defaultServer: params.includes("default_server") || params.includes("default"),
    raw: d.rawValue,
  };
}

function serverInfo(block: NginxBlock): ServerInfo {
  const listenDirs = getDirectives(block, "listen");
  const listens = listenDirs.length > 0
    ? listenDirs.map(parseListen)
    : [{ addr: "*", port: 80, ssl: false, quic: false, defaultServer: false, raw: "80 (no listen directive)" }];
  const names = getDirectives(block, "server_name").flatMap((d) => d.values.map(unquote));
  return { block, listens, names: names.length > 0 ? names : [""] };
}

function tcpListen(s: ServerInfo, port: number): Listen | undefined {
  return s.listens.find((l) => l.port === port && !l.quic);
}

function matchServerName(servers: ServerInfo[], host: string, ctx: Ctx): { server: ServerInfo; how: string } | null {
  for (const s of servers) {
    for (const n of s.names) {
      if (!n.startsWith("~") && !n.includes("*") && !n.startsWith(".") && n.toLowerCase() === host) {
        return { server: s, how: `exact server_name "${n}"` };
      }
    }
  }

  let best: { server: ServerInfo; how: string; len: number } | null = null;
  for (const s of servers) {
    for (const n of s.names) {
      const ln = n.toLowerCase();
      let len = -1;
      if (ln.startsWith("*.")) {
        const suffix = ln.slice(1);
        if (host.endsWith(suffix) && host.length > suffix.length) len = suffix.length;
      } else if (ln.startsWith(".")) {
        if (host === ln.slice(1) || host.endsWith(ln)) len = ln.length;
      }
      if (len > (best?.len ?? -1)) best = { server: s, how: `wildcard server_name "${n}"`, len };
    }
  }
  if (best) return best;

  for (const s of servers) {
    for (const n of s.names) {
      const ln = n.toLowerCase();
      if (!ln.endsWith(".*")) continue;
      const prefix = ln.slice(0, -1);
      if (host.startsWith(prefix) && host.length > prefix.length && prefix.length > (best?.len ?? -1)) {
        best = { server: s, how: `wildcard server_name "${n}"`, len: prefix.length };
      }
    }
  }
  if (best) return best;

  for (const s of servers) {
    for (const n of s.names) {
      if (!n.startsWith("~")) continue;
      const re = toRegex(n.slice(1), true, ctx);
      const m = re?.exec(host);
      if (m) {
        setCaptures(ctx, m);
        return { server: s, how: `regex server_name "${n}"` };
      }
    }
  }
  return null;
}

// ─── REWRITE MODULE ───────────────────────────────────────────────────────────

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

type Phase =
  | { kind: "continue" }
  | { kind: "last" }
  | { kind: "break" }
  | { kind: "respond"; status: number; redirect?: string; body?: string };

function absolute(url: string, ctx: Ctx): string {
  if (!url.startsWith("/")) return url;
  const defaultPort = ctx.scheme === "https" ? 443 : 80;
  const port = ctx.port === defaultPort ? "" : `:${ctx.port}`;
  return `${ctx.scheme}://${ctx.host || ctx.serverName}${port}${url}`;
}

function handleReturn(d: NginxDirective, ctx: Ctx): Phase {
  const vals = d.values;
  let status = 302;
  let arg: string | undefined;
  if (/^\d{3}$/.test(vals[0] ?? "")) { status = Number(vals[0]); arg = vals[1]; }
  else arg = vals[0];

  if (REDIRECT_CODES.has(status) && arg !== undefined) {
    const url = absolute(substOrWarn(arg, ctx), ctx);
    ctx.steps.push(`return ${d.rawValue} (${at(d)}) → ${status} redirect to ${url}`);
    return { kind: "respond", status, redirect: url };
  }
  if (status === 444) {
    ctx.steps.push(`return 444 (${at(d)}) → connection closed without a response`);
    return { kind: "respond", status };
  }
  const body = arg !== undefined ? substOrWarn(arg, ctx) : undefined;
  ctx.steps.push(`return ${d.rawValue} (${at(d)}) → ${status}${body ? ` with body "${body}"` : ""}`);
  return { kind: "respond", status, body };
}

/** Apply a rewrite replacement's query-string rules to the current args */
function splitReplacement(replacement: string, ctx: Ctx): { path: string; args: string } {
  if (replacement.endsWith("?")) return { path: replacement.slice(0, -1), args: "" };
  const q = replacement.indexOf("?");
  if (q >= 0) {
    const own = replacement.slice(q + 1);
    return { path: replacement.slice(0, q), args: ctx.args ? `${own}&${ctx.args}` : own };
  }
  return { path: replacement, args: ctx.args };
}

function handleRewrite(d: NginxDirective, ctx: Ctx): Phase {
  const [pattern, replacement, flag = ""] = d.values;
  if (pattern === undefined || replacement === undefined) return { kind: "continue" };
  const re = toRegex(pattern, false, ctx);
  const m = re?.exec(ctx.uri);
  if (!m) return { kind: "continue" };
  setCaptures(ctx, m);

  const target = substOrWarn(replacement, ctx);
  const { path, args } = splitReplacement(target, ctx);
  const f = flag.toLowerCase();
  const external = /^(https?:\/\/)/i.test(target) || /^\$scheme/.test(unquote(replacement));

  if (external || f === "redirect" || f === "permanent") {
    const status = f === "permanent" ? 301 : 302;
    const url = absolute(args ? `${path}?${args}` : path, ctx);
    ctx.steps.push(`rewrite ${pattern} (${at(d)}) → ${status} redirect to ${url}`);
    return { kind: "respond", status, redirect: url };
  }

  ctx.uri = path;
  ctx.args = args;
  ctx.uriChanged = true;
  ctx.steps.push(`rewrite ${pattern} (${at(d)}) → URI is now ${path}${args ? "?" + args : ""}${f ? ` [${f}]` : ""}`);
  if (f === "last") return { kind: "last" };
  if (f === "break") return { kind: "break" };
  return { kind: "continue" };
}

/** Evaluate an `if (...)` condition: true, false, or null when it depends on unknown state */
function evalIf(raw: string, ctx: Ctx): boolean | null {
  const expr = raw.trim().replace(/^\(\s*/, "").replace(/\s*\)$/, "");
  const m = expr.match(/^(\$\{?\w+\}?)\s*(!?~\*?|!?=)\s*(.+)$/);
  if (m) {
    const unknown = new Set<string>();
    const left = subst(m[1], ctx, unknown);
    if (unknown.size > 0) return null;
    const op = m[2];
    if (op === "=" || op === "!=") {
      const right = subst(m[3].trim(), ctx, unknown);
      if (unknown.size > 0) return null;
      return (left === right) === (op === "=");
    }
    const re = toRegex(m[3].trim(), op.endsWith("*"), ctx);
    if (!re) return null;
    const hit = re.exec(left);
    if (hit && !op.startsWith("!")) setCaptures(ctx, hit);
    return Boolean(hit) !== op.startsWith("!");
  }
  const bare = expr.match(/^\$\{?(\w+)\}?$/);
  if (bare) {
    const v = lookupVar(bare[1], ctx);
    if (v === undefined) return null;
    return v !== "" && v !== "0";
  }
  return null;   // -f, -d, -e, -x: file system checks
}

/**
 * Run return / rewrite / if / set / break of one block in file order, as the
 * rewrite module does. `ifBlock` is the last `if` whose condition held: in a
 * location its configuration takes over for the request.
 */
function runRewrite(block: NginxBlock, ctx: Ctx): { phase: Phase; ifBlock?: NginxBlock } {
  let ifBlock: NginxBlock | undefined;
  for (const d of block.directives) {
    const name = d.name.toLowerCase();
    if (name === "return") return { phase: handleReturn(d, ctx), ifBlock };
    if (name === "rewrite") {
      const p = handleRewrite(d, ctx);
      if (p.kind !== "continue") return { phase: p, ifBlock };
    } else if (name === "set") {
      const varName = (d.values[0] ?? "").replace(/^\$/, "");
      if (varName) ctx.vars[varName] = subst(d.values[1] ?? "", ctx);
    } else if (name === "break") {
      ctx.steps.push(`break (${at(d)}) → stop rewrite processing`);
      return { phase: { kind: "break" }, ifBlock };
    } else if (name === "if" && d.block) {
      const result = evalIf(d.rawValue, ctx);
      if (result === null) {
        warn(ctx, `if ${d.rawValue} (${at(d)}) depends on something the simulator cannot see; it was treated as false.`);
        continue;
      }
      ctx.steps.push(`if ${d.rawValue} (${at(d)}) is ${result}`);
      if (!result) continue;
      ifBlock = d.block;
      const inner = runRewrite(d.block, ctx);
      if (inner.phase.kind !== "continue") return { phase: inner.phase, ifBlock };
    }
  }
  return { phase: { kind: "continue" }, ifBlock };
}

// ─── LOCATION SEARCH ──────────────────────────────────────────────────────────

type Modifier = "=" | "^~" | "~" | "~*" | "" | "@";

interface Loc {
  block:    NginxBlock;
  modifier: Modifier;
  pattern:  string;
}

const PASS_DIRECTIVES = ["proxy_pass", "fastcgi_pass", "uwsgi_pass", "scgi_pass", "grpc_pass", "memcached_pass"];

function parseLocation(block: NginxBlock): Loc {
  const raw = block.contextLabel.replace(/^location\s*/, "").trim();
  if (raw.startsWith("@")) return { block, modifier: "@", pattern: raw };
  const m = raw.match(/^(=|\^~|~\*|~)\s*([\s\S]*)$/);
  if (m) return { block, modifier: m[1] as Modifier, pattern: unquote(m[2].trim()) };
  return { block, modifier: "", pattern: unquote(raw) };
}

function hasPass(block: NginxBlock): boolean {
  return PASS_DIRECTIVES.some((n) => getDirectives(block, n).length > 0);
}

function label(loc: Loc): string {
  return `location ${loc.modifier ? loc.modifier + " " : ""}${loc.pattern}`;
}

type Found =
  | { kind: "exact" | "regex" | "prefix"; loc: Loc }
  | { kind: "none" }
  | { kind: "slash-redirect"; loc: Loc };

/** ngx_http_core_find_location: static tree, nested locations, then regexes */
function findLocation(container: NginxBlock, uri: string, ctx: Ctx): Found {
  const locs = getChildBlocks(container, "location").map(parseLocation).filter((l) => l.modifier !== "@");

  const exact = locs.find((l) => l.modifier === "=" && l.pattern === uri);
  if (exact) return { kind: "exact", loc: exact };

  // A prefix location "/app/" with a *_pass answers "/app" with a 301 to "/app/"
  const slash = locs.find((l) => (l.modifier === "" || l.modifier === "^~") && l.pattern === uri + "/" && hasPass(l.block));
  if (slash) return { kind: "slash-redirect", loc: slash };

  let best: Loc | null = null;
  for (const l of locs) {
    if ((l.modifier === "" || l.modifier === "^~") && uri.startsWith(l.pattern)) {
      if (!best || l.pattern.length > best.pattern.length) best = l;
    }
  }

  let selected: Found = best ? { kind: "prefix", loc: best } : { kind: "none" };
  if (best && getChildBlocks(best.block, "location").length > 0) {
    const inner = findLocation(best.block, uri, ctx);
    if (inner.kind === "exact" || inner.kind === "regex" || inner.kind === "slash-redirect") return inner;
    if (inner.kind === "prefix") selected = inner;
  }
  if (best?.modifier === "^~") return selected;

  for (const l of locs) {
    if (l.modifier !== "~" && l.modifier !== "~*") continue;
    const re = toRegex(l.pattern, l.modifier === "~*", ctx);
    const m = re?.exec(uri);
    if (!m) continue;
    setCaptures(ctx, m);
    if (getChildBlocks(l.block, "location").length > 0) {
      const inner = findLocation(l.block, uri, ctx);
      if (inner.kind === "exact" || inner.kind === "regex" || inner.kind === "prefix") return { kind: "regex", loc: inner.loc };
      if (inner.kind === "slash-redirect") return inner;
    }
    return { kind: "regex", loc: l };
  }
  return selected;
}

function describeFound(found: Found): string {
  switch (found.kind) {
    case "exact":  return `Exact match ${label(found.loc)} (${at(found.loc.block)})`;
    case "regex":  return `Regex match ${label(found.loc)} (${at(found.loc.block)}), first regex in file order`;
    case "prefix": return `Longest prefix ${label(found.loc)} (${at(found.loc.block)})${found.loc.modifier === "^~" ? ", ^~ skips regex locations" : ", no regex location matched"}`;
    default:       return "No location matched";
  }
}

// ─── ACCESS PHASE ─────────────────────────────────────────────────────────────

/** allow/deny are inherited only by levels that declare none of their own */
function accessRules(block: NginxBlock): NginxDirective[] {
  let current: NginxBlock | undefined = block;
  while (current) {
    const rules = current.directives.filter((d) => {
      const n = d.name.toLowerCase();
      return n === "allow" || n === "deny";
    });
    if (rules.length > 0) return rules;
    current = current.parent;
  }
  return [];
}

/** Returns 403 when the rules deny every client, undefined when access is open or IP-dependent */
function checkAccess(rules: NginxDirective[], where: string, ctx: Ctx): number | undefined {
  if (rules.length === 0) return undefined;
  const first = rules[0];
  const target = (first.values[0] ?? "").toLowerCase();
  if (target === "all") {
    if (first.name.toLowerCase() === "deny") {
      ctx.steps.push(`deny all (${at(first)}) ${where} → 403 Forbidden`);
      return 403;
    }
    return undefined;
  }
  warn(ctx, `Access ${where} depends on the client address (${rules.map((r) => `${r.name} ${r.rawValue}`).join("; ")}).`);
  return undefined;
}

// ─── CONTENT PHASE ────────────────────────────────────────────────────────────

interface Content {
  outcome:          string;
  status?:          number;
  proxyPass?:       string;
  upstreamUri?:     string;
  upstreamServers?: string[];
  staticPath?:      string;
  redirect?:        string;
}

function upstreamServers(root: NginxBlock, hostPart: string): string[] | undefined {
  const name = hostPart.replace(/:\d+$/, "");
  const up = getUpstreamBlocks(root).find((u) => u.contextLabel.replace(/^upstream\s+/, "").trim() === name);
  return up ? getDirectives(up, "server").map((d) => d.rawValue) : undefined;
}

function proxyContent(d: NginxDirective, loc: Loc | null, ctx: Ctx, root: NginxBlock, rewriteBreak: boolean): Content {
  const raw = d.rawValue;
  const name = d.name.toLowerCase();
  const query = ctx.args ? `?${ctx.args}` : "";
  const result: Content = { outcome: `Passed to ${name} ${raw}`, proxyPass: raw };

  if (raw.includes("$")) {
    warn(ctx, `${name} uses variables, so the upstream and URI are only known at run time.`, "uncertain");
    return result;
  }
  if (name !== "proxy_pass" && name !== "grpc_pass") {
    result.outcome = `Passed to ${name} ${raw} with URI ${ctx.uri}${query}`;
    result.upstreamUri = ctx.uri + query;
    return result;
  }

  const m = unquote(raw).match(/^([a-z]+:\/\/)([^/]+)(\/.*)?$/i);
  if (!m) return result;
  const [, scheme, hostPart, uriPart] = m;
  result.upstreamServers = upstreamServers(root, hostPart);

  let upstreamUri: string;
  if (uriPart === undefined) {
    upstreamUri = ctx.uriChanged ? ctx.uri + query : ctx.requestUri;
    ctx.steps.push(`proxy_pass has no URI part → ${ctx.uriChanged ? "the rewritten" : "the original"} request URI is sent unchanged`);
  } else if (rewriteBreak) {
    upstreamUri = ctx.uri + query;
    ctx.steps.push(`URI was rewritten with break → the URI part "${uriPart}" of proxy_pass is ignored`);
  } else if (!loc || loc.modifier === "~" || loc.modifier === "~*" || loc.modifier === "@") {
    warn(ctx, `proxy_pass with a URI part ("${uriPart}") is not allowed in a regex or named location; nginx -t rejects this config.`, "uncertain");
    upstreamUri = uriPart;
  } else {
    upstreamUri = uriPart + ctx.uri.slice(loc.pattern.length) + query;
    ctx.steps.push(`proxy_pass has URI part "${uriPart}" → it replaces the matched prefix "${loc.pattern}"`);
  }
  result.upstreamUri = upstreamUri;
  result.outcome = `Proxied to ${scheme}${hostPart} as ${upstreamUri}`;
  return result;
}

function staticContent(block: NginxBlock, loc: Loc | null, uri: string, ctx: Ctx): Content {
  const alias = loc ? getDirectives(loc.block, "alias")[0] : undefined;
  let base: string;
  let path: string;
  if (alias && loc) {
    base = substOrWarn(alias.values[0] ?? "", ctx);
    path = loc.modifier === "~" || loc.modifier === "~*" ? base : base + uri.slice(loc.pattern.length);
  } else {
    const root = findInheritedDirective(block, "root");
    base = root ? substOrWarn(root.values[0] ?? "", ctx) : "html";
    if (!root) ctx.steps.push("No root directive → NGINX uses its built-in default root \"html\" under the install prefix");
    path = base.replace(/\/$/, "") + uri;
  }

  if (path.endsWith("/")) {
    const index = findInheritedDirective(block, "index")?.values.map(unquote) ?? ["index.html"];
    const autoindex = findInheritedDirective(block, "autoindex")?.values[0]?.toLowerCase() === "on";
    return {
      outcome: `Serves ${index.map((i) => path + i).join(" or ")}${autoindex ? ", else a directory listing (autoindex on)" : ", else 403"}`,
      staticPath: path + index[0],
    };
  }
  return { outcome: `Serves the file ${path} (404 if it does not exist)`, staticPath: path };
}

function namedLocation(server: NginxBlock, name: string): Loc | null {
  const block = getChildBlocks(server, "location").find((b) => b.contextLabel.replace(/^location\s*/, "").trim() === name);
  return block ? parseLocation(block) : null;
}

interface Routed extends Content {
  loc:          Loc | null;
  headersBlock: NginxBlock;
}

function respondOutcome(status: number, redirect?: string, body?: string): string {
  if (redirect) return `${status} redirect to ${redirect}`;
  if (status === 444) return "Connection closed (444)";
  return `${status}${body ? ` "${body}"` : ""}`;
}

/**
 * Location search, location rewrites, access and content for the current URI.
 * `start` skips the search and enters that location directly (named locations).
 */
function route(server: NginxBlock, root: NginxBlock, ctx: Ctx, depth: number, start?: Loc): Routed {
  let loc: Loc | null = null;
  let block: NginxBlock = server;
  let rewriteBreak = false;

  for (let cycle = 0; ; cycle++) {
    if (cycle >= 10) {
      ctx.steps.push("URI changed 10 times → rewrite cycle");
      return { loc, headersBlock: block, status: 500, outcome: "500: rewrite or internal redirection cycle" };
    }
    let found: Found;
    if (start && cycle === 0) {
      found = { kind: "prefix", loc: start };
    } else {
      found = findLocation(server, ctx.uri, ctx);
      if (found.kind === "slash-redirect") {
        const url = absolute(`${ctx.uri}/${ctx.args ? "?" + ctx.args : ""}`, ctx);
        ctx.steps.push(`${label(found.loc)} (${at(found.loc.block)}) has a *_pass and the URI lacks its trailing slash → 301`);
        return { loc: found.loc, headersBlock: server, status: 301, redirect: url, outcome: `301 redirect to ${url}` };
      }
      ctx.steps.push(cycle === 0 && depth === 0 ? describeFound(found) : `Search for ${ctx.uri}: ${describeFound(found)}`);
    }
    if (found.kind === "none") { loc = null; block = server; break; }

    loc = found.loc;
    const before = ctx.uri;
    const r = runRewrite(loc.block, ctx);
    block = r.ifBlock ?? loc.block;
    if (r.phase.kind === "respond") {
      const { status, redirect, body } = r.phase;
      return { loc, headersBlock: block, status, redirect, outcome: respondOutcome(status, redirect, body) };
    }
    if (r.phase.kind === "break") { rewriteBreak = ctx.uri !== before; break; }
    if (r.phase.kind === "last" || ctx.uri !== before) continue;
    break;
  }

  // Access phase
  if (loc && depth === 0 && getDirectives(loc.block, "internal").length > 0) {
    ctx.steps.push(`${label(loc)} is internal → external requests get 404`);
    return { loc, headersBlock: block, status: 404, outcome: "404: location is internal-only" };
  }
  const limit = loc ? getChildBlocks(loc.block, "limit_except")[0] : undefined;
  if (limit) {
    const allowed = limit.contextLabel.replace(/^limit_except\s*/, "").toUpperCase().split(/\s+/);
    if (allowed.includes("GET")) allowed.push("HEAD");
    if (!allowed.includes(ctx.method)) {
      ctx.steps.push(`${ctx.method} is not in limit_except ${allowed.join(" ")} (${at(limit)}) → its access rules apply`);
      const denied = checkAccess(accessRules(limit), "for this method", ctx);
      if (denied) return { loc, headersBlock: block, status: denied, outcome: `${denied} Forbidden: method ${ctx.method} not allowed` };
    }
  }
  const denied = checkAccess(accessRules(block), loc ? `in ${label(loc)}` : "in the server block", ctx);
  if (denied) return { loc, headersBlock: block, status: denied, outcome: `${denied} Forbidden` };
  const auth = findInheritedDirective(block, "auth_basic");
  if (auth && auth.values[0]?.toLowerCase() !== "off") {
    ctx.steps.push(`auth_basic ${auth.rawValue} (${at(auth)}) → 401 unless the client sends valid credentials`);
  }

  return { loc, headersBlock: block, ...content(block, loc, server, root, ctx, rewriteBreak, depth) };
}

function content(
  block: NginxBlock, loc: Loc | null, server: NginxBlock, root: NginxBlock,
  ctx: Ctx, rewriteBreak: boolean, depth: number,
): Content {
  for (const name of PASS_DIRECTIVES) {
    const d = getDirectives(block, name)[0] ?? (loc && block !== loc.block ? getDirectives(loc.block, name)[0] : undefined);
    if (d) return proxyContent(d, loc, ctx, root, rewriteBreak);
  }

  const tryFiles = findInheritedDirective(block, "try_files");
  if (tryFiles && tryFiles.values.length >= 2) {
    const files = tryFiles.values.slice(0, -1).map((f) => subst(f, ctx));
    const fallback = subst(tryFiles.values[tryFiles.values.length - 1], ctx);
    ctx.steps.push(`try_files (${at(tryFiles)}) checks ${files.join(", ")} on disk; the simulator cannot see files`);
    lower(ctx, "probable");
    const first = staticContent(block, loc, files[0], ctx);

    let other: Content;
    if (/^=\d{3}$/.test(fallback)) {
      other = { outcome: `answers ${fallback.slice(1)}`, status: Number(fallback.slice(1)) };
    } else if (depth >= 5) {
      other = { outcome: "500: internal redirection cycle", status: 500 };
    } else if (fallback.startsWith("@")) {
      const named = namedLocation(server, fallback);
      if (!named) {
        other = { outcome: `goes to ${fallback}, which is not defined (500)`, status: 500 };
      } else {
        ctx.steps.push(`If no file exists → named location ${fallback} (${at(named.block)})`);
        other = route(server, root, ctx, depth + 1, named);
      }
    } else {
      const q = fallback.indexOf("?");
      ctx.uri = q >= 0 ? fallback.slice(0, q) : fallback;
      if (q >= 0) ctx.args = fallback.slice(q + 1);
      ctx.uriChanged = true;
      ctx.steps.push(`If no file exists → internal redirect to ${fallback}`);
      other = route(server, root, ctx, depth + 1);
    }
    const { outcome, status, proxyPass, upstreamUri, upstreamServers, redirect } = other;
    return {
      status, proxyPass, upstreamUri, upstreamServers, redirect,
      outcome: `${first.outcome.replace(/ \(404 if it does not exist\)$/, "")} if it exists; otherwise ${outcome.charAt(0).toLowerCase()}${outcome.slice(1)}`,
      staticPath: first.staticPath,
    };
  }

  return staticContent(block, loc, ctx.uri, ctx);
}

// ─── HEADERS ──────────────────────────────────────────────────────────────────

const ADD_HEADER_CODES = new Set([200, 201, 204, 206, 301, 302, 303, 304, 307, 308]);

function headersFor(block: NginxBlock, status: number | undefined): string[] {
  const all = getEffectiveHeaders(block);
  if (status === 444) return [];
  const kept = status === undefined || ADD_HEADER_CODES.has(status)
    ? all
    : all.filter((d) => d.values[d.values.length - 1]?.toLowerCase() === "always");
  return kept.map((d) => `add_header ${d.rawValue}`);
}

// ─── MAIN ─────────────────────────────────────────────────────────────────────

function finish(ctx: Ctx, base: Partial<SimulatorResult> & { outcome: string }): SimulatorResult {
  return {
    matched: true,
    appliedHeaders: [],
    ...base,
    warnings: ctx.warnings,
    matchPath: ctx.steps,
    confidence: ctx.confidence,
  };
}

export function simulateRequest(ast: ParseResult, req: SimulatorRequest): SimulatorResult {
  const ctx = createCtx(req);
  const rawPath = ctx.requestUri.split("?")[0];
  if (normalizeUri(rawPath) === null) {
    ctx.steps.push(`Path ${rawPath} climbs above the root with ".."`);
    return finish(ctx, { matched: false, status: 400, outcome: "400 Bad Request: invalid path" });
  }
  if (ctx.uri !== rawPath) ctx.steps.push(`Normalized path: ${rawPath} → ${ctx.uri}`);

  const servers = getServerBlocks(ast.root).map(serverInfo);
  const onPort = servers.filter((s) => tcpListen(s, ctx.port));
  if (onPort.length === 0) {
    const ports = [...new Set(servers.flatMap((s) => s.listens.map((l) => l.port)).filter((p): p is number => p !== null))];
    ctx.warnings.push(servers.length === 0
      ? "The config has no server blocks."
      : `No server block listens on port ${ctx.port}. Ports in this config: ${ports.join(", ") || "none"}.`);
    lower(ctx, "uncertain");
    return finish(ctx, { matched: false, outcome: `Connection refused: nothing listens on port ${ctx.port}` });
  }

  const specific = onPort.flatMap((s) => s.listens).filter((l) => l.port === ctx.port && !["*", "0.0.0.0", "[::]"].includes(l.addr));
  if (specific.length > 0) {
    warn(ctx, `Some servers listen on a specific address (${[...new Set(specific.map((l) => l.addr))].join(", ")}). NGINX picks servers per address:port; the simulator assumes the request reaches all of them.`);
  }
  ctx.steps.push(`Port ${ctx.port}: ${onPort.length === 1 ? "1 server block listens" : `${onPort.length} server blocks listen`} here`);

  const byName = matchServerName(onPort, ctx.host, ctx);
  let server: ServerInfo;
  if (byName) {
    server = byName.server;
    ctx.steps.push(`Host "${ctx.host}" matches ${byName.how} → server at ${at(server.block)}`);
  } else {
    const def = onPort.find((s) => s.listens.some((l) => l.port === ctx.port && l.defaultServer));
    server = def ?? onPort[0];
    ctx.steps.push(def
      ? `No server_name matches "${ctx.host}" → default_server for port ${ctx.port} (${at(server.block)})`
      : `No server_name matches "${ctx.host}" and no default_server → first server on port ${ctx.port} (${at(server.block)})`);
  }
  ctx.serverName = server.names.find((n) => n && !n.startsWith("~") && !n.includes("*")) ?? "";
  const listen = tcpListen(server, ctx.port)!;
  const base: Partial<SimulatorResult> = {
    matchedServerBlock: server.block,
    serverName: server.names[0] || undefined,
    listenPort: listen.raw,
  };

  const portSsl = onPort.some((s) => s.listens.some((l) => l.port === ctx.port && l.ssl && !l.quic));
  if (ctx.scheme === "http" && portSsl) {
    ctx.steps.push(`Port ${ctx.port} is an ssl listener but the request is plain HTTP`);
    return finish(ctx, { ...base, status: 400, outcome: "400 Bad Request: plain HTTP request sent to HTTPS port" });
  }
  if (ctx.scheme === "https" && !portSsl) {
    warn(ctx, `Port ${ctx.port} has no "ssl" listener, so an HTTPS client fails the TLS handshake.`, "uncertain");
    return finish(ctx, { ...base, outcome: `TLS handshake fails: port ${ctx.port} does not speak TLS` });
  }

  const srv = runRewrite(server.block, ctx);
  if (srv.phase.kind === "respond") {
    const { status, redirect, body } = srv.phase;
    return finish(ctx, {
      ...base, status, redirect,
      outcome: respondOutcome(status, redirect, body),
      appliedHeaders: headersFor(server.block, status),
      finalUri: ctx.uri,
    });
  }

  const { loc, headersBlock, ...c } = route(server.block, ast.root, ctx, 0);
  return finish(ctx, {
    ...base,
    ...c,
    matchedLocation: loc?.block,
    appliedHeaders: headersFor(headersBlock, c.status),
    finalUri: ctx.uri,
  });
}
