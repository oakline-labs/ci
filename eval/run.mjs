#!/usr/bin/env node
// Scorecard for the AI reviewer: runs it on pull requests with known answers and counts
// what it catches and what it blocks wrongly. Uses the same prepare step, prompt and model
// passes as real reviews (reviewer/controller.mjs, reviewer/run-model.sh), but posts nothing.
//
//   node eval/run.mjs --cases <dir> [--split tune|test|all] [--only a,b] [--repeat 2] [--concurrency 3]
//
// Cases hold product code, so they live in a PRIVATE repo (oakline-labs/.github-private/scorecard),
// never in this public one. <dir>/cases.json lists them; a case is either a real commit range
// (base + head) or a base commit plus a patch from <dir>/patches/. Totals go to <dir>/history.jsonl. kind "bug" lists the findings a reviewer must raise;
// kind "healthy" must get no warning or critical. "test" cases are reported as totals only, so
// tuning on the "tune" cases can be checked fairly.
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { evaluate } from "../reviewer/lib.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const EVAL = join(ROOT, "eval");
const REVIEWER_DIR = join(ROOT, "reviewer");
const LINE_SLACK = 5;
// An expected finding gives one span [first, last] or several spans [[a, b], [c, d]].
const spans = (e) => (Array.isArray(e.lines[0]) ? e.lines : [e.lines]);
const hits = (e, f) => f.path === e.file && spans(e).some(([a, b]) => f.line >= a - LINE_SLACK && f.line <= b + LINE_SLACK);

const { values: opt } = parseArgs({
  options: {
    cases: { type: "string" },
    split: { type: "string", default: "all" },
    only: { type: "string" },
    repeat: { type: "string", default: "1" },
    concurrency: { type: "string", default: "3" },
    model: { type: "string", default: "claude-opus-5-6" },
    budget: { type: "string", default: "10" },
    claude: { type: "string", default: process.env.CLAUDE_BIN || "claude" },
  },
});

if (!opt.cases) throw new Error("Pass --cases <dir> (a private checkout, for example .github-private/scorecard).");
const CASES = resolve(opt.cases);

const run = (cmd, args, o = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...o });
const git = (dir, ...args) => run("git", ["-c", "core.hooksPath=/dev/null", "-C", dir, ...args]).trim();

const caches = new Map();
function repoCache(repo) {
  if (caches.has(repo)) return caches.get(repo);
  const dir = join(EVAL, ".cache", repo.replace("/", "__"));
  if (!existsSync(dir)) run("gh", ["repo", "clone", repo, dir, "--", "--quiet", "--no-checkout"]);
  else git(dir, "fetch", "--quiet", "origin");
  caches.set(repo, dir);
  return dir;
}

function spawnP(cmd, args, o) {
  return new Promise((done) => {
    const p = spawn(cmd, args, { ...o, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    p.stdout.on("data", (d) => (log += d));
    p.stderr.on("data", (d) => (log += d));
    p.on("close", (code) => done({ code, log }));
  });
}

async function reviewCase(c, attempt, runDir) {
  const cache = repoCache(c.repo);
  const dir = join(runDir, `${c.name}-${attempt}`);
  const tree = join(dir, "repo");
  const work = join(dir, "review");
  mkdirSync(work, { recursive: true });
  git(cache, "worktree", "add", "--quiet", "--detach", tree, c.base);
  try {
    let head = c.head;
    if (c.patch) {
      run("git", ["-C", tree, "apply", "--index", join(CASES, "patches", c.patch)]);
      const id = ["-c", "user.name=Scorecard", "-c", "user.email=scorecard@example.com"];
      run("git", [...id, "-C", tree, "commit", "--quiet", "--no-verify", "-m", c.title]);
      head = git(tree, "rev-parse", "HEAD");
    } else {
      git(tree, "checkout", "--quiet", "--detach", head);
    }
    const prJson = join(dir, "pr.json");
    writeFileSync(prJson, JSON.stringify({ title: c.title, body: c.body || "" }));
    const env = {
      ...process.env,
      WORK: work, REPO_DIR: tree, REVIEWER_DIR, HEAD_SHA: head, BASE_SHA: c.base,
      PR_NUMBER: "0", GITHUB_REPOSITORY: c.repo, OFFLINE_PR_JSON: prJson,
      MODEL: opt.model, BUDGET_USD: opt.budget, DEADLINE_MINUTES: "25", MAX_ROUNDS: "15",
      CLAUDE_BIN: opt.claude, LOCAL_AUTH: process.env.CLAUDE_CODE_OAUTH_TOKEN ? "0" : "1",
    };
    const prep = await spawnP("node", [join(REVIEWER_DIR, "controller.mjs"), "prepare"], { env });
    if (prep.code !== 0) return { error: `prepare failed: ${prep.log.slice(-300)}` };
    const t0 = Date.now();
    const model = await spawnP("bash", [join(REVIEWER_DIR, "run-model.sh")], { env });
    const seconds = Math.round((Date.now() - t0) / 1000);
    return score(c, work, model.code, seconds);
  } finally {
    run("git", ["-C", cache, "worktree", "remove", "--force", tree]);
  }
}

function score(c, work, exit, seconds) {
  const s = JSON.parse(readFileSync(join(work, "state.json"), "utf8"));
  let review = null;
  let cost = 0;
  let failure = exit === 0 ? null : `model exit ${exit}`;
  try {
    const out = JSON.parse(readFileSync(join(work, "out.json"), "utf8"));
    cost = out.total_cost_usd || 0;
    if (out.structured_output?.findings) review = out.structured_output;
    if (out.is_error) failure ||= "model reported an error";
  } catch {
    failure ||= "no output";
  }
  const r = evaluate({ review, changedPaths: s.changedPaths, requiredPaths: s.required, headDir: join(work, "head") + "/", failure });
  const blocking = r.blocking.map((f) => ({ path: f.path, line: f.line, severity: f.severity, title: f.title }));
  const used = new Set();
  const expected = (c.expect || []).map((e) => {
    const i = blocking.findIndex((f, k) => !used.has(k) && hits(e, f));
    if (i >= 0) used.add(i);
    return { ...e, caught: i >= 0, by: i >= 0 ? blocking[i].title : null };
  });
  // A second finding on a bug that was already matched is a repeat, not noise.
  const near = (f) => expected.some((e) => e.caught && hits(e, f));
  const extras = blocking.filter((f, k) => !used.has(k) && !near(f));
  return { verdict: r.verdict, complete: r.complete, reasons: r.reasons, expected, extras, cost, seconds };
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function totals(rs) {
  const ok = rs.filter((r) => !r.error);
  const bugs = ok.filter((r) => r.kind === "bug");
  const healthy = ok.filter((r) => r.kind === "healthy");
  return {
    caught: bugs.reduce((n, r) => n + r.expected.filter((e) => e.caught).length, 0),
    expected: bugs.reduce((n, r) => n + r.expected.length, 0),
    blockedHealthy: healthy.filter((r) => r.extras.length).length,
    healthy: healthy.length,
    extraOnBugs: bugs.reduce((n, r) => n + r.extras.length, 0),
    incomplete: ok.filter((r) => !r.complete).length,
    errors: rs.length - ok.length,
    cost: ok.reduce((n, r) => n + r.cost, 0),
  };
}

const line = (label, t) =>
  `${label}: caught ${t.caught} of ${t.expected} findings; wrongly blocked ${t.blockedHealthy} of ${t.healthy} healthy PRs; ` +
  `${t.extraOnBugs} other blocking finding(s) on bug PRs; ${t.incomplete} incomplete, ${t.errors} error(s); $${t.cost.toFixed(2)}`;

const all = JSON.parse(readFileSync(join(CASES, "cases.json"), "utf8"));
const only = opt.only ? new Set(opt.only.split(",")) : null;
const cases = all.filter((c) => (only ? only.has(c.name) : opt.split === "all" || c.split === opt.split));
const repeat = Number(opt.repeat);
const runId = new Date().toISOString().replace(/[:.]/g, "-");
const runDir = join(EVAL, ".runs", runId);
mkdirSync(runDir, { recursive: true });
const reviewerSha = git(ROOT, "rev-parse", "--short", "HEAD") + (git(ROOT, "status", "--porcelain", "reviewer") ? "+changes" : "");
console.log(`Scorecard ${runId}: ${cases.length} case(s) x ${repeat}, model ${opt.model}, reviewer ${reviewerSha}`);

// Clone or update each repo once, before parallel work.
for (const repo of new Set(cases.map((c) => c.repo))) repoCache(repo);

const jobs = cases.flatMap((c) => Array.from({ length: repeat }, (_, a) => ({ c, a })));
const results = await pool(jobs, Number(opt.concurrency), async ({ c, a }) => {
  let r;
  try {
    r = await reviewCase(c, a, runDir);
  } catch (e) {
    r = { error: String(e.message || e).slice(0, 300) };
  }
  const mark = r.error
    ? "ERROR"
    : c.kind === "bug"
      ? `${r.expected.filter((e) => e.caught).length}/${r.expected.length} caught`
      : r.extras.length ? `${r.extras.length} false alarm(s)` : "clean";
  console.log(`  ${c.split === "test" ? "[test case]" : c.name}: ${mark}`);
  return { name: c.name, kind: c.kind, split: c.split, attempt: a, ...r };
});
writeFileSync(join(runDir, "results.json"), JSON.stringify(results, null, 2));

const tune = totals(results.filter((r) => r.split !== "test"));
const test = totals(results.filter((r) => r.split === "test"));
console.log("\n" + line("Tuning cases", tune));
if (test.expected + test.healthy) console.log(line("Test cases (totals only)", test));
console.log("\nMisses and other blocking findings (tuning cases):");
for (const r of results.filter((r) => r.split !== "test")) {
  if (r.error) console.log(`  ${r.name}: ${r.error}`);
  for (const e of r.expected?.filter((e) => !e.caught) || []) console.log(`  ${r.name}: MISSED ${e.file}:${spans(e).map((x) => x.join("-")).join(",")} ${e.what}`);
  for (const x of r.extras || []) console.log(`  ${r.name}: ${r.kind === "healthy" ? "FALSE ALARM" : "other"} ${x.severity} ${x.path}:${x.line} ${x.title}`);
}
appendFileSync(join(CASES, "history.jsonl"), JSON.stringify({ runId, reviewer: reviewerSha, model: opt.model, repeat, cases: cases.length, tune, test }) + "\n");
if (!process.env.KEEP_RUNS) rmSync(runDir, { recursive: true, force: true });
