import assert from "node:assert/strict";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";

const { default: plugin } = await import(pathToFileURL(homedir()).href + "/llm-control/plugins/compact-command.mjs");

const calls = [];
const sessionModel = { providerID: "unsloth-desktop", modelID: "qwen3.8-27b" };
const client = {
  session: {
    messages: async (options) => {
      calls.push(["messages", options]);
      return {
        data: [
          { info: { id: "m0", role: "user" }, parts: [] },
          {
            info: { id: "m1", role: "user", model: sessionModel },
            parts: [],
          },
        ],
      };
    },
    summarize: async (options) => {
      calls.push(["summarize", options]);
      return { data: true };
    },
  },
};

const hooks = await plugin({ client, directory: "C:/work" });
const out = { parts: [{ type: "text", text: "template" }] };
await hooks["command.execute.before"](
  { command: "compact", sessionID: "s1", arguments: "" },
  out,
);

assert.deepEqual(out.parts, [
  {
    type: "text",
    text: "Session compacted. Reply with one short sentence confirming, and do not add new work.",
  },
]);
const summary = calls.find((entry) => entry[0] === "summarize");
assert.equal(summary[1].path.id, "s1");
assert.equal(summary[1].body.providerID, "unsloth-desktop");
assert.equal(summary[1].body.modelID, "qwen3.8-27b");
assert.equal(summary[1].query.directory, "C:/work");

const untouched = { parts: [{ type: "text", text: "keep" }] };
await hooks["command.execute.before"](
  { command: "review", sessionID: "s1", arguments: "" },
  untouched,
);
assert.deepEqual(untouched.parts, [{ type: "text", text: "keep" }]);
assert.equal(calls.filter((entry) => entry[0] === "summarize").length, 1);

const missingHooks = await plugin({
  client: {
    session: {
      messages: async () => ({ data: [{ info: { role: "user" }, parts: [] }] }),
      summarize: async () => {
        throw new Error("summarize should not be called without a model");
      },
    },
  },
  directory: "C:/work",
});
await assert.rejects(
  missingHooks["command.execute.before"](
    { command: "compact", sessionID: "s3", arguments: "" },
    { parts: [] },
  ),
  /no model to summarize/,
);

console.log("compact-command plugin: all tests passed");
