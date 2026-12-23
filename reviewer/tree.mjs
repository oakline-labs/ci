import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

/**
 * Write every blob of `sha` into `outDir` byte for byte, straight from the object store.
 * `git archive` and `checkout-index` obey the PR's own .gitattributes (export-ignore, filters,
 * encodings), which could hide or alter files. This applies none of them. Symlinks become plain
 * text files holding their target; submodules are skipped.
 */
const strict = new TextDecoder("utf-8", { fatal: true });

/** Split NUL-separated git output strictly. A file name that is not valid UTF-8 fails the run
 *  (fail closed) instead of being folded into another name. */
export function splitNulStrict(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0) {
      if (i > start) parts.push(decode(buf.subarray(start, i)));
      start = i + 1;
    }
  }
  if (start < buf.length) parts.push(decode(buf.subarray(start)));
  return parts;
}

function decode(b) {
  try {
    return strict.decode(b);
  } catch {
    throw new Error("A file name in this change is not valid UTF-8. Rename it so it can be reviewed.");
  }
}

export function writeTree(repoDir, sha, outDir) {
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const listing = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-tree", "-r", "-z", "--full-tree", sha], {
    cwd: repoDir,
    maxBuffer: 256 * 1024 * 1024,
    env: gitEnv,
  });
  const blobs = splitNulStrict(listing)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, type, objectId] = line.slice(0, tab).split(" ");
      return { mode, type, objectId, path: line.slice(tab + 1) };
    })
    .filter((e) => e.type === "blob");
  const root = resolve(outDir);
  mkdirSync(root, { recursive: true });
  if (!blobs.length) return 0;

  const buf = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "cat-file", "--batch"], {
    cwd: repoDir,
    input: blobs.map((e) => e.objectId).join("\n") + "\n",
    maxBuffer: 1024 * 1024 * 1024,
    env: gitEnv,
  });
  const seen = new Set();
  let pos = 0;
  for (const e of blobs) {
    const nl = buf.indexOf(10, pos);
    const header = buf.subarray(pos, nl).toString();
    const size = Number(header.split(" ")[2]);
    if (!header.startsWith(e.objectId) || !Number.isFinite(size)) throw new Error("Unexpected git cat-file output.");
    const body = buf.subarray(nl + 1, nl + 1 + size);
    pos = nl + 1 + size + 1;
    const target = resolve(root, e.path);
    if (!target.startsWith(root + sep)) throw new Error(`Unsafe path in tree: ${e.path}`);
    if (seen.has(target)) throw new Error(`Two files map to the same path: ${e.path}`);
    seen.add(target);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body, { mode: e.mode === "100755" ? 0o755 : 0o644 });
  }
  return blobs.length;
}
