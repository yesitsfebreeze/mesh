#!/usr/bin/env node
// Standalone stdio MCP server for the mesh. Reads newline-delimited JSON-RPC
// from stdin, dispatches to the eight coordination verbs (+ gc), and writes
// responses to stdout. State lives in `.mesh/` under the project (override with
// MESH_DIR).

import { createInterface } from "node:readline";
import { join } from "node:path";
import { Mesh, MeshError } from "../src/mesh.mjs";
import { TOOLS, VERBS } from "../src/tools.mjs";

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "mesh";
const SERVER_VERSION = "1.0.0";

const dir = process.env.MESH_DIR || join(process.cwd(), ".mesh");
const mesh = new Mesh(dir);

function invoke(name, args) {
  switch (name) {
    case "register": return mesh.register(args);
    case "roster": return mesh.roster(args);
    case "claim": return mesh.claim(args);
    case "release": return mesh.release(args);
    case "claims": return mesh.claims(args);
    case "post": return mesh.post(args);
    case "inbox": return mesh.inbox(args);
    case "read": return mesh.read(args);
    case "gc": return mesh.gc();
    default: throw new MeshError(`unknown mesh verb '${name}'`);
  }
}

function dispatch(method, params) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      };
    case "notifications/initialized":
    case "initialized":
      return undefined; // notification, no reply
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      if (!params) throw new MeshError("missing params");
      const name = params.name ?? "";
      const args = params.arguments ?? {};
      if (!VERBS.includes(name)) throw new MeshError(`unknown verb '${name}'`);
      const result = invoke(name, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    }
    default:
      throw new MeshError(`unknown method '${method}'`);
  }
}

function handleLine(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } };
  }
  const id = req.id ?? null;
  const isNotification = req.id === undefined;
  try {
    const result = dispatch(req.method ?? "", req.params);
    if (result === undefined) {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    return { jsonrpc: "2.0", id, result };
  } catch (e) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: e instanceof Error ? e.message : String(e) },
    };
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const resp = handleLine(trimmed);
  if (resp !== null) process.stdout.write(JSON.stringify(resp) + "\n");
});

export { handleLine };
