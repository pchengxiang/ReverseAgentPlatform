import test from "node:test";
import assert from "node:assert/strict";
import {
    AGENT_FUNCTION_DECLARATIONS,
    runAgentLoop
} from "../src/ai/agent_runner.mjs";
import {
    DEFAULT_SETTINGS,
    buildGeminiAgentRequest
} from "../src/ai/ai_client.js";

test("DEFAULT_SETTINGS 使用 gemini-3.5-flash-lite 與 agent 模式", () => {
    assert.equal(DEFAULT_SETTINGS.model, "gemini-3.5-flash-lite");
    assert.equal(DEFAULT_SETTINGS.mode, "agent");
});

test("Agent 可唯讀掃描整個專案，但寫入工具要求工作桌", () => {
    const names = AGENT_FUNCTION_DECLARATIONS.map(tool => tool.name);

    assert.ok(names.includes("list_project_files"));
    assert.ok(names.includes("read_project_file"));
    for (const blocked of ["add_desk_file", "edit_active_editor", "save_active_file", "terminal"]) {
        assert.ok(!names.includes(blocked));
    }

    const writeTool = AGENT_FUNCTION_DECLARATIONS.find(tool => tool.name === "write_project_file");

    assert.match(writeTool.description, /工作桌/);
});

test("buildGeminiAgentRequest 包含 systemInstruction、contents 與 tools", () => {
    const payload = buildGeminiAgentRequest(
        { temperature: 0.2 },
        {
            systemInstruction: "系統指示",
            contents: [{ role: "user", parts: [{ text: "寫個函式" }] }],
            tools: [{ functionDeclarations: AGENT_FUNCTION_DECLARATIONS }]
        }
    );

    assert.equal(payload.systemInstruction.parts[0].text, "系統指示");
    assert.equal(payload.contents.length, 1);
    assert.equal(payload.tools[0].functionDeclarations.length, AGENT_FUNCTION_DECLARATIONS.length);
    assert.equal(payload.generationConfig.temperature, 0.2);
});

test("runAgentLoop 可執行多輪工具呼叫並保留模型 content（含 thoughtSignature）", async () => {
    const capturedCalls = [];
    const events = [];
    let codeBuffer = "defmodule Demo do\nend";

    const fakeTurns = [
        {
            content: {
                role: "model",
                parts: [
                    { text: "thinking", thought: true },
                    {
                        functionCall: { name: "get_active_editor", args: {} },
                        thoughtSignature: "sig-123"
                    }
                ]
            },
            text: "",
            functionCalls: [{ name: "get_active_editor", args: {} }]
        },
        {
            content: {
                role: "model",
                parts: [
                    {
                        functionCall: {
                            name: "edit_active_editor",
                            args: {
                                old_text: "end",
                                new_text: "  def hello, do: :world\nend",
                                reason: "新增 hello/0"
                            }
                        }
                    }
                ]
            },
            text: "",
            functionCalls: [
                {
                    name: "edit_active_editor",
                    args: {
                        old_text: "end",
                        new_text: "  def hello, do: :world\nend",
                        reason: "新增 hello/0"
                    }
                }
            ]
        },
        {
            content: {
                role: "model",
                parts: [{ text: "已在目前編輯器新增 `hello/0`。" }]
            },
            text: "已在目前編輯器新增 `hello/0`。",
            functionCalls: []
        }
    ];

    const result = await runAgentLoop({
        settings: DEFAULT_SETTINGS,
        userTask: "幫我新增 hello/0",
        workspaceText: "專案：demo",
        toolExecutors: {
            get_active_editor: () => ({ ok: true, path: "lib/demo.ex", content: codeBuffer }),
            edit_active_editor: ({ old_text, new_text }) => {
                codeBuffer = codeBuffer.replace(old_text, new_text);
                return { ok: true, path: "lib/demo.ex" };
            }
        },
        callModel: async ({ contents }) => {
            capturedCalls.push(structuredClone(contents));
            return fakeTurns.shift();
        },
        onEvent: event => events.push(event)
    });

    assert.equal(result.steps, 3);
    assert.equal(result.toolLogs.length, 2);
    assert.equal(result.answer, "已在目前編輯器新增 `hello/0`。");
    assert.equal(codeBuffer, "defmodule Demo do\n  def hello, do: :world\nend");

    // 確認第二輪有原封不動保留第一輪模型回傳的 thoughtSignature
    const secondCallModelPart = capturedCalls[1][1].parts[1];
    assert.equal(secondCallModelPart.thoughtSignature, "sig-123");
    assert.equal(capturedCalls[1][2].parts[0].functionResponse.name, "get_active_editor");

    assert.deepEqual(
        events.map(e => `${e.type}:${e.name}`),
        [
            "tool_start:get_active_editor",
            "tool_end:get_active_editor",
            "tool_start:edit_active_editor",
            "tool_end:edit_active_editor"
        ]
    );
});

test("runAgentLoop 遇到未知或失敗工具時會安全回傳錯誤給模型繼續處理", async () => {
    let round = 0;
    const result = await runAgentLoop({
        settings: DEFAULT_SETTINGS,
        userTask: "寫檔",
        toolExecutors: {},
        callModel: async ({ contents }) => {
            round += 1;
            if (round === 1) {
                return {
                    content: { role: "model", parts: [{ functionCall: { name: "missing_tool", args: {} } }] },
                    text: "",
                    functionCalls: [{ name: "missing_tool", args: {} }]
                };
            }
            const toolResp = contents.at(-1).parts[0].functionResponse.response.result;
            assert.equal(toolResp.ok, false);
            return {
                content: { role: "model", parts: [{ text: "工具不可用，已停止。" }] },
                text: "工具不可用，已停止。",
                functionCalls: []
            };
        }
    });

    assert.equal(result.toolLogs[0].ok, false);
    assert.equal(result.answer, "工具不可用，已停止。");
});
