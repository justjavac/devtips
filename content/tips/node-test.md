---
title: 'Node 内置测试框架 node:test：不装 Jest 也能写单元测试'
slug: node-test
summary: '用内置 node:test 零依赖写测试，node --test 直接运行出报告。'
category: dev-basics
tools: ['nodejs']
toolVersion: 'Node.js v26.13.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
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

## 本机实测运行输出

在本机（Node.js `v26.13.1`）执行上面的测试文件（我们故意让第二条断言 `2 * 2` 等于 `5` 失败，以便看清失败报告的格式），真实输出如下：

```text
✔ adds two numbers correctly (0.3908ms)
✖ fails on purpose to show output (0.5022ms)
ℹ tests 2
ℹ suites 0
ℹ pass 1
ℹ fail 1
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 51.5822

✖ failing tests:

test at ...\calc.test.mjs:8:1
✖ fails on purpose to show output (0.5022ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  4 !== 5

      at TestContext.<anonymous> (file:///.../calc.test.mjs:9:10)
    ...
    code: 'ERR_ASSERTION',
    actual: 4,
    expected: 5,
    operator: 'strictEqual',
    diff: 'simple'
```

通过 `echo $?`（bash）检查退出码，结果是 **`1`**（`node --test exit=1`）。

这对 CI 来说直接可用：**只要有任何一条测试失败，`node --test` 就返回非零退出码，GitHub Actions 或流水线会自动把这次构建标红**；全部通过时退出码为 `0`。默认的报告器（spec reporter）在 TTY 终端里还会给通过的用例标绿色对勾、失败的标红色叉号，失败项下面直接列出 `actual: 4, expected: 5` 的对比详情和出错行号。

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
