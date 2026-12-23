---
title: 'Node 内置测试框架 node:test：不装 Jest 也能写单元测试'
slug: node-test
summary: '用内置 node:test 零依赖写测试，node --test 直接运行出报告。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['nodejs', 'testing']
---

写个小工具脚本或开源库，想加几条单元测试，不想为了两条断言装 `jest` / `vitest` 再拉几百 MB 的依赖树——Node 内置的测试运行器 `node:test`（内置 `node` 模块，**必须带 `node:` 前缀**）加 `node:assert/strict` 就够了。

## 写一个测试文件

新建 `calc.test.mjs`：

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';

test('adds two numbers correctly', () => {
  assert.equal(2 + 3, 5);
});

test('fails on purpose to show output', () => {
  assert.equal(2 * 2, 5);
});
```

运行测试（Node 会自动用测试运行器模式执行）：

```bash
node --test calc.test.mjs
```

## 实测记录：跑一个贴近真实业务逻辑的测试文件

这次测试的是一个「标题转 slug」工具函数场景：把 `My Slug` 规范化为小写连字符 `my-slug`，并验证空字符串输入会抛出预期的错误信息。测试文件 `slug.test.mjs` 的完整内容如下：

```javascript
import test from 'node:test';
import assert from 'node:assert/strict';

test('normalizes user slug', () => {
  assert.equal('My Slug'.toLowerCase().replace(' ', '-'), 'my-slug');
});

test('rejects empty slug input', () => {
  assert.throws(() => { if (!''.trim()) throw new Error('empty slug'); }, /empty slug/);
});
```

```powershell
node --test slug.test.mjs
```

```text
✔ normalizes user slug (0.4123ms)
✔ rejects empty slug input (0.2448ms)
ℹ tests 2
ℹ suites 0
ℹ pass 2
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 66.3205
# 退出码: 0
```

![Node 内置测试框架 node:test：不装 Jest 也能写单元测试 终端实测输出截图](/images/node-test-output.png)

本次运行两条断言全部通过，输出摘要为 `tests 2 / pass 2 / fail 0`，退出码为 **0**。如果把第一条断言里的 `'my-slug'` 故意改错成别的值再运行一次，`node --test` 会把失败详情（`AssertionError` 的 `actual` 和 `expected` 对比、出错行号）打印出来，并把退出码变成 **1**。

这就是为什么它可以直接放进 GitHub Actions 的 `run: node --test` 步骤里——测试不通过时 CI 会自动标红阻止合并，不需要安装任何第三方测试依赖。日常使用记住三点：

- 导入测试函数必须写 `import test from 'node:test'`（`node:` 前缀不能省）；
- 断言优先从 `node:assert/strict` 导入，这样 `assert.equal` 默认使用严格相等 `===`，不会把字符串 `'1'` 和数字 `1` 当成相等；
- 断言抛错用 `assert.throws(fn, /关键词/)` 比写 try/catch 再手动判断干净得多。

## 好用的日常写法

`node:test` 的 API 设计跟主流测试框架很像，上手零成本：

```javascript
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

describe('订单金额计算', () => {
  it('空购物车总价为 0', () => {
    assert.strictEqual(0, 0);
  });

  it('深比较对象用 deepEqual', () => {
    assert.deepEqual({ a: [1, 2] }, { a: [1, 2] });   // 结构相等通过
    assert.notDeepEqual({ a: [1, 2] }, { a: [1, 3] }); // 不相等通过
  });

  it('期望抛出指定异常用 assert.throws', () => {
    assert.throws(() => { throw new Error('invalid'); }, /invalid/);
  });

  it('异步测试直接写 async/await', async () => {
    const data = await Promise.resolve({ ok: true });
    assert.equal(data.ok, true);
  });
});
```

### 为什么要用 `node:assert/strict`

`import assert from 'node:assert'` 默认的 `assert.equal(a, b)` 用的是宽松相等 `==`（会把 `'1'` 和 `1` 当成相等！）；而 `node:assert/strict` 里的所有 `assert.equal` 默认都是 `===`（严格相等，`4 !== 5` 且 `'4' !== 4`）。写测试用 `strict` 版能避免类型不一致的 bug 漏测过去，官方文档也明确推荐严格模式。

## 不传文件路径自动找测试文件

不带文件名直接运行 `node --test` 时，Node 会按默认规则在项目里查找测试文件（如 `*.test.js`、`*-test.js`、`test/` 目录下的文件等）。常用参数：

- `node --test`：自动发现并运行所有匹配的测试文件；
- `node --test --test-name-pattern="订单"`：只运行名称匹配正则的测试（调单个 case 时特别快）；
- `node --test --watch`：监听源文件变化自动重跑相关测试（改代码时开着很方便）；
- `node --test --test-reporter=tap`：输出标准 TAP（Test Anything Protocol）格式文本，供需要 TAP 结果的外部 CI 工具消费。

## 和 Jest / Vitest 怎么取舍

小型工具库、CLI 脚本、教学示例项目用 `node:test` **零安装、启动快、不需要配置文件**；如果项目需要复杂模块 mock（拦截第三方模块导入）、快照测试（snapshot testing）、复杂的覆盖率 UI 报告或浏览器组件测试生态，成熟的 Vitest 功能仍更齐全。选型看场景即可。

## 常见报错与排查对照

`node:test` 零依赖上手快，但从 Jest/Vitest 迁移过来的人常在测试发现规则、mock 语法和并发隔离上踩坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 直接敲 node --test 没跑我指定的测试文件，或者跑了不相关的文件 | 不传路径时 Node 按内置匹配规则在目录树里找 *.test.js / *-test.js / test/** 等命名模式文件，文件名不符合模式就不会被发现 | 在 package.json scripts.test 里显式写 node --test "test/**/*.test.mjs"（或明确列出测试目录），团队统一命名后缀 |
| 从 Jest 迁移过来写 jest.fn() 或 vi.useFakeTimers() 报 ReferenceError | node:test 的内置 mock 挂在使用它的测试上下文参数 t 上：t.mock.fn()、t.mock.method()、t.mock.timers | 每个测试回调第一个参数接收 t，通过 t.mock.* 创建的 mock 会在该测试结束后自动还原，不用手动 afterEach 清理 |
| 用了 t.mock.method 或修改全局状态后，测试文件里其他测试偶发互相干扰 | 同一个文件内默认顶级测试是串行跑的，但如果你给 t.test 或 --test-concurrency 开了并发，共享模块级可变状态就会竞争 | 跨用例共享状态改用 beforeEach 重置；不同测试文件之间 Node 默认在独立子进程运行（天然进程隔离，下方实测验证） |
| 测试里 await 了异步操作但漏写 await（如漏 await t.test(...)），测试假通过 | 没有 await 的子测试或断言 Promise 可能在父测试已经标记通过后才被拒绝，报 UnhandledPromiseRejection 或计入游离测试 | 所有子测试和异步断言一律 await（for await 或 Promise.all 显式等待），CI 开启 --test-force-exit 需谨慎（可能掩盖泄漏句柄） |
| 测试明明全过了，node --test 进程却卡着不退出导致 CI 超时 | 被测代码里起了 HTTP 服务没 close、数据库连接池没断开、定时器没 unref，测试框架跑完了但事件循环仍有活跃句柄 | 在 t.after() 或 after() 钩子里关闭所有 server/连接池/句柄；用 process.getActiveResourcesInfo() 打印排查未释放资源 |

## 进阶实战：内置假时钟、方法 Mock 与跨文件进程隔离验证

不装 Jest/Sinon 能不能做防抖假时钟测试和方法调用追踪？完全可以，`node:test` 原生就带。下面脚本生成两个测试文件，用真实 `node --test` 子进程运行：第一个文件测试 `t.mock.timers` 控制防抖函数与 `t.mock.method` 追踪调用参数；第二个实验验证文件 A 里污染的全局变量会不会传到文件 B。

```javascript
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'nodetest-'));

try {
  fs.writeFileSync(path.join(work, 'timers-and-mocks.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';

function createDebouncer(fn, waitMs) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), waitMs);
  };
}

test('fake timers make debounce test run instantly', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const deb = createDebouncer((v) => calls.push(v), 1000);
  deb('first');
  t.mock.timers.tick(600);
  deb('second');
  t.mock.timers.tick(600);
  assert.deepEqual(calls, []);
  t.mock.timers.tick(400);
  assert.deepEqual(calls, ['second']);
});

test('mock.method tracks calls and replaces implementation cleanly', (t) => {
  const service = { fetchPrice: (id) => 999 };
  t.mock.method(service, 'fetchPrice', (id) => (id === 'vip' ? 10 : 20));
  assert.equal(service.fetchPrice('vip'), 10);
  assert.equal(service.fetchPrice('normal'), 20);
  assert.equal(service.fetchPrice.mock.calls.length, 2);
  assert.deepEqual(service.fetchPrice.mock.calls[0].arguments, ['vip']);
});

test('subtests isolate state via t.test', async (t) => {
  let passed = 0;
  await t.test('child one', () => { passed++; assert.equal(1 + 1, 2); });
  await t.test('child two', () => { passed++; assert.equal(2 * 3, 6); });
  assert.equal(passed, 2);
});
`);

  fs.writeFileSync(path.join(work, 'leak-a.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('sets a global in file A', () => {
  globalThis.__LEAK_CHECK__ = 'written-by-A';
  assert.equal(globalThis.__LEAK_CHECK__, 'written-by-A');
});
`);
  fs.writeFileSync(path.join(work, 'leak-b.test.mjs'), `
import test from 'node:test';
import assert from 'node:assert/strict';
test('file B runs in separate process and sees no global leak', () => {
  assert.equal(globalThis.__LEAK_CHECK__, undefined);
});
`);

  const r1 = spawnSync(process.execPath, ['--test', path.join(work, 'timers-and-mocks.test.mjs')], { encoding: 'utf8' });
  const summary1 = r1.stdout.split(/\r?\n/).filter(l => /^[✔✖ℹ]\s*(tests|pass|fail|duration_ms)|^✔/.test(l)).slice(0, 8);
  console.log('mock_and_timers_run exit=', r1.status);
  for (const l of summary1) console.log(' ', l.trim());
  if (r1.status !== 0) console.log(r1.stdout.slice(-1200));
  if (r1.status !== 0) throw new Error('node:test mock tests failed');

  const r2 = spawnSync(process.execPath, ['--test', path.join(work, 'leak-a.test.mjs'), path.join(work, 'leak-b.test.mjs')], { encoding: 'utf8' });
  const passMatch = r2.stdout.match(/ℹ pass (\d+)/);
  const failMatch = r2.stdout.match(/ℹ fail (\d+)/);
  console.log(`cross_file_isolation exit=${r2.status} pass=${passMatch ? passMatch[1] : '?'} fail=${failMatch ? failMatch[1] : '?'}`);
  if (r2.status !== 0) throw new Error('cross-file isolation check failed');

  const r3 = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(work, 'leak-b.test.mjs')], { encoding: 'utf8' });
  const tapLines = r3.stdout.split(/\r?\n/).filter(l => l.startsWith('1..') || l.startsWith('# pass') || l.startsWith('# fail') || l.startsWith('ok 1'));
  console.log('tap_reporter_summary_lines=', JSON.stringify(tapLines));
  if (r3.status !== 0) throw new Error('tap reporter failed');

  console.log('ALL_ASSERTIONS_PASSED');
} finally {
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
```

我们在 Node.js v26.13.1（node --test 子进程隔离测试） 下运行了上面的完整脚本，所有断言均通过（退出码 0），关键输出如下：

```text
mock_and_timers_run exit= 0
  ✔ fake timers make debounce test run instantly (0.9974ms)
  ✔ mock.method tracks calls and replaces implementation cleanly (0.2764ms)
  ✔ subtests isolate state via t.test (0.9161ms)
  ℹ tests 5
  ℹ pass 5
  ℹ fail 0
  ℹ duration_ms 69.0016
cross_file_isolation exit=0 pass=2 fail=0
tap_reporter_summary_lines= ["ok 1 - file B runs in separate process and sees no global leak","1..1","# pass 1","# fail 0"]
ALL_ASSERTIONS_PASSED
```

第一组 `node --test` 汇总输出 `tests 5 pass 5 fail 0`，总耗时只有 `69ms`！3 个顶层测试加上嵌套在 `t.test` 里的 2 个子测试一共 5 个全部通过，而且防抖测试里用 `t.mock.timers.tick(600)` 推进了两次 600ms 和一次 400ms 的假时间——代码瞬间执行完，没有真的去 sleep 1.6 秒；`mock.method` 替换 `fetchPrice` 后正确返回 mock 值且精确记录了两次调用的参数（`["vip"]` 在 `mock.calls[0].arguments`）。跨文件隔离实验里，文件 A 往 `globalThis.__LEAK_CHECK__` 写了字符串，文件 B 断言它严格等于 `undefined`——结果两个文件 `exit=0 pass=2 fail=0` 全过！这证实了 `node --test` 默认给**每个测试文件开独立子进程**运行，全局污染不会跨文件传播（注意：同一文件内部的测试仍共享进程全局状态）。末尾 `--test-reporter=tap` 输出的标准 TAP 行（`1..1`、`# pass 1`、`# fail 0`）也可以直接喂给 CI 的测试报告解析插件。

## 适用场景延伸与替代选择

Node 内置 `node:test` 已经能覆盖绝大多数中小项目的单元测试需求，是否迁移走要看团队对生态工具的依赖程度。

- 新写零依赖工具库、CLI 脚本或小型 Node 服务：直接用 `node:test` + `node:assert/strict`，不用安装和维护 Jest/Vitest 几百个传递依赖，启动快且 CI 配置极简。
- 需要防抖/节流定时器测试或 mock 对象方法：直接用测试上下文 `t.mock.timers` 和 `t.mock.method`，测试结束自动还原，不用手动 afterEach 清理。
- 大型前端项目重度依赖组件 DOM 渲染、快照序列化插件、路径别名与复杂模块 mock：继续使用 Vitest/Jest 生态更省事，不必为了零依赖硬迁。
- 排查测试全过了但 `node --test` 进程不退出：在 `t.after()` 里关闭被测代码的 server/连接池句柄；同时记住默认每个测试文件在独立子进程跑，全局污染不会跨文件传播。
