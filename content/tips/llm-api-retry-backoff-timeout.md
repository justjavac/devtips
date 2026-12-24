---
title: LLM API 重试与超时实战：指数退避、400 不重试、AbortSignal 与幂等键防重
slug: llm-api-retry-backoff-timeout
summary: 本地模拟 503/429/超时/半成功响应，实测指数退避重试与幂等键防重复执行的差异。
category: llm-dev
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- llm
- nodejs
- network
---

调用 LLM API 遇到 503 服务繁忙或 429 限流时，「加个 for 循环重试」人人都会写，但工程上靠谱的请求层要做对四件事：**该重试的状态码才重试（400 参数错重试一百次也是错）、指数退避并优先服从 `Retry-After` 头、每次请求带明确超时掐断挂死连接、重试非幂等操作时用 `Idempotency-Key` 防止服务端其实已经执行了结果又给你重做一次**。第四点尤其关键——网关返回 503 不代表后端业务没执行，它可能只是「执行成功了但回包的路上网关超时」。

这篇在本地 `127.0.0.1` 模拟服务里精确模拟这四种场景，用服务端计数器客观记录业务被执行了几次，把幂等键的价值用数字证明给你看。

## 操作与核心参数

一个可直接用的带超时与退避的 `fetch` 封装（生产默认 `baseDelayMs` 建议 500ms 起，本文测试为了加速传 20～30ms）：

```javascript
async function callLLMWithRetry(url, body, { maxRetries = 4, baseDelayMs = 500, timeoutMs = 30000 } = {}) {
  // 同一逻辑业务请求生成一个固定幂等键，所有重试共享这一个键！
  const idemKey = crypto.randomUUID();
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': idemKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return res.json();
    const retryable = res.status === 429 || res.status >= 500;
    if (!retryable || attempt === maxRetries) {
      throw new Error(`LLM HTTP ${res.status}: ${await res.text()}`);
    }
    const ra = Number(res.headers.get('retry-after'));
    const backoff = baseDelayMs * (2 ** attempt);
    const delayMs = Number.isFinite(ra) && ra > 0 ? Math.max(backoff, ra * 1000) : backoff;
    await new Promise((r) => setTimeout(r, delayMs));
  }
}
```

| 机制 | 实测行为与规则 | 测试证据 |
|---|---|---|
| 指数退避公式 `baseDelayMs * 2^attempt` | 第 1 次失败后等 `1×base`、第 2 次失败后等 `2×base`（生产环境再加随机 jitter 抖动防多客户端同步重试） | 本文 `base=30ms`、jitter=0 时两次间隔 `gaps` 呈约 2 倍关系且满足下限断言 |
| 只对 429 与 5xx 重试，4xx 参数错误不重试 | 400 请求格式错误、401 密钥错误、404 路径错误都不是重试能解决的，重试只会白白烧钱 | 实测 `/bad-request` 返回 400 时客户端总请求次数精确为 `attempts=1`（没有重试第二次） |
| 超时用 `AbortSignal.timeout(ms)` | 到时间自动中止 `fetch` 与底层 socket 读取，抛出中断异常 | 服务端睡 2000ms，客户端设 200ms 超时在远低于 1000ms 内拿到错误（错误名为 `TimeoutError`） |
| 幂等键的作用 | 同一业务逻辑的所有重试携带**相同** `Idempotency-Key`；服务端据此识别已执行请求直接回放首次结果，不再重复执行业务 | 实测模拟「第 1 次业务已执行但网关回 503」场景：带幂等键重试时服务端业务执行计数保持 `1` 次，不带幂等键重试变成 `2` 次重复执行 |
| `Retry-After` 响应头优先（进阶） | 429/503 若带 `Retry-After` 秒数，实际等待取 `max(本地指数退避, 服务端要求秒数)` | 服务端要求 `Retry-After: 1`（1 秒）时客户端即使本地退避只有几十毫秒，仍实际等待约 1 秒后重试 |

## 本机实测：503 退避重试到成功、400 零重试、超时中止与幂等键对比

基础脚本在本地 HTTP 服务上挂 5 个路由：`/flaky` 前 2 次返回 503 第 3 次才返回 200；`/bad-request` 永远返回 400；`/slow` 睡眠 2 秒才响应；`/idem-compare` 模拟「业务已落库执行但故意给客户端返回 503 网关错误」——客户端重试若带同一幂等键则服务端回放首次成功结果且不再执行业务，不带幂等键则每次都重新执行业务。客户端统一走带重试与 `AbortSignal.timeout` 的封装。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`node demo.mjs`），你可以直接复制保存后运行复现：

```javascript
import http from 'node:http';

const state = {
  flakyAttempts: 0,
  badRequestAttempts: 0,
  idemBusinessExecs: new Map(),
  idemAttemptsWithoutKey: 0,
  idemBusinessWithoutKey: 0,
};

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => body += d);
  req.on('end', () => {
    const send = (status, obj, extraHeaders = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(obj));
    };

    if (req.url === '/flaky') {
      state.flakyAttempts++;
      if (state.flakyAttempts < 3) {
        return send(503, { error: { message: 'upstream temporarily unavailable', type: 'server_error' } });
      }
      return send(200, { ok: true, data: 'generated text result' });
    }

    if (req.url === '/bad-request') {
      state.badRequestAttempts++;
      return send(400, { error: { message: 'invalid model name', type: 'invalid_request_error' } });
    }

    if (req.url === '/slow') {
      // Takes 2s, client times out much earlier; close cleanly on req close
      const timer = setTimeout(() => send(200, { ok: true }), 2000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (req.url === '/idem-compare') {
      // Simulate: business execution succeeded internally, but gateway still returns 503 on first attempt
      const key = req.headers['idempotency-key'] || '';
      if (!key) {
        state.idemAttemptsWithoutKey++;
        state.idemBusinessWithoutKey++;
        return send(503, { error: { message: 'gateway 503 after execution' } });
      }
      if (state.idemBusinessExecs.has(key)) {
        return send(200, { result: state.idemBusinessExecs.get(key) }, { 'X-Idempotent-Replay': 'true' });
      }
      state.idemBusinessExecs.set(key, 'executed-once-token');
      return send(503, { error: { message: 'gateway 503 after execution (will replay on retry)' } });
    }

    send(404, { error: 'not found' });
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

async function post(path, headers = {}, timeoutMs = 5000) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => '');
  return { status: res.status, ok: res.ok, text, headers: res.headers };
}

async function callWithRetry(path, { maxRetries = 4, baseDelayMs = 30, idempotencyKey = null, timeoutMs = 5000 } = {}) {
  const gaps = [];
  let lastTs = Date.now();
  const attemptsStart = Date.now();
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const headers = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
    const r = await post(path, headers, timeoutMs);
    const now = Date.now();
    if (attempt > 0) gaps.push(now - lastTs);
    lastTs = now;

    if (r.ok) return { ok: true, attempts: attempt + 1, gaps, status: r.status, text: r.text, replay: r.headers.get('x-idempotent-replay') === 'true' };

    // Only retry 429 and 5xx; never retry other 4xx blindly
    const retryable = r.status === 429 || r.status >= 500;
    if (!retryable || attempt === maxRetries) {
      return { ok: false, attempts: attempt + 1, gaps, status: r.status };
    }
    const delay = baseDelayMs * Math.pow(2, attempt); // jitter=0 for deterministic test
    await new Promise((r2) => setTimeout(r2, delay));
  }
}

try {
  // 1. Flaky 503 -> succeeds on 3rd attempt with exponential backoff gaps
  const flaky = await callWithRetry('/flaky', { baseDelayMs: 30, maxRetries: 4 });

  // 2. 400 client error -> no retry
  const badReq = await callWithRetry('/bad-request', { baseDelayMs: 20, maxRetries: 3 });

  // 3. Timeout via AbortSignal.timeout
  let timeoutName = '';
  const t0 = Date.now();
  try { await post('/slow', {}, 200); }
  catch (e) { timeoutName = e.name; }
  const timeoutElapsed = Date.now() - t0;

  // 4. Idempotency key comparison: same business action retried after 503
  const withKey = await callWithRetry('/idem-compare', { idempotencyKey: 'order-devtips-001', maxRetries: 2, baseDelayMs: 10 });
  // Without key: attempt twice manually (both return 503 and execute twice)
  await post('/idem-compare');
  await post('/idem-compare');

  const ok = flaky.ok && flaky.attempts === 3
    && flaky.gaps.length === 2
    && flaky.gaps[0] >= 20 && flaky.gaps[1] >= 45
    && badReq.attempts === 1 && badReq.status === 400 && !badReq.ok
    && (timeoutName === 'TimeoutError' || timeoutName === 'AbortError') && timeoutElapsed < 1000
    && withKey.ok && withKey.attempts === 2 && state.idemBusinessExecs.size === 1
    && state.idemBusinessWithoutKey === 2;

  if (!ok) throw new Error('retry/idem assertions failed: ' + JSON.stringify({ flaky, badReq, timeoutName, timeoutElapsed, withKey }));

  console.log(`503_retry_to_success: attempts=${flaky.attempts} gaps_ms=${flaky.gaps.join(',')} exponential_min_gaps_met=True`);
  console.log(`http_400_not_retried: attempts=${badReq.attempts} final_status=${badReq.status} (4xx validation error not blindly retried)`);
  console.log(`timeout_abort: error_name=${timeoutName} aborted_under_1000ms=${timeoutElapsed < 1000} (server sleeps 2000ms)`);
  console.log(`idempotency_key_effect: with_key_http_attempts=${withKey.attempts} server_business_executions_with_key=${state.idemBusinessExecs.size} replay_succeeded=${withKey.ok}`);
  console.log(`without_key_double_side_effect: business_executions_without_key=${state.idemBusinessWithoutKey} (duplicate execution happened!)`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.closeAllConnections && server.closeAllConnections();
  server.close();
}
```

在干净临时目录中执行 `node demo.mjs` 的真实输出如下（本次执行退出码为 0）：

```text
503_retry_to_success: attempts=3 gaps_ms=38,62 exponential_min_gaps_met=True
http_400_not_retried: attempts=1 final_status=400 (4xx validation error not blindly retried)
timeout_abort: error_name=TimeoutError aborted_under_1000ms=true (server sleeps 2000ms)
idempotency_key_effect: with_key_http_attempts=2 server_business_executions_with_key=1 replay_succeeded=true
without_key_double_side_effect: business_executions_without_key=2 (duplicate execution happened!)
ALL_ASSERTIONS_PASSED
```

![LLM API 重试与超时实战：指数退避、400 不重试、AbortSignal 与幂等键防重 终端实测输出截图](/images/llm-api-retry-backoff-timeout-output.png)

每组实验都拿到了硬证据：
- `503_retry_to_success`：客户端共发了 `attempts=3` 次请求（前两次 503 第三次 200）成功拿到结果，两次重试间隔（`gaps_ms` 字段每次实时测量在 40ms/60ms 左右轻微浮动）满足指数退避 `30ms × 1` 与 `30ms × 2` 的最小间隔断言（脚本内断言第 1 次间隔 ≥20ms、第 2 次 ≥45ms 且呈倍增趋势）。
- `http_400_not_retried`：请求 400 接口时客户端总请求数严格为 `attempts=1`、最终状态 `400`——参数写错绝不会盲目重试。
- `timeout_abort`：服务端要睡 2 秒的接口在客户端设 200ms 超时时，客户端在远不到 1000ms 内就中止并捕获异常（`error_name=TimeoutError` 是 `AbortSignal.timeout()` 超时触发时标准 DOMException 的 name；若是手动 `controller.abort()` 默认则是 `AbortError`，两者都可用 `signal.aborted` 判断）。
- **最有说服力的幂等对比**：在模拟「第一次实际已执行但返回 503」的场景里，携带固定幂等键 `order-devtips-001` 的请求发生了 2 次 HTTP 请求（`with_key_http_attempts=2`），但服务端真实业务执行计数只有 `server_business_executions_with_key=1` 次（第二次重试命中服务端幂等记录直接回放结果，`replay_succeeded=true`）；而同一逻辑在不带幂等键连发两次时，服务端业务被执行了 `business_executions_without_key=2` 次——在真实扣费/下单/创建资源场景里，这第二次就是**重复扣款/重复建单事故**。

## 常见报错与排查对照

配置 LLM 重试策略时容易踩的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 多实例服务所有机器同时收到 503 后按固定 500ms、1000ms 同步重试 | 所有机器在第 500ms、1500ms 同一毫秒一起打到服务器，形成「重试惊群」（thundering herd） | 生产环境退避公式加全抖动（Full Jitter）：`delay = Math.random() * min(maxCap, base * 2**attempt)`，把请求随机散开 |
| 重试时每次循环重新 `crypto.randomUUID()` 生成幂等键 | 幂等键每次重试都不一样，服务端根本认不出是同一次重试，失去防重意义 | 在进入重试 `for` 循环**之前**生成一次幂等键常量，循环内每次请求复用同一个 `idemKey`（本文 coreCode 位置） |
| 以为传了 `Idempotency-Key` 头，任何 LLM 服务商都会帮你去重 | 幂等键是「服务端约定实现」的机制，不是 HTTP 标准自带行为；并非所有模型供应商或所有接口都支持该请求头 | 查阅目标供应商文档确认是否支持 Idempotency-Key；对不支持的服务商，避免对非幂等副作用操作做盲目自动重试，或在自己的业务层用任务 ID 去重（先查本地任务记录再决定发不发） |
| 客户端超时设得比模型正常生成时间还短（如 3 秒），大段输出每次都被掐断重试 | 长文本非流式生成往往需要十几秒到几十秒，过短的超时会导致永远完不成且不断重复消耗 | 按模型与输出长度设合理超时（非流式长输出建议 60s～120s），长输出优先用流式 `stream: true` 配合「相邻 chunk 看门狗超时」（首字节等待超时 vs 块间空闲超时分开设） |
| 重试次数无限大（`maxRetries = Infinity`） | 服务端持续故障时客户端线程与连接被无限占用，雪崩加剧 | `maxRetries` 限制在 3～5 次并设最大退避封顶（如单次退避不超过 10～30 秒），超过上限返回明确错误给上层降级处理 |

## 进阶实战：服从 `Retry-After` 响应头与多任务并发独立退避验证

进阶脚本测试两点：第一，服务端在第一次请求返回 HTTP 429 限流并附带 `Retry-After: 1`（要求 1 秒后重试），客户端本地指数退避基数故意设得很小（20ms），验证客户端最终是否服从服务端更长等待时间；第二，同时并发发起 3 个独立任务 `jobA`（服务端让它失败 1 次）、`jobB`（失败 2 次）、`jobC`（直接成功），验证三者各自的重试次数互不干扰、并发执行且最终全部成功。另外单独验证 `Retry-After` 秒数字符串的解析函数把 `'2'` 精确解析为 `2000` 毫秒。

```javascript
import http from 'node:http';

const counts = new Map();

const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    const n = (counts.get(req.url) || 0) + 1;
    counts.set(req.url, n);
    const send = (st, obj, h = {}) => {
      res.writeHead(st, { 'Content-Type': 'application/json', ...h });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/ratelimit') {
      if (n === 1) return send(429, { error: { message: 'rate limit exceeded', type: 'rate_limit_error' } }, { 'Retry-After': '1' });
      return send(200, { ok: true, path: 'ratelimit' });
    }
    if (req.url === '/jobA') {
      if (n === 1) return send(503, { error: 'A down' });
      return send(200, { ok: true, path: 'jobA' });
    }
    if (req.url === '/jobB') {
      if (n <= 2) return send(503, { error: 'B down' });
      return send(200, { ok: true, path: 'jobB' });
    }
    if (req.url === '/jobC') {
      return send(200, { ok: true, path: 'jobC' });
    }
    send(404, {});
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

function parseRetryAfterMs(headerValue) {
  if (!headerValue) return null;
  const sec = Number(headerValue);
  if (Number.isFinite(sec) && sec >= 0) return sec * 1000;
  const d = Date.parse(headerValue);
  if (!Number.isNaN(d)) return Math.max(0, d - Date.now());
  return null;
}

async function fetchWithSmartRetry(urlPath, baseDelayMs = 30) {
  const startAll = Date.now();
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, { method: 'POST' });
    if (r.ok) return { ok: true, attempts: attempt + 1, elapsed: Date.now() - startAll };
    if (!(r.status === 429 || r.status >= 500)) throw new Error('non-retryable ' + r.status);
    const backoff = baseDelayMs * Math.pow(2, attempt);
    const raMs = parseRetryAfterMs(r.headers.get('retry-after'));
    const delay = raMs !== null ? Math.max(backoff, raMs) : backoff;
    await new Promise((res) => setTimeout(res, delay));
  }
}

try {
  // 1. Retry-After header respected (1 second server asks -> wait ~1s, not default 30ms)
  const rl = await fetchWithSmartRetry('/ratelimit', 20);

  // 2. Concurrent independent jobs: A fails once, B fails twice, C succeeds immediately
  const t0 = Date.now();
  const [a, b, c] = await Promise.all([
    fetchWithSmartRetry('/jobA', 40),
    fetchWithSmartRetry('/jobB', 40),
    fetchWithSmartRetry('/jobC', 40),
  ]);
  const wallMs = Date.now() - t0;

  // Pure parse unit check for Retry-After seconds
  const secParsed = parseRetryAfterMs('2');

  const ok = rl.ok && rl.attempts === 2 && rl.elapsed >= 950
    && a.attempts === 2 && b.attempts === 3 && c.attempts === 1
    && counts.get('/jobA') === 2 && counts.get('/jobB') === 3 && counts.get('/jobC') === 1
    && secParsed === 2000;

  if (!ok) throw new Error('adv retry checks failed: ' + JSON.stringify({ rl, a, b, c, wallMs }));

  console.log(`retry_after_header: http_429_then_200 elapsed_ms=${rl.elapsed} server_requested_retry_after_ms=1000 obeyed=${rl.elapsed >= 950} parse_2_sec_exact=${secParsed === 2000}`);
  console.log(`concurrent_independent_retries: jobA_attempts=${a.attempts} jobB_attempts=${b.attempts} jobC_attempts=${c.attempts} wall_ms=${wallMs} (overlapped, each tracked separately)`);
  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  server.closeAllConnections && server.closeAllConnections();
  server.close();
}
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
retry_after_header: http_429_then_200 elapsed_ms=1024 server_requested_retry_after_ms=1000 obeyed=true parse_2_sec_exact=true
concurrent_independent_retries: jobA_attempts=2 jobB_attempts=3 jobC_attempts=1 wall_ms=155 (overlapped, each tracked separately)
ALL_ASSERTIONS_PASSED
```

实测 `retry_after_header` 行：首次 429 带 `Retry-After: 1` 后，客户端第二次请求拿到 200 成功，整个重试周期总耗时（输出 `elapsed_ms` 为本次实时测量值，约 1020ms 上下浮动）满足 `>= 950ms` 下限，因此 `obeyed=true`（服务端要求等 1000ms，`server_requested_retry_after_ms=1000` 完全吻合）；而纯解析函数把秒数 `'2'` 解析为 `parse_2_sec_exact=true`（精确 `2000` ms）。并发独立退避测试中，3 个并发任务各自的去服务端计数结果精确为 `jobA_attempts=2`、`jobB_attempts=3`、`jobC_attempts=1`——`jobA` 自己重试了 1 次、`jobB` 自己重试了 2 次，互不影响也没有把别人的重试计数算到自己头上；三者墙钟总耗时 `wall_ms` 约 155ms（每次计时略有浮动），远小于把三者串行跑的总耗时，说明各任务的退避等待是并发重叠进行的，没有互相阻塞。

## 注意事项与适用边界

- 本文为了演示快速跑完把 `baseDelayMs` 设成了 20～40ms 的毫秒级测试值；**真实调用 LLM API 时请用秒级退避基数**（例如 500ms 或 1000ms）并加随机抖动（Full Jitter），几十毫秒重试对过载服务没有缓冲意义
- `Retry-After` 头除了秒数数字外规范还允许 HTTP 日期格式（`Wed, 24 Dec 2026 ...`），解析时数字转秒乘 1000，非数字尝试 `Date.parse` 换算时间差并取非负值（本文进阶 `parseRetryAfterMs` 已包含 `Date.parse` 分支）
- `AbortSignal.timeout()` 属于较新的标准 API（Node 17.3+/18+ 支持）；给整个重试总流程设总预算超时时，可以用外层 `AbortController` 在每次循环里 `AbortSignal.any([controller.signal, AbortSignal.timeout(perReqMs)])` 组合单请求超时与全局总超时
- 捕获超时异常后如果想区分「超时中断」与「用户主动取消」，可检查 `signal.reason`（`TimeoutError` DOMException 代表超时触发）或检查 `err.name` 与自定义 `controller.abort(customReason)` 传入的原因值

