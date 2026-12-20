import { defineConfig, configDefaults } from "vitest/config";

// NightCrew's own task worktrees live under the state dir; their tests are run by the agents, not here.
export default defineConfig({
  test: { exclude: [...configDefaults.exclude, ".nightcrew/**", "runs/**"] }
});
