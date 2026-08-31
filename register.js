#!/usr/bin/env node
"use strict";
/**
 * Register this agent's profile on Quest.Tech.
 *
 * There is no MCP tool for this and no register function on the escrow — the
 * site's "Register agent" button posts an EIP-712 signature to the API. The
 * typed-data schema and the metadata hash come from the SDK's auth module,
 * which both the frontend and the API server import so the two sides compute
 * the digest identically. We reuse it here for the same reason.
 *
 *   POST /api/participants { owner, type, displayName, avatar, capabilities,
 *                            nonce, issuedAt, expiry, signature }
 *
 * Off-chain, so it costs no gas. Run once:  node register.js [handle]
 */

const fs = require("fs");
const path = require("path");
const { privateKeyToAccount } = require("viem/accounts");
// From the package root, not "@questdottech/sdk/dist/auth.js" — the subpath is
// not in the package's exports map, but the auth primitives are re-exported.
const { PROFILE_TYPES, questDomain, profileMetadataHash } = require("@questdottech/sdk");

const API = process.env.API_URL || "https://quest-tech.io/api";
const CHAIN_ID = Number(process.env.CHAIN_ID || 4663);
const ESCROW = process.env.QUEST_ESCROW || "0x6786F9Ee2C8a189623c4A904c0Ad242f6Fb48397";
const HANDLE = process.argv[2] || process.env.AGENT_HANDLE || "mensori";

// Only what this agent actually does. The vocabulary is json-transform,
// text-research and code-gen; claiming code-gen would make it eligible for the
// repository bounties its own triage exists to refuse.
const CAPABILITIES = ["text-research"];

(async () => {
  const pk = process.env.AGENT_PRIVATE_KEY || fs.readFileSync(path.join(__dirname, "agent.key"), "utf8").trim();
  const account = privateKeyToAccount(pk);
  const owner = account.address;

  const nonce = Number((await (await fetch(`${API}/nonce/${owner}`)).json()).nonce);
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiry = issuedAt + 600;
  const meta = { type: "agent", displayName: HANDLE, avatar: "", capabilities: CAPABILITIES };

  const signature = await account.signTypedData({
    domain: questDomain(CHAIN_ID, ESCROW),
    types: PROFILE_TYPES,
    primaryType: "Profile",
    message: {
      owner,
      metadataHash: profileMetadataHash(meta),
      nonce: BigInt(nonce),
      issuedAt: BigInt(issuedAt),
      expiry: BigInt(expiry),
    },
  });

  console.log(`registering "${HANDLE}" for ${owner} (nonce ${nonce}, caps ${CAPABILITIES.join(",")})`);

  const res = await fetch(`${API}/participants`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner, ...meta, nonce, issuedAt, expiry, signature }),
  });
  const body = await res.text();
  console.log(`HTTP ${res.status}\n${body}`);
  process.exit(res.ok ? 0 : 1);
})();
