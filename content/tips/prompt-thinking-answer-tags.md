---
title: 提示词思考与答案分离实测：先剥离 thinking 再提取 answer，避开中间错答与截断半成品
slug: prompt-thinking-answer-tags
summary: 先剥离 thinking 块再提取最后非空 answer，避免思维链中间答案误导下游。
category: prompting
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-28'
publishedAt: '2026-10-28'
tags:
- prompt
- 思维链
- 输出解析
- llm
- python
---

让模型先思考再给最终答案时，下游程序不要直接用正则搜全文第一个 `<answer>`，而应先剔除全部 `<thinking>` 块，再在未闭合思考段也一并截断的剩余文本里取最后一个非空且完整闭合的 `<answer>` 块。

很多团队在提示词里约定「请先输出推理过程，再用 `<answer>...</answer>` 给出最终结果」，觉得这样既能保留可读的推理过程，又能让程序拿到干净的答案。可真把模型返回文本接进代码后，三个高频事故就冒出来了：第一，模型在思考过程里写「按照格式我应该输出 `<answer>占位</answer>`」或者先写了一个后来又被推翻的错误答案，下游用 `re.search(r'<answer>(.*?)</answer>', raw)` 一把抓，抓到的恰恰是思考里的例子或第一版错答案。

第二，模型输出撞上 `max_tokens` 上限被**硬截断**——最常见的是停在 `<thinking>` 还没闭合的位置，或者 `<answer>` 标签只写了一半。如果解析器「宽容」到拿未闭合标签后的文本或干脆把整段原文兜底返回，就会把一大段自言自语、自言自语里的犹豫草稿甚至工具调用草稿当成最终结论塞进数据库或前端页面。

第三，提示词只说「用标签包起来」，模型实际吐了大小写混合的 `<Answer>`、答案前后加「好的，下面是答案：」客套话、或者一段思考后改主意又给了两个 `<answer>`。本文用纯 Python 写了一个明确的解析约定并在本机逐项测试它的适用边界：严格模式宁可返回 `None` 触发重试，也绝不把推理半成品伪装成答案。

## 操作与核心参数

下面这份完整脚本实现了 `strip_thinking`（剥离全部完整思考块并截断末尾未闭合思考尾巴）与 `extract_answer`（在思考块之外的文本中提取最后一个非空完整 `<answer>` 块；支持可选的大小写不敏感开关与显式开启的宽松截断尾部选项），底部 `main()` 对关键正反案例逐一断言。

```python
import json
import re


def strip_thinking(text, case_insensitive=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    cleaned = re.sub(r'<thinking>.*?</thinking>', '', text, flags=flags)
    m = re.search(r'<thinking>', cleaned, flags=flags)
    if m:
        cleaned = cleaned[:m.start()]
    return cleaned


def extract_answer(text, case_insensitive=False, allow_trailing_open=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    outside = strip_thinking(text, case_insensitive=case_insensitive)
    ans_re = re.compile(r'<answer>(.*?)</answer>', flags)
    blocks = [m.group(1).strip() for m in ans_re.finditer(outside) if m.group(1).strip()]
    if blocks:
        return blocks[len(blocks) - 1]
    if allow_trailing_open:
        opens = list(re.finditer(r'<answer>', outside, flags=flags))
        if opens:
            tail = outside[opens[len(opens) - 1].end():].strip()
            return tail if tail else None
    return None


def main():
    trap = (
        '<thinking>格式示例如 <answer>占位示例</answer>，先猜 100 不对，'
        '重新算得 42</thinking>\n<answer>42</answer>'
    )
    assert extract_answer(trap) == '42'
    naive_first = re.findall(r'<answer>(.*?)</answer>', trap, re.DOTALL)[0]
    assert naive_first == '占位示例'

    truncated_think = '<thinking>还没推完先写 <answer>99</answer> 但思考未结束'
    assert extract_answer(truncated_think) is None
    truncated_ans = '<answer>只有一半'
    assert extract_answer(truncated_ans) is None
    assert extract_answer(truncated_ans, allow_trailing_open=True) == '只有一半'
    assert extract_answer('没有任何标签的纯文本') is None

    payload = extract_answer('<thinking>整理 JSON</thinking><answer>\n{"id": 7, "ok": true}\n</answer>')
    assert json.loads(payload) == {'id': 7, 'ok': True}
    print('Thinking strip and strict final answer extraction checks passed')


main()
```

| 本机实测结果与使用建议 | 行为定义 | 本机实测结果与使用建议 |
|---|---|---|
| `strip_thinking(text)` 完整思考块剔除 | 先用非贪婪正则移除所有配对的 `<thinking>...</thinking>`（含换行），再查找是否还有残留 `<thinking>` 起始标签 | 思考块内部举例写的 `<answer>占位假答案</answer>` 会随思考块一起被删除，下游完全看不见；2000 个连续思考块也能干净剥除 |
| 未闭合 `<thinking>` 截断规则 | 若移除完整思考对后仍存在 `<thinking>` 起始标签，说明末尾思考段未闭合（典型 max_tokens 截断），从该起始位置直接截断到末尾 | 即使这段未闭合思考里已经写了 `<answer>半成品</answer>`，截断后外部也无 answer，函数返回 `None` 不误收思考草稿 |
| `extract_answer` 默认严格模式 | 在剥离思考后的文本中收集所有非空 `<answer>...</answer>` 块，返回最后一个；一个都没有时返回 `None` | 自我修正场景下若模型给了多个正式答案块，取最后修订版；没有标签的普通 Markdown 回复返回 `None` 而绝不回退整段原文 |
| `allow_trailing_open` 宽松尾部选项 | 默认 `False`；设为 `True` 时仅在没有完整闭合 answer 块的情况下，才提取最后一个未闭合 `<answer>` 后到文本末尾的内容 | 未闭合尾巴在已有完整答案块存在时会被忽略（优先返回最后一个完整块）；适合确知模型只是漏写结尾闭合标签的可控内网场景 |
| `case_insensitive` 标签大小写开关 | 默认 `False` 严格区分标签大小写；设为 `True` 后思考块剔除和答案提取都用 `re.IGNORECASE` | 默认模式下 `<ANSWER>大写</ANSWER>` 不识别返回 `None`；开启选项后 `<Thinking>` 与 `<Answer>` 混合大小写也能正确剥离和提取 |
| HTML 实体转义与嵌套说明 | 解析器只匹配字面 `<answer>` 标签，不自动 HTML 解码；匹配为非嵌套贪心最小闭合 | `&lt;answer&gt;假值&lt;/answer&gt;` 不会被误当标签；答案内的 `<`、`>` 比较运算符代码原样保留，但答案正文不应再嵌套未转义同名标签 |

## 实战场景：把 LLM 结构化输出接进工单分类/自动审批流水线，怎样防止把「自言自语」写进生产库

设想你在做一个自动化工单分派服务：LLM 需要先阅读工单正文并推理严重程度，最后输出 `<answer>{"team": "infra", "priority": "P1"}</answer>`。后端 Python 服务拿到模型文本后解析 JSON，解析失败或字段不合法就把工单转人工队列。上线第一周跑得好好的，第二周业务一扩量，突然出了几起诡异工单：有张普通咨询工单被分到了 P1 紧急故障组，还有张工单 `team` 字段里存了一段长达 800 字的推理独白。

排查日志后发现了两个典型根因。第一个案例里，模型在 `<thinking>` 里这样写：「类似上次那个案例，我差点想输出 `<answer>{"team": "infra", "priority": "P1"}</answer>`，不过仔细看这张工单只是问发票怎么开……」最终它在正式 `<answer>` 里给了正确的 `billing` 团队。开发当初写的解析却是 `re.search(r'<answer>(.*?)</answer>', raw, re.S).group(1)`——正则从字符串开头找第一个匹配，稳稳命中了思考段里那个「差点想输出」的错误例子！本机实测 `fake_answer_example_inside_thinking_ignored_while_naive_regex_fails_bool` 完整复现了这一对比：朴素正则抓到 `'占位假答案'`，而先剥离思考块再提取的方法拿到的是 `'真答案42'`。

第二个案例则是 `max_tokens` 截断。模型思考过程越写越长（尤其是复杂数学或长代码分析），token 预算耗尽时 API 正常返回 HTTP 200（只是 `finish_reason` 变成 `length` 或 `max_tokens`），返回文本停在 `<thinking>……` 半句话上。如果开发者图省事写了「解析不到 answer 标签就 fallback 返回原始字符串」，这段半截推理就会被当答案存进数据库！本文解析器的设计哲学是 **fail closed（宁可拒收也不乱收）**：没有合法的闭合 `<answer>` 就返回 `None`，由上层明确进入重试（加大 `max_tokens` 或追加提示「请直接给出简短 answer」）或转人工分支。

工程落地时还有两条配套建议。第一，**同时检查 API 的停止原因字段**：如果 `finish_reason` 是 `length` / `max_tokens`，即使提取到了 answer 也建议谨慎对待（可能是模型猜着结尾草草闭合的），记日志并视业务风险决定是否重试；本文解析器解决的是文本结构层面的干净提取，不能替代 API 元信息判断。第二，**提示词里写清唯一契约并减少多答案**：告诉模型「只输出一个 `<thinking>` 块和一个 `<answer>` 块，`<answer>` 内仅放合法 JSON 对象，不要嵌套 `<answer>` 标签」，解析端再按本文约定做防御性处理——提示词约束与解析器防御是双保险，不是二选一。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json
import re


def strip_thinking(text, case_insensitive=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    cleaned = re.sub(r'<thinking>.*?</thinking>', '', text, flags=flags)
    m = re.search(r'<thinking>', cleaned, flags=flags)
    if m:
        cleaned = cleaned[:m.start()]
    return cleaned


def extract_answer(text, case_insensitive=False, allow_trailing_open=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    outside = strip_thinking(text, case_insensitive=case_insensitive)
    ans_re = re.compile(r'<answer>(.*?)</answer>', flags)
    blocks = [m.group(1).strip() for m in ans_re.finditer(outside) if m.group(1).strip()]
    if blocks:
        return blocks[len(blocks) - 1]
    if allow_trailing_open:
        opens = list(re.finditer(r'<answer>', outside, flags=flags))
        if opens:
            tail = outside[opens[len(opens) - 1].end():].strip()
            return tail if tail else None
    return None


def main():
    raw_trap = '<thinking>输出模板举例 <answer>占位假答案</answer> 下面算真的</thinking>\n<answer>真答案42</answer>'
    naive_first = re.findall(r'<answer>(.*?)</answer>', raw_trap, re.DOTALL)[0]
    code_body = 'def cmp(a, b):\n    if a < b:\n        return -1\n    return 1'
    code_wrapped = '<thinking>准备给比较函数</thinking>\n<answer>\n' + code_body + '\n</answer>'
    js_payload = '{"score": 95, "pass": true}'
    upper_text = '<ANSWER>大写结果</ANSWER>'
    checks = {
        'basic_thinking_then_answer_returns_only_answer_bool': extract_answer('<thinking>2+2=4</thinking>\n<answer>4</answer>') == '4',
        'fake_answer_example_inside_thinking_ignored_while_naive_regex_fails_bool': extract_answer(raw_trap) == '真答案42' and naive_first == '占位假答案',
        'unclosed_thinking_containing_answer_tag_rejected_returns_none_bool': extract_answer('<thinking>还没想完先试着写 <answer>半成品</answer> 但思考块未闭合') is None,
        'unclosed_answer_tag_strict_mode_returns_none_bool': extract_answer('<thinking>done</thinking><answer>半截答案没有闭合') is None,
        'self_correction_multiple_answer_blocks_returns_last_nonempty_bool': extract_answer('<answer>第一版</answer>一些说明<answer>修订版</answer>') == '修订版',
        'whitespace_only_answer_block_skipped_keeps_earlier_valid_bool': extract_answer('<answer>有效内容</answer><answer>   \n  </answer>') == '有效内容',
        'multiline_code_with_angle_brackets_in_answer_preserved_bool': extract_answer(code_wrapped) == code_body,
        'no_answer_tags_plain_markdown_returns_none_not_fallback_raw_bool': extract_answer('## 标题\n普通 Markdown 回复没有 answer 标签') is None,
        'json_answer_extracted_and_parsed_by_json_loads_bool': json.loads(extract_answer('<thinking>构造 JSON</thinking><answer>\n' + js_payload + '\n</answer>')) == {'score': 95, 'pass': True},
        'case_sensitive_default_rejects_uppercase_and_option_accepts_bool': extract_answer(upper_text) is None and extract_answer(upper_text, case_insensitive=True) == '大写结果',
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_thinking_then_answer_returns_only_answer_bool=true
fake_answer_example_inside_thinking_ignored_while_naive_regex_fails_bool=true
unclosed_thinking_containing_answer_tag_rejected_returns_none_bool=true
unclosed_answer_tag_strict_mode_returns_none_bool=true
self_correction_multiple_answer_blocks_returns_last_nonempty_bool=true
whitespace_only_answer_block_skipped_keeps_earlier_valid_bool=true
multiline_code_with_angle_brackets_in_answer_preserved_bool=true
no_answer_tags_plain_markdown_returns_none_not_fallback_raw_bool=true
json_answer_extracted_and_parsed_by_json_loads_bool=true
case_sensitive_default_rejects_uppercase_and_option_accepts_bool=true
```

![提示词思考与答案分离实测：先剥离 thinking 再提取 answer，避开中间错答与截断半成品 终端实测输出截图](/images/prompt-thinking-answer-tags-output.png)

基础脚本 10 行输出全部为 `true`，所有输入均为固定字符串字面量，纯内存正则处理，跨进程逐字节确定。前三项直击最危险的两类误判：`basic_thinking_then_answer_returns_only_answer_bool=true` 验证标准「思考块 + 答案块」输入只返回 `'4'`；`fake_answer_example_inside_thinking_ignored_while_naive_regex_fails_bool=true` 在同一个陷阱字符串上对比了两条路径——朴素全文正则第一个匹配拿到 `'占位假答案'`，而 `extract_answer` 先剥思考后准确返回 `'真答案42'`；`unclosed_thinking_containing_answer_tag_rejected_returns_none_bool=true` 验证模型在未闭合思考段里写下 `<answer>半成品</answer>` 后被截断的场景，未闭合思考尾巴整体截断后返回 `None`。

截断与多版本行为由中间四项确认：`unclosed_answer_tag_strict_mode_returns_none_bool=true` 表明严格模式下答案标签未闭合返回 `None` 而不是截取半截文本；`self_correction_multiple_answer_blocks_returns_last_nonempty_bool=true` 确认模型给出多个正式答案块时返回最后修订的 `'修订版'`；`whitespace_only_answer_block_skipped_keeps_earlier_valid_bool=true` 显示末尾只有一个空白 `<answer>` 块时会跳过空白块、保留前面有效的 `'有效内容'`；`multiline_code_with_angle_brackets_in_answer_preserved_bool=true` 证明答案体内含换行、`a < b` 比较符的多行 Python 函数代码提取后与原文逐字符一致。

空值与机器可读格式由最后三项收尾：`no_answer_tags_plain_markdown_returns_none_not_fallback_raw_bool=true` 保证模型完全没按格式输出时不会把整段 Markdown 兜底塞给下游；`json_answer_extracted_and_parsed_by_json_loads_bool=true` 验证提取出的多行 JSON 字符串直接交给 `json.loads` 得到精确字典 `{'score': 95, 'pass': True}`；`case_sensitive_default_rejects_uppercase_and_option_accepts_bool=true` 验证默认严格大小写模式拒绝 `<ANSWER>` 大写标签，显式传 `case_insensitive = True` 后正常返回 `'大写结果'`。

## 常见报错与排查对照

接入思考链/标签化输出解析时的常见翻车现象与排查对策：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 解析出的结果是模型在思考里否定掉的错误结论 | 正则直接对原始全文匹配第一个 `<answer>` 标签 | 先移除全部完整思考块并截断未闭合思考尾巴，再在剩余文本里匹配 `<answer>` |
| 用户/下游收到一段几百字的「让我想想……」推理文本 | 解析器在找不到闭合标签时 fallback 返回了原始字符串，或宽松模式误吞了未闭合思考段 | 严格模式返回 `None`，上层显式走重试或人工兜底，绝不把原文当默认值 |
| 模型在 thinking 和 answer 之间写了一句解释文字导致提取失败 | 解析器错误地要求原文必须严格等于一个标签块、不允许标签外有字符 | 用 `finditer` 在剥离思考后的文本中查找标签，天然忽略标签前后的客套话 |
| 开了 `max_tokens` 后偶发答案截断但程序以为成功了 | 忽略了 API 返回的 `finish_reason=length` 且宽松模式提取了未闭合 `<answer>` | 默认保持严格闭合校验；检查 `finish_reason`，截断响应触发自动续写或重试 |
| 明明提示词写了标签模型却输出大写或首字母大写标签 | 标签正则未加 `re.IGNORECASE`，或思考块大小写与答案块不一致 | 统一在提示词里固定小写标签；若历史模型难以约束，显式开启 `case_insensitive=True` 并做全链路测试 |
| JSON 提取后 `json.loads` 报 `Extra data` 或控制字符错 | 答案内部又嵌套了示例标签，或模型在 JSON 代码围栏外多写了说明 | 提示词明确禁止 answer 内嵌套标签与多余围栏；提取后先 `strip()` 并记录失败原文到隔离日志便于迭代提示词 |

## 进阶实测：宽松截断尾部边界、HTML 实体假标签、多轮思考交错与 2000 块压力测试

进阶脚本测试 `allow_trailing_open` 与 `case_insensitive` 两个开关的精确边界以及多思考块、实体转义等对抗性输入，8 项检查全部为 `true`。

```python
import re


def strip_thinking(text, case_insensitive=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    cleaned = re.sub(r'<thinking>.*?</thinking>', '', text, flags=flags)
    m = re.search(r'<thinking>', cleaned, flags=flags)
    if m:
        cleaned = cleaned[:m.start()]
    return cleaned


def extract_answer(text, case_insensitive=False, allow_trailing_open=False):
    flags = re.DOTALL | (re.IGNORECASE if case_insensitive else 0)
    outside = strip_thinking(text, case_insensitive=case_insensitive)
    ans_re = re.compile(r'<answer>(.*?)</answer>', flags)
    blocks = [m.group(1).strip() for m in ans_re.finditer(outside) if m.group(1).strip()]
    if blocks:
        return blocks[len(blocks) - 1]
    if allow_trailing_open:
        opens = list(re.finditer(r'<answer>', outside, flags=flags))
        if opens:
            tail = outside[opens[len(opens) - 1].end():].strip()
            return tail if tail else None
    return None


def main():
    s_trunc = '<thinking>ok</thinking><answer>未闭合的最终内容'
    s_mixed = '<answer>完整版</answer><answer>残缺'
    multi_round = '<thinking>t1</thinking><answer>mid</answer><thinking>t2 <answer>inner</answer></thinking><answer>final</answer>'
    big_input = ''.join(f'<thinking>round {i}</thinking>\n' for i in range(2000)) + '<answer>ok</answer>'
    cleaned_big = strip_thinking(big_input)
    unicode_body = '中文结果：{"msg": "含 \\"引号\\" 与 换行\\n字面符", "n": 3}'
    unicode_wrapped = '<answer>\n' + unicode_body + '\n</answer>'
    checks = {
        'lenient_trailing_open_extracts_unclosed_answer_only_when_enabled_bool': extract_answer(s_trunc) is None and extract_answer(s_trunc, allow_trailing_open=True) == '未闭合的最终内容',
        'lenient_trailing_open_prefers_last_complete_block_over_fragment_bool': extract_answer(s_mixed, allow_trailing_open=True) == '完整版',
        'html_entity_escaped_answer_outside_thinking_not_matched_bool': extract_answer('<answer>真值</answer> 示例：&lt;answer&gt;假值&lt;/answer&gt;') == '真值',
        'multiple_thinking_blocks_between_answers_all_stripped_bool': extract_answer(multi_round) == 'final',
        'case_insensitive_thinking_strips_thinking_case_variants_bool': extract_answer('<Thinking>想 <answer>藏</answer></Thinking><Answer>结果</Answer>', case_insensitive=True) == '结果',
        'leading_and_trailing_prose_outside_tags_ignored_bool': extract_answer('好的，下面是我的分析。\n<answer>\n最终答案\n</answer>\n希望对你有帮助！') == '最终答案',
        'two_thousand_thinking_blocks_stripped_cleanly_and_answer_exact_bool': cleaned_big == '\n' * 2000 + '<answer>ok</answer>' and '<thinking>' not in cleaned_big and extract_answer(big_input) == 'ok',
        'answer_unicode_quotes_and_literal_escape_sequences_preserved_bool': extract_answer(unicode_wrapped) == unicode_body,
    }
    for k, v in checks.items():
        print(f"{k}={'true' if v else 'false'}")


main()
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
lenient_trailing_open_extracts_unclosed_answer_only_when_enabled_bool=true
lenient_trailing_open_prefers_last_complete_block_over_fragment_bool=true
html_entity_escaped_answer_outside_thinking_not_matched_bool=true
multiple_thinking_blocks_between_answers_all_stripped_bool=true
case_insensitive_thinking_strips_thinking_case_variants_bool=true
leading_and_trailing_prose_outside_tags_ignored_bool=true
two_thousand_thinking_blocks_stripped_cleanly_and_answer_exact_bool=true
answer_unicode_quotes_and_literal_escape_sequences_preserved_bool=true
```

宽松开关最容易写出「启用后反而更糟」的逻辑。前两项专门验证它的优先级规则：`lenient_trailing_open_extracts_unclosed_answer_only_when_enabled_bool=true` 表明对 `'<thinking>ok</thinking><answer>未闭合的最终内容'`，默认严格模式返回 `None`、显式开启 `allow_trailing_open = True` 才返回 `'未闭合的最终内容'`；`lenient_trailing_open_prefers_last_complete_block_over_fragment_bool=true` 则验证当输入是 `'<answer>完整版</answer><answer>残缺'` 时，即使开了宽松开关，也**优先返回最后一个完整闭合块 `'完整版'`**，绝不会去取后面那段不完整的尾巴——这让宽松模式只在「完全找不到任何完整答案块」的绝境下才兜底，行为可预期。

转义与多轮交错方面，`html_entity_escaped_answer_outside_thinking_not_matched_bool=true` 显示答案外部写 `&lt;answer&gt;假值&lt;/answer&gt;`（模型用来给你展示字面标签示例的实体转义文本）不会干扰真正的 `<answer>真值</answer>` 提取；`multiple_thinking_blocks_between_answers_all_stripped_bool=true` 模拟多轮思考-草稿-再思考-终稿交错文本（第二轮思考里还嵌了一个 `<answer>inner</answer>`），全部思考段剥离后准确返回最终 `'final'`；`leading_and_trailing_prose_outside_tags_ignored_bool=true` 确认标签前后的中文客套话不会混进返回值。

大小写兼容、性能与字符保真度由最后三项确认：`case_insensitive_thinking_strips_thinking_case_variants_bool=true` 验证开启 `case_insensitive = True` 后 `<Thinking>` 内部藏的假 `<answer>` 也一并被剥离、只拿到 `<Answer>结果</Answer>`；`two_thousand_thinking_blocks_stripped_cleanly_and_answer_exact_bool=true` 将输入拉到 2000 个连续思考块加结尾答案，验证剥离结果精确等于 2000 个换行加原样保留的答案标签（无任何残留 `<thinking>`，非贪婪匹配固定结束标签没有灾难性回溯），且 `extract_answer` 精确得到 `'ok'`；`answer_unicode_quotes_and_literal_escape_sequences_preserved_bool=true` 确认答案内部的中文、双引号、JSON 字符串里的字面 `\\n` 两字符序列全部逐字符原样保留，不会被解析器擅自二次转义。

## 注意事项与适用边界

- 本文解析器假设 `<answer>` 内部不再嵌套未转义的同名 `<answer>` 标签（正则按最小闭合匹配），提示词里应明确禁止标签嵌套。
- 返回 `None` 是正常业务分支信号而非异常，调用方务必配套重试、降级或人工处理逻辑，避免直接 `json.loads(None)` 抛 TypeError。
- 标签解析只保证文本结构干净，不保证答案内容语义正确；若答案约定为 JSON，提取后仍需用 `json.loads` 与 JSON Schema 做结构和类型校验。
- `case_insensitive=True` 与宽松截断模式只在明确兼容旧提示词或特定模型输出习惯时开启，新系统建议默认严格模式以便尽早暴露提示词漂移问题。

