---
title: 上下文预算怎么分配：分块重叠无损覆盖与多文档优先级装入实测
slug: context-budget-tokens
summary: 实测带重叠滑窗切块的无损拼回校验与多文档按预算优先级装入策略。
category: prompting
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-12-24'
publishedAt: '2026-12-24'
tags:
- prompt
- python
- cli
---

上下文窗口是有限的：塞长文档时大家最常干的事就是「从前往后拼，拼到快满 token 预算了就截断」。这样做有两个隐藏毛病：一是**排在文件后面的关键内容直接被砍没了**（比如一篇讲 API 鉴权的核心文档排在背景介绍后面，被背景介绍挤出了上下文）；二是长文档切小块之后相邻块之间没有重叠，一句话正好卡在切口上断成两截。

这篇用纯 Python 写一个确定性的分块与上下文预算分配器，实测**重叠滑窗切块的「硬字符上限 + 无损还原原文」校验**，以及多文档场景下「按原顺序塞满即截断」与「按相关度分数优先装入」的效果差异。

## 操作与核心参数

分块采用固定窗口宽度 `W` 与固定步长 `step = W - overlap`（参数非法时直接拒绝，杜绝步长 ≤0 死循环），核心代码：

```python
def fixed_window_chunks(text, max_chars, overlap_chars):
    if max_chars <= 0:
        raise ValueError('max_chars must be positive')
    if overlap_chars < 0 or overlap_chars >= max_chars:
        raise ValueError('overlap_chars must be in 0..max_chars-1')
    step = max_chars - overlap_chars
    chunks, pos, n = [], 0, len(text)
    while pos < n:
        chunks.append(text[pos:pos + max_chars])  # 硬保证 len(chunk) <= max_chars
        pos += step
    return chunks

# 无损校验：除首块外，每块都去掉前 overlap_chars 个重叠字符后依次拼接，应逐字等于原文
rebuilt = chunks[0] + ''.join(c[overlap_chars:] for c in chunks[1:])
assert rebuilt == text
```

| 概念 / 参数 | 本文定义与作用 | 实测验证方式 |
|---|---|---|
| `max_chars` 窗口字符上限 | 单块最大字符数（硬边界，任何块都不会超过它） | 断言所有块满足 `0 < len(c) <= max_chars`；本文实测 `max_chars=600` 时最大块正好 `600`、最小尾块 `240` |
| `overlap_chars` 相邻重叠字符数 | 相邻两块共享的开头/结尾重复文本，防止一句话在边界被切断后语义断裂 | 步长固定为 `W - overlap`（本例 `600-120=480`），重叠部分精确等于前块末尾 O 字符 |
| token 估算与硬字符上限的关系 | 不同模型 tokenizer 规则不同，本文脚本内的 `estimate_tokens_conservative` 是**预算门禁估算器**（CJK 字符权重 1.2、ASCII 按 `len/3.2` 折算），不是精确计费 token 数 | 估算值只用来比较和分配预算，块大小本身用精确的字符数硬约束兜底 |
| 顺序贪心预算装入 | 按列表原顺序遍历，放得下的块就装入、放不下就跳过继续看后面 | 基础实测预算 900 估算 token 时只装入前 `3` 块（`used=768`），后面 `13` 块全部丢弃 |
| 分数优先预算装入（进阶） | 先保住置顶系统指令预算，再把剩余预算按文档 `score` 从高到低分配（同分保持原先后顺序） | 进阶实测关键高分文档全部保住，低分背景文档被挤出预算 |
| 预算连置顶指令都装不下 | 显式抛出专用异常 `BudgetTooSmallError`，绝不悄悄丢掉系统约束或静默溢出 | 进阶实测预算比置顶小 1 时精准抛出该异常被捕获 |

## 本机实测：16 个重叠块的零误差拼回与顺序预算截断

基础脚本把一段中英文混排长文档按 `max_chars=600`、`overlap=120`（步长 `480`）切块，验证所有块不超过字符上限、用去重叠算法拼回后与原文**逐字符相等**，再对 900 估算 token 的预算执行顺序贪心装入统计装入块数与丢弃块数。

下面这份完整演示脚本会在沙盒目录中自动准备测试素材并执行上述流程（实测时执行的命令：`python demo.py`），你可以直接复制保存后运行复现：

```python
import math


def estimate_tokens_conservative(text):
    # Heuristic for budgeting only (not billing): CJK chars ~1 token each, ASCII runs ~len/3.5 tokens
    cjk = 0
    ascii_n = 0
    other = 0
    for ch in text:
        if '\u4e00' <= ch <= '\u9fff':
            cjk += 1
        elif ord(ch) < 128:
            ascii_n += 1
        else:
            other += 1
    return math.ceil(cjk * 1.2 + ascii_n / 3.2 + other)


def fixed_window_chunks(text, max_chars, overlap_chars):
    if max_chars <= 0:
        raise ValueError('max_chars must be positive')
    if overlap_chars < 0 or overlap_chars >= max_chars:
        raise ValueError('overlap_chars must be in 0..max_chars-1')
    step = max_chars - overlap_chars
    chunks = []
    pos = 0
    n = len(text)
    if n == 0:
        return chunks
    while pos < n:
        chunks.append(text[pos:pos + max_chars])
        pos += step
    return chunks


doc = (
    '第 1 章：接口限流与退避重试策略说明。当上游返回 429 或 503 时，客户端必须按指数退避并加入随机抖动，避免惊群。\n'
    + 'Section 2: Rate limiting algorithms. Token bucket allows short bursts while leaky bucket smooths outbound traffic strictly.\n'
) * 40

W = 600
O = 120
chunks = fixed_window_chunks(doc, W, O)

# 1. Hard size invariant
assert all(0 < len(c) <= W for c in chunks)
# 2. Exact lossless reconstruction by stripping known overlap prefix from every chunk after the first
rebuilt = chunks[0] + ''.join(c[O:] for c in chunks[1:])
lossless = (rebuilt == doc)

# 3. Budget gate: pack chunks into an ordered context window of max token budget, record kept & skipped without overflow
budget_tokens = 900
kept_idx, skipped_idx = [], []
used = 0
for i, c in enumerate(chunks):
    t = estimate_tokens_conservative(c)
    if used + t <= budget_tokens:
        kept_idx.append(i)
        used += t
    else:
        skipped_idx.append(i)

assert lossless and len(chunks) > 5
assert used <= budget_tokens
assert len(kept_idx) + len(skipped_idx) == len(chunks)

print(f'doc_chars={len(doc)} max_chars={W} overlap_chars={O} step={W - O} chunk_count={len(chunks)}')
print(f'max_chunk_chars={max(len(c) for c in chunks)} min_chunk_chars={min(len(c) for c in chunks)}')
print(f'lossless_overlap_reconstruction={lossless}')
print(f'budget_tokens={budget_tokens} used_estimated_tokens={used} kept_chunks={len(kept_idx)} skipped_chunks={len(skipped_idx)}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 的真实输出如下（本次执行退出码为 0）：

```text
doc_chars=7440 max_chars=600 overlap_chars=120 step=480 chunk_count=16
max_chunk_chars=600 min_chunk_chars=240
lossless_overlap_reconstruction=True
budget_tokens=900 used_estimated_tokens=768 kept_chunks=3 skipped_chunks=13
ALL_ASSERTIONS_PASSED
```

![上下文预算怎么分配：分块重叠无损覆盖与多文档优先级装入实测 终端实测输出截图](/images/context-budget-tokens-output.png)

分块结果完全确定：`doc_chars=7440` 的原文切成 `chunk_count=16` 块，最大块字符数正好是上限 `max_chunk_chars=600`，最后一块余数为 `min_chunk_chars=240`（因为 `7440 - 15*480 = 240`，算术完全吻合！）。最关键的是 `lossless_overlap_reconstruction=True`——把 16 个块按「第 1 块保留全部 600 字符，后续每块去掉前 120 个重叠字符再拼接」的方式重组后，与原文字符串 `==` 精确相等，证明在步长与重叠严格配套的前提下，重叠滑窗既能保留切口上下文又**不丢字、不重字**。预算分配部分则暴露了顺序装入的短板：在 `budget_tokens=900` 下，前 3 块用掉了 `used_estimated_tokens=768`，第 4 块塞不下后，脚本逻辑（或朴素顺序截断）导致后续 `skipped_chunks=13` 块全都没进上下文——如果第 10 块恰好是最关键的鉴权规则说明，按顺序塞就白白错过了它。

## 常见报错与排查对照

做长文档上下文分块与预算控制时常见的坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 分块函数运行卡死，CPU 100% 不返回 | 把 `overlap` 设得大于等于窗口 `max_chars`，导致步长 `step <= 0` 永远在原位置打转 | 函数入口强制校验 `0 <= overlap < max_chars`，非法立即抛 `ValueError`（进阶脚本验证 3 种非法组合 100% 被拦截） |
| 按固定字符硬切后拼回发现汉字乱码（`U+FFFD`） | 对 `bytes` 字节串按字节数切分，把 UTF-8 三字节汉字从中间劈开 | 先在完整字符串层面 `str` 切分再编码，或字节切片必须对齐到 UTF-8 字符首字节边界（字节级对齐方法见本站 MCP 结果分块文章） |
| 按语义/段落边界切分（优先找换行）后，相邻块重叠量忽多忽少 | 切点位置每次在窗口附近浮动，不再满足固定步长 `pos = i * step` | 若用浮动切点，不要用「固定去前 N 字」拼回法，改用记录每块在原串 `[start, end)` 区间并校验「相邻区间无空洞且起点严格递增」来验证覆盖完整性 |
| 把所有文档简单首尾拼接后再切块，跨文档句子混在一个块里 | 文档 A 最后一行和文档 B 第一行拼进同一 chunk，AI 误以为是同一上下文 | 以单文档为单位切分块（每个块打 `doc_id` 来源标签），预算按块粒度装入，绝不让两个文档共享一个文本块 |
| 只关注塞进去的内容预算，忘了给模型输出（max_tokens）留位置 | 输入把上下文窗口塞到 99%，模型回答几句就被截断 | 总上下文预算先扣掉「预留输出预算」（如 2000 token）再作为输入预算上限，例如总窗 128K 里输入只用 120K |

## 进阶实战：置顶约束保护 + 相关度优先装入的定量对比与异常护栏

进阶脚本构造 6 篇 token 消耗精确已知的文档（每篇字符数按估算公式反推成精确的 token 倍数），其中两篇低分背景文档（`score=2` 和 `score=3`）排在最前面，两篇高分核心规则文档（`score=10` 的 `api-core` 和 `score=9` 的 `err-table`）排在中间，外加 1 个必须始终保留的置顶系统指令（10 token）。在总预算 `130` token 下对比「按原顺序装入」与「按分数优先装入」，并测试预算过小与重叠参数越界的异常护栏。

```python
import math


def estimate_tokens_conservative(text):
    # Pure ASCII input: ceil(len / 3.2). Multiples of 16 chars give exact multiples of 5 tokens.
    cjk = sum(1 for ch in text if '\u4e00' <= ch <= '\u9fff')
    ascii_n = sum(1 for ch in text if ord(ch) < 128)
    other = len(text) - cjk - ascii_n
    return math.ceil(cjk * 1.2 + ascii_n / 3.2 + other)


def mk_ascii(tokens_target):
    assert tokens_target % 5 == 0
    return 'x' * int(tokens_target / 5 * 16)


docs = [
    {'id': 'intro', 'score': 2, 'text': mk_ascii(80)},
    {'id': 'legacy', 'score': 3, 'text': mk_ascii(80)},
    {'id': 'style', 'score': 5, 'text': mk_ascii(70)},
    {'id': 'api-core', 'score': 10, 'text': mk_ascii(50)},
    {'id': 'err-table', 'score': 9, 'text': mk_ascii(50)},
    {'id': 'faq', 'score': 1, 'text': mk_ascii(80)},
]
pin_text = 'R' * 32  # exact 10 tokens

pin_tok = estimate_tokens_conservative(pin_text)
assert pin_tok == 10
for d in docs:
    d['tokens'] = estimate_tokens_conservative(d['text'])

BUDGET = 130  # pin 10 + two 50-token key docs (100) + slack 20 = 130

# Strategy A: sequential greedy (keep input order, skip items that do not fit)
used_a = pin_tok
kept_a = []
for d in docs:
    if used_a + d['tokens'] <= BUDGET:
        used_a += d['tokens']
        kept_a.append(d['id'])

# Strategy B: score-desc priority (tie-break by original index), pinned first
used_b = pin_tok
kept_b = []
dropped_b = []
ordered = sorted(enumerate(docs), key=lambda pair: (-pair[1]['score'], pair[0]))
for orig_i, d in ordered:
    if used_b + d['tokens'] <= BUDGET:
        used_b += d['tokens']
        kept_b.append((orig_i, d['id']))
    else:
        dropped_b.append(d['id'])
kept_b.sort()
kept_b_ids = [x[1] for x in kept_b]

high_score_ids = {'api-core', 'err-table'}
assert high_score_ids.issubset(set(kept_b_ids)), kept_b_ids
assert not high_score_ids.issubset(set(kept_a)), kept_a
assert used_b <= BUDGET and used_a <= BUDGET and pin_tok < used_b and pin_tok < used_a


class BudgetTooSmallError(ValueError):
    pass


def pack_or_fail(pin_toks, budget):
    if pin_toks > budget:
        raise BudgetTooSmallError(f'pinned tokens {pin_toks} exceed budget {budget}')
    return True


tiny_budget_raised = False
try:
    pack_or_fail(pin_tok, pin_tok - 1)
except BudgetTooSmallError:
    tiny_budget_raised = True
assert tiny_budget_raised


def check_overlap(w, o):
    if o >= w or o < 0:
        raise ValueError('bad overlap')
    return w - o


bad_overlap_raised = 0
for (w, o) in [(100, 100), (100, 150), (50, -1)]:
    try:
        check_overlap(w, o)
    except ValueError:
        bad_overlap_raised += 1
assert bad_overlap_raised == 3

print(f'pinned_tokens={pin_tok} budget={BUDGET} doc_tokens={[ (d["id"], d["tokens"]) for d in docs ]}')
print(f'sequential_kept={kept_a} sequential_used={used_a}')
print(f'score_priority_kept={kept_b_ids} score_priority_used={used_b} dropped={dropped_b}')
print(f'high_score_all_kept_priority={high_score_ids.issubset(set(kept_b_ids))} high_score_missed_sequential={not high_score_ids.issubset(set(kept_a))}')
print(f'tiny_budget_guard_raised={tiny_budget_raised} bad_overlap_params_rejected={bad_overlap_raised}/3')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在隔离沙盒中完整执行并验证退出码为 0，真实输出如下：

```text
pinned_tokens=10 budget=130 doc_tokens=[('intro', 80), ('legacy', 80), ('style', 70), ('api-core', 50), ('err-table', 50), ('faq', 80)]
sequential_kept=['intro'] sequential_used=90
score_priority_kept=['api-core', 'err-table'] score_priority_used=110 dropped=['style', 'legacy', 'intro', 'faq']
high_score_all_kept_priority=True high_score_missed_sequential=True
tiny_budget_guard_raised=True bad_overlap_params_rejected=3/3
ALL_ASSERTIONS_PASSED
```

为了让对比不受估算波动干扰，脚本特意构造了精确的 token 整数：`pinned_tokens=10`、`budget=130`，6 篇文档的估算 token 依次是 `intro:80, legacy:80, style:70, api-core:50, err-table:50, faq:80`（输出里 `doc_tokens` 列表逐项可核对）。剩余可用预算为 `130-10=120`：
- **顺序贪心策略**：第一个 `intro`（80 token）直接吃掉 80（`sequential_used=90` 含置顶 10），后面剩下的任何文档（70 或 80 或两个 50 合起来 100）都塞不进剩余 40 的缝隙，结果只装入 `sequential_kept=['intro']`——低分背景介绍占着坑，高分核心规则全军覆没（`high_score_missed_sequential=True`）。
- **分数优先策略**：先挑 `api-core`（50）再挑 `err-table`（50），加上置顶 10 共用 `score_priority_used=110`（仍在 130 预算内），`kept` 列表恢复原文顺序后为 `['api-core', 'err-table']`，被挤出的低分文档记录为 `dropped=['style', 'legacy', 'intro', 'faq']`，`high_score_all_kept_priority=True`！同样 130 token 预算，一个策略只装了一份无关紧要的背景介绍，另一个策略保住了两份核心规则，差距一目了然。末尾护栏测试也全部通过：置顶指令比预算还大时 `tiny_budget_guard_raised=True` 抛出显式异常（而不是悄悄丢弃系统指令），3 组非法重叠参数（`overlap==W`、`overlap>W`、`overlap<0`）被 `bad_overlap_params_rejected=3/3` 全部拒绝。

## 注意事项与适用边界

- 若你对目标模型有官方 tokenizer（如 tiktoken、transformers AutoTokenizer 或模型厂商自带计数接口），生产环境应把 `estimate_tokens_conservative` 换成真实 token 计数函数；本文自建估算器主要用于无外部依赖下的演示与保守预算
- 分数优先装入要求事先知道各文档相对当前问题的相关度 `score`——可以通过关键词命中频次、向量检索余弦相似度（可用 Node 或 Python 简单余弦相似度计算）或检索器排序分数获得，不要拍脑袋写死分数
- 按分数装入后输出前把 `kept` 块**按原文顺序重新排序**（脚本里 `kept_b.sort()` 按 `orig_i` 排序）再拼进提示词，避免文档段落顺序被分数打乱导致上下文逻辑跳跃
- 本文只计算输入提示词预算；调用流式接口或 Function Calling 多轮工具对话时，还要把每轮累积的 `tool_calls` JSON 与工具返回内容计入动态增长的上下文占用

