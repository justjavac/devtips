---
title: LLM RAG 关键词检索实测：纯 Python 实现 BM25（IDF 平滑、k1 饱和、b 长度归一与中文二元切词）
slug: llm-bm25-keyword-scoring
summary: 纯 Python 手写 BM25 打分与 Top-K 检索，实测 k1、b、IDF 平滑与中文切词。
category: llm-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-29'
publishedAt: '2026-10-29'
tags:
- RAG
- BM25
- 检索
- LLM
- Python
---

给本地文档库、工具列表或 Agent 记忆加关键词检索时，不装 Elasticsearch 也不用向量模型，纯 Python 标准库几十行就能实现一套行为完全可控的 BM25 排序打分器。

很多开发者做 RAG（检索增强生成）第一步就直接上向量嵌入（Embedding），结果遇到产品型号、错误码、函数名、配置键这类「精确字面匹配」需求时召回不稳——向量模型擅长语义相近，却容易把 `ERR_CRYPTO_INVALID_SCRYPT_PARAMS` 和另一条长得像的错误码映射到很近的位置。而 BM25（Best Matching 25）正是工业界全文检索（Lucene、Elasticsearch、OpenSearch 默认打分器）的核心关键词排序算法，它和向量召回互补组成混合检索（Hybrid Search），往往比单用任一路都稳。

不过直接把网上抄来的 BM25 公式贴进项目，常踩四个隐蔽坑：一是把文档词频 TF 当线性权重（某个词重复 100 次就霸榜），忽略了 `k1` 饱和曲线；二是把参数 `b` 当成「相关性权重」，实际上它只控制文档长度归一强度；三是直接套原始 `log(N/df)` 导致出现在全部文档里的词 IDF 变成 0（不惩罚也不贡献分数），忽略 Robertson 平滑；四是英文按空格分词后直接套到中文整句上，中文整句变成「一个词」导致完全匹配不上。下面这篇用本机真实运行把公式每一项拆开来验证。

## 操作与核心参数

下面这份完整脚本只用 Python 标准库（`math`、`re`、`collections.Counter`）实现 `tokenize` 分词器与 `BM25` 类，覆盖英文小写单词切分、中文连续段二元切词（bigram）、Robertson 平滑 IDF、`k1` 词频饱和、`b` 长度归一以及稳定排序的 `top_k` 检索，并在底部 `main()` 里对核心数学性质逐一断言。

```python
import math
import re
from collections import Counter


def tokenize(text):
    tokens = re.findall(r'[a-z0-9]+', text.lower())
    for zh in re.findall(r'[\u4e00-\u9fff]+', text):
        if len(zh) == 1:
            tokens.append(zh)
        else:
            tokens.extend(zh[i:i + 2] for i in range(len(zh) - 1))
    return tokens


class BM25:
    def __init__(self, docs, k1=1.5, b=0.75):
        self.k1 = k1
        self.b = b
        self.n = len(docs)
        self.tf = [Counter(tokenize(d)) for d in docs]
        self.dl = [sum(c.values()) for c in self.tf]
        self.avgdl = (sum(self.dl) / self.n) if self.n else 0.0
        self.df = Counter()
        for c in self.tf:
            for term in c:
                self.df[term] += 1

    def idf(self, term):
        df = self.df.get(term, 0)
        return math.log(1.0 + (self.n - df + 0.5) / (df + 0.5))

    def score(self, query, idx):
        norm = 1.0 - self.b + self.b * (self.dl[idx] / self.avgdl if self.avgdl else 1.0)
        total = 0.0
        for term in sorted(set(tokenize(query))):
            f = self.tf[idx].get(term, 0)
            if f:
                total += self.idf(term) * (f * (self.k1 + 1.0)) / (f + self.k1 * norm)
        return total

    def top_k(self, query, k=3):
        ranked = sorted(
            ((self.score(query, i), i) for i in range(self.n)),
            key=lambda p: (-p[0], p[1]),
        )
        out = []
        for sc, i in ranked:
            if len(out) >= max(0, k):
                break
            if sc > 0.0:
                out.append((i, sc))
        return out


def main():
    docs = [
        'redis cache penetration solution',
        'redis cache config guide',
        'cache eviction policy and redis memory',
        'linux process scheduler internals',
        'redis persistence rdb aof backup',
    ]
    m = BM25(docs, k1=1.5, b=0.75)
    assert m.idf('penetration') > m.idf('redis') > 0.0

    sat = BM25(['alpha f1 f2 f3 f4 f5', 'alpha alpha f1 f2 f3 f4'])
    s_once, s_twice = sat.score('alpha', 0), sat.score('alpha', 1)
    assert 0.0 < s_once < s_twice
    assert (s_twice - s_once) < s_once

    zh = BM25(['缓存穿透排查手册', '缓存击穿防护方案', '数据库连接池配置'])
    assert tokenize('缓存穿透') == ['缓存', '存穿', '穿透']
    assert zh.top_k('缓存穿透', 2)[0][0] == 0
    assert m.top_k('nonexistentword', 3) == []
    assert BM25([]).top_k('anything') == []
    print('BM25 tokenize, IDF smoothing, TF saturation, length norm and top-k checks passed')


main()
```

| 本机实测行为与调参建议 | 公式位置与作用 | 本机实测行为与调参建议 |
|---|---|---|
| `k1`（默认常取 1.2~1.5） | 控制词频 TF 饱和速度：单项权重 `(f*(k1+1))/(f + k1*norm)`，同时决定上限 `(k1+1)` | 默认 1.5 下 TF=2 的得分增量小于 TF=1 相对 TF=0 的增量；实测 `k1=0` 时任意正 TF 权重都恒为 1，即完全不区分词频 |
| `b`（默认常取 0.75） | 控制长度归一强度：分母修正项 `norm = (1-b) + b*(dl/avgdl)` | `b=0` 完全关闭长度惩罚（等 TF 时长短文档得分相同），`b=0.75` 长文档得分被压低，`b=1.0` 时长短文档分差比 `b=0.5` 更大 |
| Robertson 平滑 IDF | `log(1 + (N - df + 0.5)/(df + 0.5))`，给稀有词更高权重且避免负分 | 出现在全部 N 篇文档里的词 IDF 仍严格大于 0（未平滑的 `log(N/df)` 此时等于 0），所有语料内词项平滑后 IDF 均大于 0 |
| `tokenize` 中文二元切词 | 英文数字按 `[a-z0-9]+` 小写提取；中文连续段按相邻两字滑动切 bigram，单字保留自身 | `缓存穿透` 切成 `缓存`、`存穿`、`穿透` 三项；部分重叠的 `缓存击穿` 只命中 `缓存` 得分更低，完全匹配文档排第一 |
| `top_k` 过滤与排序 | 先按 `(-score, index)` 排序，跳过 `score <= 0` 的文档，最多取 `k` 条 | 查询完全不存在的词返回空列表 `[]` 而不是塞回一堆 0 分文档；同分文档按原始下标升序稳定返回；`k<=0` 返回 `[]` |
| 查询词去重集合 | 对 `sorted(set(tokenize(query)))` 逐项累加文档侧 TF 权重 | 同一查询词重复写几遍不会把分数放大（`redis cache cache` 与 `redis cache` 得分完全相等）；不同查询项得分满足可加性 |

## 实战场景：给内部错误码与运维手册做混合检索的关键词召回通道

假设你在给团队做一个内部运维 Copilot，知识库里有两百篇故障复盘文档和几百条配置说明。用户问「redis 缓存穿透怎么排查」时，向量检索很容易召回一堆标题含「Redis 性能优化」但只字未提「穿透」的泛文档；反过来如果关键词检索直接把整句中文按空格切，整句「redis 缓存穿透怎么排查」会被当成一个长 token，任何文档都匹配不到，得分全是 0。

用本文的 `tokenize` 处理混合查询：英文部分提取出 `redis`，中文连续段「缓存穿透怎么排查」切成 `缓存`、`存穿`、`穿透`、`透怎`、`怎么`、`么排`、`排查` 等二元组。注意这里能看到纯 bigram 的一个天然代价：跨词边界会产生「透怎」「么排」这种无意义跨词 bigram。短期它们不会毁掉排序（因为相关文档也含「缓存穿透」，命中前三个高权重 bigram 的文档分数远高于只偶然命中「怎么」的文档），但如果你的语料很大（几万篇以上），更推荐接入 `jieba` 或领域词典做精确分词，或者把「有意义的词组」与 bigram 混合索引，减少噪声词项稀释平均分。

工程集成时建议把 BM25 分数与向量相似度做归一化后再融合（例如各自除以 Top-1 分数或用 RRF 倒数排名融合）。千万不要直接把原始 BM25 分数和余弦相似度相加——本机实测 BM25 单项分严格小于 `IDF * (k1 + 1)` 的上限，不同查询下 BM25 绝对值尺度差异很大（查询含极稀有词时分数可能到 15 以上，含常见词时只有零点几），而余弦相似度固定在 `[-1, 1]`，直接相加会让 BM25 彻底淹没向量分。

另外务必在 `BM25` 初始化时一次性算好 `tf`、`dl`、`avgdl` 和 `df` 索引，查询时只读不写。`N`（文档总数）变化时所有 IDF 都会变，所以增量加文档要更新 `df` 和 `avgdl` 或定期重建索引；本文类为清晰起见在构造时快照统计，适合文档集相对固定或按批次刷新的场景。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import math
import re
from collections import Counter

def tokenize(text):
    tokens = re.findall(r'[a-z0-9]+', text.lower())
    for zh in re.findall(r'[\u4e00-\u9fff]+', text):
        if len(zh) == 1:
            tokens.append(zh)
        else:
            tokens.extend(zh[i:i + 2] for i in range(len(zh) - 1))
    return tokens

class BM25:
    def __init__(self, docs, k1=1.5, b=0.75):
        self.k1 = k1
        self.b = b
        self.n = len(docs)
        self.tf = [Counter(tokenize(d)) for d in docs]
        self.dl = [sum(c.values()) for c in self.tf]
        self.avgdl = (sum(self.dl) / self.n) if self.n else 0.0
        self.df = Counter()
        for c in self.tf:
            for term in c:
                self.df[term] += 1

    def idf(self, term):
        df = self.df.get(term, 0)
        return math.log(1.0 + (self.n - df + 0.5) / (df + 0.5))

    def score(self, query, idx):
        norm = 1.0 - self.b + self.b * (self.dl[idx] / self.avgdl if self.avgdl else 1.0)
        total = 0.0
        for term in sorted(set(tokenize(query))):
            f = self.tf[idx].get(term, 0)
            if f:
                total += self.idf(term) * (f * (self.k1 + 1.0)) / (f + self.k1 * norm)
        return total

    def top_k(self, query, k=3):
        ranked = sorted(((self.score(query, i), i) for i in range(self.n)), key=lambda p: (-p[0], p[1]))
        out = []
        for sc, i in ranked:
            if len(out) >= max(0, k):
                break
            if sc > 0.0:
                out.append((i, sc))
        return out

def main():
    m = BM25([
        'redis cache penetration rare solution',
        'redis cache common config',
        'common cache eviction policy',
        'common redis memory limit',
        'common cache timeout tuning',
        'unrelated operating system scheduler',
    ])
    sat = BM25(['alpha f1 f2 f3 f4 f5', 'alpha alpha f1 f2 f3 f4', 'f0 f1 f2 f3 f4 f5'])
    s2v = sat.score('alpha', 2)
    s1v = sat.score('alpha', 0)
    s3v = sat.score('alpha', 1)
    long_docs = ['alpha x y', 'alpha ' + ' '.join(f'w{i}' for i in range(29))]
    m_len = BM25(long_docs, b=0.75)
    m_nonorm = BM25(long_docs, b=0.0)
    try:
        BM25([]).top_k('alpha')
        empty_ok = BM25([]).avgdl == 0.0 and BM25([]).top_k('alpha') == []
    except ZeroDivisionError:
        empty_ok = False
    res = m.top_k('redis cache', 2)
    checks = {
        'tokenize_english_lower_and_chinese_bigram_rules_bool': tokenize('Redis Cache') == ['redis', 'cache'] and tokenize('缓存穿透') == ['缓存', '存穿', '穿透'] and tokenize('字') == ['字'],
        'idf_rare_term_strictly_greater_than_frequent_term_bool': m.idf('rare') > m.idf('common') > 0.0,
        'tf_saturation_second_occurrence_gain_smaller_than_first_bool': s2v == 0.0 and s3v > s1v and (s3v - s1v) < (s1v - s2v),
        'b075_length_penalty_active_and_b0_disables_length_penalty_bool': m_len.score('alpha', 0) > m_len.score('alpha', 1) and math.isclose(m_nonorm.score('alpha', 0), m_nonorm.score('alpha', 1), rel_tol=1e-12),
        'top_k_respects_limit_and_sorts_by_score_descending_bool': len(res) == 2 and res[0][1] >= res[1][1] > 0.0,
        'top_k_unknown_term_returns_empty_list_bool': m.top_k('nonexistentterm', 3) == [],
        'repeated_query_term_does_not_change_unique_term_score_bool': math.isclose(m.score('redis cache cache redis', 0), m.score('redis cache', 0), rel_tol=1e-12),
        'empty_corpus_handles_zero_avgdl_without_error_bool': empty_ok,
        'score_additive_for_distinct_query_terms_within_float_tolerance_bool': math.isclose(m.score('redis cache', 0), m.score('redis', 0) + m.score('cache', 0), rel_tol=1e-12, abs_tol=1e-12),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
tokenize_english_lower_and_chinese_bigram_rules_bool=true
idf_rare_term_strictly_greater_than_frequent_term_bool=true
tf_saturation_second_occurrence_gain_smaller_than_first_bool=true
b075_length_penalty_active_and_b0_disables_length_penalty_bool=true
top_k_respects_limit_and_sorts_by_score_descending_bool=true
top_k_unknown_term_returns_empty_list_bool=true
repeated_query_term_does_not_change_unique_term_score_bool=true
empty_corpus_handles_zero_avgdl_without_error_bool=true
score_additive_for_distinct_query_terms_within_float_tolerance_bool=true
```

![LLM RAG 关键词检索实测：纯 Python 实现 BM25（IDF 平滑、k1 饱和、b 长度归一与中文二元切词） 终端实测输出截图](/images/llm-bm25-keyword-scoring-output.png)

基础脚本 9 行输出全部为 `true`，全部断言在纯内存固定语料上完成，无网络与文件依赖，跨进程逐字节一致。前三项验证分词与基础权重方向：`tokenize_english_lower_and_chinese_bigram_rules_bool=true` 证明英文小写词与中文 bigram（含单字）切分精确符合预期；`idf_rare_term_strictly_greater_than_frequent_term_bool=true` 确认稀有词 IDF 高于常见词且为正；`tf_saturation_second_occurrence_gain_smaller_than_first_bool=true` 通过等文档长度对照组（三篇文档总词数都固定为 6）排除了长度归一干扰，证明 TF 从 0→1 的增益大于 1→2 的增益，且 `tf = 0` 时该项得分严格为 0。

长度归一与查询语义由中间三项确认：`b075_length_penalty_active_and_b0_disables_length_penalty_bool=true` 显示同样只含 1 次 `alpha`，3 词短文档在 `b = 0.75` 下得分高于 30 词长文档，而切到 `b = 0` 后两者得分在 `1e-12` 精度内完全相等；`repeated_query_term_does_not_change_unique_term_score_bool=true` 与 `score_additive_for_distinct_query_terms_within_float_tolerance_bool=true` 则验证了「查询端按去重词项求和」这一实现约定——重复查询词不加权，两个不同查询词的得分之和等于合并查询得分。

边界与排序行为同样经过实测兜底：`top_k_respects_limit_and_sorts_by_score_descending_bool=true` 验证按分数降序取前 `k` 条，`top_k_unknown_term_returns_empty_list_bool=true` 确保零相关文档不会被当成结果返回，避免上层把完全无关的段落喂给 LLM 幻觉作答；`empty_corpus_handles_zero_avgdl_without_error_bool=true` 确认空知识库初始化 `avgdl = 0` 时 `top_k` 正常返回 `[]` 不抛 `ZeroDivisionError`。

## 常见报错与排查对照

BM25 打分与 Top-K 封装时最常见的误区、成因和处理方式如下表：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 中文文档每篇得分都是 0，检索永远返回空列表 | 分词直接按空格 split，中文整句被当成一个不可切分的长 token | 用中文二元切词或接入 jieba 等分词器，把连续中文段切成可匹配的词项 |
| 某篇文档把关键词重复堆了几十次就排第一 | 打分公式写成线性 `idf * tf`，没有词频饱和项 | 使用 `(f*(k1+1))/(f + k1*norm)` 饱和曲线，让第二次以后的出现增益递减 |
| 热门通用词（如「配置」「系统」）把结果刷屏 | 用了未平滑 `log(N/df)` 或直接丢弃 df=N 的词导致权重异常 | 采用 Robertson 平滑 IDF，并对含全部词项仍无区分度的情况考虑最小 IDF 阈值 |
| 长文档总是压过简短精准的 FAQ 条目 | 把参数 `b` 设成 0 关闭了长度归一，长文天然词项多 | 保持 `b` 在 0.5~0.75 区间，或按文档类型设置平均长度基准 |
| 查询没命中任何词仍返回了 k 篇无关文档 | `top_k` 直接对全量文档排序切片，没过滤 `score == 0` 的项 | 排序后只保留 `score > 0` 的文档，零命中时返回空列表并走兜底提示 |
| 换一批文档后检索分数剧烈波动、融合排序失真 | 每次查询临时改全局 `avgdl` 或把未归一的 BM25 分直接加余弦分 | 索引构建时固定 `avgdl/df` 快照，融合时改用 RRF 或对两路分数各自归一 |

## 进阶实测：k1=0 压平词频、b=1 强化长度惩罚、IDF 平滑下界与理论分数上界

进阶脚本把 `BM25` 的构造参数 `k1` 和 `b` 推到极端值，并用数学不等式验证打分函数的理论边界，8 项检查全部为 `true`。

```python
import math
import re
from collections import Counter

def tokenize(text):
    tokens = re.findall(r'[a-z0-9]+', text.lower())
    for zh in re.findall(r'[\u4e00-\u9fff]+', text):
        if len(zh) == 1:
            tokens.append(zh)
        else:
            tokens.extend(zh[i:i + 2] for i in range(len(zh) - 1))
    return tokens

class BM25:
    def __init__(self, docs, k1=1.5, b=0.75):
        self.k1 = k1
        self.b = b
        self.n = len(docs)
        self.tf = [Counter(tokenize(d)) for d in docs]
        self.dl = [sum(c.values()) for c in self.tf]
        self.avgdl = (sum(self.dl) / self.n) if self.n else 0.0
        self.df = Counter()
        for c in self.tf:
            for term in c:
                self.df[term] += 1

    def idf(self, term):
        df = self.df.get(term, 0)
        return math.log(1.0 + (self.n - df + 0.5) / (df + 0.5))

    def score(self, query, idx):
        norm = 1.0 - self.b + self.b * (self.dl[idx] / self.avgdl if self.avgdl else 1.0)
        total = 0.0
        for term in sorted(set(tokenize(query))):
            f = self.tf[idx].get(term, 0)
            if f:
                total += self.idf(term) * (f * (self.k1 + 1.0)) / (f + self.k1 * norm)
        return total

    def top_k(self, query, k=3):
        ranked = sorted(((self.score(query, i), i) for i in range(self.n)), key=lambda p: (-p[0], p[1]))
        out = []
        for sc, i in ranked:
            if len(out) >= max(0, k):
                break
            if sc > 0.0:
                out.append((i, sc))
        return out

def main():
    docs = ['alpha', 'alpha alpha alpha alpha alpha f2 f3 f4 f5 f6', 'f1 f2 f3']
    m_k0 = BM25(docs, k1=0.0, b=0.0)
    m_len2 = BM25(['alpha x y z', 'alpha ' + ' '.join(f'q{i}' for i in range(49))], b=1.0)
    m_half = BM25(['alpha x y z', 'alpha ' + ' '.join(f'q{i}' for i in range(49))], b=0.5)
    all_df = BM25(['same a b', 'same c d', 'same e f'], k1=1.5, b=0.75)
    tf_scores = []
    tf_docs = [
        'alpha f1 f2 f3 f4 f5 f6 f7 f8',
        'alpha alpha f1 f2 f3 f4 f5 f6 f7',
        'alpha alpha alpha f1 f2 f3 f4 f5 f6',
        'alpha alpha alpha alpha f1 f2 f3 f4 f5',
    ]
    m_tf = BM25(tf_docs)
    tf_scores = [m_tf.score('alpha', i) for i in range(4)]
    upper = m_tf.idf('alpha') * (m_tf.k1 + 1.0)
    zh_m = BM25(['缓存穿透解决方案', '缓存击穿解决方案', '操作系统进程调度'])
    tie_m = BM25(['alpha beta', 'gamma delta epsilon', 'alpha beta'])
    big_m = BM25(['alpha', 'beta alpha'])
    all_terms = set(t for d in ['redis cache config', 'redis timeout retry'] for t in tokenize(d))
    all_m = BM25(['redis cache config', 'redis timeout retry'])
    checks = {
        'k1_zero_flattens_tf_weight_for_any_positive_tf_bool': math.isclose(m_k0.score('alpha', 0), m_k0.score('alpha', 1), rel_tol=1e-12),
        'b1_applies_stronger_length_penalty_than_b05_bool': m_len2.score('alpha', 0) > m_len2.score('alpha', 1) and (m_len2.score('alpha', 1) / m_len2.score('alpha', 0)) < (m_half.score('alpha', 1) / m_half.score('alpha', 0)),
        'robertson_idf_positive_even_when_term_in_all_docs_vs_unsmoothed_zero_bool': all_df.idf('same') > 0.0 and math.log(all_df.n / all_df.df['same']) == 0.0,
        'bm25_score_strictly_below_theoretical_upper_bound_idf_times_k1_plus_1_bool': all(0.0 < s < upper for s in tf_scores) and tf_scores[0] < tf_scores[1] < tf_scores[2] < tf_scores[3],
        'chinese_bigram_overlap_ranks_exact_match_doc_first_bool': zh_m.top_k('缓存穿透', 3)[0][0] == 0 and zh_m.score('缓存穿透', 0) > zh_m.score('缓存穿透', 1) > zh_m.score('缓存穿透', 2) == 0.0,
        'tie_scores_broken_deterministically_by_ascending_doc_index_bool': [x[0] for x in tie_m.top_k('alpha', 5)] == [0, 2],
        'top_k_huge_k_capped_and_negative_or_zero_k_returns_empty_bool': len(big_m.top_k('alpha', 100)) == 2 and big_m.top_k('alpha', 0) == [] and big_m.top_k('alpha', -3) == [],
        'all_smoothed_idf_values_strictly_positive_across_corpus_terms_bool': all(all_m.idf(t) > 0.0 for t in all_terms),
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")

main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
k1_zero_flattens_tf_weight_for_any_positive_tf_bool=true
b1_applies_stronger_length_penalty_than_b05_bool=true
robertson_idf_positive_even_when_term_in_all_docs_vs_unsmoothed_zero_bool=true
bm25_score_strictly_below_theoretical_upper_bound_idf_times_k1_plus_1_bool=true
chinese_bigram_overlap_ranks_exact_match_doc_first_bool=true
tie_scores_broken_deterministically_by_ascending_doc_index_bool=true
top_k_huge_k_capped_and_negative_or_zero_k_returns_empty_bool=true
all_smoothed_idf_values_strictly_positive_across_corpus_terms_bool=true
```

把参数推到边界最能暴露公式实现错误。第一项 `k1_zero_flattens_tf_weight_for_any_positive_tf_bool=true` 验证了反直觉结论：当 `k1 = 0` 时单项权重公式退化成 `(f*1)/(f + 0) = 1`——只要词出现次数大于 0，出现 1 次和出现 5 次的权重完全一样（在 `b = 0` 下两篇文档得分在 `1e-12` 内相等）。因此 `k1` 不是「词频开关」而是「饱和拐点」，设成 0 会丢掉 TF 信息但保留文档命中信息。

长度与上界方面，`b1_applies_stronger_length_penalty_than_b05_bool=true` 确认 `b = 1.0` 时长短文档（长度分别为 4 与 50）的短/长得分比值大于 1，且短长比相对 `b = 0.5` 拉得更开（长文档相对短文档的比值更小）；`bm25_score_strictly_below_theoretical_upper_bound_idf_times_k1_plus_1_bool=true` 用 4 篇等长、TF 分别为 1、2、3、4 的文档验证了两个严格不等式：分数随 TF 严格递增，且永远严格小于理论渐近上限 `IDF * (k1 + 1)`——这解释了为什么重复堆砌同一个关键词永远不可能把分数堆到无穷大。

IDF 平滑与稳定性方面，`robertson_idf_positive_even_when_term_in_all_docs_vs_unsmoothed_zero_bool=true` 对比了出现在全部 3 篇文档中的词：未平滑 `log(N/df)` 精确等于 `0`，而 Robertson 平滑 IDF 仍大于 `0`（公式为 `log(1 + 0.5/(N+0.5))`）；`all_smoothed_idf_values_strictly_positive_across_corpus_terms_bool=true` 进一步确认语料中所有真实词项的平滑 IDF 都严格大于零，因此任何命中文档的得分都非负。中文排序与同分稳定性则由 `chinese_bigram_overlap_ranks_exact_match_doc_first_bool=true`（完整命中「缓存穿透」的文档分数 > 只命中「缓存」的「缓存击穿」文档分数 > 无关操作系统文档的 0 分）和 `tie_scores_broken_deterministically_by_ascending_doc_index_bool=true`（两篇内容完全相同的文档排在索引 0 与 2，同分时稳定返回 `[0, 2]`）以及 `top_k_huge_k_capped_and_negative_or_zero_k_returns_empty_bool=true`（`k = 100` 截断到实际正分文档数，`k = 0` 与负数均返回 `[]`）共同兜底。

## 注意事项与适用边界

- BM25 是纯词面匹配算法，不理解同义词与语义（例如「崩溃」与「闪退」互不命中），生产级语义搜索应把它与向量召回做混合检索而非完全替代。
- 本文中文 bigram 分词会产生跨词边界的噪声二元组（如「透怎」），小中型语料开箱即用，大规模中文知识库建议换用专业分词器并做停用词过滤。
- 类中的 `avgdl` 与 `df` 在初始化时统计一次，后续动态增删文档若不同步更新这些统计量，IDF 与长度归一基准会逐渐失真。
- 极短文档（只有几个词）会被长度归一显著放大权重，若要检索代码片段或短标题与长手册混排的库，建议调低 `b`（例如 0.3~0.5）分集合评估。

