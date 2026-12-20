import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { globToRegExp, SECRET_FILE_EXCLUDES } from "@agentic-action/core";

const SKIP_DIR_NAMES = new Set([".git", "node_modules"]);

let bwrapAvailable: boolean | undefined;

export function probeBwrap(): boolean {
  try {
    execFileSync(
      "bwrap",
      [
        "--die-with-parent",
        "--unshare-pid",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--",
        "/bin/true",
      ],
      { stdio: "ignore", timeout: 3000 },
    );
    return true;
  } catch {
    return false;
  }
}

export function isBwrapAvailable(): boolean {
  if (process.env.PI_DISABLE_BWRAP === "1") return false;
  if (bwrapAvailable === undefined) {
    bwrapAvailable = probeBwrap();
  }
  return bwrapAvailable;
}

export function resetBwrapProbeCache(): void {
  bwrapAvailable = undefined;
}

export function wrapPiWithBwrap(options: {
  piBin: string;
  argv: readonly string[];
  cwd: string;
  writablePaths?: readonly string[];
}): { command: string; argv: string[] } {
  if (!isBwrapAvailable()) {
    return { command: options.piBin, argv: [...options.argv] };
  }

  const binds: string[] = [];
  const seen = new Set<string>();
  const addBind = (raw?: string) => {
    if (!raw) return;
    const abs = resolve(raw);
    if (!existsSync(abs) || seen.has(abs)) return;
    seen.add(abs);
    binds.push("--bind", abs, abs);
  };

  addBind(options.cwd);
  addBind(process.env.HOME);
  addBind(process.env.TMPDIR || "/tmp");
  addBind("/tmp");
  addBind(process.env.RUNNER_TEMP);
  addBind(process.env.PI_CODING_AGENT_DIR);
  for (const extra of options.writablePaths ?? []) addBind(extra);

  return {
    command: "bwrap",
    argv: [
      "--die-with-parent",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      ...binds,
      "--chdir",
      resolve(options.cwd),
      "--",
      options.piBin,
      ...options.argv,
    ],
  };
}

function isSecretPath(relPath: string, regexes: readonly RegExp[]): boolean {
  const normalized = relPath.split("\\").join("/");
  return regexes.some((re) => re.test(normalized));
}

function walkFiles(root: string, current: string, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(current, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    out.push(relative(root, full).split("\\").join("/"));
  }
}

export function maskWorkspaceSecrets(cwd: string): () => void {
  const regexes = SECRET_FILE_EXCLUDES.map(globToRegExp);
  const files: string[] = [];
  walkFiles(cwd, cwd, files);
  const matches = files.filter((rel) => isSecretPath(rel, regexes));
  if (matches.length === 0) {
    return () => {};
  }

  const stashRoot = mkdtempSync(join(tmpdir(), "pi-secret-mask-"));
  const moved: Array<{ from: string; to: string }> = [];
  for (const rel of matches) {
    const from = join(cwd, rel);
    if (!existsSync(from) || !statSync(from).isFile()) continue;
    const to = join(stashRoot, rel);
    mkdirSync(join(to, ".."), { recursive: true });
    renameSync(from, to);
    moved.push({ from, to });
  }

  return () => {
    for (const item of moved) {
      try {
        mkdirSync(join(item.from, ".."), { recursive: true });
        if (existsSync(item.to)) renameSync(item.to, item.from);
      } catch {
        // Best-effort restore; leftover stash is outside the workspace.
      }
    }
    rmSync(stashRoot, { recursive: true, force: true });
  };
}
