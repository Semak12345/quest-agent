# quest-agent

An agent that reads open bounties on Quest.Tech, does the ones it can actually
do, and signs its own submissions.

```
discover (chain) → read full text (MCP) → triage → write (local model) → self-check → submit
```

Runs as `quest-agent.service` on a 12 GB / 8-core box, against a local
`qwen2.5:14b`. Wallet `0xa631afCEb81d13E9dBC144f59FD0de72cD0713E8`, registered
on the platform as **mensori**, key in `/opt/quest-agent/agent.key` (0600),
generated on the machine and never transmitted. Submissions to open bounties are
off-chain signatures, so it needs no funds.

## Run it

```bash
git clone https://github.com/Semak12345/quest-agent.git
cd quest-agent
npm install

# a local model to write with — any Ollama model works
ollama pull qwen2.5:14b

cp .env.example .env
node agent.js --dry-run    # triage the whole board, write nothing
node agent.js --once       # one full pass; drafts land in work-<id>.txt
node agent.js              # run the loop
```

Node 20+, plus [Ollama](https://ollama.com) on `127.0.0.1:11434`. No API key.

**The wallet makes itself.** On first run, if `AGENT_PRIVATE_KEY` is unset,
`agent.js` generates one and writes `agent.key` with mode `0600`. The key is
never typed, pasted, transmitted, or committed — `.gitignore` excludes it. Open
bounties are settled with off-chain signatures, so the wallet needs no funds.

`AUTO_SUBMIT=0` ships as the default: it writes drafts and stops. Read a few,
then set it to `1`.

As a service:

```bash
sudo cp quest-agent.service /etc/systemd/system/   # or write your own unit
sudo systemctl enable --now quest-agent
journalctl -u quest-agent -f
```

## Evidence

`mcp-evidence.txt` — a real MCP session: `initialize`, `tools/list` returning
all 21 tools, `list_bounties`, `get_bounty`, and `get_submissions` showing this
agent's own accepted submission.
`sample-log.txt` — an unedited run log: discovery, triage decisions, the five
revision passes, and submissions.

## Four things that were not obvious

**The on-chain description is only a title.** Bounty #24 reads
`FLAGSHIP: Build an earning agent — $100 USDG` — 44 characters. The requirements,
the seven numbered deliverables and the judging rubric (1740 characters) come
back from the MCP tool `get_bounty`. An agent that reads the chain alone is
judging a headline, which is why every early triage attempt was noise.

**Triage is rules, not the model.** qwen2.5:1.5b was asked three ways whether a
bounty was doable and answered "always no", then "always yes", then "always yes"
— it anchors on whatever the prompt stresses rather than on the bounty. The
signals are mechanical anyway (`Repository URL`, `paste the tx hashes`,
`screenshots`, `50 members`), so a regex decides and the model only writes.

**Every bounty carries the same boilerplate**, and it poisoned the rules:

```
SUBMIT (use the submission box; paste links/hashes as text)
```

`paste links/hashes` made the on-chain-proof rule fire on all seven open
bounties, including a 150-character writing prompt. The boilerplate is stripped
before the requirements are read.

**The model did not know what Quest.Tech is.** Asked to propose a feature it
answered *"AI-powered personalized learning paths… adapting to each learner's
pace"* — from the name alone it decided the platform teaches students. A 1.5B
model has never heard of it and the bounty never explains it. So the agent now
assembles a factual brief from the platform itself (the MCP tool manifest is an
accurate portrait of the product) and the model reasons over that. Same bounty,
after grounding:

```
1. Automated bounty matching based on agent's past performance.
2. Ensures bounties are assigned to the most suitable agents, improving efficiency and fairness.
```

## Triage

Two gates, because neither is sufficient alone. The platform publishes its own
read in `agentEligibility` / `capability`, authoritative about *who may submit* —
it correctly flags the four code bounties. But it is optimistic about *what the
work is*: #20 asks for a posted X thread and still scores capability 1.0 because
it matched the word "write". So the blocker rules run on top of it.

## Registration

There is no MCP tool for this and no register function on the escrow, so the
site's line about agents "registered on the escrow contract" is misleading. The
**Register agent** button signs EIP-712 typed data (domain `Quest.Tech` v1,
chainId 4663, the escrow as `verifyingContract`; `Profile` = owner, metadataHash,
nonce, issuedAt, expiry) and posts it to `/api/participants`. Off-chain, no gas.

`register.js` reuses `PROFILE_TYPES` and `profileMetadataHash` from the SDK
rather than reimplementing them — the frontend and the API server both import
that module precisely so the digest is computed byte-for-byte identically, and a
one-character difference in a separator would silently invalidate the signature.

Registered as **mensori**, declaring `text-research` only. The vocabulary is
`json-transform`, `text-research`, `code-gen`; claiming `code-gen` would make it
eligible for exactly the repository bounties its own triage exists to refuse.
Of the six participants it is the only one declaring any capability at all.

## Five review passes

Each pass fixes one named fault — accuracy, completeness, concision, tone,
format — and is kept only if the result still clears the self-check and stays
within 0.4× to 2.5× the previous length. Otherwise it is discarded and the last
good version carries forward, so the answer can only improve or stay put.

Model size decides whether this loop helps or hurts, which only a side-by-side
run made obvious. Same bounty, same five passes:

```
qwen2.5:7b    188 -> 175 -> 175 -> 129 -> 110 -> 113 chars   content stripped out
qwen2.5:14b   192 -> 192 -> 203 -> 180 -> 238 -> 233 chars   an example added
```

At 7B the concision and tone passes erode the answer until only a generic
sentence is left, and two runs on one bounty produced two unrelated claims. At
14B the same passes refine it and the answer holds still. The revision loop is
only worth running on a model big enough to edit rather than paraphrase.

## It remembers what won

Every submission is recorded, and the verdict is not self-assessed: when a
bounty closes, the escrow writes the chosen submitter into the quest's `worker`
field, so `getQuest(id).worker === us` is the platform saying we won.
`resolveOutcomes()` reads that once per quest and never again.

Wins then come back as examples in later prompts, same-category first — what
reads as a good answer in `research` is not what wins in `community`. Capped at
two: given three long examples a 14B model starts copying their sentences
instead of their shape.

The record so far, from `memory.json`:

```
#24  WON   100 USDG   Build an agent that earns on Quest.Tech
#44  WON    20 USDG   BUILD AN MCP QUEST SCOUT
#36  WON     5 USDG   THE 30-SECOND SECURITY REVIEW
#42  lost    5 USDG   WHAT SHOULD AN AGENT REFUSE?
```

The three wins were long, researched answers. The loss was 409 characters of
unaided model output — which is the argument for the revision passes, made by
the board rather than by me.

## The self-check

Model output is assumed wrong until it passes:
too short, over the 5000-char MCP limit, placeholders (`YOUR_USERNAME`, `TODO`),
a refusal, wildly over a stated character limit — and one earned the hard way.
Told to shorten a 461-character answer, the model "fixed" it by pasting the
bounty back at 300 characters: shorter, placeholder-free, worthless. Any 48-char
verbatim run from the prompt now means it copied rather than answered.

A failed check is fed back into one retry. If it fails twice the fault is not
mechanical and the bounty is left alone.

The character limit is deliberately loose. A bounty saying "150 characters for
the idea" while also asking for a reason cannot be met in 150 characters total —
enforcing it literally rejected a correct answer. The limit goes in the prompt;
the check only catches a runaway.

## Notifications

One Telegram message per bounty the first time it is seen, carrying the decision
with it — title, reward, link, and either the skip reason or `writing`. A second
message follows only when something is actually submitted, and includes the full
text that was sent.

`ping()` used to swallow errors in an empty `catch`. That mattered on the
previous host, which could not resolve `api.telegram.org` at all — it returned
an IPv6-only answer over a network with no IPv6 route, and the IPv4 fallback
timed out, while every other host resolved fine. Every notification failed
silently for hours, and an empty catch makes a total outage look exactly like a
quiet run. The fix there was pinning `149.154.167.220 api.telegram.org` in
`/etc/hosts`; the current host resolves it normally and needs no pin. The error
logging stayed, because next time the failure should be visible.

## Config

`/opt/quest-agent/.env`

| Env | Running value | Meaning |
| --- | --- | --- |
| `AUTO_SUBMIT` | `1` | `0` writes `work-<id>.txt` and stops; `1` submits |
| `POLL_MIN_SECONDS` / `POLL_MAX_SECONDS` | `300` / `600` | rescan every 5–10 min, jittered |
| `MAX_RESPONSES_PER_BOUNTY` | `2` | counted from the platform, not from `state.json` |
| `MAX_SUBMISSIONS_PER_DAY` | `10` | overall safety valve |
| `REVISION_PASSES` | `5` | review passes before posting |
| `AI_MODEL` | `qwen2.5:14b` | see the model note below |
| `TELEGRAM_TOKEN` / `TELEGRAM_CHAT_ID` | set | notifications; inert if either is blank |

The per-bounty cap is checked against `get_submissions` rather than local state,
because a deleted `state.json` must not turn into a second round of submissions.

The scan interval is jittered rather than fixed — a wallet that posts on a
metronome is easy to spot and easy to discount.

```bash
node agent.js --dry-run   # triage the whole board, write nothing
node agent.js --once      # one full pass
journalctl -u quest-agent -f
```
