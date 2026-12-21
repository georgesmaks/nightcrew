import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { createDeps } from "../src/wiring.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "nc-wiring-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const testConfig = () => loadConfig({ NIGHTCREW_STATE_DIR: root, GITHUB_TOKEN: "test-github-token" });

describe("Sonar production wiring", () => {
  it("defaults the scanner cache to a shared directory under NightCrew state", () => {
    const deps = createDeps(testConfig(), {});
    try {
      expect(deps.sonarConfig).toMatchObject({ userHome: join(root, "sonar-home"), timeoutMs: 600_000 });
    } finally {
      deps.store.close();
    }
  });

  it("honors an explicit scanner cache and timeout", () => {
    const userHome = join(root, "custom-cache");
    const deps = createDeps(testConfig(), { SONAR_USER_HOME: userHome, NIGHTCREW_SONAR_TIMEOUT_MS: "12500" });
    try {
      expect(deps.sonarConfig).toMatchObject({ userHome, timeoutMs: 12_500 });
    } finally {
      deps.store.close();
    }
  });
});
