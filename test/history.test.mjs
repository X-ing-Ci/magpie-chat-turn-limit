import assert from "node:assert/strict";
import test from "node:test";
import { historyUsage } from "../session-turn-limit.middleware.mjs";

const SUMMARY = "Another language model started to solve this problem and produced a summary of its thinking process.";
const message = (role, content = "fixture") => ({ type: "message", role, content });
const call = (id, type = "function_call") => ({ type, call_id: id, name: "fixture", arguments: "{}" });
const result = (id, output = "done", type = "function_call_output") => ({ type, call_id: id, output });
const usage = (input) => historyUsage({ input });

function conversation(rounds, messagesPerReply = 1) {
  return Array.from({ length: rounds }, (_, round) => [
    message("user", `Question ${round}`),
    ...Array.from({ length: messagesPerReply }, (_, part) => message("assistant", `Reply ${round}, part ${part}`)),
  ]).flat();
}

test("an existing 89-reply conversation supplies 89 historical groups before the current request", () => {
  const input = [...conversation(89), message("user", "Continue the pending task.")];
  assert.deepEqual(usage(input), { replies: 89, modelItems: 89 });
});

test("45 replies with commentary and final messages remain 45 groups but contain 90 model items", () => {
  const input = conversation(45, 2);
  for (let index = 0; index < input.length; index += 3) {
    input[index + 1].phase = "commentary";
    input[index + 2].phase = "final_answer";
  }
  assert.deepEqual(usage(input), { replies: 45, modelItems: 90 });
});

test("parallel calls share a reply group and their multiple results do not inflate the next group", () => {
  assert.deepEqual(usage([
    message("user"),
    call("a"), call("b"), call("c", "custom_tool_call"),
    result("a"), result("b"), result("c", "done", "custom_tool_call_output"),
    message("assistant", "All three calls completed."),
  ]), { replies: 2, modelItems: 4 });
});

test("tool continuations within one user task count separately while reasoning and output stay together", () => {
  assert.deepEqual(usage([
    message("user", "Complete the task."),
    { type: "reasoning", encrypted_content: "first-reasoning" },
    message("assistant", "Checking two things."), call("a"), call("b"),
    result("a"), result("b"),
    { type: "reasoning", summary: [] }, call("c", "custom_tool_call"),
    result("c", "done", "custom_tool_call_output"),
    { type: "reasoning", summary: [] }, message("assistant", "Finished."),
  ]), { replies: 3, modelItems: 8 });
});

test("user, developer, system and tool-result messages terminate an output group without counting themselves", () => {
  assert.deepEqual(usage([
    message("assistant"),
    message("developer", "Updated guidance."), message("system", "System context."),
    { type: "reasoning" },
    message("user", "Continue."),
    call("computer", "computer_call"),
    result("computer", "screenshot", "computer_call_output"),
    message("assistant"),
    message("tool", "A tool result in message form."),
    message("assistant"),
  ]), { replies: 5, modelItems: 5 });
});

test("item references count toward the native-item budget without inventing another model reply", () => {
  assert.deepEqual(usage([
    message("user"), { type: "item_reference", id: "old-item" },
  ]), { replies: 0, modelItems: 1 });
  assert.deepEqual(usage([
    message("assistant"), { type: "item_reference", id: "old-item" }, call("a"),
  ]), { replies: 1, modelItems: 3 });
});

test("the standard Codex summary starts the reply estimate anew but retained model items remain visible", () => {
  for (const content of [
    `${SUMMARY}\nPreserve the project marker.`,
    [{ type: "input_text", text: `${SUMMARY}\nPreserve the project marker.` }],
  ]) {
    assert.deepEqual(usage([
      ...conversation(89),
      message("user", content),
      message("user", "Continue after compaction."),
    ]), { replies: 0, modelItems: 89 });
    assert.deepEqual(usage([
      ...conversation(89),
      message("user", content),
      { type: "reasoning" }, message("assistant", "Continuing."),
    ]), { replies: 1, modelItems: 91 });
  }
});

test("remote compaction is a reply boundary and is never a native model-output item", () => {
  assert.deepEqual(usage([
    ...conversation(12),
    { type: "compaction", id: "checkpoint", encrypted_content: "opaque preserved context" },
    message("user", "Continue."),
    { type: "reasoning" }, call("search", "tool_search_call"),
    result("search", "tools found", "tool_search_output"),
    message("assistant", "Ready."),
  ]), { replies: 2, modelItems: 15 });
});

test("only outputs after the latest recognized summary or checkpoint contribute reply groups", () => {
  assert.deepEqual(usage([
    ...conversation(2),
    message("user", `${SUMMARY}\nFirst summary.`),
    message("assistant"), message("user"), message("assistant"),
    { type: "compaction", encrypted_content: "second checkpoint" },
    message("assistant"), message("user"), { type: "reasoning" }, call("current"),
  ]), { replies: 2, modelItems: 7 });
});

test("summary words in tool output, quoted user text or assistant text do not reset history", () => {
  assert.deepEqual(usage([
    message("user"), message("assistant"),
    result("old", `${SUMMARY}\nThis is just tool evidence.`),
    message("assistant", `${SUMMARY}\nAn assistant quotation.`),
    message("user", `Explain this quotation: ${SUMMARY}`),
    message("assistant"),
  ]), { replies: 3, modelItems: 3 });
});

test("archived JSON and unknown item contents are not recursively interpreted as model history", () => {
  assert.deepEqual(usage([
    message("user", `${SUMMARY}\n${JSON.stringify(conversation(100))}`),
    message("assistant"),
    { type: "unknown_item", content: JSON.stringify(conversation(100)) },
    { type: "agent_message", content: [{ type: "input_text", text: "A subagent replied." }] },
    message("assistant"),
  ]), { replies: 1, modelItems: 2 });
});

test("absent, non-array and malformed history is ignored without throwing", () => {
  for (const body of [undefined, null, false, 1, "text", {}, { input: null },
    { input: "assistant: a quoted transcript" }, { input: {} }]) {
    assert.deepEqual(historyUsage(body), { replies: 0, modelItems: 0 });
  }
  assert.deepEqual(usage([
    null, undefined, false, 7, "assistant", [], {},
    { type: "unknown", content: { role: "assistant" } },
    { role: "user", content: null },
    { role: "assistant", content: "An actual message with implicit type." },
  ]), { replies: 1, modelItems: 1 });
});

test("history inspection preserves the complete request including attachments, tool fields and identity", () => {
  const body = {
    model: "auto/gpt-6-astra", prompt_cache_key: "fixture-thread", stream: true,
    client_metadata: { thread_id: "fixture-thread", "x-codex-window-id": "fixture-thread:3" },
    input: [
      message("user", [{ type: "input_text", text: "Inspect the attachment." },
        { type: "input_image", image_url: "data:image/png;base64,fixture" }]),
      { type: "reasoning", id: "r1", encrypted_content: "opaque" },
      { ...call("a"), arguments: '{"path":"C:\\\\fixture.txt"}', status: "completed" },
      result("a", [{ type: "input_text", text: "Exact tool value: 7" }]),
      message("assistant", [{ type: "output_text", text: "Result: 7", annotations: [] }]),
    ],
  };
  const before = structuredClone(body);
  assert.deepEqual(historyUsage(body), { replies: 2, modelItems: 3 });
  assert.deepEqual(body, before);
  assert.deepEqual(historyUsage(body), { replies: 2, modelItems: 3 });
  assert.deepEqual(body, before);
});
