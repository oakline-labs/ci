// Pure decision logic for the AI review. No network, no GitHub, no model calls.
// The model judges the code. This file decides coverage and the verdict, so the model
// cannot talk its way into an approval.

export const MARKER = "<!-- oakline-ai-review -->";
export const COMPLETE_PREFIX = "<!-- oakline-ai-review:complete";
export const BOT_LOGIN = "github-actions[bot]";

// Files the reviewer never has to read.
const LOCKFILES = [
  /(^|\/)package-lock\.json$/,
  /(^|\/)pnpm-lock\.yaml$/,
  /(^|\/)yarn\.lock$/,
  /(^|\/)bun\.lockb?$/,
  /(^|\/)Cargo\.lock$/,
  /(^|\/)poetry\.lock$/,
  /(^|\/)uv\.lock$/,
];
const DEFAULT_GENERATED = [/(^|\/)dist\//, /(^|\/)build\//, /(^|\/)node_modules\//, /\.min\.(js|css)$/, /\.tsbuildinfo$/];
// Inert binaries may stay unread. Archives and executables may not.
const INERT = /\.(png|jpe?g|gif|webp|avif|ico|bmp|tiff?|pdf|docx?|xlsx?|pptx?|woff2?|ttf|otf|eot|mp3|mp4|mov|wav|ogg|webm|parquet|sqlite)$/i;

/** Turn a glob like "src/gen/**" or "*.pb.ts" into a RegExp matched against repo paths. */
export function globToRegExp(glob) {
  const g = glob.trim().replace(/^\.\//, "");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        re += ".*";
        i++;
        if (g[i + 1] === "/") i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  // A pattern without a slash matches the file name anywhere.
  return g.includes("/") ? new RegExp(`^${re}$`) : new RegExp(`(^|/)${re}$`);
}

/** Parse the repo's .github/code-review-generated file (one glob per line, # comments). */
export function parseGeneratedList(text) {
  return (text || "")
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter(Boolean)
    .map(globToRegExp);
}

/**
 * Split changed files into what the reviewer must read and what it may skip.
 * changed: [{ path, status }] where status is a git name-status letter (A, M, D, R...).
 */
export function classifyChanged(changed, generatedPatterns = []) {
  const required = [];
  const skipped = [];
  for (const f of changed) {
    if (f.status === "D") {
      skipped.push({ path: f.path, reason: "deleted" });
    } else if (LOCKFILES.some((r) => r.test(f.path))) {
      skipped.push({ path: f.path, reason: "lockfile" });
    } else if (DEFAULT_GENERATED.some((r) => r.test(f.path)) || generatedPatterns.some((r) => r.test(f.path))) {
      skipped.push({ path: f.path, reason: "generated" });
    } else if (INERT.test(f.path)) {
      skipped.push({ path: f.path, reason: "binary" });
    } else {
      required.push(f.path);
    }
  }
  return { required, skipped };
}

const COMPLETE_LINE = /^<!-- oakline-ai-review:complete sha=([0-9a-f]{40}) base=([0-9a-f]{40}) open=([A-Za-z0-9+/=]+) -->$/;

/** The newest earlier review that read everything: { sha, base, openPaths } (base = merge base), or null.
 *  openPaths are the files that still had a warning or critical: the next round must read them again. */
export function lastComplete(previousBotReviews) {
  for (let i = previousBotReviews.length - 1; i >= 0; i--) {
    const m = COMPLETE_LINE.exec((previousBotReviews[i].body || "").split("\n")[1]?.trim() || "");
    if (m) return { sha: m[1], base: m[2], openPaths: JSON.parse(Buffer.from(m[3], "base64").toString("utf8")) };
    // A later incomplete round that found problems is recorded nowhere else: start over.
    if (/^- \*\*(warning|critical):/m.test(previousBotReviews[i].body || "")) return null;
  }
  return null;
}

/**
 * Delta (only what changed since the last complete review) or full.
 * isAncestor(sha) says whether sha is still in the head's history.
 */
export function chooseMode({ fullLabel, last, headSha, mergeBase, isAncestor, requiredPaths }) {
  const full = (why) => ({ mode: "full", since: null, why });
  if (fullLabel) return full("the full-review label is set");
  if (!last) return full("no earlier complete review");
  if (last.sha === headSha) return full("this commit was already reviewed in full");
  if (last.base !== mergeBase) return full("the merge base moved");
  if (!isAncestor(last.sha)) return full("history was rewritten");
  if (!last.openPaths.every((p) => requiredPaths.includes(p))) return full("an open finding is on a deleted, skipped or reverted file");
  return { mode: "delta", since: last.sha, why: "" };
}

/** Map a path the model reported back to a repo-relative path. */
export function normalizePath(p, headDir) {
  let out = String(p || "").trim();
  if (headDir && out.startsWith(headDir)) out = out.slice(headDir.length);
  return out.replace(/^\/+/, "").replace(/^\.\//, "");
}

/**
 * Decide the outcome in code.
 * review: { summary, findings: [{path,line,severity,title,body,why_in_this_change?}], coverage: { reviewed_paths } } | null
 */
export function evaluate({ review, changedPaths, requiredPaths, headDir, draft = false, failure = null, deltaPaths = null }) {
  const changedSet = new Set(changedPaths);
  const kept = [];
  const dropped = [];
  const reasons = [];

  if (failure) reasons.push(failure);
  if (!review) {
    if (!failure) reasons.push("The reviewer returned no result.");
  } else {
    for (const f of review.findings || []) {
      const path = normalizePath(f.path, headDir);
      if (!changedSet.has(path)) {
        dropped.push({ ...f, path });
      } else {
        kept.push({ ...f, path });
      }
    }
  }
  if (dropped.length) reasons.push(`${dropped.length} finding(s) pointed at files outside this change and were dropped.`);

  const reviewed = new Set((review?.coverage?.reviewed_paths || []).map((p) => normalizePath(p, headDir)));
  const missing = review ? requiredPaths.filter((p) => !reviewed.has(p)) : [...requiredPaths];
  if (review && missing.length) reasons.push(`${missing.length} changed file(s) were not reported as read.`);

  const complete = reasons.length === 0;
  const blocking = kept.filter((f) => f.severity === "critical" || f.severity === "warning");
  // In a delta review, suggestions on files untouched since the last review are left out.
  // Warnings and criticals are always kept.
  const allSuggestions = kept.filter((f) => f.severity === "suggestion");
  const deltaSet = deltaPaths && new Set(deltaPaths);
  const suggestions = deltaSet ? allSuggestions.filter((f) => deltaSet.has(f.path)) : allSuggestions;
  const outOfScope = allSuggestions.length - suggestions.length;

  let verdict;
  if (!complete || draft) verdict = "COMMENT";
  else if (blocking.length) verdict = "REQUEST_CHANGES";
  else verdict = "APPROVE";

  return { verdict, complete, blocking, suggestions, outOfScope, dropped, missing, reasons };
}

/**
 * Clean model text before posting: escape HTML comment markers so a finding can never forge
 * a marker, break @ so the bot cannot ping anyone, and collapse newlines so model text cannot
 * start a line (or a fake section) of its own.
 */
export function sanitize(text) {
  return String(text ?? "")
    .replace(/<!--/g, "&lt;!--")
    .replace(/-->/g, "--&gt;")
    .replace(/@/g, "@\u200b")
    .replace(/\s*\n\s*/g, " ")
    .trim()
    .slice(0, 4000);
}

/** A review counts as the bot's only if the bot wrote it and the marker is on the first line. */
export function isBotReview(r) {
  return r?.user?.login === BOT_LOGIN && typeof r.body === "string" && r.body.split("\n")[0].trim() === MARKER;
}

/** Number of this review round: earlier bot reviews on this PR, plus one. */
export function roundNumber(previousBotReviews) {
  return previousBotReviews.length + 1;
}

function findingLine(f) {
  const why = f.why_in_this_change ? ` In this change set because: ${sanitize(f.why_in_this_change)}` : "";
  return `- **${f.severity}: ${sanitize(f.path)}:${Number(f.line) || 1} — ${sanitize(f.title)}**\n  ${sanitize(f.body)}${why}`;
}

/** Build the review body that gets posted on the PR. */
export function buildBody({ result, review, headSha, baseSha, round, maxRounds, changedCount, requiredCount, skipped, draft, cost, scope }) {
  const lines = [MARKER];
  if (result.complete) {
    const paths = [...new Set(result.blocking.map((f) => f.path))];
    const open = Buffer.from(JSON.stringify(paths)).toString("base64");
    lines.push(`${COMPLETE_PREFIX} sha=${headSha} base=${baseSha} open=${open} -->`);
  }
  lines.push("## AI Code Review", "");
  lines.push(`Reviewed commit: \`${headSha.slice(0, 12)}\` · Round ${round} of ${maxRounds}`, "");

  if (scope) lines.push(sanitize(scope), "");

  let status;
  if (draft) status = "Draft review — no approval.";
  else if (!result.complete) status = "Review incomplete — no approval.";
  else if (result.verdict === "REQUEST_CHANGES") status = "Changes requested.";
  else status = "No blocking findings. Ready for a human to merge.";
  lines.push(status, "");

  if (review?.summary) lines.push(sanitize(review.summary), "");
  if (result.reasons.length) {
    lines.push("Why incomplete:");
    for (const r of result.reasons) lines.push(`- ${sanitize(r)}`);
    if (result.missing.length) lines.push(`- Not read: ${result.missing.slice(0, 30).map(sanitize).join(", ")}${result.missing.length > 30 ? ", …" : ""}`);
    lines.push("");
  }

  if (result.blocking.length) {
    for (const f of result.blocking) lines.push(findingLine(f));
    lines.push("");
  }
  if (result.suggestions.length) {
    lines.push("### Suggestions (optional)");
    lines.push("Suggestions do not affect approval, need no reply or fix, and will not be raised again.");
    for (const f of result.suggestions) lines.push(findingLine(f));
    lines.push("");
  }
  if (result.outOfScope) lines.push(`${result.outOfScope} suggestion(s) outside this delta were left out.`, "");
  if (skipped.length) {
    lines.push(`Skipped (not required): ${skipped.slice(0, 20).map((s) => `${sanitize(s.path)} (${s.reason})`).join(", ")}${skipped.length > 20 ? ", …" : ""}`, "");
  }
  const costText = typeof cost === "number" ? ` · cost $${cost.toFixed(2)}` : "";
  lines.push(`Coverage: ${changedCount} changed file(s), ${requiredCount} required; ${result.complete ? "reviewer reported complete" : "incomplete"}${costText}.`);
  return lines.join("\n");
}
