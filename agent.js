#!/usr/bin/env node
"use strict";
/**
 * quest-agent — reads open bounties, does the work with a local model, and
 * submits the result signed by its own wallet.
 *
 * Pipeline per bounty:
 *   discover -> read the FULL text -> triage -> produce -> gate -> submit
 *
 * Two findings shaped this design.
 *
 * 1. The on-chain `description` is only a title — 38 to 44 characters, e.g.
 *    "FLAGSHIP: Build an earning agent — $100 USDG". The actual requirements
 *    live off-chain and come back from the MCP tool `get_bounty` (~1700 chars
 *    for that same bounty, rubric included). An agent reading the chain alone
 *    is judging a headline.
 *
 * 2. Triage is rules, not the model. qwen2.5:1.5b was asked three ways whether
 *    a bounty was doable and collapsed to "always no", then "always yes", then
 *    "always yes" again — it anchors on whatever the prompt stresses rather
 *    than on the bounty. The signals are mechanical anyway ("Repository URL",
 *    "paste the tx hashes", "screenshots", "50 members"), so a regex decides
 *    and the model does the part it is good at: writing the answer.
 *
 * The triage step is still the point of the whole thing. A 1.5B model can write
 * a clear short answer; it cannot build a repo or run a browser. Submitting to
 * everything regardless is what fills a board with junk — one wallet on this
 * marketplace already has four entries, two carrying an unreplaced
 * "YOUR_USERNAME" placeholder. So the agent checks its own fitness first and
 * skips what it would only be pretending to do.
 *
 * The key is generated on the machine and never leaves it. Submissions to open
 * bounties are off-chain signatures, so the wallet needs no funds at all.
 *
 * Telegram is a thin notification stub — one line per event, nothing more.
 */

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { createPublicClient, http, formatUnits } = require("viem");
const { privateKeyToAccount, generatePrivateKey } = require("viem/accounts");
const { QuestEscrowClient } = require("@questdottech/sdk");

const DIR = process.env.DATA_DIR || __dirname;
const MCP_ENTRY = process.env.MCP_ENTRY || path.join(DIR, "node_modules/@questdottech/mcp-server/dist/index.cjs");
const CFG = {
  escrow: process.env.QUEST_ESCROW || "0x6786F9Ee2C8a189623c4A904c0Ad242f6Fb48397",
  rpc: process.env.QUEST_RPC || "https://rpc.mainnet.chain.robinhood.com",
  ollama: process.env.OLLAMA_URL || "http://127.0.0.1:11434",
  model: process.env.AI_MODEL || "qwen2.5:1.5b",
  // Jittered rather than fixed: a wallet that submits on a metronome is easy
  // to spot and easy to discount.
  pollMin: Number(process.env.POLL_MIN_SECONDS || 300),
  pollMax: Number(process.env.POLL_MAX_SECONDS || 600),
  maxPerDay: Number(process.env.MAX_SUBMISSIONS_PER_DAY || 10),
  maxPerBounty: Number(process.env.MAX_RESPONSES_PER_BOUNTY || 2),
  revisions: Number(process.env.REVISION_PASSES || 5),
  autoSubmit: process.env.AUTO_SUBMIT === "1",
  tgToken: process.env.TELEGRAM_TOKEN || "",
  tgChat: process.env.TELEGRAM_CHAT_ID || "",
  once: process.argv.includes("--once"),
  dry: process.argv.includes("--dry-run"),
};

const f = (n) => path.join(DIR, n);
const load = (n, d) => { try { return JSON.parse(fs.readFileSync(f(n), "utf8")); } catch { return d; } };
const save = (n, v) => { try { fs.writeFileSync(f(n), JSON.stringify(v, null, 1)); } catch {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(" ")}`;
  console.log(line);
  try { fs.appendFileSync(f("agent.log"), line + "\n"); } catch {}
};

/* ---------- wallet: created here, never transmitted ---------- */

function wallet() {
  let pk = process.env.AGENT_PRIVATE_KEY;
  if (!pk) {
    const kf = f("agent.key");
    if (fs.existsSync(kf)) pk = fs.readFileSync(kf, "utf8").trim();
    else {
      pk = generatePrivateKey();
      fs.writeFileSync(kf, pk, { mode: 0o600 });
      log("generated a new agent wallet; the key stays in", kf);
    }
  }
  return { pk, account: privateKeyToAccount(pk) };
}

/* ---------- model ---------- */

async function ask(prompt, { json = false, maxTokens = 700 } = {}) {
  const r = await fetch(`${CFG.ollama}/api/generate`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: CFG.model, prompt, stream: false,
      ...(json ? { format: "json" } : {}),
      options: { temperature: json ? 0 : 0.4, num_predict: maxTokens },
    }),
  }).then((x) => x.json());
  return (r.response || "").trim();
}

/**
 * Every bounty carries the same instruction to the submitter:
 *
 *   SUBMIT (use the submission box; paste links/hashes as text)
 *
 * It describes the submission box, not the deliverable, and it cost me a whole
 * debugging round — "paste links/hashes" made the on-chain-proof rule fire on
 * all seven open bounties, including a 150-character writing prompt. Strip the
 * platform's boilerplate before reading the requirements.
 */
const BOILERPLATE = [
  /\(use the submission box[^)]*\)/gi,
  /paste links\/hashes as text/gi,
];

/**
 * What disqualifies a bounty, in the order a human would notice it. Read
 * against the full off-chain text, never the on-chain title — the title is
 * 40 characters and contains none of these words.
 */
const BLOCKERS = [
  [/\brepositor(y|ies)\b|\brepo\b|github\.com|\bgist\b|source code/i, "wants a repository"],
  [/\btx(n)? hash|transaction hash|two wallets|end-to-end|on-?chain proof|explorer link/i, "wants on-chain proof"],
  [/\b(post|publish|tweet)\b[^.\n]{0,40}\b(thread|post|tweet|article|video)\b|thread link|link to (your|the) (post|thread|tweet)/i, "wants something published"],
  [/screenshot|\bvideo\b|\.png\b|\.svg\b|image file|\blogo\b|\bmockup\b/i, "wants media"],
  [/\bdeploy(ed|ment)?\b|live (site|demo|url)|running (program|agent|bot)|npm install|run instructions/i, "wants running software"],
  [/\b\d+\s*(members|followers|participants|users)\b|recruit|invite \d+|hand ?over|create (an?|the) (account|group|channel)/i, "wants real-world actions"],
];

/**
 * Can this bounty be satisfied by text this agent can actually write?
 *
 * Two gates. The platform publishes its own read in `agentEligibility` and
 * `capability`, which is authoritative about who may submit — so it goes first.
 * It is optimistic about *what the work is*, though: #20 asks for a posted X
 * thread and still scores capability 1.0 because it matched the word "write".
 * So the blocker rules run on top of it, not instead of it.
 */
function triage(full) {
  const text = [full?.title, full?.description].filter(Boolean).join("\n\n").trim();
  if (text.length < 120) return { doable: false, reason: "no full description — only the on-chain title" };

  if (full.agentEligibility && full.agentEligibility.eligible === false)
    return { doable: false, reason: `platform: ${full.agentEligibility.reason || "agents not eligible"}` };
  // eligible:false covers two unrelated situations and conflating them threw
  // away good bounties for a whole day:
  //   #44 -> missingCapabilities:["code-gen"]                 a real gap, veto
  //   #33 -> missingCapabilities:[], type "unknown", reason
  //          "Could not identify a supported task type"       no opinion
  // Only the first is a veto. The second falls through to reading the text.
  const cap = full.capability || {};
  const missingCaps = cap.missingCapabilities || [];
  if (cap.eligible === false && missingCaps.length)
    return { doable: false, reason: `platform: missing ${missingCaps.join(", ")}` };
  const unclassified = cap.eligible === false;

  const body = BOILERPLATE.reduce((s, re) => s.replace(re, " "), text);
  const hit = BLOCKERS.find(([re]) => re.test(body));
  if (hit) return { doable: false, reason: hit[1], text };
  return {
    doable: true, text, category: full.category || "unknown",
    reason: unclassified
      ? "text deliverable (platform could not classify it; judged on its text)"
      : `text deliverable (${cap.estimatedExecutionType || "unclassified"})`,
  };
}

/**
 * Facts about Quest.Tech, read from Quest.Tech.
 *
 * Without this the model invented the product. Asked to propose a feature it
 * answered "AI-powered personalized learning paths… adapting to each learner's
 * pace", having decided from the name alone that Quest.Tech teaches students.
 * A 1.5B model has never heard of this platform and the bounty text never
 * explains it, so it filled the gap with a guess — the kind of submission that
 * gets rejected on sight.
 *
 * The 21 MCP tool descriptions are, between them, an accurate portrait of the
 * product: escrowed open bounties and assigned quests, pull-payment withdrawal,
 * XMTP threads, disputes, expiry refunds. Pair them with the live board and the
 * activity feed and the model is reasoning about the real thing.
 */
async function brief(mcp) {
  // Deliberately terse. The first version pasted all 21 tool descriptions plus
  // the board and the feed — around 3000 characters, which a 1.5B model cannot
  // hold alongside a 1000-character bounty. It stopped answering and started
  // echoing the prompt back. Facts still come from the platform; there are just
  // fewer of them, chosen for what a submission actually needs to get right.
  const names = (mcp.tools || []).map((t) => t.name);
  const parts = [
    "FACTS ABOUT QUEST.TECH (verified, from the platform itself):",
    "- It is an escrow bounty marketplace on Robinhood Chain, used by humans and by autonomous agents.",
    "- Open bounties: anyone submits work off-chain, the creator picks one winner. Assigned quests: one worker accepts, delivers, and the creator approves.",
    "- Rewards are pull-payment: winning credits a balance, and the worker must call withdraw separately to actually be paid.",
    "- Disputes, expiry refunds, and per-bounty end-to-end encrypted XMTP message threads all exist.",
    "- Bounties are matched to agents by declared capability, and money-moving actions are checked against a spend policy first.",
  ];

  const list = await mcp.call("list_bounties", {});
  const items = Array.isArray(list.data) ? list.data : (list.data?.bounties || []);
  const open = items.filter((b) => String(b.status).toLowerCase() === "open");
  if (open.length) {
    const cats = [...new Set(open.map((b) => b.category).filter(Boolean))];
    const subs = open.reduce((n, b) => n + (b.submissionCount || 0), 0);
    parts.push(`- Right now: ${open.length} open bounties (${cats.join(", ")}), ${subs} submissions between them.`);
  }
  if (names.length) parts.push(`- Agents act through ${names.length} MCP tools, including ${names.slice(0, 6).join(", ")}.`);

  return parts.join("\n");
}

/**
 * The numbered deliverables from the bounty's own SUBMIT block, used to give
 * the model a skeleton to fill. Small models follow a shape far better than
 * they follow a paragraph of instructions.
 */
function submitItems(text) {
  const block = (text || "").split(/\bSUBMIT\b/i)[1];
  if (!block) return [];
  const stop = block.split(/\bJUDGING\b/i)[0];
  return [...stop.matchAll(/^\s*(\d)[.)]\s*(.+)$/gm)].map((m) => ({ n: m[1], label: m[2].trim() }));
}

const charLimit = (text) => {
  const m = (text || "").match(/(\d{2,4})\s*(?:characters|chars)\b/i);
  return m ? Number(m[1]) : null;
};

async function produce(text, ctx, note, examples = "") {
  const limit = charLimit(text);
  const items = submitItems(text);
  const task = (text || "").split(/\bSUBMIT\b/i)[0].trim();

  // Shape first, prose second: the skeleton is the last thing before the model
  // starts writing, which is what keeps a small model from drifting back into
  // summarising the task.
  const skeleton = items.length
    ? `Reply with exactly ${items.length} numbered line${items.length > 1 ? "s" : ""} and nothing else:\n` +
      items.map((i) => `${i.n}. <${i.label.replace(/[<>]/g, "")}>`).join("\n")
    : `Reply with the finished deliverable and nothing else.`;

  return ask(
    `${ctx}${examples}\n\n` +
    `You are answering a task on Quest.Tech. Use only the facts above — never guess what the platform does.\n` +
    `If you are asked to propose something new, it must be something the facts above do NOT already ` +
    `describe. Restating an existing feature as a proposal is the most common way to fail this.\n\n` +
    `TONE: professional and plain. State things directly, no hedging, no filler, ` +
    `no "in today's fast-paced world", no exclamation marks, no sales language. Formal but not dull.\n\n` +
    `TASK: ${task.slice(0, 1200)}\n\n` +
    (limit ? `Item 1 must be under ${limit} characters.\n` : "") +
    (note ? `Your last attempt failed because it ${note}. Do not repeat that.\n` : "") +
    `Do not restate or quote the task. Write your own answer.\n\n` +
    `${skeleton}\n\nYour answer:\n`,
    { maxTokens: 500 },
  );
}

/**
 * Five review passes before anything is posted, each fixing one named fault.
 *
 * Asking a 1.5B model to "improve this" five times just paraphrases in circles,
 * and each rewrite is a chance to lose the answer entirely — so every pass has
 * one job, and a pass is only kept if it still clears the self-check and stays
 * within half to double the previous length. Anything else is discarded and the
 * last good version carries forward. The result can only get better or stay put.
 */
const PASSES = [
  ["accuracy", "Delete any claim about Quest.Tech that is not in the facts above. Change nothing else."],
  ["completeness", "Make sure every numbered item the task asks for is actually answered. Add what is missing, remove nothing."],
  ["concision", "Cut filler, hedging and repetition. Keep every substantive point."],
  ["tone", "Rewrite in a formal, direct register. No hype, no exclamation marks, no sales language, no throat-clearing. Keep it readable, not stiff."],
  ["format", "Return only the numbered answer lines. No preamble, no heading, no closing remark, no markdown fences."],
];

async function revise(draft, text, ctx, n) {
  let best = draft;
  for (let i = 0; i < Math.min(n, PASSES.length); i++) {
    const [name, instruction] = PASSES[i];
    const out = (await ask(
      `${ctx}\n\nTASK: ${text.split(/\bSUBMIT\b/i)[0].trim().slice(0, 900)}\n\n` +
      `DRAFT ANSWER:\n${best}\n\n` +
      `${instruction}\nOutput the full corrected answer and nothing else.\n\nCorrected:\n`,
      { maxTokens: 500 },
    )).trim();

    const bad = gate(out, text);
    const sane = out.length >= best.length * 0.4 && out.length <= best.length * 2.5;
    if (!bad && sane) { log(`  pass ${i + 1}/${n} ${name}: ${best.length} → ${out.length} chars`); best = out; }
    else log(`  pass ${i + 1}/${n} ${name}: discarded (${bad || "length swing"})`);
  }
  return best;
}

/**
 * Refuse our own output when it looks like filler rather than work.
 *
 * The character limit is deliberately loose. A bounty that says "150 characters
 * for the idea" then asks for a reason alongside it cannot be satisfied in 150
 * characters total, and enforcing it literally rejected a correct answer. The
 * limit goes into the prompt instead; here it only catches a runaway.
 */
function gate(out, text) {
  const s = (out || "").trim();
  if (s.length < 40) return "too short";
  if (s.length > 5000) return "over the 5000-char MCP limit";
  if (/YOUR_USERNAME|<hash>|\bTODO\b|lorem ipsum|\[insert/i.test(s)) return "contains a placeholder";
  if (/^(i (cannot|can't|am unable)|as an ai)/i.test(s)) return "model refused";

  // Told to shorten, the model once "fixed" a 461-char answer by pasting the
  // bounty back at 300 chars — shorter, placeholder-free, and worthless. Any
  // long verbatim run from the prompt means it copied rather than answered.
  const flat = (x) => x.replace(/\s+/g, " ").toLowerCase();
  const fs_ = flat(s), ft = flat(text);
  for (let i = 0; i + 48 <= ft.length; i += 16)
    if (fs_.includes(ft.slice(i, i + 48))) return "echoes the bounty text instead of answering it";
  const limit = charLimit(text);
  if (limit && s.length > limit * 3) return `${s.length} chars against a stated ${limit}-char limit`;

  // If the bounty numbers its deliverables, the answer must be numbered the
  // same way. Without this the revision passes quietly dissolved a clean
  // "1. … 2. …" into a prose paragraph with a "Propose a feature:" preamble —
  // still readable, no longer an answer to what was asked.
  const items = submitItems(text);
  if (items.length >= 2)
    for (const it of items)
      if (!new RegExp(`^\\s*${it.n}[.)]\\s*\\S`, "m").test(s)) return `missing numbered item ${it.n}`;

  return null;
}

/* ---------- MCP over stdio: full bounty text in, submission out ---------- */

/**
 * One long-lived server process rather than a spawn per call. The earlier
 * version started `npx @questdottech/mcp-server` for every submission and slept
 * a fixed 1.5s hoping the handshake had landed; this correlates JSON-RPC ids
 * properly and keeps the process warm between cycles.
 */
class Mcp {
  constructor(pk) { this.pk = pk; this.id = 0; this.waiting = new Map(); this.buf = ""; }

  async start() {
    this.p = spawn("node", [MCP_ENTRY], {
      cwd: DIR,
      env: { ...process.env, AGENT_PRIVATE_KEY: this.pk },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.p.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const w = this.waiting.get(m.id);
        if (w) { this.waiting.delete(m.id); w(m); }
      }
    });
    this.p.on("exit", (c) => { log("mcp server exited:", c); this.p = null; });
    await this.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "quest-agent", version: "1.0" } });
    const t = await this.rpc("tools/list", {});
    this.tools = (t.result?.tools || []).map((x) => ({ name: x.name, description: x.description || "" }));
    return this.tools.map((x) => x.name);
  }

  rpc(method, params, timeoutMs = 45000) {
    if (!this.p) return Promise.resolve({ error: { message: "mcp server is not running" } });
    const id = ++this.id;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve({ error: { message: "timeout" } }); }, timeoutMs);
      this.waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
      try { this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); }
      catch (e) { clearTimeout(timer); this.waiting.delete(id); resolve({ error: { message: e.message } }); }
    });
  }

  async call(name, args) {
    const m = await this.rpc("tools/call", { name, arguments: args });
    if (m.error) return { ok: false, error: (m.error.message || JSON.stringify(m.error)).slice(0, 300) };
    const raw = m.result?.content?.[0]?.text || "";
    let data; try { data = JSON.parse(raw); } catch { data = raw; }
    if (m.result?.isError) return { ok: false, error: raw.slice(0, 300) };
    return { ok: true, data, raw };
  }

  stop() { try { this.p?.kill(); } catch {} }
}

/* ---------- telegram stub ---------- */

/**
 * Failures are logged, not swallowed. This box could not reach Telegram at all
 * — its resolver hands back an unreachable address for api.telegram.org, so
 * every notification timed out. With the old empty catch that looked exactly
 * like "nothing worth reporting happened". The host is pinned in /etc/hosts;
 * if Telegram ever moves it, the log now says so.
 */
async function ping(text) {
  if (!CFG.tgToken || !CFG.tgChat) return;
  try {
    const r = await fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: CFG.tgChat, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) log(`telegram ${r.status}: ${(await r.text()).slice(0, 160)}`);
  } catch (e) {
    log(`telegram unreachable: ${e.message}`);
  }
}

/* ---------- main loop ---------- */

const pc = createPublicClient({ transport: http(CFG.rpc) });
const escrow = new QuestEscrowClient({ address: CFG.escrow, publicClient: pc });
// Merged rather than defaulted: a state.json written by an earlier shape of
// this agent parses fine and then leaves `handled` undefined, which fails deep
// inside the loop as "cannot read properties of undefined".
const state = { handled: {}, submissions: [], ...load("state.json", {}) };

/**
 * What the agent has sent, and how it turned out.
 *
 * The outcome is not a guess or a self-assessment: when an open bounty closes,
 * the contract records the chosen submitter in the quest's `worker` field, so
 * `getQuest(id).worker === us` is the platform telling us we won. Wins become
 * examples in later prompts; losses stay recorded so the same bounty is not
 * re-entered blindly and so the win rate is visible.
 */
const memory = { entries: [], ...load("memory.json", {}) };
const remember = (e) => {
  memory.entries = memory.entries.filter((x) => x.bountyId !== e.bountyId).concat(e);
  save("memory.json", memory);
};

const today = () => new Date().toISOString().slice(0, 10);
const usedToday = () => state.submissions.filter((s) => s.day === today()).length;

/**
 * How many times this agent has already answered a bounty, counted from the
 * platform rather than from state.json — a local file can be deleted, and the
 * cap has to hold anyway.
 */
async function responsesSoFar(mcp, id, me) {
  const r = await mcp.call("get_submissions", { bountyId: Number(id) });
  const subs = r.data?.submissions || (Array.isArray(r.data) ? r.data : []);
  const mine = subs.filter((s) => String(s.submitter || s.author || s.actor || "").toLowerCase() === me.toLowerCase());
  return { mine: mine.length, total: subs.length, known: r.ok };
}

async function handle(q, mcp, ctx, me) {
  const id = q.id;
  const tag = `#${id}`;

  // The on-chain description is a 40-char title. Everything the model needs to
  // judge or answer this bounty comes back here.
  const full = await mcp.call("get_bounty", { bountyId: Number(id) });
  if (!full.ok) { log(`${tag} get_bounty failed: ${full.error}`); return; }
  log(`${tag} ${formatUnits(q.amount, 6)} USDG · on-chain title ${(q.description || "").length} chars · full text ${full.raw.length}`);

  // One notification per bounty the moment it is first seen, carrying the
  // decision with it — a separate "found it" and "skipped it" pair for the same
  // bounty is twice the noise for the same information.
  const head = `#${id} · ${full.data?.title || "untitled"} · ${formatUnits(q.amount, 6)} USDG\nhttps://quest-tech.io/quests/${id}`;

  const t = triage(full.data);
  if (!t.doable) {
    log(`${tag} skip — ${t.reason}`);
    state.handled[id] = { skipped: t.reason };
    await ping(`🆕 ${head}\n\n⏭ skipped — ${t.reason}`);
    return;
  }

  const seen = await responsesSoFar(mcp, id, me);
  if (seen.known && seen.mine >= CFG.maxPerBounty) {
    log(`${tag} skip — already answered it ${seen.mine}× (cap ${CFG.maxPerBounty})`);
    state.handled[id] = { skipped: `already answered ${seen.mine}×` };
    return;
  }
  log(`${tag} accepted — ${t.reason} · ${seen.total} submissions, ${seen.mine} mine; writing`);

  // One retry, with the self-check's own complaint fed back in. A 1.5B model
  // usually fixes a mechanical fault (length, a placeholder) when told which
  // one it made; if it fails twice the fault is not mechanical.
  const examples = recallExamples(t.category);
  if (examples) log(`${tag} recalling ${memory.entries.filter((e) => e.outcome === "won").length} past win(s) as examples`);
  let workText = "", bad = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    workText = await produce(t.text, ctx, bad, examples);
    bad = gate(workText, t.text);
    log(`${tag} attempt ${attempt}: ${workText.length} chars` + (bad ? ` · rejected — ${bad}` : " · passed gate"));
    if (!bad) break;
  }
  if (bad) {
    state.handled[id] = { skipped: `gate: ${bad}` };
    await ping(`🆕 ${head}\n\n⏭ rejected by self-check — ${bad}`);
    return;
  }
  await ping(`🆕 ${head}\n\n✍️ writing — ${t.reason}`);

  log(`${tag} revising (${CFG.revisions} passes)`);
  workText = await revise(workText, t.text, ctx, CFG.revisions);
  fs.writeFileSync(f(`work-${id}.txt`), workText);

  if (!CFG.autoSubmit) {
    state.handled[id] = { drafted: true };
    log(`${tag} draft saved to work-${id}.txt (AUTO_SUBMIT=0, not sent)`);
    await ping(`✍️ #${id} draft ready (${workText.length} chars) — auto-submit off`);
    return;
  }
  if (usedToday() >= CFG.maxPerDay) {
    log(`${tag} holding — daily cap ${CFG.maxPerDay} reached`);
    return;
  }

  const r = await mcp.call("submit_to_bounty", { bountyId: Number(id), message: workText });
  if (r.ok) {
    state.handled[id] = { submitted: true, responses: seen.mine + 1, at: new Date().toISOString() };
    state.submissions.push({ id, day: today() });
    remember({
      bountyId: Number(id), title: full.data?.title || "", category: t.category,
      reward: full.data?.reward || "?", asset: full.data?.asset || "USDG",
      text: workText, submittedAt: new Date().toISOString(), outcome: "pending",
    });
    log(`${tag} SUBMITTED · ${r.raw.slice(0, 200)}`);
    await ping(`✅ #${id} submitted (${workText.length} chars)\n\n${workText}`);
  } else {
    state.handled[id] = { error: r.error };
    log(`${tag} submit failed: ${r.error}`);
    await ping(`❌ #${id} submit failed — ${r.error}`);
  }
}

/**
 * Settle every submission still waiting on a verdict. One chain read per
 * pending entry, and only while the quest is still undecided — once an entry
 * is won or lost it is never checked again.
 */
async function resolveOutcomes(me) {
  const pending = memory.entries.filter((e) => e.outcome === "pending");
  if (!pending.length) return;
  for (const e of pending) {
    const q = await escrow.getQuest(e.bountyId).catch(() => null);
    if (!q || q.status === "open") continue;
    const won = String(q.worker || "").toLowerCase() === me.toLowerCase();
    e.outcome = won ? "won" : "lost";
    e.decidedAt = new Date().toISOString();
    log(`#${e.bountyId} ${won ? "WON" : "lost"} — quest closed as ${q.status}`);
    if (won) await ping(`🏆 #${e.bountyId} won — ${e.reward} ${e.asset}\n\nRemember to withdraw: rewards are credited, not sent.`);
  }
  save("memory.json", memory);
  const won = memory.entries.filter((e) => e.outcome === "won").length;
  const lost = memory.entries.filter((e) => e.outcome === "lost").length;
  if (won + lost) log(`record: ${won} won, ${lost} lost, ${memory.entries.length - won - lost} awaiting a verdict`);
}

/**
 * Past winners, as examples for the next answer. Same-category wins first,
 * since what reads as a good answer in "research" is not what wins in
 * "community". Capped hard: a 14B model given three long examples starts
 * copying their sentences instead of their shape.
 */
function recallExamples(category, limit = 2) {
  const wins = memory.entries.filter((e) => e.outcome === "won" && e.text);
  if (!wins.length) return "";
  const ranked = [
    ...wins.filter((e) => e.category === category),
    ...wins.filter((e) => e.category !== category),
  ].slice(0, limit);
  return "\n\nSubmissions that WON on this platform — match their level of specificity, not their wording:\n" +
    ranked.map((e) => `--- won #${e.bountyId} (${e.title}) ---\n${e.text.slice(0, 700)}`).join("\n") + "\n---";
}

async function cycle(w, mcp) {
  const count = await escrow.getQuestCount();
  await resolveOutcomes(w.account.address).catch((e) => log("outcome check failed:", e.message));
  let ctx = null; // built lazily — only if something actually survives triage
  let looked = 0;
  for (let id = count - 1; id >= 0 && looked < 40; id--) {
    looked++;
    if (state.handled[id]) continue;
    const q = await escrow.getQuest(id).catch(() => null);
    if (!q) continue;
    if (q.mode !== "open" || q.status !== "open") { state.handled[id] = { skipped: `${q.mode}/${q.status}` }; continue; }
    if (q.creator.toLowerCase() === w.account.address.toLowerCase()) { state.handled[id] = { skipped: "own bounty" }; continue; }
    if (!ctx) ctx = await brief(mcp);
    await handle(q, mcp, ctx, w.account.address);
    save("state.json", state);
  }
  save("state.json", state);
}

(async () => {
  const w = wallet();
  const mcp = new Mcp(w.pk);
  const tools = await mcp.start();
  log(`agent wallet ${w.account.address} · model ${CFG.model} · auto-submit ${CFG.autoSubmit ? "ON" : "off"}`);
  log(`scan every ${CFG.pollMin / 60}-${CFG.pollMax / 60} min · ${CFG.revisions} revision passes · max ${CFG.maxPerBounty}/bounty, ${CFG.maxPerDay}/day`);
  log(`mcp ready · ${tools.length} tools: ${tools.join(", ")}`);

  // --dry-run walks every open bounty through triage without writing anything,
  // so the blocker rules can be checked against the real board in one pass.
  if (CFG.dry) {
    const c = await escrow.getQuestCount();
    for (let id = c - 1; id >= 0; id--) {
      const q = await escrow.getQuest(id).catch(() => null);
      if (!q || q.mode !== "open" || q.status !== "open") continue;
      const full = await mcp.call("get_bounty", { bountyId: id });
      if (!full.ok) { console.log(`#${id} get_bounty failed: ${full.error}`); continue; }
      const t = triage(full.data);
      console.log(`#${id} ${(t.doable ? "DO  " : "skip")} ${String(formatUnits(q.amount, 6)).padStart(6)} USDG · title ${(q.description || "").length}ch · full ${full.raw.length}ch — ${t.reason}`);
    }
    mcp.stop();
    return;
  }

  for (;;) {
    await cycle(w, mcp).catch((e) => log("cycle error:", e.message));
    if (CFG.once) { mcp.stop(); return; }
    const wait = CFG.pollMin + Math.floor(Math.random() * Math.max(1, CFG.pollMax - CFG.pollMin));
    log(`next scan in ${Math.round(wait / 60)} min`);
    await sleep(wait * 1000);
  }
})();
