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
