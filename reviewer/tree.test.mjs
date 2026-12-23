import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeTree } from "./tree.mjs";

test("writes every file, ignoring the PR's .gitattributes, symlinks inert", () => {
  const repo = mkdtempSync(join(tmpdir(), "tree-repo-"));
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.email=a@b", "-c", "user.name=t", ...a], { encoding: "utf8" });
  g("init", "-q");
  writeFileSync(join(repo, "hidden.ts"), "secret\r\n");
  writeFileSync(join(repo, ".gitattributes"), "hidden.ts export-ignore filter=x text eol=lf\n");
  symlinkSync("/etc/passwd", join(repo, "link"));
  mkdirSync(join(repo, "d"));
  writeFileSync(join(repo, "d", "run.sh"), "echo hi\n");
  chmodSync(join(repo, "d", "run.sh"), 0o755);
  g("add", "-A");
  g("commit", "-qm", "x");
  const sha = g("rev-parse", "HEAD").trim();

  const out = mkdtempSync(join(tmpdir(), "tree-out-"));
  assert.equal(writeTree(repo, sha, out), 4);
  const stored = execFileSync("git", ["-C", repo, "cat-file", "blob", `${sha}:hidden.ts`]);
  assert.deepEqual(readFileSync(join(out, "hidden.ts")), stored);
  assert.ok(lstatSync(join(out, "link")).isFile());
  assert.equal(readFileSync(join(out, "link"), "utf8"), "/etc/passwd");
  assert.ok(lstatSync(join(out, "d", "run.sh")).mode & 0o100);
});

test("non-UTF-8 names fail closed", async () => {
  const { splitNulStrict } = await import("./tree.mjs");
  assert.deepEqual(splitNulStrict(Buffer.from("M\0a.ts\0")), ["M", "a.ts"]);
  assert.throws(() => splitNulStrict(Buffer.from([0x61, 0xff, 0x00])), /not valid UTF-8/);
});
