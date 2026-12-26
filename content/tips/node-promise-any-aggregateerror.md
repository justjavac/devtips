---
title: Node Promise.any 与 AggregateError 实测：errors 按输入顺序而非失败先后排列、非 Error 原因原样保留及与
  race/all 差异
slug: node-promise-any-aggregateerror
summary: 实测 Promise.any 首个成功语义、AggregateError.errors 顺序与竞态差异。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-10-19'
publishedAt: '2026-10-19'
tags:
- nodejs
- promise
- promise-any
- aggregateerror
- 异步编程
---

`Promise.any` 用于「多个候选 Promise 竞争，取第一个成功（fulfilled）的结果；只有全部失败（reject）时才以 `AggregateError` 失败」的场景，正好和「取第一个落定结果」的 `Promise.race` 形成互补。

实测中最容易被误读的一点就是 `AggregateError.errors` 数组的顺序：**它严格按你传入候选数组的原始下标顺序排列，而不是按 Promise 实际失败发生的先后时间顺序排列**！本文用受控 deferred Promise 精确控制「第 3 个先失败、第 1 个第二失败、第 2 个最后失败」，结果 `errors` 依然按 `[第1个错, 第2个错, 第3个错]` 原位置返回。其他高频细节还包括：`errors` 里不保证都是 `Error` 实例（reject 字符串、`404` 数字、`null` 都会原样保留）；`AggregateError` 默认 `.message` 是空字符串 `''` 而 `Promise.any` 抛出的默认 `.message` 是 `'All promises were rejected'`；构造函数复制输入迭代器为新数组，后续往原数组 push 不影响它；选项 `cause` 传 `0` 也会保留属性。本文在 Node v26.13.1 上用零定时器竞态的可控 deferred 逐项实测并与 `Promise.all`/`race`/`allSettled` 对比。

## 操作与核心参数

核心示例用受控 deferred（手动控制 reject/resolve 调用时机）制造「先 reject 后 resolve」和「乱序 reject」场景，直接对比 `Promise.any` 与 `Promise.race` 结果以及 `.errors` 的下标顺序（无随机定时等待）：

```javascript
function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function main() {
  // 1. Reject settles first: race rejects early, any waits and fulfills later
  {
    const d1 = deferred(), d2 = deferred();
    const rPromise = Promise.race([d1.promise, d2.promise]).then((v) => 'race resolved: ' + v, (e) => 'race rejected: ' + e);
    const aPromise = Promise.any([d1.promise, d2.promise]).then((v) => 'any resolved: ' + v, (e) => 'any rejected');
    d1.reject('fast-reject');
    console.log(await rPromise);
    d2.resolve('slow-success');
    console.log(await aPromise);
  }

  // 2. Reject in reverse input order -> AggregateError.errors still follows input positions
  {
    const a = deferred(), b = deferred(), c = deferred();
    const errA = new Error('reason-A'), errB = new Error('reason-B'), errC = new Error('reason-C');
    const anyP = Promise.any([a.promise, b.promise, c.promise]).then(() => null, (e) => e);
    c.reject(errC);   // arg index 2 rejects FIRST
    b.reject(errB);   // arg index 1 rejects SECOND
    a.reject(errA);   // arg index 0 rejects LAST
    const agg = await anyP;
    console.log('is AggregateError and Error:', agg instanceof AggregateError, agg instanceof Error);
    console.log('message:', JSON.stringify(agg.message));
    console.log('errors order follows input [A, B, C]:', agg.errors[0] === errA, agg.errors[1] === errB, agg.errors[2] === errC);
  }

  // 3. Non-Promise immediate values, empty array, and non-Error reasons
  {
    console.log('plain value immediate winner:', await Promise.any(['immediate', Promise.resolve('async')]));
    const emptyErr = await Promise.any([]).catch((e) => e);
    console.log('empty iterable rejects AggregateError with errors len:', emptyErr instanceof AggregateError, emptyErr.errors.length);

    const nonErrAgg = await Promise.any([Promise.reject('str'), Promise.reject(404), Promise.reject(null)]).catch((e) => e);
    console.log('non-Error reasons kept verbatim:', nonErrAgg.errors[0] === 'str', nonErrAgg.errors[1] === 404, nonErrAgg.errors[2] === null);
  }
}

main();
```

| 实测关键细节 | 语义说明 | 实测关键细节 |
|---|---|---|
| `Promise.any(iterable)` 成功条件 | 候选中**第一个 fulfilled** 的 Promise 决定结果 | 候选中有失败不会提前失败，忽略失败继续等成功的那个；一旦有候选成功，结果立即锁定，后续候选再成功或失败都不再改变结果 |
| 非 Promise 立即值与自定义 thenable | 普通值、`{ then(...) }` 自定义 thenable 混入数组 | 普通值等同已 fulfilled（`['a', 'b']` 按输入顺序第一个 `'a'` 胜出）；自定义 thenable 会按其 `.then` 方法 assimilate（被调用后返回其 resolve 值） |
| 输入容器类型 | 参数接受**可迭代对象 iterable** 而不只是 Array | 实测 `Set`、数组生成器 `function*`（惰性逐个产出 Promise）都能作为参数正常执行 |
| 全失败拒绝值 `AggregateError` | 所有候选都 reject 时抛出 `AggregateError` 实例 | 同时 `instanceof AggregateError` 和 `instanceof Error` 为 true；`name` 为 `'AggregateError'`；`Promise.any` 默认 `.message` 精确为 `'All promises were rejected'` |
| `e.errors` 数组顺序与重复元素 | 按候选原始下标顺序存放每个失败原因 | **严格按输入顺序**而非实际 reject 完成时间顺序排列；相同 Error 对象重复 reject 两次会保留**两条重复项**（不去重）；非 Error 原因（字符串、`404`、数字、`null`）原样保留（所以遍历 `.errors` 打印时不能盲目假设每项都有 `.message`） |
| 空可迭代输入 `Promise.any([])` | 候选集合为空 | 立即以 `AggregateError` 拒绝，默认 `.message` 仍为 `'All promises were rejected'`，`e.errors` 是**长度为 0 的空数组**（不是 undefined） |
| `new AggregateError(errors, message, options)` 构造器 | 手动创建聚合错误对象 | 首参接受任意 iterable 并**复制成新数组**（传入 `Set` 也可，`.errors` 是普通 `Array` 且与源数组引用不同，源数组后续 push 不影响它）；`message` 省略时默认为**空字符串 `''`**；第 3 参数 `{ cause: ... }` 设置 `.cause`（传假值如 `cause: 0` 也会保留且 `'cause' in obj` 为 true；不传 options 时对象上**没有** `'cause'` 属性） |
| 对比 `Promise.all` | 全成功才成功；任一失败即立即失败 | 只要第一个 reject 落定就立即以**该原因本身**拒绝（引用相等 `e === reason`，不是 `AggregateError`），不等其他 Promise 结束；其他更晚的 reject 不会改变已落定结果 |
| 对比 `Promise.race` | 第一个**落定**（无论成功或失败）的 Promise 决定结果 | 如果失败发生得比成功早，`race` 直接以那个失败拒绝，而 `Promise.any` 会忽略它继续等后续成功——候选相同、失败先到时两者结果相反！ |
| 对比 `Promise.allSettled` | 等待所有候选全部落定后总是 fulfilled | 永不因候选失败而 reject；返回记录数组**按输入顺序排列**；成功记录只有 `status: 'fulfilled'` 和 `value`（**没有 `reason` 属性**），失败记录只有 `status: 'rejected'` 和 `reason`（**没有 `value` 属性**，`Object.keys` 精确为 `reason,status`）；空输入返回空数组 |

## 实测场景：多镜像源/多服务探测取最快可用响应，全不可用时聚合所有失败原因写日志

典型的 `Promise.any` 落地场景是「多源并发取数，谁先返回有效结果就用谁的」：比如同时请求 3 个镜像地址、3 个备用模型端点，其中两个超时失败、一个成功——用 `Promise.race` 会在第一个超时失败时就整体失败，用 `Promise.any` 则忽略超时直到成功端点返回。但要注意三点：第一，**取消其他慢请求**——`Promise.any` 一旦拿到第一个成功结果虽然结果已锁定，但其他未完成的底层网络请求并不会自动取消，生产代码建议给每个请求传同一个或各自的 `AbortController` 信号，在 `any` 成功后中止剩余请求避免浪费连接；第二，**失败聚合日志格式**——全失败时 `AggregateError.errors` 里的每项可能是字符串、对象或 `null` 而不是标准 `Error`，写日志时用 `String(item?.message ?? item)` 之类安全格式化，且**不要假设 `errors[i]` 对应「第 i 个最先失败的源」——它对应的是「第 i 个传入参数的失败原因」**（想分析失败先后顺序要自己给每项包一层记录时间戳的 catch，因为 `errors` 顺序只保输入下标）；第三，**空输入保护**——候选列表动态拼接时若为空数组，`Promise.any([])` 会立即抛全失败 `AggregateError`，业务上若「无候选即默认成功」需自己提前判断空数组。下面完整基础脚本 10 项断言全部用受控 deferred 和立即微任务执行，零定时器时序抖动。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
function outcome(promise, ms = 3000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve({ ok: true, value: v }); },
      (e) => { clearTimeout(t); resolve({ ok: false, value: e }); }
    );
  });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function main() {
  const checks = {};

  {
    const r = await outcome(Promise.any([Promise.reject(new Error('a')), Promise.resolve('winner'), Promise.reject(new Error('b'))]));
    checks['promise_any_ignores_rejections_and_resolves_first_fulfilled_value_bool'] = (
      r.ok && r.value === 'winner'
    );
  }

  {
    const r1 = await outcome(Promise.any(['plain-first', Promise.resolve('async-second')]));
    const r2 = await outcome(Promise.any(['first', 'second']));
    checks['non_promise_immediate_values_wrapped_and_first_in_input_order_wins_bool'] = (
      r1.ok && r1.value === 'plain-first' && r2.ok && r2.value === 'first'
    );
  }

  {
    const d1 = deferred();
    const d2 = deferred();
    const rP = outcome(Promise.any([d1.promise, d2.promise]));
    const err1 = new Error('arg1-rejected-second-in-time');
    const err2 = new Error('arg2-rejected-first-in-time');
    d2.reject(err2);
    d1.reject(err1);
    const r = await rP;
    const e = r.value;
    checks['all_rejected_gives_aggregateerror_with_errors_in_input_order_not_completion_order_bool'] = (
      r.ok === false && r.timedOut !== true
      && e instanceof AggregateError && e instanceof Error
      && e.name === 'AggregateError' && e.message === 'All promises were rejected'
      && Array.isArray(e.errors) && e.errors.length === 2
      && e.errors[0] === err1 && e.errors[1] === err2
    );
  }

  {
    const r = await outcome(Promise.any([]));
    const e = r.value;
    checks['empty_iterable_any_immediately_rejects_aggregateerror_with_empty_errors_array_bool'] = (
      !r.ok && !r.timedOut && e instanceof AggregateError
      && e.message === 'All promises were rejected' && Array.isArray(e.errors) && e.errors.length === 0
    );
  }

  {
    const rSet = await outcome(Promise.any(new Set([Promise.resolve('from-set')])));
    let thenCalled = false;
    const thenable = { then(res) { thenCalled = true; res('thenable-ok'); } };
    const rTh = await outcome(Promise.any([thenable]));
    checks['any_accepts_generic_iterable_like_set_and_assimilates_custom_thenable_bool'] = (
      rSet.ok && rSet.value === 'from-set' && rTh.ok && rTh.value === 'thenable-ok' && thenCalled
    );
  }

  {
    const c1 = new Error('c1'), c2 = new Error('c2');
    const inputSet = new Set([c1, c2]);
    const agg = new AggregateError(inputSet, 'multi failed', { cause: 'root-cause-obj' });
    checks['aggregateerror_constructor_accepts_set_iterable_stores_array_message_and_cause_bool'] = (
      agg instanceof AggregateError && agg instanceof Error
      && agg.name === 'AggregateError' && agg.message === 'multi failed'
      && Array.isArray(agg.errors) && agg.errors.length === 2
      && agg.errors[0] === c1 && agg.errors[1] === c2
      && agg.cause === 'root-cause-obj'
    );

    const arrIn = [c1, c2];
    const aggArr = new AggregateError(arrIn, 'm');
    checks['aggregateerror_errors_array_is_copied_not_same_reference_as_input_array_bool'] = (
      aggArr.errors !== arrIn && Array.isArray(aggArr.errors) && aggArr.errors[0] === c1 && aggArr.errors[1] === c2
    );
  }

  {
    const eFirst = new Error('first-failure');
    const dSlow = deferred();
    const allP = outcome(Promise.all([dSlow.promise, Promise.reject(eFirst)]).then(
      (v) => ({ tag: 'resolved', v }),
      (e) => ({ tag: 'rejected', e })
    ));
    const r = await allP;
    dSlow.resolve('late-value');
    checks['promise_all_rejects_with_first_reason_itself_not_aggregateerror_bool'] = (
      r.ok && r.value.tag === 'rejected' && r.value.e === eFirst && !(r.value.e instanceof AggregateError)
    );
  }

  {
    const settled = await Promise.allSettled([
      (() => { const d = deferred(); queueMicrotask(() => d.resolve('slow-fulfilled')); return d.promise; })(),
      (() => { const d = deferred(); queueMicrotask(() => d.reject('fast-rejected')); return d.promise; })(),
      'immediate-value',
    ]);
    checks['promise_all_settled_returns_status_records_in_input_order_with_exact_fields_bool'] = (
      settled.length === 3
      && settled[0].status === 'fulfilled' && settled[0].value === 'slow-fulfilled' && !('reason' in settled[0])
      && settled[1].status === 'rejected' && settled[1].reason === 'fast-rejected' && !('value' in settled[1])
      && settled[2].status === 'fulfilled' && settled[2].value === 'immediate-value'
    );
  }

  {
    const raceP = outcome(Promise.race([new Promise(() => {}), Promise.reject('fast-reject')]).then(
      (v) => ({ kind: 'fulfilled', v }),
      (e) => ({ kind: 'rejected', e })
    ));
    const anyD = deferred();
    const anyP = outcome(Promise.any([anyD.promise, Promise.reject('ignored-rej')]));
    anyD.resolve('slow-win');
    const rr = await raceP;
    const ra = await anyP;
    checks['race_rejects_on_first_settled_rejection_while_any_waits_for_later_fulfillment_bool'] = (
      rr.ok && rr.value.kind === 'rejected' && rr.value.e === 'fast-reject'
      && ra.ok && ra.value === 'slow-win'
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
promise_any_ignores_rejections_and_resolves_first_fulfilled_value_bool=true
non_promise_immediate_values_wrapped_and_first_in_input_order_wins_bool=true
all_rejected_gives_aggregateerror_with_errors_in_input_order_not_completion_order_bool=true
empty_iterable_any_immediately_rejects_aggregateerror_with_empty_errors_array_bool=true
any_accepts_generic_iterable_like_set_and_assimilates_custom_thenable_bool=true
aggregateerror_constructor_accepts_set_iterable_stores_array_message_and_cause_bool=true
aggregateerror_errors_array_is_copied_not_same_reference_as_input_array_bool=true
promise_all_rejects_with_first_reason_itself_not_aggregateerror_bool=true
promise_all_settled_returns_status_records_in_input_order_with_exact_fields_bool=true
race_rejects_on_first_settled_rejection_while_any_waits_for_later_fulfillment_bool=true
```

![Node Promise.any 与 AggregateError 实测：errors 按输入顺序而非失败先后排列、非 Error 原因原样保留及与 race/all 差异 终端实测输出截图](/images/node-promise-any-aggregateerror-output.png)

前三条锁定 `Promise.any` 的核心胜负规则：`promise_any_ignores_rejections_and_resolves_first_fulfilled_value_bool=true` 中数组 `[reject('a'), resolve('winner'), reject('b')]` 最终 resolve 为 `'winner'`——前面的失败完全不影响后续成功胜出。`non_promise_immediate_values_wrapped_and_first_in_input_order_wins_bool=true` 显示非 Promise 普通值被当作立即 fulfilled 处理：混合数组 `['plain-first', Promise.resolve('second-async')]` 中位置 0 的普通值直接胜出，两个普通值 `['a', 'b']` 中输入靠前的 `'a'` 胜出。最硬核的是 `all_rejected_gives_aggregateerror_with_errors_in_input_order_not_completion_order_bool`（对应键 `all_rejected_gives_aggregateerror_with_errors_in_input_order_not_completion_order_bool=true`）：脚本手动控制让**第 2 个候选先 reject**（原因 `err2`）、**第 1 个候选后 reject**（原因 `err1`），结果 `Promise.any` 拒绝出的 `AggregateError` 上 `errors[0] === err1`、`errors[1] === err2` 精确按输入位置排列——并且 `errors` 是真实 `Array`（`Array.isArray` 为 true），`e instanceof AggregateError` 和 `e instanceof Error` 都为 true，默认 `.message` 精确是字符串 `'All promises were rejected'`。

第 4~7 行覆盖空输入、可迭代/thenable 兼容与 `AggregateError` 构造细节：`empty_iterable_any_immediately_rejects_aggregateerror_with_empty_errors_array_bool`（对应键 `empty_iterable_any_immediately_rejects_aggregateerror_with_empty_errors_array_bool=true`）验证空数组输入立即以 `AggregateError` 拒绝，消息同样是 `'All promises were rejected'`，而 `e.errors` 是长度 **0** 的空数组（可安全调用 `.length` 不会报 undefined）。`any_accepts_generic_iterable_like_set_and_assimilates_custom_thenable_bool=true` 说明参数类型只要求是 iterable（传入 `Set` 正常 resolve 出集合中 Promise 的值），同时对象字面量自定义 thenable 会被 Promise 机制主动调用其 `.then` 方法并采用回调值（标记位 `thenCalled` 变为 true，最终拿到 `'thenable-ok'`）。`aggregateerror_constructor_accepts_set_iterable_stores_array_message_and_cause_bool`（对应键 `aggregateerror_constructor_accepts_set_iterable_stores_array_message_and_cause_bool=true`）手动 `new AggregateError(new Set([c1, c2]), 'multi failed', { cause: 'root-cause-obj' })`：构造器首参同样接受 `Set` 并转成普通数组 `.errors`（元素顺序按 Set 迭代序、元素引用不变），自定义 `message` 存在 `.message`，第三参数 `options.cause` 被赋到 `.cause` 属性。`aggregateerror_errors_array_is_copied_not_same_reference_as_input_array_bool=true` 进一步验证 `new AggregateError(arrIn, ...)` 构造时**把源数组复制成了新数组**——`agg.errors !== arrIn` 严格不等，但里面装的元素引用相同。

最后三条横向对比三大 Promise 组合器（全部用受控 deferred 保证零时序侥幸）：`promise_all_rejects_with_first_reason_itself_not_aggregateerror_bool`（对应键 `promise_all_rejects_with_first_reason_itself_not_aggregateerror_bool=true`）展示 `Promise.all` 的报错风格——一旦第一个失败原因出现就立即拒绝并直接抛出那个原始原因对象本身（`e === eFirst` 引用相等、`e instanceof AggregateError` 为 false），不会包装成 `AggregateError` 收集全部错误（其他慢 Promise 后来才完成也不影响）。`promise_all_settled_returns_status_records_in_input_order_with_exact_fields_bool=true` 验证 `Promise.allSettled` 即使第 2 个先失败、第 1 个后成功，返回记录仍按输入顺序排列，且每个记录的键是排他的：成功记录有 `value` 而**不含 `'reason'` 键**、失败记录有 `reason` 而**不含 `'value'` 键**。最后 `race_rejects_on_first_settled_rejection_while_any_waits_for_later_fulfillment_bool`（对应键 `race_rejects_on_first_settled_rejection_while_any_waits_for_later_fulfillment_bool=true`）把 `race` 与 `any` 放在一起对同一类先败后胜输入下结论：`race` 拿到先到来的拒绝 `'fast-reject'` 就立即失败，而 `any` 跳过这个拒绝、继续等到后来才完成的成功值 `'slow-win'`——这就是选择 `race` 还是 `any` 的本质分水岭：你想听「谁先说话（无论好话坏话）」用 `race`，只想听「第一个好消息」用 `any`。

## 常见报错与排查对照

使用 `Promise.any` 和 `AggregateError` 时常见的逻辑误区与工程写法建议如下：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 以为 `AggregateError.errors` 下标 0 就是「最快失败的那个请求」的错误，按时间顺序打印失败排行 | `.errors` 顺序严格对应候选 Promise 输入顺序，与 reject 发生先后无关 | 需要失败时间线时在传给 `any` 之前给每个候选 `p.catch(err => { recordTime(i); throw err; })` 自行记录时间戳，或另建日志列表 |
| 遍历 `err.errors` 统一调用 `item.message` 拼日志，遇到上游 reject 的是字符串或数字时打出 `undefined` | Promise 拒绝原因可以是任意值（字符串、数字、`null`），不强制是 Error 实例 | 格式化函数兼容非 Error：`const msg = item instanceof Error ? item.message : String(item)`，并处理 `null`/`undefined` |
| 业务上只传了一个候选结果它失败了，拿到 `AggregateError` 后以为它就像普通 Error 一样只有一层 message | 即使只有一个候选失败，`Promise.any` 依然包装成 `AggregateError`，真正原因在 `err.errors[0]` 里 | 对 `Promise.any` 的 catch 单独识别 `err instanceof AggregateError` 并从 `err.errors` 提取原始原因展示或重抛首个原因 |
| 手动 `new AggregateError(['a'], undefined, { cause: undefined })` 后检查 `'cause' in err` 预期不存在却为 true | 只要显式传入了第三个 options 对象且含 `cause` 键，即使值是 `undefined` 也会定义该属性（本文验证不传 options 时属性不存在、传 falsy 值如 0 时存在） | 判断 cause 语义建议检查 `err.cause !== undefined` 或按需传真实错误对象，不要只用 `'cause' in` 区分是否有值 |
| 用 `Promise.any` 替代 `Promise.all` 做「必须全部成功才能继续」的并发初始化 | `Promise.any` 只要一个成功就返回，会掩盖其它必需组件初始化失败 | 要求全部必需任务成功才继续时用 `Promise.all`（或需要全量报告错误时改用包装捕获 + `Promise.all`/`allSettled`） |
| 多个备用请求赛跑成功后没取消输掉的慢请求，服务器连接池被慢请求拖满 | `Promise.any` 只决定 Promise 结果，不会自动取消其他尚未完成的底层异步 I/O 或网络请求 | 为每个候选创建 `AbortController`，在 `any` 成功 resolve 后遍历 `controller.abort()` 中止剩余未完成请求（并用 finally 确保清理） |

## 进阶验证：三路乱序拒绝下标保序、成功锁定后续失败忽略、重复原因不去重、输入数组后改不可见、假值 `cause` 0 与生成器输入

进阶部分用全受控的 deferred Promise（不依赖任何毫秒定时器延时，只精确控制 resolve/reject 调用顺序和微任务步进）验证更深层的语义边界：三路按 `2 -> 0 -> 1` 下标逆序 reject 时 `errors` 排列；部分失败后一次成功锁定结果；相同 Error 引用重复出现两次不去重；构造后修改源输入数组不影响内部 `errors`；默认 message 空串与 `{ cause: 0 }` 假值 cause 属性保留；`Promise.all` 只取首个失败原因后落定；同一组 Promise 同时喂 `race` 和 `any` 呈现相反结果；生成器惰性产出 Promise；`allSettled` 空/单元素键精确；以及字符串/数字/`null` 非 Error 拒绝原因原样入列。

```javascript
function outcome(promise, ms = 3000) {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve({ ok: true, timedOut: false, value: v }); },
      (e) => { clearTimeout(t); resolve({ ok: false, timedOut: false, value: e }); }
    );
  });
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function main() {
  const checks = {};

  {
    const ds = [deferred(), deferred(), deferred()];
    const errs = [new Error('E0'), new Error('E1'), new Error('E2')];
    const p = outcome(Promise.any(ds.map((d) => d.promise)));
    ds[2].reject(errs[2]);
    await Promise.resolve();
    ds[0].reject(errs[0]);
    await Promise.resolve();
    ds[1].reject(errs[1]);
    const r = await p;
    checks['three_out_of_order_rejections_aggregate_errors_strictly_input_order_bool'] = (
      !r.ok && !r.timedOut && r.value instanceof AggregateError
      && r.value.errors.length === 3
      && r.value.errors[0] === errs[0] && r.value.errors[1] === errs[1] && r.value.errors[2] === errs[2]
      && r.value.errors[0].message === 'E0' && r.value.errors[2].message === 'E2'
    );
  }

  {
    const ds = [deferred(), deferred(), deferred()];
    const p = outcome(Promise.any(ds.map((d) => d.promise)));
    ds[0].reject(new Error('early-fail'));
    await Promise.resolve();
    ds[2].resolve('late-winner');
    ds[1].reject(new Error('ignored-later-reject'));
    const r = await p;
    checks['later_fulfillment_wins_and_subsequent_rejections_do_not_change_result_bool'] = (
      r.ok && !r.timedOut && r.value === 'late-winner'
    );
  }

  {
    const sharedErr = new Error('shared-reason');
    const r = await outcome(Promise.any([Promise.reject(sharedErr), Promise.reject(sharedErr)]));
    checks['identical_rejection_reason_repeated_keeps_duplicate_entries_in_errors_bool'] = (
      !r.ok && r.value instanceof AggregateError
      && r.value.errors.length === 2 && r.value.errors[0] === sharedErr && r.value.errors[1] === sharedErr
    );
  }

  {
    const inputArr = ['e1', 'e2'];
    const agg = new AggregateError(inputArr, 'msg');
    inputArr.push('e3-added-later');
    checks['aggregateerror_copies_input_iterable_later_push_to_source_unseen_bool'] = (
      inputArr.length === 3 && agg.errors.length === 2 && agg.errors[0] === 'e1' && agg.errors[1] === 'e2'
    );
  }

  {
    const noCause = new AggregateError(['x']);
    const withCause = new AggregateError(['y'], 'm', { cause: 0 });
    checks['aggregateerror_optional_message_and_falsy_cause_zero_preserved_via_options_bool'] = (
      !('cause' in noCause) && noCause.message === '' && noCause.errors.length === 1
      && 'cause' in withCause && withCause.cause === 0 && withCause.message === 'm'
    );
  }

  {
    const dA = deferred();
    const dB = deferred();
    const pAll = outcome(Promise.all([dA.promise, dB.promise]));
    const eB = new Error('B-fails-first');
    const eA = new Error('A-fails-later');
    dB.reject(eB);
    const r = await pAll;
    dA.reject(eA);
    checks['promise_all_settles_immediately_on_first_rejection_ignores_second_bool'] = (
      !r.ok && !r.timedOut && r.value === eB && !(r.value instanceof AggregateError)
    );
  }

  {
    const d1 = deferred();
    const d2 = deferred();
    const d3 = deferred();
    const raceP = outcome(Promise.race([d1.promise, d2.promise, d3.promise]));
    const anyP = outcome(Promise.any([d1.promise, d2.promise, d3.promise]));
    d2.reject('first-settled-rej');
    const rr = await raceP;
    d3.resolve('eventual-ok');
    const ra = await anyP;
    checks['same_promises_race_settles_early_rejection_any_waits_for_fulfillment_bool'] = (
      !rr.ok && !rr.timedOut && rr.value === 'first-settled-rej'
      && ra.ok && !ra.timedOut && ra.value === 'eventual-ok'
    );
  }

  {
    function* gen() {
      yield Promise.reject('g-rej');
      yield Promise.resolve('g-win');
      yield 'g-plain-third';
    }
    const r = await outcome(Promise.any(gen()));
    checks['generator_iterable_yielding_mixed_promises_accepted_by_any_bool'] = (
      r.ok && r.value === 'g-win'
    );
  }

  {
    const sEmpty = await Promise.allSettled([]);
    const sOne = await Promise.allSettled([Promise.reject('only-reason')]);
    checks['all_settled_empty_and_single_rejection_exact_record_keys_bool'] = (
      Array.isArray(sEmpty) && sEmpty.length === 0
      && sOne.length === 1 && sOne[0].status === 'rejected' && sOne[0].reason === 'only-reason'
      && Object.keys(sOne[0]).sort().join(',') === 'reason,status'
    );
  }

  {
    const r = await outcome(Promise.any([Promise.reject('plain-string-reason'), Promise.reject(404), Promise.reject(null)]));
    checks['non_error_rejection_reasons_strings_numbers_null_verbatim_in_errors_bool'] = (
      !r.ok && r.value instanceof AggregateError
      && r.value.errors.length === 3
      && r.value.errors[0] === 'plain-string-reason'
      && r.value.errors[1] === 404
      && r.value.errors[2] === null
    );
  }

  for (const [k, v] of Object.entries(checks)) console.log(`${k}=${v ? 'true' : 'false'}`);
}

main();
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
three_out_of_order_rejections_aggregate_errors_strictly_input_order_bool=true
later_fulfillment_wins_and_subsequent_rejections_do_not_change_result_bool=true
identical_rejection_reason_repeated_keeps_duplicate_entries_in_errors_bool=true
aggregateerror_copies_input_iterable_later_push_to_source_unseen_bool=true
aggregateerror_optional_message_and_falsy_cause_zero_preserved_via_options_bool=true
promise_all_settles_immediately_on_first_rejection_ignores_second_bool=true
same_promises_race_settles_early_rejection_any_waits_for_fulfillment_bool=true
generator_iterable_yielding_mixed_promises_accepted_by_any_bool=true
all_settled_empty_and_single_rejection_exact_record_keys_bool=true
non_error_rejection_reasons_strings_numbers_null_verbatim_in_errors_bool=true
```

前三条把 `errors` 顺序语义、结果锁定和不去重特性用受控时序彻底验证：`three_out_of_order_rejections_aggregate_errors_strictly_input_order_bool`（对应键 `three_out_of_order_rejections_aggregate_errors_strictly_input_order_bool=true`）创建三个可控 deferred（下标 0、1、2）并把三个带标记 `'E0'`/`'E1'`/`'E2'` 的 `Error` 实例按 **先 reject 下标 2 → 微任务步进后 reject 下标 0 → 再步进后 reject 下标 1** 的顺序送入失败——`Promise.any` 直到最后一个也失败才拒绝，而 `.errors` 数组里三个位置的引用严格还是 `[errs[0], errs[1], errs[2]]`（下标 0 仍是 `'E0'`、下标 2 仍是 `'E2'`），输入顺序铁律不受任何微任务交错影响。`later_fulfillment_wins_and_subsequent_rejections_do_not_change_result_bool=true` 演示混合结局过程：先让候选 0 reject（此时 `any` 并不失败，继续等！），微任务后让候选 2 resolve `'late-winner'` 赢得整局，随后再让候选 1 reject——最终 `Promise.any` 的结果依然稳定是 `'late-winner'`，后续拒绝不会推翻已锁定的成功。`identical_rejection_reason_repeated_keeps_duplicate_entries_in_errors_bool=true` 把**同一个** `Error` 对象实例作为两个不同候选的拒绝原因送入，`errors.length` 精确为 **2** 且 `errors[0]` 和 `errors[1]` 指向同一个实例（`=== sharedErr`）——`AggregateError` 只是按槽位收集原因，不做 Set 去重。

第 4~7 条深入 `AggregateError` 对象属性细节与 `all`/`race` 差异：`aggregateerror_copies_input_iterable_later_push_to_source_unseen_bool`（对应键 `aggregateerror_copies_input_iterable_later_push_to_source_unseen_bool=true`）先给构造器传 `inputArr = ['e1', 'e2']`，构造完成后再往原数组 `inputArr.push('e3-added-later')`——原数组长度变成 3，但 `agg.errors` 长度保持 **2** 且元素不变（再次验证构造时快照复制了新数组，后续改源容器不会悄悄篡改错误对象内部列表）。`aggregateerror_optional_message_and_falsy_cause_zero_preserved_via_options_bool`（对应键 `aggregateerror_optional_message_and_falsy_cause_zero_preserved_via_options_bool=true`）测了两个很实用的默认值细节：不传第二参数创建 `new AggregateError(['x'])` 时默认 `.message` 是**空字符串 `''`**（注意与 `Promise.any` 自动生成的 `'All promises were rejected'` 消息不同！）且对象上**没有** `'cause'` 键（`'cause' in noCause` 为 False）；而传第三个参数 `{ cause: 0 }` 时即使 `cause` 是假值数字 `0` 也会保留——`agg.cause === 0` 且 `'cause' in agg` 为 **True**。`promise_all_settles_immediately_on_first_rejection_ignores_second_bool=true` 用两个未完成的 deferred 展示 `Promise.all` 的「立即失败」特性：只把第二个 deferred reject（原因 `eB`），不用等第一个 deferred 完成，`Promise.all` 就已经立即以原因 `eB` 本身拒绝（非 `AggregateError`）；随后再 reject 第一个 deferred 也不会改变这个已落定的结果。`same_promises_race_settles_early_rejection_any_waits_for_fulfillment_bool`（对应键 `same_promises_race_settles_early_rejection_any_waits_for_fulfillment_bool=true`）把**同一组三个 deferred Promise** 同时喂给 `Promise.race` 和 `Promise.any`，然后先 reject 其中一个再 resolve 另一个——`race` 拿到先发生的 reject 值，而 `any` 等到后来的 resolve 值 `'eventual-ok'` 才成功，两种组合器在同一输入下分叉结果清晰无误。

最后三条覆盖惰性生成器输入、`allSettled` 精确键集合与非 Error 原因保真：`generator_iterable_yielding_mixed_promises_accepted_by_any_bool=true` 把生成器函数 `function* gen()` 产出的混合序列（reject Promise、resolve Promise、普通值）直接传给 `Promise.any`——生成器被同步消费展开成候选列表后按规则执行，第一个成功项 `'g-win'` 胜出，证明任何可迭代对象（不限于数组）都能自然接入。`all_settled_empty_and_single_rejection_exact_record_keys_bool=true` 检查 `Promise.allSettled` 边界：空数组输入返回长度 0 的真数组；单个 `Promise.reject('only-reason')` 输入返回 1 个记录，其 `Object.keys(...).sort()` 精确等于字符串 `'reason,status'`——只有 `reason` 和 `status` 两个键，绝不带 `value`。最后 `non_error_rejection_reasons_strings_numbers_null_verbatim_in_errors_bool=true` 把三个非 Error 类型的拒绝原因（字符串 `'plain-string-reason'`、数字 `404`、空值 `null`）分别 reject 三个候选，`AggregateError.errors` 数组里原样保留这三者（`===` 精确等于字符串、数字、`null`）——再次提醒读取 `.errors` 做监控或日志上报时，类型守卫永远不能省。

## 注意事项与适用边界

- `Promise.any` 接收的是可迭代对象，如果是「之后才会动态往里 push Promise 的容器」请先把当期候选收集成数组快照再传入，异步过程中往数组后 push 不会动态加入正在运行的 `any`。
- 在 Node 中测试未包装拒绝原因时要注意避免游离的未处理拒绝（unhandledRejection）：手动 `reject()` 一个 deferred 前先确保对应的聚合 Promise 或分支 Promise 已经挂好 `.then/.catch` 处理函数（本文 `outcome` 辅助函数在创建时即挂接处理器避免未处理拒绝）。
- 生产环境网络请求并发用 `Promise.any` 时务必配合 `AbortController` 取消落选请求，否则虽然内存中的 Promise 状态不再变，底层 socket/带宽和后续回调副作用仍在继续执行。
- 如果失败候选的原因希望统一包装成带源标签的 `Error`（方便知道 `errors[0]` 属于哪个业务源），可在每个候选 `.catch(e => Promise.reject(new Error('源名: ...', { cause: e })))` 中预先附加来源标识，因为 `.errors` 本身只按下标排列、不带源名称元数据。

