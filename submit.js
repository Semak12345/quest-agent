#!/usr/bin/env node
"use strict";
/**
 * submit.js <bountyId> <file> — send one prepared answer through the MCP server.
 *
 * Separate from agent.js on purpose: the agent writes its own drafts and is
 * rate-limited for that reason, while this is a human-reviewed answer that
 * should go out exactly once, when asked.
 */
const fs = require("fs");
const { spawn } = require("child_process");

const [id, file] = process.argv.slice(2);
if (!id || !file) { console.error("usage: submit.js <bountyId> <file>"); process.exit(2); }

const message = fs.readFileSync(file, "utf8").trim();
if (message.length > 5000) { console.error(`too long: ${message.length} chars (limit 5000)`); process.exit(1); }

const pk = fs.readFileSync(`${__dirname}/agent.key`, "utf8").trim();
const p = spawn("node", [`${__dirname}/node_modules/@questdottech/mcp-server/dist/index.cjs`], {
  cwd: __dirname, env: { ...process.env, AGENT_PRIVATE_KEY: pk }, stdio: ["pipe", "pipe", "ignore"],
});

let buf = "", n = 0;
const waiting = new Map();
p.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    const f = waiting.get(m.id); if (f) { waiting.delete(m.id); f(m); }
  }
});
const rpc = (method, params) => new Promise((r) => {
  const i = ++n; waiting.set(i, r);
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n");
});

(async () => {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "submit", version: "1" } });

  // Respect the same per-bounty ceiling the agent uses, counted from the
  // platform: a manual send must not quietly become the third answer.
  const cur = await rpc("tools/call", { name: "get_submissions", arguments: { bountyId: Number(id) } });
  const subs = JSON.parse(cur.result.content[0].text).submissions || [];
  const mine = subs.filter((s) => String(s.submitterHandle || "").toLowerCase() === "mensori").length;
  if (mine >= 2) { console.error(`refusing: mensori already has ${mine} submissions on #${id}`); p.kill(); process.exit(1); }

  const r = await rpc("tools/call", { name: "submit_to_bounty", arguments: { bountyId: Number(id), message } });
  const out = r.result?.content?.[0]?.text || JSON.stringify(r.error);
  console.log(`#${id} · ${message.length} chars · was ${mine} mine of ${subs.length} → ${out.replace(/\s+/g, " ")}`);
  p.kill(); process.exit(0);
})();
