# ci

Shared CI building blocks for every oakline-labs project. Fix a step here once and every repo picks it up.

## AI code review

`.github/workflows/ai-review.yml` is a reusable workflow. A repo turns it on with one file:

```yaml
# .github/workflows/ai-review.yml in the product repo
name: AI Review
on:
  pull_request:
    branches: [main]
    types: [opened, synchronize, reopened, ready_for_review]
concurrency:
  group: ai-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  ai-review:
    uses: oakline-labs/ci/.github/workflows/ai-review.yml@main
    permissions:
      contents: read
      pull-requests: write
    secrets:
      claude-oauth-token: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

How it works:

0. **Mode**: full the first time, then **delta** (only what changed since the last complete review) unless
   the `full-review` label is set, the merge base moved or history was rewritten.
1. **Prepare** (`reviewer/controller.mjs prepare`): checks the PR is still open at the same commit,
   writes the patch, the head tree, a manifest of changed / required / skipped files, the PR text,
   the bot's last 10 reviews and the author's last 30 replies to `/tmp/review`.
2. **Review**: Claude Code (pinned version) runs read-only (`Read`, `Grep`, `Glob`), with an empty home
   and working directory so no settings, hooks or tool servers load, a dollar cap and a deadline.
   It writes prose; a second call with no tools turns that into JSON matching `reviewer/schema.json`,
   so partial findings are still posted after a timeout.
3. **Decide and post** (`reviewer/controller.mjs finish`): plain code maps paths, checks every required
   file was read, and picks the verdict:
   - **APPROVE**: complete, no warnings or criticals. Suggestions never block.
   - **REQUEST_CHANGES**: at least one warning or critical.
   - **COMMENT**: incomplete, timed out, failed or draft. Earlier bot approvals are withdrawn.

The review is advisory. It is not a required check. A human merges.

Per repo:

- `.github/ai-review/project.md`: project-specific rules, read from the **base** branch.
- `.github/code-review-generated`: one glob per line for generated files to skip, read from the base branch.
- A line containing `claude:ignore` is not flagged.
- Secret `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), or pass `anthropic-api-key` instead.

Each review shows `Round N of 15`. Working rules: fix real warnings and criticals, reply on the PR when a
finding is wrong (the next round reads replies), push once per round, leave suggestions alone.

Tests: `node --test reviewer/lib.test.mjs reviewer/tree.test.mjs`.

## Security scans

`.github/workflows/security.yml` is a reusable workflow: Gitleaks over the whole git history and Semgrep
over the code. A repo turns it on with:

```yaml
name: Security scans
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  security:
    uses: oakline-labs/ci/.github/workflows/security.yml@<commit sha>
    with:
      semgrep-configs: p/javascript p/typescript p/secrets
      paths: src
```

Reviewed, harmless Gitleaks matches (for example a public Supabase publishable key) go in the repo's
`.gitleaksignore` as fingerprints, with a comment saying why.

## Scorecard (eval/)

Measures the reviewer on pull requests with known answers, using the same prepare step, prompt and
model passes as real reviews (`reviewer/run-model.sh`). Nothing is posted.

```bash
node eval/run.mjs --cases ../.github-private/scorecard --repeat 2          # every case, twice
node eval/run.mjs --cases ../.github-private/scorecard --only vc-01,vc-h1  # a few cases
```

Cases contain product code, so they live in the private `oakline-labs/.github-private` repo
(`scorecard/`), never in this public repo.

- `cases.json`: each case is a real commit range (`base`, `head`) or a base commit plus a patch in
  `patches/`. `kind: bug` lists the findings that must be raised (file and line span);
  `kind: healthy` must get no warning or critical.
- `split: test` cases are printed as totals only. Change the prompt while looking at the `tune` cases,
  then check that the test totals did not drop.
- Each run appends its totals to `history.jsonl` next to the cases. Keep a prompt change only if it does not lower
  the caught count and does not raise wrongly blocked healthy PRs over two runs.
- Runs locally with your Claude login (`LOCAL_AUTH`), or with `CLAUDE_CODE_OAUTH_TOKEN` set.
