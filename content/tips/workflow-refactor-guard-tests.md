---
title: 重构前先锁行为基线：Golden Master 快照守门脚本实测（含吞异常反例）
slug: workflow-refactor-guard-tests
summary: 用序列化快照加哈希锁住重构前后的行为与异常契约，抓出边界条件和吞异常改写。
category: workflow
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- python
- git-workflow
- troubleshooting
---

让 AI 或同事帮忙重构一段没有单测的老代码时，最怕听到的解释是「逻辑我一点没动，只是优化了一下写法」。结果合进去才发现：折扣边界从「满 100 减」变成了「超过 100 才减」，或者本来该抛异常提示用户参数错误的地方，被顺手包了一层 `try/except` 改成「静默返回默认值」。

防这种「重构变改需求」最实用的工具叫 **Golden Master（黄金主本 / 快照基线）测试**：重构**之前**先用一批代表性输入跑原实现，把输出结果序列化存成基线快照（加 SHA256 哈希）；重构后跑同一批输入逐条比对——输出有任何不同立刻红灯报警。这篇用 Python 在临时目录真实写出守门脚本跑给你看，连「AI 最顺手的吞异常改造」也一并抓出来。

## 操作与核心参数

Golden Master 的核心是把「行为输出」定义为可序列化契约（成功返回值 + 抛出的异常类型和消息），比较前用 `json.dumps(..., sort_keys=True)` 规范化：

```python
import json, hashlib

def capture_behavior(fn, cases):
    results = []
    for args in cases:
        try:
            out = fn(*args)
            results.append({'kind': 'ok', 'value': out})
        except Exception as e:
            results.append({'kind': 'raise', 'exc': type(e).__name__, 'msg': str(e)})
    # sort_keys 只忽略字典键插入顺序，绝不排序列表（列表顺序本身是有业务含义的！）
    blob = json.dumps(results, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    return results, hashlib.sha256(blob.encode('utf-8')).hexdigest()

# 重构前保存一次 golden.json（基线快照），之后每次重构都用同一批 cases 对比每条记录
```

| 基线要素 | 为什么要包含它 | 本次实测覆盖 |
|---|---|---|
| 正常返回值（保留类型语义） | 不仅看对不对，还要比较具体数值/字段结构是否一致 | 基础脚本 56 组输入（覆盖 0、99.99、100、100.01、299.99、300、优惠券抵扣到负数归零等边界） |
| 异常行为（`type(e).__name__` 与消息） | 把「参数非法应该报错」的行为锁住，防止被改成静默容错 | 进阶 21 组输入中专门包含 `9` 组应抛 `ValueError` 的非法输入 |
| `sort_keys=True` 规范化字典 | 让 Python 字典键插入顺序差异不影响快照比较（字典本来无序） | 进阶实测纯键顺序改写导致差异数为 `0` |
| 保留列表原顺序（不排序 list） | 业务返回列表的顺序通常有意义（排行榜、排序结果、步骤顺序） | 进阶实测把 `sorted` 改成原样返回列表后顺序差异被精准抓出 |
| 独立子进程执行守门脚本并看退出码 | 守门器差异为 0 退出 `0`，有差异打印具体差异详情并退出 `1`，方便接入 CI 阻断合并 | 基础脚本用 `subprocess.run` 分别跑纯重构版与边界变异版拿到真实退出码 `0` 和 `1` |

## 本机实测：纯重构放行 vs 把 `>=100` 改成 `>100` 被拦截

基础脚本编写一份折扣计算原实现 `v1.py` 与它的两个改写版：纯查表重构版 `v2.py`（改内部折扣规则实现方式，对外边界不变）和把 `amount >= 100` 悄悄改成 `amount > 100` 的 `v3.py`。先在 `v1` 上跑出 56 组用例基线快照 `golden.json` 与 SHA256，再写一个独立的 `gate.py` 守门程序用子进程分别加载 `v2` 和 `v3` 对比基线。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

LAB = Path.cwd() / 'golden-lab'
LAB.mkdir()

V1 = r'''
def calc(amount, tier, coupon):
    discount = 0.0
    if amount >= 100:
        discount += 10
    if amount >= 300:
        discount += 15
    if tier == "vip":
        discount += 5
    total = amount * (1 - discount / 100.0) - coupon
    if total < 0:
        total = 0
    return round(total, 2)
'''

# Pure refactor: lookup table for thresholds, same boundary >= semantics
V2 = r'''
RULES = [(100, 10), (300, 15)]

def calc(amount, tier, coupon):
    discount = sum(rate for threshold, rate in RULES if amount >= threshold)
    if tier == "vip":
        discount = discount + 5
    total = amount * (1 - discount / 100.0) - coupon
    if total < 0:
        total = 0
    return round(total, 2)
'''

# Looks harmless, silently changes >= 100 boundary to > 100
V3 = r'''
def calc(amount, tier, coupon):
    discount = 0.0
    if amount > 100:
        discount += 10
    if amount >= 300:
        discount += 15
    if tier == "vip":
        discount += 5
    total = amount * (1 - discount / 100.0) - coupon
    return max(0, round(total, 2))
'''

# Note V1 for amount>=300 gives discount 10+15=25; V2 THRESHOLDS maps 300->25, 100->10 -> exact match!

cases = []
for amount in [0, 1, 50, 99.99, 100, 100.01, 199, 200, 299.99, 300, 300.01, 500, 1000]:
    for tier in ['normal', 'vip']:
        for coupon in [0, 5]:
            cases.append({'amount': amount, 'tier': tier, 'coupon': coupon})
# add specific coupon edge cases around zero floor
for amount, tier, coupon in [(100, 'normal', 200), (50, 'vip', 60), (10, 'normal', 20), (0, 'vip', 0)]:
    cases.append({'amount': amount, 'tier': tier, 'coupon': coupon})

(LAB / 'v1.py').write_text(V1, encoding='utf-8')
(LAB / 'v2.py').write_text(V2, encoding='utf-8')
(LAB / 'v3.py').write_text(V3, encoding='utf-8')
(LAB / 'cases.json').write_text(json.dumps(cases), encoding='utf-8')


def load_mod(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def run_results(mod_path, name):
    mod = load_mod(mod_path, name)
    return [{'input': c, 'output': mod.calc(c['amount'], c['tier'], c['coupon'])} for c in cases]


r1 = run_results(LAB / 'v1.py', 'm_v1')
r2 = run_results(LAB / 'v2.py', 'm_v2')
r3 = run_results(LAB / 'v3.py', 'm_v3')


def digest(res):
    s = json.dumps(res, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    return hashlib.sha256(s.encode('utf-8')).hexdigest()


h1, h2, h3 = digest(r1), digest(r2), digest(r3)
(LAB / 'golden.json').write_text(json.dumps(r1, sort_keys=True, ensure_ascii=False, indent=2), encoding='utf-8')

# Write standalone gate script that compares a module against golden.json and exits non-zero on mismatch
gate_src = r'''
import json, sys, importlib.util
from pathlib import Path
lab = Path(sys.argv[1])
mod_path = Path(sys.argv[2])
spec = importlib.util.spec_from_file_location('candidate', mod_path)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
golden = json.loads((lab / 'golden.json').read_text(encoding='utf-8'))
mismatches = []
for g in golden:
    c = g['input']
    actual = mod.calc(c['amount'], c['tier'], c['coupon'])
    if actual != g['output']:
        mismatches.append({'input': c, 'expected': g['output'], 'actual': actual})
if mismatches:
    print(f'GATE_FAIL mismatches={len(mismatches)} first_input={json.dumps(mismatches[0]["input"])} expected={mismatches[0]["expected"]} actual={mismatches[0]["actual"]}')
    sys.exit(1)
print(f'GATE_PASS cases={len(golden)} mismatches=0')
sys.exit(0)
'''
(LAB / 'gate.py').write_text(gate_src, encoding='utf-8')

gate_v2 = subprocess.run([sys.executable, '-X', 'utf8', str(LAB / 'gate.py'), str(LAB), str(LAB / 'v2.py')], capture_output=True)
gate_v3 = subprocess.run([sys.executable, '-X', 'utf8', str(LAB / 'gate.py'), str(LAB), str(LAB / 'v3.py')], capture_output=True)
out_v2 = gate_v2.stdout.decode('utf-8').strip()
out_v3 = gate_v3.stdout.decode('utf-8').strip()

assert h1 == h2 and h1 != h3
assert gate_v2.returncode == 0 and gate_v3.returncode == 1

print(f'golden_cases={len(cases)} baseline_sha256_prefix={h1[:12]}')
print(f'pure_refactor_gate: exit={gate_v2.returncode} sha_matches_baseline={h1 == h2} msg=[{out_v2}]')
print(f'boundary_change_gate: exit={gate_v3.returncode} sha_differs={h1 != h3} msg=[{out_v3}]')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
golden_cases=56 baseline_sha256_prefix=221944dca2c5
pure_refactor_gate: exit=0 sha_matches_baseline=True msg=[GATE_PASS cases=56 mismatches=0]
boundary_change_gate: exit=1 sha_differs=True msg=[GATE_FAIL mismatches=4 first_input={"amount": 100, "coupon": 0, "tier": "normal"} expected=90.0 actual=100.0]
ALL_ASSERTIONS_PASSED
```

![重构前先锁行为基线：Golden Master 快照守门脚本实测（含吞异常反例） 终端实测输出截图](/images/workflow-refactor-guard-tests-output.png)

守门器表现泾渭分明：基线共 `golden_cases=56` 条记录，基线 SHA256 前缀为 `221944dca2c5`（这串哈希由固定输入与输出决定，完全确定性）。纯查表重构版跑守门得到 `pure_refactor_gate: exit=0 sha_matches_baseline=True msg=[GATE_PASS cases=56 mismatches=0]`——56 个用例全部一致且序列化哈希完全相同，证明纯重构没有改任何外部可观察行为，守门放行。而把 `>=` 改成 `>` 的 `v3` 跑守门得到 `exit=1`、`GATE_FAIL mismatches=4`，并精确报告首个不一致样本 `input={"amount": 100, "coupon": 0, "tier": "normal"}` 的 `expected=90.0` 而 `actual=100.0`——为什么是 4 条不匹配？因为 56 组样本里 `amount` 恰好等于 `100` 的组合有 4 个（普通/VIP 两种会员 × 优惠券 0/5 两种），这 4 单原本都该享受满 100 减 10% 的优惠，`>` 一改成全部漏掉了。基线不仅拦住了 bug，还把出问题的具体输入和期望值/实际值直接列出来供人（或 AI）修正。

## 常见报错与排查对照

把 Golden Master 接入重构/AI 改造流程时需要注意的几点：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 原代码输出里带当前时间 `datetime.now()` 或随机数 UUID，每次跑快照都不一样 | 非确定性字段让每次对比都全量 mismatch，快照失去意义 | 重构前先给原代码包一层「可注入时钟/随机种子」适配器，或在序列化归一化层把这些已知非确定字段替换为固定占位符（但要确认该字段不参与业务逻辑分支） |
| 直接把整个对象 `repr` 或内存地址字符串（`<object at 0x...>`）存进快照 | 对象地址每次运行都变，且只比字符串没有业务字段可读性 | 显式把结果转成纯字典/列表/基础类型再 `json.dumps`，不要对复杂对象直接用默认 `repr` |
| 遇到差异后为了「让测试变绿」直接重新生成 golden.json 覆盖旧基线 | 这等于把锁行为的锁拆了——一旦不核对差异就更新基线，重构引入的任何 bug 都会被合法化 | 只有确认差异是**有意为之的需求变更**时才能人工审核更新基线，并在提交说明里写明变更原因；纯重构 PR 禁止改动 golden 基线文件 |
| 测试样本全是手挑正常值，漏掉异常分支和临界值 | 没覆盖到的分支改写后行为变了，Golden Master 也看不出来 | 样本生成用「边界值矩阵」（如阈值减 0.01、等于阈值、阈值加 0.01 × 各种会员等级 × 有无优惠券）加上非法异常输入组（见进阶脚本思路） |
| 用 `assert actual == expected` 比较两个含浮点计算的 `0.1+0.2` 累加结果 | 不同写法改变浮点加法结合顺序可能产生末位精度差异 `1e-16` | 对明确为金额/利率的浮点业务统一用 `Decimal` 或固定精度舍入（如本文 `round(x, 2)`）后再序列化比较，避免假报警 |

## 进阶实战：锁住「抛异常」契约、抓出「静默吞异常」重构与字典/列表顺序区分

进阶脚本测试一个用户规范化函数（对年龄小于 0、名字为空白的输入抛出 `ValueError`），构造三种改写：只调整字典字段插入顺序的纯重排、把校验异常悄悄吞掉改成返回默认值的「AI 式好心加固」、以及把原本排序输出列表改成按输入原顺序返回的版本，用统一序列化快照逻辑对比。

```python
import hashlib
import json
import subprocess
import sys
from pathlib import Path

LAB = Path.cwd() / 'golden-adv-lab'
LAB.mkdir()

# Original implementation includes explicit validation exceptions
SRC_GOOD = r'''
def normalize_user(name, age):
    if age < 0:
        raise ValueError('age must be non-negative')
    if not name or not name.strip():
        raise ValueError('name empty')
    return {'name': name.strip().lower(), 'age': int(age), 'adult': int(age) >= 18}
'''

# AI-style "helpful hardening" refactor: swallows invalid inputs into silent defaults (behavior break!)
SRC_SILENT = r'''
def normalize_user(name, age):
    try:
        if age < 0 or not name or not name.strip():
            return {'name': (name or '').strip().lower(), 'age': max(0, int(age)), 'adult': max(0, int(age)) >= 18}
        return {'name': name.strip().lower(), 'age': int(age), 'adult': int(age) >= 18}
    except Exception:
        return {'name': 'unknown', 'age': 0, 'adult': False}
'''

# Only reorders dictionary key insertion order (semantically identical dict)
SRC_REORDER = r'''
def normalize_user(name, age):
    if age < 0:
        raise ValueError('age must be non-negative')
    if not name or not name.strip():
        raise ValueError('name empty')
    d = {'adult': int(age) >= 18, 'age': int(age), 'name': name.strip().lower()}
    return d
'''

# Reorders list result vs preserves list order
SRC_LIST_GOOD = "def sorted_tags(t): return sorted(t)\n"
SRC_LIST_BAD = "def sorted_tags(t): return list(t)\n"

(LAB / 'good.py').write_text(SRC_GOOD, encoding='utf-8')
(LAB / 'silent.py').write_text(SRC_SILENT, encoding='utf-8')
(LAB / 'reorder.py').write_text(SRC_REORDER, encoding='utf-8')
(LAB / 'lgood.py').write_text(SRC_LIST_GOOD, encoding='utf-8')
(LAB / 'lbad.py').write_text(SRC_LIST_BAD, encoding='utf-8')

cases = [(n, a) for n in ['Alice', ' Bob ', '小明'] for a in [0, 17, 18, 65, -1, -10]] + [('', 20), ('   ', 30), ('Zoe', -5)]
assert len(cases) == 21

runner_src = r'''
import sys, json
from pathlib import Path
p = Path(sys.argv[1])
code = p.read_text(encoding='utf-8')
ns = {}
exec(code, ns)
cases = json.loads(sys.argv[2])
res = []
for name, age in cases:
    try:
        out = ns['normalize_user'](name, age)
        res.append({'kind': 'ok', 'value': out})
    except Exception as e:
        res.append({'kind': 'raise', 'exc': type(e).__name__, 'msg': str(e)})
print(json.dumps(res, sort_keys=True, ensure_ascii=False))
'''
(LAB / 'run_cases.py').write_text(runner_src, encoding='utf-8')


def run(mod_file):
    r = subprocess.run([sys.executable, '-X', 'utf8', str(LAB / 'run_cases.py'), str(LAB / mod_file), json.dumps(cases)], capture_output=True)
    assert r.returncode == 0, r.stderr.decode('utf-8')
    return json.loads(r.stdout.decode('utf-8'))


base = run('good.py')
silent = run('silent.py')
reord = run('reorder.py')

mismatches_silent = sum(1 for a, b in zip(base, silent) if a != b)
mismatches_reord = sum(1 for a, b in zip(base, reord) if a != b)
raise_cases_in_base = sum(1 for x in base if x['kind'] == 'raise')
mismatch_only_raise = all(base[i] == silent[i] for i in range(len(base)) if base[i]['kind'] == 'ok')

# List order sensitivity check
l_good = subprocess.run([sys.executable, '-c', (LAB / 'lgood.py').read_text() + "\nimport json; print(json.dumps(sorted_tags(['b','a'])))"], capture_output=True).stdout.decode().strip()
l_bad = subprocess.run([sys.executable, '-c', (LAB / 'lbad.py').read_text() + "\nimport json; print(json.dumps(sorted_tags(['b','a'])))"], capture_output=True).stdout.decode().strip()
list_order_change_detected = (l_good != l_bad)

assert mismatches_silent == raise_cases_in_base and mismatches_reord == 0 and mismatch_only_raise
assert raise_cases_in_base == 9
assert list_order_change_detected

print(f'total_cases={len(cases)} normal_ok_cases={len(cases) - raise_cases_in_base} exception_behavior_cases={raise_cases_in_base}')
print(f'dict_key_order_only_change_mismatches={mismatches_reord} (json sort_keys ignores key order)')
print(f'silent_catch_refactor_mismatches={mismatches_silent} all_mismatches_are_exception_cases={mismatch_only_raise}')
print(f'list_order_change_detected_by_golden={list_order_change_detected}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
total_cases=21 normal_ok_cases=12 exception_behavior_cases=9
dict_key_order_only_change_mismatches=0 (json sort_keys ignores key order)
silent_catch_refactor_mismatches=9 all_mismatches_are_exception_cases=True
list_order_change_detected_by_golden=True
ALL_ASSERTIONS_PASSED
```

这组数据正好回答了「快照到底该比什么」。21 组用例里有 `12` 组正常输入（`normal_ok_cases=12`）和 `9` 组会抛异常的非法输入（`exception_behavior_cases=9`）。第一个改写只改了返回字典键的书写顺序，比对差异数是 `mismatches=0`（`sort_keys=True` 正确忽略了键顺序噪音）。第二个改写是现实中最危险的「AI 好心办坏事」：模型觉得「函数老抛错不够健壮」，把错误输入包成 `try/except` 默认返回合法结构——在普通只看 happy path 的测试里可能蒙混过关，但带异常捕获记录的 Golden Master 跑出来后，`silent_catch_refactor_mismatches=9` 并且 `all_mismatches_are_exception_cases=True`：**12 个正常输入全部保持一致，差异精确集中在全部 9 个异常用例上**（原本抛 `ValueError` 的地方全变成了静默返回对象），一眼就能向 AI 或评审指出「你不是只做了重构，你改变了错误处理契约」。最后的列表顺序测试也验证了边界：`sort_keys=True` 只排字典键不排列表元素，把 `sorted(t)` 改成原样返回后 `list_order_change_detected_by_golden=True` 被正确抓出。

## 注意事项与适用边界

- Golden Master 是「锁住现有行为」，前提是**基线本身的行为是你认可的**。如果原代码本来就藏着 bug，基线会把这个 bug 也锁进去——所以先要人工或业务专家确认抽样输入的预期合理性
- 本文样本规模 21～56 组适合演示清晰；生产代码做 Golden Master 通常需要几百到上千组覆盖各分支组合的输入，配合代码覆盖率工具检查分支是否全覆盖
- 调用外部副作用（写数据库、发 HTTP 请求、改文件）的函数不能直接拿来反复跑基线：要把副作用边界 Mock/打桩为内存记录器，把「调用了哪些外部接口、传了什么参数」序列化作为行为基线的一部分
- 如果基线文件很大（几 MB JSON），可以既保存人读的 `golden.json`（方便 PR diff 审阅差异）又记录整体 SHA256 做快速完整性校验，但不要把只存哈希值当成唯一基线（哈希无法告诉你具体哪个字段变了）

