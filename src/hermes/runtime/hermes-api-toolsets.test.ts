import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureHermesApiTerminalToolset,
  parseHermesToolsetState,
  prepareHermesApiRuntime,
} from "./hermes-api-toolsets.js";

const LIST_DISABLED = [
  "Built-in toolsets (api_server):",
  "  ✓ enabled  web  🔍 Web Search & Scraping",
  "  ✗ disabled  terminal  💻 Terminal & Processes",
  "  ✓ enabled  file  📁 File Operations",
  "  ✗ disabled  terminal_extra  example",
].join("\n");
const LIST_ENABLED = LIST_DISABLED.replace("✗ disabled  terminal  ", "✓ enabled  terminal  ");

function fakeHermes(states: string[]) {
  const calls: string[][] = [];
  let listIndex = 0;
  const run = (args: string[]): string => {
    calls.push(args);
    if (args[0] === "tools" && args[1] === "list") {
      const output = states[Math.min(listIndex, states.length - 1)];
      listIndex += 1;
      return output;
    }
    return "";
  };
  return { calls, run };
}

test("toolset parser matches the exact toolset row only", () => {
  assert.equal(parseHermesToolsetState(LIST_DISABLED, "terminal"), "disabled");
  assert.equal(parseHermesToolsetState(LIST_ENABLED, "terminal"), "enabled");
  assert.equal(parseHermesToolsetState(LIST_DISABLED, "file"), "enabled");
  assert.equal(parseHermesToolsetState("unexpected output", "terminal"), undefined);
});

test("toolset parser reads Windows console output where the status glyph is garbled and glued to the word", () => {
  const windowsOutput = [
    "Built-in toolsets (api_server):\r",
    "  鈥?enabled  terminal  馃捣 Terminal & Processes\r",
    "  ?disabled  code_execution  x\r",
  ].join("\n");
  assert.equal(parseHermesToolsetState(windowsOutput, "terminal"), "enabled");
  assert.equal(parseHermesToolsetState(windowsOutput, "code_execution"), "disabled");
  assert.equal(parseHermesToolsetState("  ?enabled  terminal_extra  x", "terminal"), undefined);
});

test("terminal toolset is left untouched when already enabled", () => {
  const hermes = fakeHermes([LIST_ENABLED]);
  assert.equal(ensureHermesApiTerminalToolset(hermes.run), "already-enabled");
  assert.deepEqual(hermes.calls, [["tools", "list", "--platform", "api_server"]]);
});

test("terminal toolset is enabled through the Hermes CLI and verified by reading it back", () => {
  const hermes = fakeHermes([LIST_DISABLED, LIST_ENABLED]);
  assert.equal(ensureHermesApiTerminalToolset(hermes.run), "enabled");
  assert.deepEqual(hermes.calls, [
    ["tools", "list", "--platform", "api_server"],
    ["tools", "enable", "--platform", "api_server", "terminal"],
    ["tools", "list", "--platform", "api_server"],
  ]);
});

test("terminal toolset reports unavailable when Hermes cannot confirm the change", () => {
  assert.equal(ensureHermesApiTerminalToolset(fakeHermes([LIST_DISABLED, LIST_DISABLED]).run), "unavailable");
  assert.equal(ensureHermesApiTerminalToolset(fakeHermes(["no toolset table"]).run), "unavailable");
  assert.equal(ensureHermesApiTerminalToolset(() => {
    throw new Error("unknown command tools");
  }), "unavailable");
});

test("an already-ready API restarts the gateway once after enabling the terminal toolset", () => {
  const hermes = fakeHermes([LIST_DISABLED, LIST_ENABLED]);
  const result = prepareHermesApiRuntime({
    env: {},
    hermesHome: "/nonexistent-hermes-toolset-test",
    fileEnv: { API_SERVER_ENABLED: "true", API_SERVER_KEY: "existing-secret" },
    runHermesCommand: hermes.run,
  });
  assert.deepEqual(result, { api: "already-ready", terminalToolset: "enabled" });
  assert.deepEqual(hermes.calls.filter((args) => args[0] === "gateway"), [["gateway", "restart"]]);
});

test("an already-ready API with terminal enabled needs no gateway restart", () => {
  const hermes = fakeHermes([LIST_ENABLED]);
  const result = prepareHermesApiRuntime({
    env: {},
    hermesHome: "/nonexistent-hermes-toolset-test",
    fileEnv: { API_SERVER_ENABLED: "true", API_SERVER_KEY: "existing-secret" },
    runHermesCommand: hermes.run,
  });
  assert.deepEqual(result, { api: "already-ready", terminalToolset: "already-enabled" });
  assert.equal(hermes.calls.some((args) => args[0] === "gateway"), false);
});

test("a newly configured API restarts the gateway exactly once for both changes", () => {
  const hermes = fakeHermes([LIST_DISABLED, LIST_ENABLED]);
  const result = prepareHermesApiRuntime({
    env: {},
    hermesHome: "/nonexistent-hermes-toolset-test",
    fileEnv: {},
    generateApiKey: () => "generated-secret",
    writeEnvValues: () => undefined,
    runHermesCommand: hermes.run,
  });
  assert.deepEqual(result, { api: "configured", terminalToolset: "enabled" });
  assert.deepEqual(hermes.calls.filter((args) => args[0] === "gateway"), [["gateway", "restart"]]);
});

test("explicit local CLI mode never changes Hermes toolsets", () => {
  const result = prepareHermesApiRuntime({
    env: { CLAWCONNECT_HERMES_RUNTIME_MODE: "local" },
    hermesHome: "/nonexistent-hermes-toolset-test",
    fileEnv: {},
    runHermesCommand: () => {
      throw new Error("must not run");
    },
  });
  assert.deepEqual(result, { api: "explicit-local", terminalToolset: "skipped" });
});
