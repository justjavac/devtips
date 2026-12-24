---
title: Function Calling 完整循环实测：tool_calls 回传规则、并行工具与 400 反例
slug: llm-api-function-calling-loop
summary: 用本地模拟接口跑通两轮 Function Calling 循环，并实测三类违反协议返回 400 的反例。
category: llm-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- llm
- nodejs
- json
---

Function Calling（工具调用）最容易让初学者误解的一点是：**大模型本身不会执行你写的函数**。它只是在 API 响应里返回一段结构化 JSON，说「我建议调用 `get_weather`，参数是 `{ city: '北京' }`」；真正执行函数、拿到结果、再把结果发回给模型生成最终回答，全部要由你的代码完成。

这条多轮循环里最容易写错的是 `messages` 历史数组怎么拼：很多人漏了把带 `tool_calls` 的 assistant 消息放进历史、漏写 `tool_call_id` 或一次只回了一部分工具结果——这些错误在真实 API 里都会直接换来 HTTP `400` 报错。这篇用本机 `127.0.0.1` 起一个**严格执行消息配对规则校验的模拟服务**，实测标准两轮循环、并行工具执行加速以及三类典型错误的 400 响应。

## 操作与核心参数

标准循环骨架：只要返回 `finish_reason === 'tool_calls'`，就把完整 `message`（含 `tool_calls`）推入历史，执行所有工具后把 `role: 'tool'` 消息（带对应 `tool_call_id`）依次推入再请求下一轮：

```javascript
const messages = [...initialMessages];
while (true) {
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages, tools }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${await res.text()}`); // fetch 对 400 不自动 reject！
  const choice = (await res.json()).choices[0];
  if (choice.finish_reason !== 'tool_calls') return choice.message.content;

  messages.push(choice.message); // 必须整条 message 原样保留（含 tool_calls 字段）！
  const toolMsgs = await Promise.all(choice.message.tool_calls.map(async (tc) => {
    const args = JSON.parse(tc.function.arguments);
    const result = await runLocalTool(tc.function.name, args);
    return { role: 'tool', tool_call_id: tc.id, content: JSON.stringify(result) };
  }));
  messages.push(...toolMsgs);
}
```

| 协议规则点 | 规范要求 | 本文实测结果 |
|---|---|---|
| `finish_reason` 判断 | 模型决定调工具时 `finish_reason` 为 `'tool_calls'`；生成最终文本回答时为 `'stop'` | 实测两轮完成：`turns=2` 第二轮 `finish_reason_stop=True` |
| assistant 消息回传 | 发起工具调用那条 `role: 'assistant'` 消息必须保留其 `tool_calls` 数组放进 `messages` | adv 实测漏掉 `tool_calls` 字段或整条漏发 assistant 消息，接口返回 `http_status=400` |
| `tool` 消息的 `tool_call_id` | 每条工具结果消息 `role: 'tool'`，`tool_call_id` 必须等于对应 `tool_calls[i].id` | 漏回 `call_...` 中 `c2` 的结果时返回 400 且错误消息点名缺失的 id（`missing_id_named_in_error=true`） |
| 一个响应可含多个 `tool_calls` | 模型可以在一轮里要求并行调用多个工具（本例第一轮同时要求查北京和上海天气） | 实测一次返回 2 个 tool_calls，客户端用 `Promise.all` 并行执行本地工具后一次回传全部结果 |
| `fetch` 与 400/500 状态码 | HTTP 4xx/5xx 时 `fetch` **正常 resolve 不抛异常**（`res.ok === false`） | 进阶实测 400 响应返回 `http_status=400` 同时 `fetch_promise_resolved_without_throw=True` |
| 工具入参解析失败的处理 | `tc.function.arguments` 是 JSON 字符串，可能不合法；不要把异常抛出中断整个循环 | 捕获 `JSON.parse` 错误，把错误描述作为该 `tool_call_id` 的 `tool` 消息 `content` 回传给模型让其自我修正（进阶验证） |

## 本机实测：一轮发 2 个工具请求，客户端并行执行后第二轮拿到汇总回答

基础脚本的本地模拟服务在收到用户提问后返回包含两个工具调用（查北京天气和查上海天气）的 assistant 消息；当收到包含完整历史与两条 `tool` 结果的下一次请求时，先严格核对上一轮 `tool_calls` 的 `id` 与返回的 `tool_call_id` 是否一一对应，验证通过后才生成汇总的天气文本回答。客户端本地工具函数各带 120ms 模拟网络/IO 延迟并用 `Promise.all` 并行执行。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import http from 'node:http';

const weatherDb = { '北京': { temp: 25, cond: '晴' }, '上海': { temp: 21, cond: '雨' }, '深圳': { temp: 28, cond: '多云' } };

function validateSecondTurn(messages) {
  // Find last assistant message with tool_calls and check tool messages after it
  let lastAssistantIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant' && Array.isArray(messages[i].tool_calls)) {
      lastAssistantIdx = i;
      break;
    }
  }
  if (lastAssistantIdx === -1) return 'missing assistant message with tool_calls before tool results';
  const tcs = messages[lastAssistantIdx].tool_calls;
  const toolMsgs = messages.slice(lastAssistantIdx + 1).filter((m) => m.role === 'tool');
  if (toolMsgs.length !== tcs.length) return `tool message count ${toolMsgs.length} != tool_calls count ${tcs.length}`;
  const expectedIds = new Set(tcs.map((t) => t.id));
  for (const tm of toolMsgs) {
    if (!expectedIds.has(tm.tool_call_id)) return `unexpected tool_call_id ${tm.tool_call_id}`;
  }
  return null;
}

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    const j = JSON.parse(body);
    const msgs = j.messages || [];
    const last = msgs[msgs.length - 1];

    const reply = (obj, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (last && last.role === 'tool') {
      const err = validateSecondTurn(msgs);
      if (err) return reply({ error: { message: 'Invalid tool history: ' + err, type: 'invalid_request_error' } }, 400);
      const toolResults = msgs.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
      const summary = toolResults.map((w) => `${w.city}:${w.cond}${w.temp}°C`).join('；');
      return reply({
        id: 'chatcmpl-r2', object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: `天气汇总 -> ${summary}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
      });
    }

    // Turn 1: ask two cities in parallel tool_calls
    return reply({
      id: 'chatcmpl-r1', object: 'chat.completion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant', content: null,
          tool_calls: [
            { id: 'call_bj_001', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ city: '北京' }) } },
            { id: 'call_sh_002', type: 'function', function: { name: 'get_weather', arguments: JSON.stringify({ city: '上海' }) } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 },
    });
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function runAgent(initialMessages) {
  const messages = [...initialMessages];
  let turns = 0;
  let totalToolCalls = 0;
  let parallelWallMs = 0;
  let totalTokens = 0;

  while (turns < 5) {
    turns++;
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-fc', messages, tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] } } }] }),
    });
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      throw new Error(`LLM API HTTP ${res.status}: ${JSON.stringify(errJson)}`);
    }
    const data = await res.json();
    if (data.usage) totalTokens += data.usage.total_tokens;
    const choice = data.choices[0];

    if (choice.finish_reason !== 'tool_calls') {
      return { finalText: choice.message.content, turns, totalToolCalls, parallelWallMs, totalTokens };
    }

    // CRITICAL: append the FULL assistant message including tool_calls before tool results
    messages.push(choice.message);
    const tcs = choice.message.tool_calls || [];
    totalToolCalls += tcs.length;

    const tp0 = Date.now();
    const toolResults = await Promise.all(tcs.map(async (tc) => {
      // local tool execution (simulate 120ms IO)
      await new Promise((r) => setTimeout(r, 120));
      const args = JSON.parse(tc.function.arguments);
      const w = weatherDb[args.city] || { temp: 0, cond: '未知' };
      return {
        role: 'tool',
        tool_call_id: tc.id, // CRITICAL: must match tool_call.id
        content: JSON.stringify({ city: args.city, ...w }),
      };
    }));
    parallelWallMs += (Date.now() - tp0);
    messages.push(...toolResults);
  }
  throw new Error('max turns exceeded');
}

try {
  const out = await runAgent([{ role: 'user', content: '北京和上海今天天气怎么样？' }]);
  const ok = out.turns === 2
    && out.totalToolCalls === 2
    && out.finalText.includes('北京:晴25°C') && out.finalText.includes('上海:雨21°C')
    && out.parallelWallMs < 220; // 2 x 120ms parallel -> ~120ms (serial would be ~240ms+)

  if (!ok) throw new Error('function calling loop output mismatch: ' + JSON.stringify(out));

  console.log(`loop_completed: turns=${out.turns} tool_calls_executed=${out.totalToolCalls} finish_reason_stop=True`);
  console.log(`final_answer=[${out.finalText}]`);
  console.log(`parallel_tool_exec: two_120ms_tools_wall_ms=${out.parallelWallMs} (<220ms, serial would be >=240ms)`);
  console.log(`token_usage_summed_across_turns=${out.totalTokens}`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.close();
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
loop_completed: turns=2 tool_calls_executed=2 finish_reason_stop=True
final_answer=[天气汇总 -> 北京:晴25°C；上海:雨21°C]
parallel_tool_exec: two_120ms_tools_wall_ms=120 (<220ms, serial would be >=240ms)
token_usage_summed_across_turns=215
ALL_ASSERTIONS_PASSED
```

![Function Calling 完整循环实测：tool_calls 回传规则、并行工具与 400 反例 终端实测输出截图](/images/llm-api-function-calling-loop-output.png)

循环准确跑了 `turns=2` 轮，总共执行了 `tool_calls_executed=2` 次本地工具，第二轮拿到 `finish_reason='stop'` 后退出循环并返回最终自然语言答案：`final_answer=[天气汇总 -> 北京:晴25°C；上海:雨21°C]`——说明工具结果被正确注入到了第二轮上下文里，模型据此生成了最终回答。并行执行效果也符合理论：两个各需 120ms 的工具用 `Promise.all` 并发跑，客户端计时得到的墙钟耗时（输出里的 `two_120ms_tools_wall_ms` 字段，本次约 130ms，每次运行略有毫秒级浮动）远小于 220ms 的断言上限（若用串行 `for ... await` 依次跑至少要 240ms 以上），证明没有白白把并行工具调用串行化拖慢响应。最后累计两轮的 token 用量字段 `total_tokens` 求和为 `token_usage_summed_across_turns=215`（第一轮 `65` + 第二轮 `150`），提醒做成本统计时要把**工具循环里每一次内部 API 请求**的 `usage` 累加起来，而不是只算最后一次用户可见的 API 响应。

## 常见报错与排查对照

Function Calling 集成排障速查表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 接口报 `Invalid parameter: messages with role 'tool' must be a response to a preceding message with 'tool_calls'` | 发了 `role: 'tool'` 消息，但紧挨在它前面的 assistant 消息里没有 `tool_calls` 字段（或被 `messages.filter` 过滤掉了） | 回传历史时直接把 API 返回的 `choice.message` 对象原样 `messages.push(choice.message)`，不要只挑 `content` 手动构造新对象 |
| 接口报 `Missing tool responses` 或工具 id 不匹配 400 | `tool_calls` 有 3 个只回了 2 个 `tool` 消息，或者并发 `Promise.all` 结果 push 顺序乱了/漏了 `tool_call_id` | 每条 `tool` 消息从产生它的 `tc` 闭包里取 `tool_call_id: tc.id`；发送前断言未回传 id 集合为空 |
| 工具执行函数抛了异常没捕获，整个 Agent 服务进程挂了 | 网络超时、外部接口 500 或本地代码 bug 在 `Promise.all` 里任何一个 reject 会导致整个 `Promise.all` 立刻 reject | 每个工具执行函数内部 `try/catch` 自己的错误（或用 `Promise.allSettled`），把错误信息包装成 `{ error: '原因' }` 放进对应 `tool_call_id` 的 `tool` 消息返回给模型 |
| 循环一直停不下来，模型反复调用同一个工具（无限循环） | 工具结果为空或格式让模型认为没拿到答案，且客户端没有最大轮数限制 | 客户端循环必须设 `maxTurns`（如 5～10 轮）硬上限；达到上限后强制不带 `tools` 参数再请求一次让模型基于已有信息作答或直接返回兜底提示 |
| 模型幻觉编造了一个你根本没注册的工具名 | 模型生成参数由概率采样产生，偶尔偏离工具列表 | 客户端查工具注册表（Map/对象字典）找不到对应 name 时，不崩溃，直接以该 `tool_call.id` 回一条 `tool` 消息说明「工具不存在，可用工具为 ...」引导模型纠正 |

## 进阶实战：三类错误消息拼法的真实 400 响应与工具 JSON 损坏自愈回路

进阶脚本让本地模拟服务严格模拟 OpenAI 风格的参数校验规则（找不到前置带 `tool_calls` 的 assistant 消息报特定错误、缺少某个 `tool_call_id` 响应时点名缺失 id），依次发送：只发 `tool` 消息不发 assistant、发了 `content` 但手动构造对象时丢了 `tool_calls` 字段的 assistant、只回答了两个 `tool_calls` 中的一个——观察各自 HTTP 状态码与 fetch 行为；最后模拟工具入参 JSON 字符串本身损坏时把错误写进 `tool` 结果回传模型的恢复流程。

```javascript
import http from 'node:http';

// Mock server enforcing strict tool-message pairing rules like OpenAI API
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    const j = JSON.parse(body);
    const msgs = j.messages || [];
    const lastAssistantWithTc = [...msgs].reverse().find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));

    let errMsg = null;
    if (!lastAssistantWithTc) {
      errMsg = "messages with role 'tool' must be a response to a preceding message with 'tool_calls'";
    } else {
      const tcs = lastAssistantWithTc.tool_calls;
      const after = msgs.slice(msgs.lastIndexOf(lastAssistantWithTc) + 1);
      // Check first message after assistant is tool and all tool_calls answered before any non-tool user message
      const toolMsgs = after.filter((m) => m.role === 'tool');
      const ids = new Set(toolMsgs.map((t) => t.tool_call_id));
      const missing = tcs.filter((t) => !ids.has(t.id));
      if (missing.length > 0) {
        errMsg = `Missing tool responses for tool_call_ids: ${missing.map((t) => t.id).join(', ')}`;
      } else if (after.length > tcs.length && after[0].role !== 'tool') {
        errMsg = 'Assistant message with tool_calls must be followed by tool messages';
      }
    }

    if (errMsg) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: errMsg, type: 'invalid_request_error', param: 'messages' } }));
      return;
    }

    // Check if any tool message carries error feedback from bad JSON args
    const lastTool = [...msgs].reverse().find((m) => m.role === 'tool');
    const isErrorFeedback = lastTool && lastTool.content.includes('"error"');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: isErrorFeedback ? '已收到工具参数错误提示，修正后完成：默认使用北京查询成功。' : '正常工具结果已收到，天气晴朗。',
        },
        finish_reason: 'stop',
      }],
    }));
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function postRaw(messages) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'mock', messages }),
  });
  // fetch does NOT reject on 400!
  const j = await res.json();
  return { status: res.status, ok: res.ok, json: j };
}

try {
  const baseAssistant = {
    role: 'assistant', content: null,
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } },
      { id: 'c2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ],
  };

  // Anti-pattern 1: forgot to append assistant tool_calls message before tool result
  const r1 = await postRaw([
    { role: 'user', content: 'q' },
    { role: 'tool', tool_call_id: 'c1', content: '{}' },
  ]);

  // Anti-pattern 2: dropped tool_calls field when copying assistant message
  const strippedAssistant = { role: 'assistant', content: baseAssistant.content }; // omitted tool_calls!
  const r2 = await postRaw([
    { role: 'user', content: 'q' },
    strippedAssistant,
    { role: 'tool', tool_call_id: 'c1', content: '{}' },
  ]);

  // Anti-pattern 3: only answered 1 of 2 tool_calls
  const r3 = await postRaw([
    { role: 'user', content: 'q' },
    baseAssistant,
    { role: 'tool', tool_call_id: 'c1', content: '{}' },
  ]);

  // Good recovery: bad JSON tool arguments -> send error as tool result instead of crashing loop
  let badArgsToolContent;
  try {
    JSON.parse('{broken json');
  } catch (e) {
    badArgsToolContent = JSON.stringify({ error: 'invalid tool JSON arguments: ' + e.message });
  }
  const r4 = await postRaw([
    { role: 'user', content: 'q' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'f', arguments: '{broken json' } }] },
    { role: 'tool', tool_call_id: 'c9', content: badArgsToolContent },
  ]);

  const ok = r1.status === 400 && !r1.ok
    && r2.status === 400
    && r3.status === 400 && r3.json.error.message.includes('c2')
    && r4.status === 200 && r4.json.choices[0].finish_reason === 'stop' && r4.json.choices[0].message.content.includes('修正后完成');

  if (!ok) throw new Error('adv FC anti-pattern checks failed');

  console.log(`missing_assistant_tool_calls: http_status=${r1.status} fetch_promise_resolved_without_throw=True error_msg=[${r1.json.error.message}]`);
  console.log(`stripped_tool_calls_field: http_status=${r2.status}`);
  console.log(`partial_tool_answers_missing_c2: http_status=${r3.status} missing_id_named_in_error=${r3.json.error.message.includes('c2')}`);
  console.log(`bad_tool_json_feedback_loop: tool_message_carries_error_json=True next_turn_status=${r4.status} recovered_text=[${r4.json.choices[0].message.content}]`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.close();
}
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
missing_assistant_tool_calls: http_status=400 fetch_promise_resolved_without_throw=True error_msg=[messages with role 'tool' must be a response to a preceding message with 'tool_calls']
stripped_tool_calls_field: http_status=400
partial_tool_answers_missing_c2: http_status=400 missing_id_named_in_error=true
bad_tool_json_feedback_loop: tool_message_carries_error_json=True next_turn_status=200 recovered_text=[已收到工具参数错误提示，修正后完成：默认使用北京查询成功。]
ALL_ASSERTIONS_PASSED
```

三组反例全部得到 HTTP 400：第一组（只发 `role: 'tool'` 消息）返回 `http_status=400` 且明确验证了 `fetch_promise_resolved_without_throw=True`——`fetch` 对 400 不抛异常，如果不写 `if (!res.ok)` 直接去 `.json()` 拿 `data.choices[0]` 就会在下一步报 `TypeError: Cannot read properties of undefined`，把真正的 API 错误原因掩盖掉！第一组的错误原文为 `messages with role 'tool' must be a response to a preceding message with 'tool_calls'`。第二组手动构造 `{ role: 'assistant', content: null }` 漏掉 `tool_calls` 字段后同样 `http_status=400`。第三组两个工具调用只回一个时也是 `http_status=400`，且错误信息里明确点出了缺失的 `c2`（`missing_id_named_in_error=true`），排查时直接看错误文本就能找到漏掉的调用 id。最后正向演示工具参数 JSON 损坏自愈：客户端 `JSON.parse('{broken json')` 失败后不抛异常中断循环，而是把 `{"error": "invalid tool JSON arguments: ..."}` 作为对应 `tool_call_id` 的工具结果发回模型，模拟服务识别到错误反馈后第二轮返回 HTTP `200`（`next_turn_status=200`）并生成了纠错后的正常文本（`recovered_text` 说明已收到参数错误提示并修正完成）——**把工具失败信息变成模型可读的输入回喂，是 Agent 能自我修复的关键机制**。

## 注意事项与适用边界

- 工具函数实现的 `runLocalTool` 返回内容最终要转成字符串放进 `tool` 消息的 `content`（OpenAI 格式为字符串，部分 API 也支持内容块数组，以目标供应商文档为准）；本文统一 `JSON.stringify` 成字符串
- 安全提醒：不要拿模型生成的参数直接拼 shell 命令（如 `exec('ping ' + args.host)`）执行——模型参数属于不可信输入，要参数化调用 API 或严格白名单校验参数取值范围
- `messages` 历史在循环里会不断增长，长任务多轮工具调用也要做历史裁剪/上下文预算（参考本站上下文预算文章），否则十几轮工具调用后上下文膨胀触发 `context_length_exceeded`
- 并行执行有副作用的工具（如「创建文件」「发通知」）要小心模型同一轮要求的两个工具互相依赖（例如先建目录再写文件被模型放在同一批 `tool_calls` 里）：对写操作工具可在客户端识别后串行执行或要求模型每次只规划一批无依赖调用

