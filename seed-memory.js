#!/usr/bin/env node
"use strict";
/**
 * One-off: record submissions that were already made before memory existed, so
 * the agent can resolve their outcomes and learn from the ones that win.
 * Reads the platform rather than trusting any local file.
 */
const fs = require("fs");
const { spawn } = require("child_process");
const { privateKeyToAccount } = require("viem/accounts");

const pk = fs.readFileSync(`${__dirname}/agent.key`, "utf8").trim();
const me = privateKeyToAccount(pk).address;
const p = spawn("node", [`${__dirname}/node_modules/@questdottech/mcp-server/dist/index.cjs`],
  { cwd: __dirname, env: { ...process.env, AGENT_PRIVATE_KEY: pk }, stdio: ["pipe", "pipe", "ignore"] });

let buf = "", n = 0; const w = new Map();
p.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) !== -1) {
    const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!l) continue; let m; try { m = JSON.parse(l); } catch { continue; }
    const f = w.get(m.id); if (f) { w.delete(m.id); f(m); }
  }
});
const rpc = (me_, pa) => new Promise((r) => { const i = ++n; w.set(i, r); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method: me_, params: pa }) + "\n"); });
const call = async (name, args) => JSON.parse((await rpc("tools/call", { name, arguments: args })).result.content[0].text);

(async () => {
  await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "seed", version: "1" } });
  const listed = await call("list_bounties", {});
  const all = Array.isArray(listed) ? listed : (listed.bounties || []);
  const entries = [];
  for (const b of all) {
    const id = b.bountyId ?? b.id;
    const subs = (await call("get_submissions", { bountyId: Number(id) })).submissions || [];
    const mine = subs.filter((s) => String(s.submitter || "").toLowerCase() === me.toLowerCase());
    if (!mine.length) continue;
    const full = await call("get_bounty", { bountyId: Number(id) });
    entries.push({
      bountyId: Number(id), title: full.title, category: full.category || "unknown",
      reward: full.reward, asset: full.asset || "USDG",
      text: mine[mine.length - 1].message,
      submittedAt: new Date(mine[mine.length - 1].submittedAt * 1000).toISOString(),
      // Always pending: whether we won is the chain's call, not the seeder's.
      // resolveOutcomes() reads quests(id).worker once the quest closes.
      outcome: "pending",
    });
    console.log(`#${String(id).padEnd(3)} ${String(full.reward).padStart(7)} ${full.asset}  ${String(full.category).padEnd(10)} ${mine[mine.length - 1].message.length} chars`);
  }
  fs.writeFileSync(`${__dirname}/memory.json`, JSON.stringify({ entries }, null, 1));
  console.log(`\nseeded ${entries.length} submissions into memory.json (all pending a verdict)`);
  p.kill(); process.exit(0);
})();
