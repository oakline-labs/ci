// Host adapter for GitHub. The ONLY part with a GitHub token.
//   node controller.mjs prepare   build the workspace and prompt for the model
//   node controller.mjs finish    validate the model output, decide, post the review
//   node controller.mjs withdraw  dismiss every bot approval (the job failed)
//
// Env (set by the reusable workflow): GH_TOKEN, GITHUB_REPOSITORY, PR_NUMBER, HEAD_SHA, BASE_SHA,
// PR_DRAFT, REPO_DIR (PR checkout), WORK (workspace), REVIEWER_DIR, MAX_ROUNDS, BUDGET_USD,
// DEADLINE_MINUTES, CLAUDE_EXIT (finish only).
// OFFLINE_PR_JSON (scorecard only): path to {"title","body"}; prepare then makes no GitHub calls and
// treats the change as a first review with no comments.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BOT_LOGIN,
  buildBody,
  chooseMode,
  classifyChanged,
  evaluate,
  isBotReview,
  lastComplete,
  parseGeneratedList,
  roundNumber,
  sanitize,
} from "./lib.mjs";
import { splitNulStrict, writeTree } from "./tree.mjs";

const env = process.env;
const [owner, repo] = (env.GITHUB_REPOSITORY || "/").split("/");
const PR = Number(env.PR_NUMBER);
const HEAD = env.HEAD_SHA;
const BASE = env.BASE_SHA;
const WORK = env.WORK || "/tmp/review";
const REPO_DIR = env.REPO_DIR;
const CTX = join(WORK, "context");
const HEAD_DIR = join(WORK, "head") + "/";
const MAX_ROUNDS = Number(env.MAX_ROUNDS || 15);
const OFFLINE = env.OFFLINE_PR_JSON ? JSON.parse(readFileSync(env.OFFLINE_PR_JSON, "utf8")) : null;

async function gh(path, init = {}) {
  const res = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
  if (!res.ok) {
    const err = new Error(`GitHub API ${init.method || "GET"} ${path.split("?")[0]} failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.status === 204 ? null : res.json();
}

async function ghAll(path) {
  const out = [];
  for (let page = 1; page <= 20; page++) {
    const sep = path.includes("?") ? "&" : "?";
    const batch = await gh(`${path}${sep}per_page=100&page=${page}`);
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

function git(args, opts = {}) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: REPO_DIR,
    encoding: opts.encoding ?? "utf8",
    maxBuffer: 256 * 1024 * 1024,
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1" },
  });
}

/** Read a file from the BASE commit, never from the PR, so a PR cannot change its own rules. */
function readFromBase(path) {
  try {
    return git(["show", `${BASE}:${path}`]);
  } catch {
    return "";
  }
}

const state = (s) => writeFileSync(join(WORK, "state.json"), JSON.stringify(s, null, 2));

async function botReviews() {
  if (OFFLINE) return [];
  return (await ghAll(`/repos/${owner}/${repo}/pulls/${PR}/reviews`)).filter(isBotReview);
}

async function dismiss(reviews, message) {
  for (const r of reviews) {
    try {
      await gh(`/repos/${owner}/${repo}/pulls/${PR}/reviews/${r.id}/dismissals`, {
        method: "PUT",
        body: JSON.stringify({ message, event: "DISMISS" }),
      });
      console.log(`Withdrew earlier bot approval ${r.id}.`);
    } catch (e) {
      console.log(`::warning::Could not withdraw bot approval ${r.id} (${e.status}). A newer review from the same bot still replaces it.`);
    }
  }
}

async function prepare() {
  mkdirSync(CTX, { recursive: true });
  mkdirSync(HEAD_DIR, { recursive: true });

  const live = OFFLINE
    ? { state: "open", head: { sha: HEAD }, labels: [], user: { login: "scorecard" }, title: OFFLINE.title, body: OFFLINE.body }
    : await gh(`/repos/${owner}/${repo}/pulls/${PR}`);
  if (live.state !== "open" || live.head.sha !== HEAD) {
    console.log("PR closed or a newer commit was pushed. A newer run will review it.");
    return state({ skip: true });
  }

  // An approval of older code must not survive, even if this run later dies.
  const previous = await botReviews();
  await dismiss(
    previous.filter((r) => r.state === "APPROVED" && r.commit_id !== HEAD),
    "New commits were pushed.",
  );

  const mergeBase = git(["merge-base", BASE, HEAD]).trim();
  const changedSince = (from) => {
    // Name-status with -z: status, path.
    const raw = splitNulStrict(git(["diff", "--name-status", "-z", "--no-renames", from, HEAD], { encoding: "buffer" }));
    const out = [];
    for (let i = 0; i < raw.length; i += 2) out.push({ status: raw[i][0], path: raw[i + 1] });
    if (new Set(out.map((f) => f.path)).size !== out.length) throw new Error("Duplicate paths in the change list.");
    return out;
  };
  const changed = changedSince(mergeBase);
  const generated = parseGeneratedList(readFromBase(".github/code-review-generated"));
  const classified = classifyChanged(changed, generated);
  const last = lastComplete(previous);
  const { since, mode, why } = chooseMode({
    fullLabel: (live.labels || []).some((l) => l.name === "full-review"),
    last,
    headSha: HEAD,
    mergeBase,
    requiredPaths: classified.required,
    isAncestor: (sha) => {
      try {
        git(["merge-base", "--is-ancestor", sha, HEAD]);
        return true;
      } catch {
        return false;
      }
    },
  });
  const deltaPaths = since ? changedSince(since).map((f) => f.path) : null;

  const { skipped } = classified;
  const required = deltaPaths ? classified.required.filter((p) => deltaPaths.includes(p) || last.openPaths.includes(p)) : classified.required;
  const skipSet = new Set(skipped.map((s) => s.path));
  const patchPaths = changed.filter((f) => !skipSet.has(f.path) || f.status === "D").map((f) => f.path);

  // Patches go to a file, with lockfiles and generated files left out.
  const diff = patchPaths.length ? git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", mergeBase, HEAD, "--", ...patchPaths]) : "";
  writeFileSync(join(CTX, "pr.diff"), diff);
  if (since) {
    const paths = patchPaths.filter((p) => deltaPaths.includes(p));
    const delta = paths.length ? git(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--text", since, HEAD, "--", ...paths]) : "";
    writeFileSync(join(CTX, "delta.diff"), delta);
  }

  // The head tree without .git, so the reviewer can open any file. Written as raw blobs from the
  // object store: `git archive` and `checkout-index` both obey the PR's own .gitattributes
  // (export-ignore, filters, encodings), which could hide or alter files.
  writeTree(REPO_DIR, HEAD, HEAD_DIR);

  // Untrusted context: PR text, earlier bot reviews, the author's replies.
  const author = live.user.login;
  const issueComments = OFFLINE ? [] : await ghAll(`/repos/${owner}/${repo}/issues/${PR}/comments`);
  const reviewComments = OFFLINE ? [] : await ghAll(`/repos/${owner}/${repo}/pulls/${PR}/comments`);
  const replies = [...issueComments, ...reviewComments]
    .filter((c) => c.user?.login === author)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(-30);

  writeFileSync(join(CTX, "pr.md"), `# Title\n${live.title}\n\n# Description\n${live.body || "(none)"}\n`);
  writeFileSync(
    join(CTX, "previous-reviews.md"),
    previous.length
      ? previous.slice(-10).map((r) => `## Review on ${r.commit_id.slice(0, 12)} (${r.state})\n${r.body}\n`).join("\n")
      : "No earlier AI reviews on this pull request.\n",
  );
  writeFileSync(
    join(CTX, "author-replies.md"),
    replies.length ? replies.map((c) => `## ${c.created_at}${c.path ? ` on ${c.path}` : ""}\n${c.body}\n`).join("\n") : "No replies from the author.\n",
  );

  const round = roundNumber(previous);
  const manifest = { mode, since, changed, required, skipped, mergeBase, round, maxRounds: MAX_ROUNDS };
  writeFileSync(join(CTX, "manifest.json"), JSON.stringify(manifest, null, 2));

  const project = readFromBase(".github/ai-review/project.md");
  const base = readFileSync(join(env.REVIEWER_DIR, "prompt.md"), "utf8");
  const today = new Date().toISOString().slice(0, 10);
  const prompt = [
    base,
    project ? `\n## Project rules (from the base branch)\n${project}` : "",
    `\n## Facts for this run`,
    `- Today's date: ${today}. Do not call a version or date invalid because it is newer than you expect.`,
    `- Workspace: the head checkout is ${HEAD_DIR}. Context files are in ${CTX}/: manifest.json, pr.diff, pr.md, previous-reviews.md, author-replies.md.`,
    `- ${changed.length} changed file(s); ${required.length} must be read: they are listed under "required" in manifest.json.`,
    since
      ? `- DELTA review since ${since.slice(0, 12)}: read ${CTX}/delta.diff and the required files. pr.diff and the head checkout are context. Anchor new findings in what changed since then.`
      : `- Full review of the whole pull request.`,
    `- Allowances: up to $${env.BUDGET_USD || 10} and about ${env.DEADLINE_MINUTES || 25} minutes, and a context window large enough for these patches. Do not skip, sample or defer a required file. A review that leaves a required file unread cannot approve.`,
    `- Dependencies are not installed. That is not a coverage gap.`,
    `- This is review round ${round} of at most ${MAX_ROUNDS}.`,
    round > 1
      ? `- Re-review: re-check every earlier warning and critical in previous-reviews.md against the current code and the author's replies. Restate each one that is still open, in full. Drop ones that are fixed or that the author explained convincingly. Never raise an earlier suggestion again. Every NEW finding must fill why_in_this_change with the change that introduced it; if you cannot name one, leave the finding out.`
      : "",
  ].join("\n");
  writeFileSync(join(WORK, "prompt.txt"), prompt);

  const scope = since
    ? `Delta review since ${since.slice(0, 12)}: ${deltaPaths.length} file(s) changed since the last complete review (${changed.length} in the whole pull request).`
    : round > 1 ? `Full review: ${why}.` : "";
  state({ skip: false, round, changedPaths: changed.map((f) => f.path), required, skipped, deltaPaths, mergeBase, scope, draft: env.PR_DRAFT === "true" });
  console.log(`Prepared round ${round}: ${changed.length} changed, ${required.length} required, ${skipped.length} skipped.`);
}

async function withdraw() {
  const approvals = (await botReviews()).filter((r) => r.state === "APPROVED");
  await dismiss(approvals, "The AI review failed. Earlier approval withdrawn.");
}

async function finish() {
  const s = JSON.parse(readFileSync(join(WORK, "state.json"), "utf8"));
  if (s.skip) return;

  let review = null;
  let cost;
  let failure = null;
  const exit = Number(env.CLAUDE_EXIT ?? 1);
  if (exit === 124) failure = "The review timed out before it finished.";
  else if (exit !== 0) failure = `The reviewer exited with an error (code ${exit}).`;
  const outFile = join(WORK, "out.json");
  if (existsSync(outFile)) {
    try {
      const out = JSON.parse(readFileSync(outFile, "utf8"));
      cost = out.total_cost_usd;
      if (out.is_error) failure = failure || "The reviewer reported an error.";
      if (out.structured_output && Array.isArray(out.structured_output.findings)) review = out.structured_output;
    } catch {
      failure = failure || "The reviewer output was not valid JSON.";
    }
  }
  if (!review && !failure) failure = "The reviewer returned no structured result.";
  if (review && JSON.stringify(review).match(/sk-ant-[A-Za-z0-9_-]{10,}|gh[pousr]_[A-Za-z0-9]{30,}/)) {
    throw new Error("Review output looks like it contains a credential. Not posting it.");
  }

  const result = evaluate({ review, changedPaths: s.changedPaths, requiredPaths: s.required, headDir: HEAD_DIR, draft: s.draft, failure, deltaPaths: s.deltaPaths });

  // Re-read the PR. If the head moved, a newer run is coming: post nothing.
  const live = await gh(`/repos/${owner}/${repo}/pulls/${PR}`);
  if (live.state !== "open" || live.head.sha !== HEAD) {
    console.log("Head moved while reviewing. Not posting; the newer run will.");
    return;
  }

  const mine = await botReviews();
  const approvals = mine.filter((r) => r.state === "APPROVED");
  // Old approvals never survive: always withdraw ones on older commits, and all of them
  // when this round does not approve.
  await dismiss(
    result.verdict === "APPROVE" ? approvals.filter((r) => r.commit_id !== HEAD) : approvals,
    "Superseded by a newer AI review.",
  );

  const body = buildBody({
    result,
    review,
    headSha: HEAD,
    baseSha: s.mergeBase,
    scope: s.scope,
    round: s.round,
    maxRounds: MAX_ROUNDS,
    changedCount: s.changedPaths.length,
    requiredCount: s.required.length,
    skipped: s.skipped,
    draft: s.draft,
    cost,
  });

  if (mine.some((r) => r.commit_id === HEAD && r.body === body)) {
    console.log("An identical review already exists on this commit. Not posting a duplicate.");
    return;
  }
  // The bot cannot approve or request changes on its own PR; post a comment then.
  const event = live.user.login === BOT_LOGIN ? "COMMENT" : result.verdict;
  await gh(`/repos/${owner}/${repo}/pulls/${PR}/reviews`, {
    method: "POST",
    body: JSON.stringify({ commit_id: HEAD, event, body }),
  });
  console.log(
    `Posted ${event} (round ${s.round}/${MAX_ROUNDS}): ${result.blocking.length} blocking, ${result.suggestions.length} suggestion(s), complete=${result.complete}${typeof cost === "number" ? `, cost $${cost.toFixed(2)}` : ""}.`,
  );
}

const cmd = process.argv[2];
try {
  if (cmd === "prepare") await prepare();
  else if (cmd === "finish") await finish();
  else if (cmd === "withdraw") await withdraw();
  else throw new Error(`Unknown command: ${cmd}`);
} catch (e) {
  // A failure never turns into "no findings": withdraw every bot approval, then fail the job.
  console.log(`::error::${sanitize(e.message)}`);
  try {
    await withdraw();
  } catch {
    // Nothing more to do; the job fails below.
  }
  process.exit(1);
}
