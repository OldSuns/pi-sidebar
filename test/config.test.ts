import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BODY_PANELS, changedSettings, configFileContent, defaultConfig, loadConfig, parseConfig, saveConfig } from "../src/config.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-sidebar-config-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a missing file gives the defaults without warnings", () => {
  assert.deepEqual(loadConfig(join(dir, "missing.json")), { config: defaultConfig(), warnings: [] });
});

test("unknown keys are reported, bad values keep their defaults, numbers are clamped", () => {
  const { config, warnings } = parseConfig({
    width: 40,
    minMainWidth: 10,
    panels: { git: false, extra: true },
    folded: ["git", "bogus", "git", "session"],
    contextBreakdown: "yes",
    git: { maxFiles: 99, pollSeconds: 0 },
    colors: "neon",
    icons: "ascii",
    contextWarnPercent: 60,
    recentTools: -2,
    future: 1,
  });
  assert.equal(config.width, "auto");
  assert.equal(config.minMainWidth, 48);
  assert.deepEqual(config.panels, { usage: true, quota: false, activity: true, git: false, tools: true, workspace: true });
  assert.deepEqual(config.folded, ["git", "session"]);
  assert.equal(config.contextBreakdown, true);
  assert.deepEqual(config.git, { maxFiles: 10, pollSeconds: 0 });
  assert.equal(config.colors, "theme");
  assert.equal(config.icons, "ascii");
  assert.equal(config.contextWarnPercent, 60);
  assert.equal(config.recentTools, 0);
  for (const expected of ['"future"', '"panels.extra"', "width must be", "colors must be", "minMainWidth 10 clamped to 48", '"bogus"', "contextBreakdown"]) {
    assert.ok(warnings.some((warning) => warning.includes(expected)), `missing warning: ${expected}`);
  }
});

test("poll seconds: 0 or less turns polling off, small values become 5", () => {
  assert.equal(parseConfig({ git: { pollSeconds: -1 } }).config.git.pollSeconds, 0);
  assert.equal(parseConfig({ git: { pollSeconds: 2 } }).config.git.pollSeconds, 5);
});

test("showCost defaults to true and accepts only booleans", () => {
  assert.equal(parseConfig({}).config.showCost, true);
  for (const showCost of [false, true]) {
    const loaded = parseConfig({ showCost });
    assert.equal(loaded.config.showCost, showCost);
    assert.deepEqual(loaded.warnings, []);
  }
  for (const showCost of ["false", 0, null, [], {}]) {
    const loaded = parseConfig({ showCost });
    assert.equal(loaded.config.showCost, true);
    assert.deepEqual(loaded.warnings, ["showCost must be true or false"]);
  }
});

test("the file holds only changed settings and keeps keys it does not know", () => {
  const file = join(dir, "keep.json");
  writeFileSync(file, JSON.stringify({ future: { a: 1 }, panels: { extra: true }, width: 36 }));
  const config = defaultConfig();
  config.width = 28;
  config.panels.git = false;
  config.folded = ["usage"];
  config.showCost = false;
  saveConfig(config, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    future: { a: 1 },
    width: 28,
    panels: { extra: true, git: false },
    folded: ["usage"],
    showCost: false,
  });
  const loaded = loadConfig(file);
  assert.equal(loaded.config.width, 28);
  assert.equal(loaded.config.panels.git, false);
  assert.deepEqual(loaded.config.folded, ["usage"]);
  assert.equal(loaded.config.showCost, false);
  config.showCost = true;
  saveConfig(config, file);
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(file, "utf8")), "showCost"), false);
  assert.equal(loadConfig(file).config.showCost, true);
});

test("defaults write an empty object", () => {
  assert.deepEqual(configFileContent(defaultConfig(), {}), {});
});

test("quota defaults are off with independent provider lists and a ten-minute interval", () => {
  const first = defaultConfig();
  assert.equal(first.panels.quota, false);
  assert.deepEqual(first.quota, {
    intervalSeconds: 600,
    percent: "used",
    providers: ["claude", "codex", "gemini", "copilot", "opencode"],
  });
  assert.deepEqual(BODY_PANELS, ["usage", "quota", "activity", "git", "tools", "workspace"]);
  first.quota.providers.pop();
  assert.equal(defaultConfig().quota.providers.length, 5);
});

test("quota accepts each percent mode, empty or ordered provider subsets, and folds", () => {
  for (const percent of ["used", "left"]) {
    for (const providers of [[], ["opencode", "claude", "copilot"]]) {
      const result = parseConfig({ panels: { quota: true }, folded: ["quota"], quota: { intervalSeconds: 125, percent, providers } });
      assert.equal(result.config.panels.quota, true);
      assert.deepEqual(result.config.folded, ["quota"]);
      assert.deepEqual(result.config.quota, { intervalSeconds: 125, percent, providers });
      assert.deepEqual(result.warnings, []);
    }
  }
});

test("quota interval is clamped and rounded; invalid values retain the default", () => {
  for (const [input, expected] of [[0, 60], [59, 60], [60, 60], [1800, 1800], [1801, 1800], [61.7, 62]]) {
    const result = parseConfig({ quota: { intervalSeconds: input } });
    assert.equal(result.config.quota.intervalSeconds, expected);
    assert.equal(result.warnings.length, input === expected ? 0 : 1);
  }
  for (const intervalSeconds of ["600", null, [], {}, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = parseConfig({ quota: { intervalSeconds } });
    assert.equal(result.config.quota.intervalSeconds, 600);
    assert.deepEqual(result.warnings, ["quota.intervalSeconds must be a number"]);
  }
});

test("quota rejects invalid shapes and choices and reports nested unknown keys", () => {
  for (const quota of [null, false, "off", []]) {
    const result = parseConfig({ quota });
    assert.deepEqual(result.config.quota, defaultConfig().quota);
    assert.deepEqual(result.warnings, ["quota must be an object"]);
  }
  for (const percent of ["remaining", "USED", null, 0, []]) {
    const result = parseConfig({ quota: { percent } });
    assert.equal(result.config.quota.percent, "used");
    assert.deepEqual(result.warnings, ['quota.percent must be "used", "left"']);
  }
  for (const providers of [null, "claude", false, {}]) {
    const result = parseConfig({ quota: { providers } });
    assert.deepEqual(result.config.quota.providers, defaultConfig().quota.providers);
    assert.deepEqual(result.warnings, ["quota.providers must be a list of provider names"]);
  }
  const result = parseConfig({ quota: { providers: ["codex", "unknown", "claude", "codex", 7, null, {}], future: true } });
  assert.deepEqual(result.config.quota.providers, ["codex", "claude"]);
  assert.deepEqual(result.warnings, [
    'unknown key "quota.future" ignored',
    'quota.providers: unknown provider "unknown" ignored',
    "quota.providers: unknown provider 7 ignored",
    "quota.providers: unknown provider null ignored",
    "quota.providers: unknown provider {} ignored",
  ]);
});

test("quota saves only changed fields, preserves unknown keys, and resets known fields", () => {
  const file = join(dir, "quota.json");
  writeFileSync(file, JSON.stringify({ quota: { future: { enabled: true }, intervalSeconds: 600 } }), "utf8");
  const config = defaultConfig();
  config.panels.quota = true;
  config.quota = { intervalSeconds: 180, percent: "left", providers: ["opencode", "codex"] };
  saveConfig(config, file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    panels: { quota: true },
    quota: { future: { enabled: true }, intervalSeconds: 180, percent: "left", providers: ["opencode", "codex"] },
  });
  assert.deepEqual(loadConfig(file).config, config);
  assert.deepEqual(changedSettings(config), ["panels.quota", "quota.intervalSeconds", "quota.percent", "quota.providers"]);
  config.quota = { ...defaultConfig().quota, providers: [] };
  assert.deepEqual(configFileContent(config, {}), { panels: { quota: true }, quota: { providers: [] } });
  saveConfig(defaultConfig(), file);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { quota: { future: { enabled: true } } });
  assert.deepEqual(loadConfig(file).config, defaultConfig());
});

test("a file that is not valid JSON is never overwritten", () => {
  const file = join(dir, "broken.json");
  writeFileSync(file, "{ broken");
  assert.throws(() => saveConfig(defaultConfig(), file), /not valid JSON/);
  assert.equal(readFileSync(file, "utf8"), "{ broken");
  const loaded = loadConfig(file);
  assert.deepEqual(loaded.config, defaultConfig());
  assert.match(loaded.warnings[0] ?? "", /not valid JSON/);
});

test("changed settings are listed with dotted names", () => {
  const config = defaultConfig();
  config.width = 36;
  config.panels.git = false;
  config.folded = ["git"];
  config.contextBreakdown = false;
  config.showCost = false;
  config.git.maxFiles = 5;
  assert.deepEqual(changedSettings(config), ["width", "panels.git", "folded", "contextBreakdown", "showCost", "git.maxFiles"]);
});
