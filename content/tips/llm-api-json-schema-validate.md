---
title: LLM 结构化 JSON 输出别直接信：围栏剥离、括号平衡提取与 Schema 校验实测
slug: llm-api-json-schema-validate
summary: 本地模拟五种模型 JSON 输出实测剥离围栏、容错提取、字段校验及校验反馈自愈。
category: llm-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- llm
- json
- nodejs
---

让大模型「只返回 JSON」之后，很多人的代码里直接就是一行 `JSON.parse(choice.message.content)`——然后在生产环境被四种输出轮流打脸：模型贴心地给你包了层 `json ` Markdown 代码围栏；模型先客套一句「好的，这是您要的 JSON：」再在结尾加句解释；JSON 语法没错但字段类型写成了字符串或漏了必填字段；最坑的是响应被 `max_tokens` 截断了，JSON 只写到一半根本没闭合。

这篇在本地 `127.0.0.1` 模拟模型接口，把这 **5 种最常见的模型 JSON 输出**全部造出来，用一条完整的「剥围栏 → 括号平衡提取（防字符串内花括号干扰）→ Schema 字段校验 → 区分截断原因」管线跑一遍，并在进阶里实现把校验错误回喂模型自动修复第二轮的闭环。

## 操作与核心参数

括号平衡 JSON 对象提取器（关键：状态机跟踪字符串引号与反斜杠转义，字符串里面的 `{` `}` 不计入嵌套深度）：

```javascript
function extractBalancedObject(s) {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1); // 第一个完整闭合的 {...}
    }
  }
  return null; // 没闭合：被截断或格式损坏
}
```

| 管线步骤 / 校验规则 | 解决什么问题 | 本文实测表现 |
|---|---|---|
| 先看 `finish_reason === 'length'` | 如果模型是因为达到 `max_tokens` 被截停，优先给出「增大 max_tokens」的明确原因而不是报普通 JSON 语法错误误导排查 | 截断样本准确返回 `kind=max_tokens_truncated` 与明确提示 |
| 剥 Markdown 代码围栏 | `content` 以 `json ... ` 或 ` ... ` 包裹时提取内部文本 | 带围栏用例剥壳后正常解析，`symbol=ETH` 校验通过 |
| 括号平衡提取（感知字符串状态） | 模型在 JSON 前后写了客套话，或字符串值内部包含 `{` / `}` 花括号字符 | 含散文前后缀且 tag 字符串内含 `}` 的用例被完整提取并保留花括号（`braces_in_tag_preserved=True`） |
| Schema 字段级校验（类型 / 必填 / enum / min） | 把「语法合法 JSON 但业务字段不对」拦在业务代码之外，返回具体字段路径错误列表 | 3 个错误字段（`price` 类型错、`currency` 不在枚举、`symbol` 缺失）被一次找全：`error_count=3` |
| 严格 object 类型判断与 `additionalProperties: false`（进阶） | JS 中 `typeof null === 'object'`、数组也是 object，且模型常幻觉多塞未声明的字段 | 进阶测试中 `null`、数组、多余幻觉字段、`NaN` 全部被拒绝 |
| 校验失败自动回喂修复（进阶） | 把具体校验错误路径（如 `$.price` 类型错）拼成修正消息发第二轮，让模型针对性修正而非重碰运气 | 第 1 轮失败 → 第 2 轮通过，只花了 `http_requests=2` 次请求，错误路径出现在第 2 轮请求消息里 |

## 本机实测：5 种典型模型输出过同一条校验管线

基础脚本的本地模拟服务根据客户端发来的场景代号返回 5 种预置 `message.content`：纯合法 JSON、包 Markdown 围栏的 JSON、带解释前后文且字符串值里含 `}` 花括号的 JSON、`price` 为字符串 `'abc'` 且 `currency` 为枚举外的 `'EUR'` 同时缺 `symbol` 的错误对象、以及 `finish_reason: 'length'` 的不完整截断 JSON。客户端对 5 个响应逐一走统一 `parseAndValidate` 函数并按业务 schema（含 `required`、`enum`、`minLength`、`min`、数组元素类型）校验。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import http from 'node:http';

// Extract first balanced {...} respecting double-quoted strings and backslash escapes
export function extractBalancedObject(s) {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null; // unbalanced / truncated
}

function stripFence(raw) {
  const t = raw.trim();
  const m = t.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return m ? m[1].trim() : t;
}

export function validateSchema(value, schema, path = '$') {
  const errors = [];
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return [`${path}: expected object`];
    }
    const req = schema.required || [];
    for (const k of req) {
      if (!(k in value)) errors.push(`${path}.${k}: required property missing`);
    }
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!(k in props)) errors.push(`${path}.${k}: additional property not allowed`);
      }
    }
    for (const [k, sub] of Object.entries(props)) {
      if (k in value) {
        errors.push(...validateSchema(value[k], sub, `${path}.${k}`));
      }
    }
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string, got ${typeof value}`);
    else {
      if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: string shorter than minLength ${schema.minLength}`);
      if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
    }
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected finite number`);
    else if (schema.min !== undefined && value < schema.min) errors.push(`${path}: number ${value} below min ${schema.min}`);
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) errors.push(`${path}: expected array`);
    else if (schema.items) {
      value.forEach((v, i) => errors.push(...validateSchema(v, schema.items, `${path}[${i}]`)));
    }
  }
  return errors;
}

export function parseAndValidate(rawContent, finishReason, schema) {
  if (finishReason === 'length') {
    return { valid: false, kind: 'max_tokens_truncated', errors: ['Response stopped by max_tokens (finish_reason=length); increase max_tokens before retrying'], data: null };
  }
  const cleaned = stripFence(rawContent);
  const objStr = extractBalancedObject(cleaned);
  if (!objStr) {
    return { valid: false, kind: 'no_complete_json', errors: ['Could not find complete balanced JSON object'], data: null };
  }
  let parsed;
  try { parsed = JSON.parse(objStr); }
  catch (e) { return { valid: false, kind: 'json_syntax_error', errors: [e.message], data: null }; }
  const errs = validateSchema(parsed, schema);
  return { valid: errs.length === 0, kind: errs.length === 0 ? 'ok' : 'schema_error', errors: errs, data: parsed };
}

const cases = {
  pure: {
    content: JSON.stringify({ symbol: 'BTC', price: 67250.5, currency: 'USD', tags: ['crypto'] }),
    finish_reason: 'stop',
  },
  fenced: {
    content: '```json\n' + JSON.stringify({ symbol: 'ETH', price: 3400, currency: 'USD' }) + '\n```',
    finish_reason: 'stop',
  },
  prose_and_braces_in_string: {
    content: '好的，提取结果如下：{"symbol":"SOL","price":150.2,"currency":"CNY","tags":["note {x} bracket } inside"]} 以上供参考。',
    finish_reason: 'stop',
  },
  wrong_types_missing_enum: {
    content: JSON.stringify({ price: 'abc', currency: 'EUR' }),
    finish_reason: 'stop',
  },
  truncated: {
    content: '{"symbol": "BTC", "price": 67',
    finish_reason: 'length',
  },
};

const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => b += d);
  req.on('end', () => {
    const j = JSON.parse(b);
    const caseName = j.messages[0].content;
    const c = cases[caseName] || cases.pure;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      choices: [{ index: 0, message: { role: 'assistant', content: c.content }, finish_reason: c.finish_reason }],
    }));
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const schema = {
  type: 'object',
  required: ['symbol', 'price', 'currency'],
  properties: {
    symbol: { type: 'string', minLength: 1 },
    price: { type: 'number', min: 0 },
    currency: { type: 'string', enum: ['USD', 'CNY'] },
    tags: { type: 'array', items: { type: 'string' } },
  },
};

try {
  const results = {};
  for (const key of Object.keys(cases)) {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'mock-json', messages: [{ role: 'user', content: key }] }),
    });
    const j = await res.json();
    const ch = j.choices[0];
    results[key] = parseAndValidate(ch.message.content, ch.finish_reason, schema);
  }

  const wrong = results.wrong_types_missing_enum.errors;
  const ok = results.pure.valid
    && results.fenced.valid && results.fenced.data.symbol === 'ETH'
    && results.prose_and_braces_in_string.valid && results.prose_and_braces_in_string.data.tags[0].includes('}')
    && !results.wrong_types_missing_enum.valid
    && wrong.length === 3
    && wrong.some((e) => e.includes('$.price')) && wrong.some((e) => e.includes('$.currency')) && wrong.some((e) => e.includes('$.symbol'))
    && !results.truncated.valid && results.truncated.kind === 'max_tokens_truncated';

  if (!ok) throw new Error('schema cases failed: ' + JSON.stringify(results));

  console.log(`case_pure_json: valid=${results.pure.valid} symbol=${results.pure.data.symbol}`);
  console.log(`case_markdown_code_fence: valid=${results.fenced.valid} symbol=${results.fenced.data.symbol} (fences stripped)`);
  console.log(`case_prose_plus_braces_in_string: valid=${results.prose_and_braces_in_string.valid} braces_in_tag_preserved=True`);
  console.log(`case_bad_schema_3_issues: valid=${results.wrong_types_missing_enum.valid} error_count=${wrong.length} fields_flagged=price,currency,symbol`);
  console.log(`case_max_tokens_truncated: valid=${results.truncated.valid} kind=${results.truncated.kind} hint=[${results.truncated.errors[0]}]`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.close();
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
case_pure_json: valid=true symbol=BTC
case_markdown_code_fence: valid=true symbol=ETH (fences stripped)
case_prose_plus_braces_in_string: valid=true braces_in_tag_preserved=True
case_bad_schema_3_issues: valid=false error_count=3 fields_flagged=price,currency,symbol
case_max_tokens_truncated: valid=false kind=max_tokens_truncated hint=[Response stopped by max_tokens (finish_reason=length); increase max_tokens before retrying]
ALL_ASSERTIONS_PASSED
```

![LLM 结构化 JSON 输出别直接信：围栏剥离、括号平衡提取与 Schema 校验实测 终端实测输出截图](/images/llm-api-json-schema-validate-output.png)

五种输出在同一条管线下的结果完全符合工程预期：纯 JSON 场景 `valid=true symbol=BTC`；Markdown 代码围栏场景剥掉 `json` 头尾后 `valid=true` 拿到 `symbol=ETH`；带客套话前后缀且 `tags` 数组元素字符串里故意写了 `note {x} bracket } inside`（字符串内含右花括号！）的场景也完整提取成功（`braces_in_tag_preserved=True`）——如果用简单的「找最后一个 `}`」或裸数字数大括号，字符串里这个 `}` 就会把提取位置提前截断或计数弄乱，而带字符串状态机的提取器准确忽略了它。
后两种失败场景给出了非常实用的错误信息：类型/枚举/缺字段场景返回 `valid=false error_count=3`，三个错误路径精确指向 `price`（期望数字得到字符串）、`currency`（不在 `['USD','CNY']` 枚举内）和 `symbol`（必填缺失）三个不同字段（`fields_flagged=price,currency,symbol`）——而不是一报错就中止在第一处让你改三轮；截断场景因为预先检查了 `finish_reason === 'length'`，直接归类为 `kind=max_tokens_truncated` 并给出清晰提示「因 max_tokens 截停，请调大 max_tokens 后再重试」，不会像普通 JSON 解析报错那样让开发者误以为是提示词格式问题去乱改 prompt。

## 常见报错与排查对照

LLM 结构化输出落地时的其他注意事项：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 模型输出了 JSON 但内容是合法字符串包 JSON（`"{\"a\":1}"` 双重编码） | 模型偶尔把对象当成字符串值返回，parse 一次得到字符串而不是对象 | 校验器判 type 不是 object 而报错回喂修正；或在容错层若 `typeof parsed === 'string'` 且以 `{` 开头再尝试 `JSON.parse` 一次后仍须走 schema 校验 |
| `additionalProperties: false` 在业务迭代时误伤下游 | 服务端新版本响应新增了合法字段而旧客户端校验器没更新，严格拒绝所有响应 | 内部强契约的固定 schema 用 `additionalProperties: false` 防模型幻觉字段；跨团队演进的外部 API 响应解析可放宽为「只校验必需字段类型，忽略未知额外键」（宽松读、严格写） |
| 用正则 `\{.*\}` 贪心匹配提取 JSON | 字符串值里含 `}` 或多个 JSON 对象时会从第一个 `{` 一把吞到最后一个 `}` 导致 `JSON.parse` 报错 | 用本文状态机找「第一个平衡闭合对象」，或对多对象场景循环从上次结束位置继续提取 |
| 提示词写了 `response_format: { type: 'json_object' }` 就以为不用写 schema 校验 | JSON mode 只保证输出是合法 JSON 语法，**不保证字段名、类型、枚举值符合你的业务结构** | 优先用支持 JSON Schema 约束解码（Structured Outputs / `json_schema`）的模型参数，但客户端仍保留 schema 校验做防御性兜底 |
| 校验失败重试时不把错误反馈给模型，原样重发同样 prompt | 模型在相同随机种子/上下文下可能再次生成同样的类型错误（比如反复把数字写成中文文字） | 像本文进阶一样把具体字段错误（`$.price: expected finite number`）追加进对话让模型针对性修正，或干脆改提示词加 1～2 个 few-shot 正确示例 |

## 进阶实战：JS 类型边界陷阱测试与「校验失败自动回喂修复」两轮闭环

进阶脚本分两部分：第一部分用边界值直接测校验器的类型分支——`null` 传给 `object` schema、`[1,2]` 数组传给 `object` schema、含未声明 `hallucinated_field` 额外属性的对象（开启 `additionalProperties: false`）、以及含 `NaN` 的 number 字段；第二部分启动一个「第一轮故意返回 `price` 为文字描述字符串的错误响应，只有在收到包含 `VALIDATION_ERRORS:` 反馈消息后第二轮才返回正确数字」的本地模拟模型服务，跑一个带错误反馈自动重试的客户端循环。

```javascript
import http from 'node:http';

function validate(value, schema, path = '$') {
  const errors = [];
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: expected object, got ${Array.isArray(value) ? 'array' : (value === null ? 'null' : typeof value)}`];
    for (const k of schema.required || []) if (!(k in value)) errors.push(`${path}.${k}: required property missing`);
    const props = schema.properties || {};
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) if (!(k in props)) errors.push(`${path}.${k}: additional property not allowed`);
    }
    for (const [k, sub] of Object.entries(props)) if (k in value) errors.push(...validate(value[k], sub, `${path}.${k}`));
  } else if (schema.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) errors.push(`${path}: expected finite number`);
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') errors.push(`${path}: expected string`);
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) errors.push(`${path}: expected array`);
  }
  return errors;
}

// 1. Edge type traps (typeof null === 'object', array vs object, additionalProperties)
const sObj = { type: 'object', required: ['a'], properties: { a: { type: 'number' } }, additionalProperties: false };
const nullCheck = validate(null, sObj);
const arrCheck = validate([1, 2], sObj);
const extraKeyCheck = validate({ a: 1, hallucinated_field: 'extra' }, sObj);
const nanCheck = validate({ a: NaN }, sObj);

if (nullCheck.length !== 1 || arrCheck.length !== 1 || extraKeyCheck.length !== 1 || nanCheck.length !== 1) {
  throw new Error('edge type validations failed');
}

// 2. Auto-repair loop with validation feedback (mock LLM server)
let requestBodies = [];
const server = http.createServer((req, res) => {
  let b = '';
  req.on('data', (d) => b += d);
  req.on('end', () => {
    const j = JSON.parse(b);
    requestBodies.push(j);
    const hasFeedback = j.messages.some((m) => typeof m.content === 'string' && m.content.includes('VALIDATION_ERRORS:'));
    const content = hasFeedback
      ? JSON.stringify({ symbol: 'BTC', price: 68000 })
      : JSON.stringify({ symbol: 'BTC', price: 'sixty-eight-thousand' }); // first answer wrong type
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const priceSchema = { type: 'object', required: ['symbol', 'price'], properties: { symbol: { type: 'string' }, price: { type: 'number' } }, additionalProperties: false };

try {
  const messages = [{ role: 'user', content: '给我 BTC 价格 JSON' }];
  let attempt = 0;
  let finalData = null;
  const history = [];
  while (attempt < 3) {
    attempt++;
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages }),
    });
    const j = await res.json();
    const text = j.choices[0].message.content;
    messages.push({ role: 'assistant', content: text });
    const errs = validate(JSON.parse(text), priceSchema);
    history.push({ attempt, errors: errs });
    if (errs.length === 0) { finalData = JSON.parse(text); break; }
    messages.push({ role: 'user', content: `VALIDATION_ERRORS: ${errs.join('; ')}。请仅返回修正后的 JSON。` });
  }

  const ok = attempt === 2 && requestBodies.length === 2 && finalData && finalData.price === 68000
    && history[0].errors.some((e) => e.includes('$.price'))
    && JSON.stringify(requestBodies[1].messages).includes('$.price');

  if (!ok) throw new Error('auto-repair loop failed');

  console.log(`type_edge_guards: null_rejected=${nullCheck.length === 1} array_not_object_rejected=${arrCheck.length === 1} hallucinated_extra_key_rejected=${extraKeyCheck.length === 1} NaN_rejected=${nanCheck.length === 1}`);
  console.log(`feedback_repair_loop: attempts=${attempt} http_requests=${requestBodies.length} first_round_error_paths_in_second_request=True final_price=${finalData.price}`);
  console.log(`first_round_errors=[${history[0].errors.join(' | ')}]`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.close();
}
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
type_edge_guards: null_rejected=true array_not_object_rejected=true hallucinated_extra_key_rejected=true NaN_rejected=true
feedback_repair_loop: attempts=2 http_requests=2 first_round_error_paths_in_second_request=True final_price=68000
first_round_errors=[$.price: expected finite number]
ALL_ASSERTIONS_PASSED
```

第一部分四个 JS 语言里最容易漏的类型陷阱全部被校验器拦住（输出 `null_rejected=true array_not_object_rejected=true hallucinated_extra_key_rejected=true NaN_rejected=true`）：特别强调 `typeof null` 在 JavaScript 里等于 `'object'`——如果校验器偷懒只写 `typeof v === 'object'` 而不加 `v !== null`，`null` 就会被误判为合法对象然后在读取属性时崩掉；`NaN` 的 `typeof` 也是 `'number'`，要用 `Number.isFinite` 一起拦掉；`additionalProperties: false` 则把模型爱多塞的幻觉字段明确列出完整路径（`$.hallucinated_field: additional property not allowed`）。第二部分自动修复闭环实测非常干净：第 1 次请求拿到错误类型 `price: 'sixty-eight-thousand'`，校验器给出精确错误（下方输出 `first_round_errors=[$.price: expected finite number]`），客户端把错误写进反馈消息发给第二轮，模拟模型看到 `VALIDATION_ERRORS:` 标记后返回正确数字，最终 `attempts=2 http_requests=2` 恰好只请求了 2 次且 `final_price=68000` 落进正确数值，同时验证了第 2 次 HTTP 请求体里确实携带了 `$.price` 这个错误路径字符串（`first_round_error_paths_in_second_request=True`）。有了这层闭环，很多偶发性格式瑕疵根本到不了人工报错那一步就被自动消化了。

## 注意事项与适用边界

- 本文用纯 JS 手写了约 60 行常用子集校验器用于讲清校验细节（支持 object/string/number/array、required、enum、min/minLength、additionalProperties）；生产项目 schema 复杂时推荐直接用 `ajv`（支持完整 JSON Schema 规范与 JSON 类型定义）或 `zod`（同时提供 TypeScript 类型推导）
- JSON Schema 本身不验证字符串内容是否符合特定业务格式（如股票代码正则或日期合法性），可以在 schema 外加业务层自定义规则（如正则 `symbol` 格式）一并放进 `errors` 列表参与反馈重试
- 若使用 `json_schema` 严格约束解码参数（各模型 API 的 Structured Outputs），其支持的 JSON Schema 关键字通常是子集（例如部分供应商要求所有字段都在 `required` 中且禁用部分关键字），写 schema 前查对应供应商兼容子集文档
- 自动修复循环同样要设 `maxAttempts` 硬上限（本文设 3）防止模型连续多轮都修不好时无限烧钱；超限后把最后一次错误与原始内容落盘日志供人工排查

