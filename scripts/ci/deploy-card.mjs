#!/usr/bin/env node
/**
 * deploy-card: post ONE deploy card to the Command Center's #deploys room (GH-6040).
 * PRIOR ART: app/lib/deploys/deployCard.server.ts (the Tacey App's Workers Builds card) and ondutyops/tacey-site src/lib/deploy-card.ts
 * (the site's); both sign exactly this way. Searched "deploy card" in tacey: nothing built for a GitHub Actions deploy.
 *
 * KING JOE (#40179): "is their deploy wired to #deploys even our own deploys from tacey site and command?" Every repo we run posts a card, dev and prod.
 * The card format and every limit are the receiver's (ondutyops/command-center docs/deploy-card-format.md, `deploycard.js`): a card that breaks one is answered 400 bad_card.
 *
 * STANDALONE ON PURPOSE: imports only node built-ins, so another repo's workflow can carry this file as `scripts/ci/deploy-card.mjs` (a verbatim copy; the sha256 is in
 * docs/reference/engineering/deploy-cards/README.md) with no install step and no dependency on the Tacey App.
 *
 *   node deploy-card.mjs --repo <name> --env dev|prod --sha <sha> --status success|failure|cancelled --url <run url>
 *        [--branch b] [--title "what deployed"] [--pr n] [--seconds n] [--site https://...] [--error "first error line"] [--bot id] [--dry-run]
 *
 * THE KEY: the environment variable CC_DEPLOYS_KEY, the secret `bot-create.mjs <bot> --channel deploys --to-gh-secret ... CC_DEPLOYS_KEY` writes (the same name the Tacey App and Tacey Site Workers use).
 * One key per bot, one bot per environment, so a GitHub Environment `dev` and `prod` each hold their own CC_DEPLOYS_KEY. Missing or empty: exit 1 naming the variable, nothing is sent. The key is never printed.
 * EXIT CODES: 0 only when the Command Center answered 2xx (or a dry run); 1 for bad arguments, a missing key, a refusal (401 403 409 410 429 5xx), a network failure or a timeout. Never silent.
 * The workflow step runs it with `continue-on-error: true`: a deploy never fails because its card failed, and the step still shows red.
 */
import { createHmac } from "node:crypto";
import { pathToFileURL } from "node:url";

export const KEY_ENV = "CC_DEPLOYS_KEY";
export const HOOK_ORIGIN = "https://control.oderajoseph.com";
const ORG = "ondutyops";
const TIMEOUT_MS = 8000;

/** repo -> product name on the card and bot id per environment. The bot id starts with the team id (`tacey`, `synaspeak`), as the receiver requires. The prod bot has no suffix, the dev bot ends `-dev` (tacey-site's ruling, WARDEN F1). */
export const REPOS = Object.freeze({
  tacey: { product: "Tacey", bots: { dev: "tacey-deploys", prod: "tacey-deploys" } },
  "tacey-site": { product: "Tacey Site", bots: { dev: "tacey-site-deploys-dev", prod: "tacey-site-deploys" } },
  "command-center": { product: "Command Center", bots: { dev: "tacey-cc-deploys-dev", prod: "tacey-cc-deploys" } },
  "tacey-admin": { product: "Tacey Admin", bots: { dev: "tacey-admin-deploys-dev", prod: "tacey-admin-deploys" } },
  "polaris-agent-kit": { product: "Polaris Agent Kit", bots: { dev: "tacey-pak-deploys", prod: "tacey-pak-deploys" } },
  "synaspeak-platform": { product: "SynaSpeak", bots: { dev: "synaspeak-deploys-dev", prod: "synaspeak-deploys" } },
});

const MAX_TITLE = 140;
const MAX_ERROR = 300;
const MAX_SECONDS = 2592000;
const CTRL = new RegExp("[\\u0000-\\u001f\\u007f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069\\u200b-\\u200f]", "g");
const oneLine = (s, max) => {
  const c = String(s ?? "").replace(CTRL, " ").replace(/\s+/g, " ").trim();
  return c.length > max ? `${c.slice(0, max - 1).trimEnd()}…` : c;
};
/** No address is ever printed as text on a card (the receiver shortens it anyway); a title or error with a URL in it loses the scheme. */
const noUrl = (s) => s.replace(/https?:\/\/\S+/gi, "[link]");

const VALUE_FLAGS = new Set(["repo", "env", "sha", "status", "url", "branch", "title", "pr", "seconds", "site", "error", "bot"]);
const BOT_ID = /^[a-z0-9][a-z0-9-]{1,63}$/;

/** Walks argv once: a value flag CONSUMES the next token whatever it looks like (a title of `--dry-run` is a title); only a token read as a flag can switch on --dry-run. */
function readFlags(argv) {
  const vals = new Map();
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--dry-run") dryRun = true;
    else if (t.startsWith("--") && VALUE_FLAGS.has(t.slice(2)) && i + 1 < argv.length) vals.set(t.slice(2), argv[++i]);
  }
  return { vals, dryRun };
}

export function parseArgs(argv) {
  const { vals, dryRun } = readFlags(argv);
  const flag = (n) => (vals.has(n) ? vals.get(n) : null);
  const repo = (flag("repo") ?? "").replace(/^ondutyops\//, "");
  const env = flag("env") ?? "";
  const sha = (flag("sha") ?? "").toLowerCase();
  const status = flag("status") ?? "";
  const url = flag("url") ?? "";
  const bot = flag("bot");
  if (bot !== null && !BOT_ID.test(bot)) return { parseError: "--bot must be a bot id (lowercase letters, digits and dashes)" };
  if (!REPOS[repo] && !bot) return { parseError: `--repo must be one of ${Object.keys(REPOS).join(", ")} (or pass --bot <id>)` };
  if (!["dev", "prod"].includes(env)) return { parseError: "--env dev|prod is required" };
  if (!/^[0-9a-f]{7,40}$/.test(sha)) return { parseError: "--sha <7 to 40 hex characters> is required" };
  if (!["success", "failure", "cancelled"].includes(status)) return { parseError: "--status success|failure|cancelled is required" };
  if (!/^https:\/\/[^\s/]+\S{0,280}$/.test(url)) return { parseError: "--url <https link to the run> is required" };
  const seconds = flag("seconds");
  if (seconds !== null && !(/^\d+$/.test(seconds) && Number(seconds) <= MAX_SECONDS)) return { parseError: "--seconds must be a whole number of seconds" };
  const pr = flag("pr");
  if (pr !== null && !/^\d{1,8}$/.test(pr)) return { parseError: "--pr must be a pull request number" };
  const branch = flag("branch");
  if (branch !== null && !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) return { parseError: "--branch has a character a card cannot carry" };
  const site = flag("site");
  if (site !== null && !/^https:\/\/[^\s/]+\S{0,280}$/.test(site)) return { parseError: "--site must be an https link" };
  return {
    repo, env, sha, status, url, site, branch, seconds: seconds === null ? null : Number(seconds), pr: pr === null ? null : Number(pr),
    title: flag("title"), error: flag("error"), bot, dryRun,
  };
}

/** The card in the receiver's format, in plain words: the product, the environment, what deployed, the commit, the result and the run link. Pure. */
export function buildCard(a) {
  const info = REPOS[a.repo] ?? { product: a.repo, bots: {} };
  const bot = a.bot ?? info.bots[a.env];
  const failed = a.status !== "success";
  const label = a.env === "prod" ? "PROD" : "dev";
  const what = a.title ? noUrl(oneLine(a.title, MAX_TITLE - 12)) : `commit ${a.sha.slice(0, 7)}`;
  const where = `Repo ${ORG}/${a.repo} · ${label} ${a.branch ? `from ${a.branch} · ` : ""}commit ${a.sha.slice(0, 7)}`;
  const card = {
    type: "deploy",
    product: oneLine(info.product, 40),
    env: a.env,
    status: failed ? "failed" : "live",
    commit: a.sha,
    title: oneLine(`${label} ${failed ? "FAILED" : "LIVE"} · ${what}`, MAX_TITLE),
    changed: [oneLine(where, 140)],
    links: { build: a.url, commit: `https://github.com/${ORG}/${a.repo}/commit/${a.sha}` },
  };
  if (a.pr !== null) { card.pr = a.pr; card.links.pr = `https://github.com/${ORG}/${a.repo}/pull/${a.pr}`; }
  if (a.seconds !== null) card.seconds = a.seconds;
  if (a.site && !failed) card.links.site = a.site;
  if (failed) card.error = noUrl(oneLine(a.error ?? (a.status === "cancelled" ? "The deploy was cancelled before it finished." : "The deploy failed. Open the run for the first error."), MAX_ERROR));
  // A failed PROD deploy is the one a phone should ring for (the receiver limits it to 5 in 10 minutes).
  return { bot, body: { card, ...(failed && a.env === "prod" ? { urgent: true } : {}) } };
}

/** HMAC-SHA256 hex over `v1:<bot>:<unix seconds>:<raw body>`, as every sender signs (docs/deploy-card-format.md step 2). */
export const sign = (key, bot, ts, body) => `v1=${createHmac("sha256", key).update(`v1:${bot}:${ts}:${body}`).digest("hex")}`;

/** Never throws. { code, out?, err? }: code 0 only when the Command Center accepted the card (or a dry run). */
export async function run(argv, { env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const a = parseArgs(argv);
  if (a.parseError) return { code: 1, err: `deploy-card: ${a.parseError}` };
  const { bot, body } = buildCard(a);
  if (!bot) return { code: 1, err: `deploy-card: no bot is named for ${a.repo} ${a.env}; pass --bot <id>` };
  if (a.dryRun) return { code: 0, out: JSON.stringify({ bot, ...body }, null, 2) };
  const key = String(env[KEY_ENV] ?? "").trim();
  if (!key) return { code: 1, err: `deploy-card: ${KEY_ENV} is not set, so the card for ${a.repo} ${a.env} was NOT posted. Set it as the ${a.env} environment secret of the repo.` };
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(now() / 1000));
  const safe = (s) => String(s).split(key).join("[key]").slice(0, 160);
  try {
    const res = await fetchImpl(`${HOOK_ORIGIN}/hook/${bot}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cc-timestamp": ts, "x-cc-signature": sign(key, bot, ts, raw) },
      body: raw,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.ok) return { code: 0, out: `deploy-card: posted ${a.repo} ${a.env} ${a.status} ${a.sha.slice(0, 7)} to #deploys as ${bot}` };
    let code = "";
    try {
      const e = (await res.json())?.error;
      if (typeof e === "string" && /^[a-z_]{1,40}$/.test(e)) code = ` ${e}`;
    } catch { /* no JSON body: the status alone */ }
    return { code: 1, err: safe(`deploy-card: NOT posted: HTTP ${res.status}${code} from bot ${bot}`) };
  } catch (err) {
    const name = err && typeof err === "object" && "name" in err ? String(err.name) : "error";
    return { code: 1, err: safe(`deploy-card: NOT posted (${name === "TimeoutError" || name === "AbortError" ? "timeout" : "network"})`) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const r = await run(process.argv.slice(2));
  if (r.out) console.log(r.out);
  if (r.err) console.error(r.err);
  process.exit(r.code);
}
