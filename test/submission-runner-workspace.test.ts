import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectCommands, npmInstallStale, runTests } from "../src/testRunner.ts";
import { commitAll, diffAgainstBase, ensureWorkspace, syncWithBase } from "../src/workspace.ts";
import { makeOrigin, REPO } from "./fixtures/harness.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "nc-submission-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const earlier = new Date("2020-01-01T00:00:00Z");
const later = new Date("2020-01-02T00:00:00Z");

// Publish an upstream change to the temporary bare fixture without touching any external remote.
function advanceOrigin(origin: string, file: string, content: string): string {
  const source = join(dir, "origin-src");
  writeFileSync(join(source, file), content);
  git(source, "add", "--", file);
  git(source, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "upstream change");
  git(origin, "fetch", "-q", source, "main:main");
  return git(source, "rev-parse", "HEAD");
}

describe("submission test runner", () => {
  it.each([
    { name: "ignores coverage when no test script exists", scripts: { coverage: "node coverage.js" }, test: null },
    { name: "ignores coverage when npm test is still the initializer placeholder", scripts: { test: 'echo "Error: no test specified" && exit 1', coverage: "node coverage.js" }, test: null },
    { name: "uses npm test when no coverage script exists", scripts: { test: "node test.js" }, test: ["npm", "test", "--silent"] }
  ])("$name", ({ scripts, test }) => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts }));
    expect(detectCommands(dir)).toEqual({ test, install: null });
  });

  it("runs the project's coverage command instead of bare npm test", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { test: "node missing.js", coverage: "node coverage.cjs" }
    }));
    writeFileSync(join(dir, "coverage.cjs"), 'require("node:fs").writeFileSync("lcov.info", "fixture report");');
    expect(await runTests(dir, detectCommands(dir), 10_000)).toMatchObject({
      command: "npm run coverage --silent", passed: true, exitCode: 0
    });
    expect(readFileSync(join(dir, "lcov.info"), "utf8")).toBe("fixture report");
  });

  it("detects missing and stale npm installs without comparing timestamps when the project has no lockfile", () => {
    const modules = join(dir, "node_modules");
    const installed = join(modules, ".package-lock.json");
    const lock = join(dir, "package-lock.json");

    expect(npmInstallStale(dir)).toBe(true);
    mkdirSync(modules);
    expect(npmInstallStale(dir)).toBe(true);
    writeFileSync(installed, "{}");
    expect(npmInstallStale(dir)).toBe(false);
    writeFileSync(lock, "{}");
    utimesSync(installed, earlier, earlier);
    utimesSync(lock, earlier, earlier);
    expect(npmInstallStale(dir)).toBe(false);
    utimesSync(lock, later, later);
    expect(npmInstallStale(dir)).toBe(true);
  });

  it("reuses fresh dependencies but reports an npm ci failure before running tests against stale dependencies", async () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { test: "node test.cjs" }, devDependencies: { fixture: "file:./fixture" }
    }));
    const marker = join(dir, "test-ran");
    writeFileSync(join(dir, "test.cjs"), 'require("node:fs").writeFileSync("test-ran", "yes");');
    const lock = join(dir, "package-lock.json");
    const installed = join(dir, "node_modules", ".package-lock.json");
    mkdirSync(join(dir, "node_modules"));
    // This invalid project lock is harmless until npm ci is invoked; npm is explicitly offline.
    writeFileSync(lock, "not JSON");
    writeFileSync(installed, "{}");
    utimesSync(lock, earlier, earlier);
    utimesSync(installed, later, later);
    const commands = detectCommands(dir);
    expect(commands.install?.slice(0, 2)).toEqual(["npm", "ci"]);
    const offline = { ...commands, install: [...commands.install!, "--offline"] };

    expect(await runTests(dir, offline, 10_000)).toMatchObject({ command: "npm test --silent", passed: true });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    utimesSync(installed, earlier, earlier);
    utimesSync(lock, later, later);
    const result = await runTests(dir, offline, 10_000);
    expect(result).toMatchObject({
      command: offline.install.join(" "), ran: true, passed: false, timedOut: false, note: "dependency install failed"
    });
    expect(result.exitCode).toBe(1);
    expect(existsSync(marker)).toBe(false);
  }, 15_000);

  it("installs a missing local dependency before running npm test", async () => {
    mkdirSync(join(dir, "fixture"));
    writeFileSync(join(dir, "fixture", "package.json"), JSON.stringify({ name: "fixture", version: "1.0.0" }));
    writeFileSync(join(dir, "fixture", "index.js"), 'module.exports = "dependency installed";');
    writeFileSync(join(dir, "package.json"), JSON.stringify({
      scripts: { test: "node test.cjs" }, devDependencies: { fixture: "file:./fixture" }
    }));
    writeFileSync(join(dir, "test.cjs"), 'console.log(require("fixture"));');
    const commands = detectCommands(dir);
    expect(commands.install?.slice(0, 2)).toEqual(["npm", "install"]);
    expect(await runTests(dir, { ...commands, install: [...commands.install!, "--offline"] }, 10_000)).toMatchObject({
      command: "npm test --silent", passed: true, outputTail: "dependency installed"
    });
  }, 15_000);

  it("does not trigger the npm-only reinstall path for another installer", async () => {
    const test = [process.execPath, "-e", 'console.log("tests ran")'];
    const install = [process.execPath, "-e", "process.exit(7)"];
    expect(await runTests(dir, { test, install }, 10_000)).toMatchObject({
      command: test.join(" "), passed: true, outputTail: "tests ran"
    });
  });
});

describe("submission workspace", () => {
  it("refreshes a mirror on another branch and migrates old excludes without adding duplicate entries", async () => {
    const origin = makeOrigin(dir);
    const root = join(dir, "work");
    const ws = await ensureWorkspace(root, REPO, origin, "main", 1);
    const siblingMirror = join(root, "repos", "acme__calc");
    const exclude = resolve(ws.path, git(ws.path, "rev-parse", "--git-path", "info/exclude"));
    writeFileSync(exclude, "custom-output/\n# nightcrew\nnode_modules/\n");
    git(siblingMirror, "switch", "-qc", "other");
    const tip = advanceOrigin(origin, "upstream.txt", "upstream\n");

    const resumed = await ensureWorkspace(root, REPO, origin, "main", 1);
    expect(resumed).toEqual({ ...ws, baseSha: tip });
    expect(git(siblingMirror, "branch", "--show-current")).toBe("other");
    expect(git(siblingMirror, "rev-parse", "HEAD")).toBe(ws.baseSha);
    expect(git(siblingMirror, "rev-parse", "main")).toBe(tip);
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(ws.baseSha);
    for (const artifact of ["custom-output/item", "coverage/lcov.info", "node-compile-cache/item", "tsx-cache-1/item"]) {
      expect(git(ws.path, "check-ignore", artifact)).toBe(artifact);
    }
    const entries = readFileSync(exclude, "utf8").split("\n");
    expect(entries.filter((line) => line === "# nightcrew")).toHaveLength(1);
    expect(entries.filter((line) => line === "node_modules/")).toHaveLength(1);
    await ensureWorkspace(root, REPO, origin, "main", 1);
    expect(readFileSync(exclude, "utf8")).toBe(entries.join("\n"));
  });

  it("restores a missing exclude file in a standalone task checkout", async () => {
    const origin = makeOrigin(dir);
    const path = join(dir, "standalone");
    git(dir, "clone", "-q", origin, path);
    const branch = "nightcrew/issue-1";
    git(path, "switch", "-qc", branch);
    const baseSha = git(path, "rev-parse", "HEAD");
    rmSync(join(path, ".git", "info"), { recursive: true, force: true });

    expect(await syncWithBase({ path, branch, baseRef: "origin/main", baseSha })).toEqual({ merged: false, behind: 0 });
    expect(git(path, "check-ignore", "coverage/lcov.info")).toBe("coverage/lcov.info");
    expect(git(path, "branch", "--show-current")).toBe(branch);
  });

  it("merges a base update without reporting upstream changes as task changes", async () => {
    const origin = makeOrigin(dir);
    const ws = await ensureWorkspace(join(dir, "work"), REPO, origin, "main", 1);
    writeFileSync(join(ws.path, "math.js"), "export const add = (a, b) => a + b;\n");
    await commitAll(ws, "task fix");
    git(ws.path, "update-ref", "-d", "refs/remotes/origin/main");
    const fallback = await diffAgainstBase(ws);
    expect(fallback.files).toEqual(["math.js"]);
    expect(fallback.patch).toContain("+export const add = (a, b) => a + b;");

    const tip = advanceOrigin(origin, "upstream.txt", "upstream\n");
    expect(await syncWithBase(ws)).toEqual({ merged: true, behind: 1 });
    expect(git(ws.path, "rev-parse", "HEAD^2")).toBe(tip);
    expect(readFileSync(join(ws.path, "upstream.txt"), "utf8")).toBe("upstream\n");
    expect(await diffAgainstBase(ws)).toEqual(fallback);
    const merged = git(ws.path, "rev-parse", "HEAD");
    expect(await syncWithBase(ws)).toEqual({ merged: false, behind: 0 });
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(merged);
  });

  it("aborts a conflicting merge and leaves the task branch clean and unchanged", async () => {
    const origin = makeOrigin(dir);
    const ws = await ensureWorkspace(join(dir, "work"), REPO, origin, "main", 1);
    const taskEdit = "export const add = (a, b) => a + b;\n";
    writeFileSync(join(ws.path, "math.js"), taskEdit);
    const taskTip = await commitAll(ws, "task fix");
    advanceOrigin(origin, "math.js", "export const add = (a, b) => Number(a) + Number(b);\n");

    await expect(syncWithBase(ws)).rejects.toThrow(/could not merge origin\/main.*conflict.*branch left unchanged/);
    expect(git(ws.path, "rev-parse", "HEAD")).toBe(taskTip);
    expect(git(ws.path, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(ws.path, "math.js"), "utf8")).toBe(taskEdit);
    expect(existsSync(resolve(ws.path, git(ws.path, "rev-parse", "--git-path", "MERGE_HEAD")))).toBe(false);
  });
});
