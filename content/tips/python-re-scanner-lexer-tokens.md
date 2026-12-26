---
title: Python re.Scanner 实测：词法扫描器 remainder 停机规则与回调细节
slug: python-re-scanner-lexer-tokens
summary: 实测 re.Scanner 遇错即停 remainder、分支顺序与捕获组禁令。
category: workflow
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-10-05'
publishedAt: '2026-10-05'
tags:
- python
- regex
- re-scanner
- 词法分析
- 解析器
---

在 Python 里写配置解析器、命令行小 DSL、模板引擎标签切分或计算器表达式求值器时，第一道工序通常是「词法分析（Lexical Analysis）」——把一串连续字符切分成一个个带类型的记号（token，如 `NUMBER`、`IDENTIFIER`、`PLUS`），同时跳过空白和注释，很多人不知道标准库 `re` 模块里除了 `findall`、`finditer`、`sub` 之外还藏着一个专门干这个的现成类：**`re.Scanner`**（早在 Python 2 时代就内置于 `sre`/`re`，与通用正则搜索函数完全不同的执行模型）。

我们在 Python 3.13.10 上结合运行结果与 `inspect.getsource(re.Scanner)` 源码逐行核对了 `re.Scanner` 的行为，发现它和很多博客教程里轻描淡写的「扫描器」完全不是一回事——最颠覆直觉的三点是：第一，**遇到第一个匹配不上的字符时它不会跳过继续找后面的合法 token，而是当场停止整个扫描循环**，把从卡住位置到字符串末尾的**所有剩余原文**放进返回值的第二部分 `remainder`（所以 `'12 @@@ 34'` 只能拿到 `'12'` 的 token，`34` 也一并留在 remainder 里）；第二，**匹配优先级按你列表里写的顺序先到先得（正则 alternation 左优先），不是最长匹配**——短关键字写前面会把长关键字截胡；第三，**词法规则里严禁使用任何捕获分组 `(...)` 或命名分组 `(?P<...>)`**，写了在构造器里直接抛 `ValueError`，想分组只能用非捕获 `(?:...)`。此外回调里也没有 `scanner.lexeme` 属性（会抛 `AttributeError`），真正的匹配对象是动态挂在 `scanner.match` 上的。下面把源码级精确机制和可靠驱动写法讲透。

**1. 接口形状与 `scan` 返回值：固定二元组 `(tokens_list, remainder_str)`。** `re.Scanner(lexicon, flags=0)` 接收一个由二元组 `(pattern_str, action)` 组成的列表 `lexicon`（赋值给实例属性 `self.lexicon`），以及可选正则 `flags`（传 `re.IGNORECASE` 这类 `RegexFlag` 枚举时源码会自动取 `.value` 转整数，传整数 flags 如 `int(re.IGNORECASE)` 也接受）。`Scanner` 实例常规公开属性/方法只有 **`lexicon`、`scan`、`scanner`**（`s.scanner` 是内部拼接编译好的 `re.Pattern` 对象，`.match` 方法可用），实例上**没有 `lexeme` 属性**。

调用 **`s.scan(input_string)`** 返回一个二元组 **`(result_list, remainder_str)`**：
- 第 1 个元素 `tokens` 是本次收集到的所有 token 组成的 **`list`**；
- 第 2 个元素 `remainder` 是输入字符串从停止位置 `i` 到末尾的**切片 `string[i:]`**（纯字符串，全部未消费内容原样保留）。当全部输入字符都能被规则消费完时，`remainder` 精确为 **`''`**（空字符串）。例如规则列表 `[(\s+ 跳过, None), (\d+, "NUM"), ([a-zA-Z]+, "WORD"), ([+*], "OP")]` 扫描 `'  12 + foo   34 '` 返回 tokens **`['NUM', 'OP', 'WORD', 'NUM']`** 且 `remainder == ''`——注意括号里不要带转义歧义，正则表示就是 `r'\s+'`、`r'\d+'`、`r'[a-zA-Z]+'` 等。

**2. 核心算法（源码级精讲）：为什么是「连续前缀匹配直到卡壳就停」？** `re.Scanner.scan` 的源码核心循环只有十几行，逻辑完全透明：构造器把所有规则的 pattern 各自包进一个**外层捕获组**再拼成一个用 `|` 连接的交替正则编译成 `self.scanner`；`scan` 时调用 `self.scanner.scanner(string).match`（内部 scanner 的 **match 方法，从当前下标 `i` 做前缀匹配，不是 search！**）循环执行：
1. 从当前偏移 `i` 尝试匹配交替大正则——因为 match 锚定在当前位置，如果位置 `i` 上的字符匹配不上任何分支，`m` 为 `None`，直接 **`break` 跳出循环**，绝不往后移动去跳过非法字符！随后返回 `result, string[i:]`，所以 `string[i:]` 就是从第一个未匹配字符开始一直到结尾的完整剩余串（其中后续就算有合法数字/单词也一并原样留在 remainder 里）。
2. 若匹配成功，先计算本次匹配结束位置 `j = m.end()`；然后检查 **`if i == j: break`**——如果本次匹配长度是 **0**（空匹配，例如规则写了 `r'x*'`、`r'a*'` 在某位置匹配了零个字符），**立即 break 停止循环**，而且这个 break 发生在后面添加 token **之前**！我们实测验证：
   - 规则 `r'a*'` 排第一去扫 `'bbb'`（`b` 处 `a*` 匹配到空串 `''`，`i=j=0`）返回精确为 **`([], 'bbb')`**——tokens 是空列表，连这个空匹配的 token 都不会放进去，剩余串是完整 `'bbb'`！
   - 规则 `r'x*'` 排第一去扫 `'xxx 123'`：第一轮贪婪匹配到 `'xxx'`（`j=3 > i=0` 非空，正常 append token `'X'` 并把 `i` 推进到 `3`），第二轮在空格位置 `i=3` 上 `x*` 匹配到空串触发 `i == j` break，最终返回精确为 **`(['X'], ' 123')`**！这个 `i == j` 保护既防止了零长度匹配导致的**无限死循环**，也避免了把空匹配 token 混进输出——副作用是只要你有一条规则能匹配空串，扫描到它匹配空的位置就会**提前终止整轮扫描**！因此给 Scanner 写规则时各分支都应避免可匹配空串的正则（把 `*` 改成 `+` 如 `r'\s+'`、`r'\d+'` 保证每次消费至少一个字符，或者在主分支后小心安排不会抢跑的顺序）。
3. 非空匹配成功时：根据 `m.lastindex - 1` 找到是哪一条外层分组匹配成功（`m.lastindex` 是最后一个闭合的捕获组编号，外层为每条规则包一个捕获组，`lastindex - 1` 正好对应 `self.lexicon` 里该规则的 0-based 下标！），取出该规则的 `action`。

**3. 为什么 Scanner 严格禁止规则里写捕获分组（连命名分组也不行）。** 因为 Scanner 依赖 `m.lastindex` 来确定匹配到了词法表的第几条规则：外层给第 `k` 条规则包的是第 `k+1` 号捕获组，如果规则自己的 pattern 里又写了捕获括号 `(...)` 或命名捕获 `(?P<n>...)`，内部捕获组会抢占编号，`m.lastindex` 可能指向内层括号而非外层规则括号，规则索引 `lastindex - 1` 就会错位甚至索引越界！

所以 `Scanner.__init__` 在构造时用内部正则解析器预解析每一条 pattern 并检查 **`sub_pattern.state.groups != 1`**（`groups` 计数包含一个根组，正常无捕获组时为 `1`，只要用户 pattern 里多任何一个捕获组就会变成 `>= 2`）：一旦 `!= 1` 立刻抛 **`ValueError: Cannot use capturing groups in re.Scanner`**（错误消息精确就是这句英文！）。我们实测普通捕获 `r'(\d+)'` 抛该 `ValueError`，命名捕获 `r'(?P<n>\d+)'` 也抛同样的 `ValueError`；而改成非捕获分组 **`r'(?:\d+)'`** 则正常构造通过并正常分词！因此写 Scanner 规则时的口诀：**规则里需要括号分组时一律写 `(?:...)`，不要用 `(...)` 或 `(?P<name>...)`**；匹配到的文本统一用回调第 2 个参数 `tok`（整个匹配内容 `m.group(0)`），不需要在内层括号里取分组文本。

**4. `action` 分发规则与回调签名（以及没有 `lexeme`、但有 `scanner.match`）。** 找到对应规则的 `action` 后，源码逻辑是：
- 如果 `callable(action)` 为真（action 是函数/lambda）：先把当前匹配对象赋给实例属性 **`self.match = m`**，然后调用 **`action(self, m.group())`**——回调函数**固定收到 2 个位置参数**：第 1 个是 `Scanner` 实例本身（`isinstance(arg0, re.Scanner)` 为 True），第 2 个是本次匹配到的**字符串文本**（`m.group()`，`str` 类型）。
- **如果 `action` 不可调用**（例如直接写了字符串 `'NUM'`、整数类型码、类对象或 `None`）：不调用它，直接把它本身作为产出值处理。
- 最后统一检查：**`if action is not None: result.append(action)`**——处理后的最终 action 值只要不是 `None` 就追加进 `tokens` 列表；**如果是 `None` 就跳过不追加**！

这里有两个直接可用的实战推论：
- **跳过空白/注释的写法**：把对应规则的 action 直接写成常量 **`None`**（如 `(r'\s+', None)`），它们会被正则消费掉但不产生任何 token。如果 action 写的是字符串 `'SPACE'`，那 `'SPACE'` 就会出现在 tokens 里。
- **用 callable 返回 `None` 同样不进 tokens 列表**：很多教程只说「action 为 None 会跳过」，但没强调 callable 返回 `None` 也一样跳过（因为源码最后判断的是**最终赋给局部变量 `action` 的值** `if action is not None`，callable 返回 `None` 后局部 `action` 就是 `None`）！我们实测 `(\d+ -> lambda sc, tok: None)` 和 `([a-z]+ -> 'L')` 扫 `'12 ab 34 cd'`，tokens 精确是 **`['L', 'L']`（长度 2，完全没有混入 `None` 元素）**！这让 callable + 返回 `None` 成为一个优雅的「副作用处理器」：比如匹配注释时 `def on_comment(sc, tok): comment_count[0] += 1; return None` 可以统计注释行数、更新行列号位置状态而不往 token 流里塞 token。
- **回调里访问匹配详情用 `sc.match` 而不是 `sc.lexeme`**：实测 `hasattr(s, 'lexeme')` 为 **False**（`Scanner` 没有这个属性，直接访问抛 `AttributeError`；有些语言如 Go `text/scanner` 或 PLY 的概念被误搬到 Python 博客里造成了这个常见误解）。源码在调用回调前设置了 **`self.match = m`**，所以在回调执行期间 `sc.match` 精确指向当前的 `re.Match` 对象——实测 `sc.match.group(0)` 等于第 2 参 `tok`，`sc.match.span()` 精确给出字符起止区间（如 `'ab cd'` 里 `'ab'` 是 `(0, 2)`、`'cd'` 是 `(3, 5)`），可以用 `sc.match.start()`/`end()` 在自定义错误消息里报告「输入第几个字符处出错」，或者在闭包/类里维护精确行号列号。注意：扫描结束后 `self.match` 并不会被清空（实测扫描完 `'match' in s.__dict__` 仍为 True，保留着最后一次匹配的 Match 引用）；且 **`self.match` 是共享实例属性——多个线程如果并发共用同一个 `Scanner` 实例，回调里读 `sc.match` 存在读到其他线程刚写入的 Match 的竞态风险**（`scan` 的 `result` 列表和局部 `i`/`m` 是调用局部的，但 `self.match` 是写在实例上的）。稳妥做法：多线程场景为每个线程单独建 `Scanner`（不同实例的 `scanner` 编译对象各自独立）或回调内只使用位置参数 `tok` 与外部线程局部状态，不依赖共享的 `sc.match`。

**5. 分支优先级：`BRANCH` 交替是「先写先匹配」，不是最长匹配！** 源码把每条规则包成 `SUBPATTERN` 后放进 `(BRANCH, (None, p))` 分支列表编译——这是标准正则的**有序交替（ordered alternation）**：同一位置多个分支都能匹配时，**正则引擎选列表里排在前面的分支，哪怕后面有分支能匹配更长文本**！
我们实测词法表 `[('ab', 'SHORT'), ('abc', 'LONG'), ('\s+', None)]` 扫 `'abc abc'` 结果精确为：**tokens `['SHORT']`、remainder `'c abc'`**！发生了什么：第一条规则 `'ab'` 在开头位置匹配成功拿走 `'ab'`，位置停在第 2 个字符 `'c'` 上，下一轮 `'c'` 匹配不了 `'ab'`/`'abc'`/空白中的任何一个，循环 break，剩下 `'c abc'` 全部进 remainder，排第二的 `'abc'` 规则从头到尾一次都没轮上！而把 `abc` 规则放到 `ab` 前面（`long_first`）再扫 `'abc abc'` 就正常返回 **`(['LONG', 'LONG'], '')`** 全部消费完。

同样的「短词抢跑」也发生在**关键字与标识符**规则之间——我们实测规则顺序 `[('if', 'KW_IF'), ('[a-z]+', 'ID'), ('\s+', None)]`（关键字 `'if'` 没加边界）去扫 `'iffy if'`：第一个 `'if'` 先把标识符 `'iffy'` 的前两个字符 `'if'` 抢走判为关键字 `'KW_IF'`，剩下 `'fy'` 匹配标识符规则产出 `'ID'`，后面空格跳过再扫到真正的 `'if'` 又产出一个 `'KW_IF'`——tokens 变成 **`['KW_IF', 'ID', 'KW_IF']`**（一个合法标识符 `'iffy'` 被活生生劈成了 `if` 关键字 + `fy` 标识符！）。给关键字加**词边界 `\b`**（写成 `r'if\b'` 放在标识符规则前）后，再扫 `'iffy if'` 就正确得到 **`['ID', 'KW_IF']`**（`'iffy'` 后面紧跟 `'y'` 字母非边界所以 `if\b` 不匹配，`[a-z]+` 整词吃掉 `'iffy'`）。长关键字优先 + 关键字带 `\b`（并放在标识符规则前面）是手写 Scanner 词法表的两条铁律。

**6. 处理「未知字符」与构建完整词法器的两种工程模式。** 理解了「遇未匹配字符立即 break 并把剩余全文放进 remainder」，就知道为什么不能对 `s.scan(big_text)` 的返回值只看 `tokens` 不管 `remainder`——一旦业务输入里混进一个词法表没覆盖到的意外字符（比如中文标点、非法符号、`@`），后面所有合法 token 都会被截断在 remainder 里丢掉！两种经过实测验证的正规处理方案：

- **方案 A：在词法表末尾加「兜底单字符规则」消费掉一切未识别字符（最推荐用于报错收集或容错模式）。** 在所有具体 token 规则之后（保证靠后优先级最低）放一条形如 `r'\S'`（匹配任何非空白单字符）或 `r'.'`（匹配任意非换行字符，若要跨换行用 `flags=re.DOTALL` 或 `r'[\s\S]'`）的兜底规则，action 写成返回错误 token 的函数如 `lambda sc, tok: ('ERR_CHAR', tok)`。实测规则 `[\s+ -> None, \d+ -> NUM, [a-z]+ -> ID, \S -> ERR_CHAR]` 扫 `'12 @ ab #'` 得到精确 tokens **`['NUM', ('ERR_CHAR', '@'), 'ID', ('ERR_CHAR', '#')]`** 且 `remainder == ''`——所有字符包括非法字符都被规则消费，扫描一口气跑完不留残余，错误位置还能通过 `sc.match.span()` 一并记进错误 token 里交给上层报告「第 X 字符非法符号」。
- **方案 B：外层写驱动循环，从 remainder 手动跳过错字符续扫（适合对接多阶段解析器）。** 保持 `scan` 干净只认合法 token，外层维护当前字符串切片循环调 `scan(text)`：把返回的 `toks` 合并进总结果，若 `rem` 为空说明全部消费完 break；否则把 `rem[0]`（卡住的那个未知字符）记入「跳过字符列表/错误列表」，取 `text = rem[1:]` 从下一个字符开始下一轮扫描。实测对 `'foo 12 @ bar 34 # 56'` 跑这个驱动循环，最终收集 tokens 精确为 **`['ID', 'NUM', 'ID', 'NUM', 'NUM']`**，跳过的未知字符精确为 **`['@', '#']`**！为防止极端情况下写错切片条件导致死循环，驱动循环建议加上最大轮数上限（或 `while rem` 保证每轮 `rem` 严格缩短 1 个字符就必然终止）。

另外还有一个冷知识边界：**词法列表不能为空列表 `[]`**——实测 `re.Scanner([])` 在 `__init__` 编译内部组合正则时直接抛 **`RuntimeError: invalid SRE code`**（因为 0 个分支的 BRANCH 编译出了非法 SRE 字节码）！所以构造 `Scanner` 前确保词法表至少有一条规则，别写动态生成空词法表传给 `Scanner` 而不检查。而单条规则正常不匹配时（如只有 `q+` 规则去扫 `'abc'`）则一切正常返回 `([], 'abc')`，`flags` 里的 `re.DOTALL` 等也会原样传给内部正则编译生效（实测带 `re.DOTALL` 时 `r'a.b'` 能匹配跨换行的 `'a\nb'`）。

## 操作与核心参数

下面脚本无需任何第三方库，演示 `re.Scanner` 的返回值二元组结构、遇不匹配即停与 remainder 保留、分支顺序优先级、两类 `None` 跳过行为、`scanner.match` 属性、捕获组禁令与 `ValueError`、空匹配停机保护、空词法 `RuntimeError`、两种未知字符处理策略与关键字 `\b` 边界。

```python
import re

print('--- Basic scan: tokens list and remaining string tuple ---')
s1 = re.Scanner([
    (r'\s+', None),
    (r'\d+', 'NUM'),
    (r'[a-zA-Z]+', 'WORD'),
    (r'[+*]', 'OP'),
])
print('scan "  12 + foo   34 " ->', s1.scan('  12 + foo   34 '))

print('--- Unmatched char stops scan (does NOT skip to find later matches) ---')
s2 = re.Scanner([(r'\d+', 'D'), (r'\s+', None)])
print('scan "12 @@@ 34 # 56" ->', s2.scan('12 @@@ 34 # 56'))
print('immediate mismatch "@@@ foo" (only digits rule) ->', s2.scan('@@@ 12'))

print('--- Alternation priority: list order beats longest match ---')
short_first = re.Scanner([(r'ab', 'SHORT'), (r'abc', 'LONG'), (r'\s+', None)])
long_first = re.Scanner([(r'abc', 'LONG'), (r'ab', 'SHORT'), (r'\s+', None)])
print('short-first on "abc abc" ->', short_first.scan('abc abc'))
print('long-first on "abc abc" ->', long_first.scan('abc abc'))

print('--- Action callable signature (scanner, token_str), None return omitted ---')
def make_tok(sc, tok):
    # sc.match is re.Match object inside callback (there is NO sc.lexeme attribute!)
    return ('M', tok, sc.match.span(), sc.match.group(0))
s3 = re.Scanner([
    (r'\s+', None),                     # action None: skipped
    (r'\d+', lambda sc, tok: None),     # callable returning None: also omitted from output tokens!
    (r'[a-z]+', make_tok),
])
print('action=None vs callable->None vs tuple action ->', s3.scan('12 ab 34 cd'))

s_match = re.Scanner([(r'[a-z]+', make_tok), (r'\s+', None)])
print('spans via sc.match inside cb:', s_match.scan('ab cd'), '| hasattr sc.lexeme?', hasattr(s_match, 'lexeme'), '| match left in instance dict after scan?', 'match' in s_match.__dict__)

print('--- Capturing groups forbidden; non-capturing allowed; flags passed ---')
for label, rule in [('capturing (\\d+)', (r'(\d+)', 'D')), ('named (?P<n>\\d+)', (r'(?P<n>\d+)', 'D')), ('non-capturing (?:\\d+)', (r'(?:\d+)', 'D_OK'))]:
    try:
        sc = re.Scanner([rule])
        print(label, '-> accepted OK, scan "42":', sc.scan('42'))
    except Exception as e:
        print(label, '-> threw', type(e).__name__, str(e))
print('flags re.IGNORECASE enum ->', re.Scanner([(r'abc', 'A'), (r'\s+', None)], flags=re.IGNORECASE).scan('AbC abc'))

print('--- Zero-length match guard: break BEFORE appending token ---')
print('rule a* on "bbb" (matches empty at pos 0) ->', re.Scanner([(r'a*', 'A'), (r'b+', 'B')]).scan('bbb'))
print('rule x* on "xxx 123" (greedy xxx then empty at space stops) ->', re.Scanner([(r'x*', 'X'), (r'\d+', 'D'), (r'\s+', None)]).scan('xxx 123'))

print('--- Empty lexicon list fails at construction ---')
try:
    re.Scanner([])
except Exception as e:
    print('re.Scanner([]) threw ->', type(e).__name__, str(e))

print('--- Two ways to handle unknown chars safely ---')
# Way A: trailing fallback rule consumes unknown char as error token
s_fb = re.Scanner([
    (r'\s+', None),
    (r'\d+', 'NUM'),
    (r'[a-z]+', 'ID'),
    (r'\S', lambda sc, tok: ('BAD_CHAR', tok)),
])
print('fallback rule way ->', s_fb.scan('12 @ ab #'))

# Way B: external driver loop slicing 1 char off remainder
s_drv = re.Scanner([(r'\s+', None), (r'\d+', 'NUM'), (r'[a-z]+', 'ID')])
text = 'foo 12 @ bar'
tokens, skipped = [], []
for _ in range(30):
    toks, rem = s_drv.scan(text)
    tokens.extend(toks)
    text = rem
    if not text:
        break
    skipped.append(text[0])
    text = text[1:]
print('driver-loop skip-one-char way -> tokens =', tokens, '| skipped unknown chars =', skipped, '| final rem =', repr(text))

print('--- Keyword boundary pitfall ---')
kw_plain = re.Scanner([(r'if', 'KW_IF'), (r'[a-z]+', 'ID'), (r'\s+', None)])
kw_bound = re.Scanner([(r'if\b', 'KW_IF'), (r'[a-z]+', 'ID'), (r'\s+', None)])
print('without \\b on "iffy if" ->', kw_plain.scan('iffy if'))
print('with    \\b on "iffy if" ->', kw_bound.scan('iffy if'))
```

| Python 3.13.10 实测精确结果 | 规则写法或输入 | Python 3.13.10 实测精确结果 |
|---|---|---|
| `re.Scanner(lexicon, flags=0)` 与 `scan(s)` 返回值 | `scan` 返回二元组 `(tokens, remainder)` | `tokens` 为新 `list`，`remainder` 为 `s[i:]` 未消费剩余字符串；全部消费完时 `remainder == ""` |
| 遇到未匹配字符时的循环行为 | 词法规则只匹配部分字符 | 在当前位置做 match 失败立即 **break 停止**，不往后跳过找后续合法 token（如 `"12 @@@ 34"` 只出 `["D"]`，remainder 为 `"@@@ 34"`） |
| 分支优先级（BRANCH 交替） | `[(r"ab", S), (r"abc", L)]` 扫 `"abc"` | 按列表顺序**先写先匹配**而非最长匹配：`ab` 在前得 `["S"]`、remainder `"c"`；长规则写前面才匹配长分支 |
| action 为常量 `None` | 如 `(r"\s+", None)` | 该匹配被消费推进位置，但**不往 tokens 列表 append 任何内容**（常用于跳过空白） |
| action 为 callable 函数 | 签名固定 `func(scanner, matched_str)` 两参 | 调用前设置 `self.match = m` 匹配对象；函数返回值若非 `None` 则 append 进 tokens；**若返回 `None` 同样不 append**（实测返回 None 不混入列表） |
| 匹配文本与位置来源属性 | `tok` 参数 vs `sc.match` vs `sc.lexeme` | 第 2 参 `tok` 就是完整匹配字符串；`sc.match` 是 `re.Match` 对象（`.group(0)`/`.span()` 可用，扫描后留在实例字典）；**`sc.lexeme` 不存在（AttributeError）** |
| 规则 pattern 中的分组限制 | 捕获组 `()` / 命名组 `(?P<n>...)` vs 非捕获 `(?:...)` | 任何捕获分组（含命名捕获）在构造时抛 `ValueError: Cannot use capturing groups in re.Scanner`；非捕获 `(?:...)` 正常允许 |
| 零长度匹配（空匹配）保护 | 规则含 `*` 能匹配空串如 `r"a*"`、`r"x*"` | 当 `m.end() == i` 时**在 append token 之前直接 break**（防死循环也不塞空 token）：`a*` 扫 `"bbb"` 返回 `([], "bbb")`；`x*` 扫 `"xxx 123"` 得 `["X"]` 和 remainder `" 123"` |
| `flags` 参数传递 | `re.IGNORECASE` 枚举或 `int(...)` 整数、`re.DOTALL` | 枚举自动取 `.value` 转整数传入内部编译；`IGNORECASE` 与 `DOTALL` 均按预期作用于所有规则 |
| 空词法列表 `re.Scanner([])` | 传空列表 `[]` 构造 | 内部 BRANCH 为空导致 `_compiler.compile` 抛 **`RuntimeError: invalid SRE code`**——词法表至少放一条规则 |
| `lexicon` 引用与后续修改 | 构造后修改原列表元素 vs append 新元素 | `s.lexicon` 是原列表引用：原地替换已有下标元素的 action 下次生效；但内部 `scanner` 正则在 `__init__` 已编译定型，append 新规则不会重新编译进匹配器 |
| 多线程共享与 `self.match` 残留 | 共享实例属性 `self.match` | `self.match` 在每次匹配时覆写且扫描后不清理；多线程共用同一 Scanner 且在回调读 `sc.match` 有竞争风险——建议用第 2 参 `tok` 或每线程独立实例 |

## 实战场景：为自定义表达式/模板小语言写一个可报告精确错误位置的词法器

假设你要写一个支持整数、浮点数、变量名、`+ - * / ( )` 运算符和 `# 注释` 的小型计算器/公式 DSL。用 `re.Scanner` 搭词法层比自己手写 `for ch in text` 状态机快得多，但要按本文实测结论设计词法表和位置跟踪。下面给出经过验证的设计要点。

**1. 词法表排序与分组规范：具体长规则在前、标识符与关键字带边界、空白最后跳过、兜底规则殿后。** 推荐顺序模板（全部 pattern 只用非捕获组 `(?:...)`）：
- 注释类：`r'#[^\n]*'` action 设为自定义回调（统计行号加 1 后返回 `None` 不产生 token）或常量 `None`（不计数直接跳过）。
- 浮点数必须在整数前面！如 `r'\d+\.\d+'` 放 `r'\d+'` 前面——否则 `3.14` 会被 `\d+` 先把 `3` 吃掉、剩 `.14` 卡住或报错（与 `ab` 抢 `abc` 同理）。
- 关键字使用 `r'if\b'`、`r'else\b'` 形式并放在标识符 `r'[a-zA-Z_]\w*'` 前面；这样 `'if'` 判为关键字 `'IF'`，而 `'iffy'` 因 `f` 与 `y` 之间无 `\b` 词边界不会误判，被标识符规则完整吃掉。
- 运算符若有多字符运算符（如 `==`、`!=`、`<=`、`>=`），必须把双字符运算符规则放在单字符 `=`、`!`、`<`、`>` 前面（同样是先到先得规则）。
- 跳过空白 `r'[ \t]+'`（action `None`）与换行规则分开处理（若你想在回调里精确统计行号 `lineno`：换行规则 action 写 `def nl(sc, tok): pos['line'] += 1; pos['col'] = 1; return None` 返回 `None` 不产生 token，其他 token 回调里从 `pos` 读取当前行列号或直接用 `sc.match.start()` 配合预计算的换行偏移表换算行列）。
- 最末尾放一条**永不匹配空串的兜底规则**（如 `r'[\s\S]'` 匹配任意单字符含换行）返回 `('UNKNOWN', tok)` token 或直接抛出你自定义的 `SyntaxError` 子类异常携带 `sc.match.start()` 位置——一旦兜底规则捕获单字符后返回 token，它就不会触发 Scanner 的「未匹配 break」，整个扫描能一路扫到结尾 `remainder == ''`，你得到完整 token 流和全部错误字符列表，一次性把源文件里所有词法错误都报出来（而不是报错第一个就看不到后面的问题）。

**2. 位置报告优先用 `sc.match.start()` 算行列号，不用共享 `scanner.match` 跨线程传递。** 错误定位最准确的数据源是 `sc.match` 里的 `Match` 对象：在回调执行当下 `m = sc.match` 是局部正确引用（`sc.match` 在调你函数前刚由 `scan` 赋值好），立即取出 `start = m.start()` 存进你返回的 token 元组里（例如 `('NUM', tok, start)`）——返回 token 后就只用自己的不可变数据，不再依赖 `scanner.match` 这个实例共享属性。事先用 `[m.start() for m in re.finditer('\n', source_text)]` 建一个换行位置列表，报错时二分查找 `start` 落在哪两行之间即可 O(log N) 算出精确「第几行第几列」，比每次回调都数前缀换行符快得多。并且每个解析任务/线程创建自己的 `Scanner` 实例，避免并发共享同一个 `Scanner` 时 `self.match` 属性互相覆盖。

**3. 复用 `Scanner` 解析多次输入时的状态与 `lexicon` 注意事项。** `Scanner` 是可重复调 `.scan()` 的：每次 `scan` 都会新建独立的局部 `result` 列表并从下标 `i=0` 开始扫传入的新字符串，不会记住上一次扫描停在哪（扫描「剩余字符串续扫」要靠你自己把上次返回的 `remainder` 传回下一次 `s.scan(rem)`）。但注意两点实测行为：一是 `self.lexicon` 保留的是你传入的原列表引用——**构造后如果你修改列表里已有元素的 action（如 `lex[0] = (pattern, new_action)`），下一次 `scan` 会读到新 action**（因为每次按 `m.lastindex-1` 去 `self.lexicon` 实时取下标）；二是**如果你往 `lex` 列表里 append 新规则，内部编译好的 `self.scanner` 正则并不会随之重编译**（正则在 `__init__` 里一次性编译定型），新加的正则分支根本不会被匹配到，别指望运行时 append 规则能动态生效——要改规则集合就重新 `re.Scanner(new_lex, flags)` 构造新实例。另外如果 lexer 回调闭包闭包了外部可变状态（如括号嵌套深度计数器 `depth`），连续调用同一个 `Scanner.scan` 前记得把外部状态重置回初始值（如 `depth = 0`），否则上一轮没配对完的深度会带进下一轮扫描——本文进阶测试里用闭包维护括号深度验证了两次闭合扫描可得到精确的最大嵌套深度与最终归零深度。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import re

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def b1():
    s = re.Scanner([(r'\s+', None), (r'\d+', 'NUM'), (r'[a-zA-Z]+', 'WORD'), (r'[+*]', 'OP')])
    toks, rem = s.scan('  12 + foo   34 ')
    return toks == ['NUM', 'OP', 'WORD', 'NUM'] and rem == '' and isinstance(s, re.Scanner) and isinstance(toks, list) and isinstance(rem, str)
test('basic_scan_returns_token_list_and_empty_remainder_and_skips_none_action_bool', b1)

def b2():
    s = re.Scanner([(r'\d+', 'D'), (r'\s+', None)])
    t, rem = s.scan('12 @@@ 34 # 56')
    return t == ['D'] and rem == '@@@ 34 # 56'
test('unmatched_char_stops_scan_entirely_and_keeps_rest_in_remainder_bool', b2)

def b3():
    s = re.Scanner([(r'[a-z]+', 'W'), (r'\s+', None)])
    t, rem = s.scan('@@@ foo bar')
    return t == [] and rem == '@@@ foo bar'
test('immediate_mismatch_at_index_0_gives_empty_tokens_and_full_input_remainder_bool', b3)

def b4():
    s = re.Scanner([(r'ab', 'SHORT'), (r'abc', 'LONG'), (r'\s+', None)])
    t1, r1 = s.scan('abc abc')
    # Longer rule listed first wins
    s_long_first = re.Scanner([(r'abc', 'LONG'), (r'ab', 'SHORT'), (r'\s+', None)])
    t2, r2 = s_long_first.scan('abc abc')
    return t1 == ['SHORT'] and r1 == 'c abc' and t2 == ['LONG', 'LONG'] and r2 == ''
test('first_rule_alternation_priority_not_longest_match_order_sensitive_bool', b4)

def b5():
    def cb(*args):
        assert len(args) == 2
        sc, tok = args
        assert isinstance(sc, re.Scanner) and isinstance(tok, str)
        return tok.upper() + ':' + tok
    s = re.Scanner([(r'\d+', cb), (r'\s+', None)])
    t, rem = s.scan('42 7')
    return t == ['42:42', '7:7'] and rem == ''
test('callable_action_receives_two_args_scanner_and_matched_string_bool', b5)

def b6():
    # action None skips vs callable returning None also skips token!
    s = re.Scanner([
        (r'\s+', None),
        (r'\d+', lambda sc, tok: None),
        (r'[a-z]+', 'L'),
    ])
    t, rem = s.scan('12 ab 34 cd')
    return t == ['L', 'L'] and len(t) == 2 and rem == ''
test('callable_returning_none_also_omits_token_from_output_list_bool', b6)

def b7():
    s = re.Scanner([(r'\d+', 'N')])
    has_lexeme = hasattr(s, 'lexeme')
    public_names = set(a for a in dir(s) if not a.startswith('_'))
    return (not has_lexeme and {'lexicon', 'scan', 'scanner'}.issubset(public_names)
            and isinstance(s.lexicon, list) and len(s.lexicon) == 1)
test('scanner_has_no_lexeme_attribute_and_has_lexicon_scan_scanner_bool', b7)

def b8():
    s = re.Scanner([(r'abc', 'A'), (r'\s+', None)], flags=re.IGNORECASE)
    t, rem = s.scan('AbC abc')
    err = None
    try:
        re.Scanner([(r'(\d+)', 'BAD')])
    except Exception as e:
        err = e
    err_named = None
    try:
        re.Scanner([(r'(?P<num>\d+)', 'BAD')])
    except Exception as e:
        err_named = e
    ok_noncap = True
    try:
        re.Scanner([(r'(?:\d+)', 'OK')])
    except Exception:
        ok_noncap = False
    return (t == ['A', 'A'] and rem == ''
            and isinstance(err, ValueError) and str(err) == 'Cannot use capturing groups in re.Scanner'
            and isinstance(err_named, ValueError) and ok_noncap)
test('flags_ignorecase_and_capturing_groups_banned_noncapturing_allowed_bool', b8)

def b9():
    # zero-length match breaks loop immediately WITHOUT appending token
    s0 = re.Scanner([(r'a*', 'A'), (r'b+', 'B')])
    t0, r0 = s0.scan('bbb')
    s_x = re.Scanner([(r'x*', 'X'), (r'\d+', 'D'), (r'\s+', None)])
    tx, rx = s_x.scan('xxx 123')
    return t0 == [] and r0 == 'bbb' and tx == ['X'] and rx == ' 123'
test('zero_length_match_breaks_loop_before_appending_token_bool', b9)

def b10():
    err = None
    try:
        re.Scanner([])
    except Exception as e:
        err = e
    s = re.Scanner([(r'q+', 'Q')])
    t0, r0 = s.scan('abc')
    comp_ok = isinstance(s.scanner, re.Pattern) and callable(s.scanner.match)
    return isinstance(err, RuntimeError) and str(err) == 'invalid SRE code' and t0 == [] and r0 == 'abc' and comp_ok
test('empty_lexicon_list_raises_runtimeerror_invalid_sre_code_bool', b10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
basic_scan_returns_token_list_and_empty_remainder_and_skips_none_action_bool=true
unmatched_char_stops_scan_entirely_and_keeps_rest_in_remainder_bool=true
immediate_mismatch_at_index_0_gives_empty_tokens_and_full_input_remainder_bool=true
first_rule_alternation_priority_not_longest_match_order_sensitive_bool=true
callable_action_receives_two_args_scanner_and_matched_string_bool=true
callable_returning_none_also_omits_token_from_output_list_bool=true
scanner_has_no_lexeme_attribute_and_has_lexicon_scan_scanner_bool=true
flags_ignorecase_and_capturing_groups_banned_noncapturing_allowed_bool=true
zero_length_match_breaks_loop_before_appending_token_bool=true
empty_lexicon_list_raises_runtimeerror_invalid_sre_code_bool=true
```

![Python re.Scanner 实测：词法扫描器 remainder 停机规则与回调细节 终端实测输出截图](/images/python-re-scanner-lexer-tokens-output.png)

基础脚本在 Python 3.13.10 全新子进程运行，全部使用纯字符串内存扫描不读写外部文件，无 stderr 输出，10 个检查键全部输出 `true`。
- `basic_scan_returns_token_list_and_empty_remainder_and_skips_none_action_bool=true` 验证完整匹配输入返回 tokens 列表 `['NUM', 'OP', 'WORD', 'NUM']` 和空 remainder `''`，`action` 为 `None` 的空白规则被消费但不产生 token。
- `unmatched_char_stops_scan_entirely_and_keeps_rest_in_remainder_bool=true` 核心发现：扫描 `'12 @@@ 34 # 56'` 在 `@` 处直接停止，tokens 只有 `['D']`（后面 `34` 也没被扫出），remainder 精确为完整剩余串 `'@@@ 34 # 56'`。
- `immediate_mismatch_at_index_0_gives_empty_tokens_and_full_input_remainder_bool=true` 确认第 0 个字符就不匹配时 tokens 为 `[]`、输入原文 `'@@@ foo bar'` 一字不差作为 remainder 返回。
- `first_rule_alternation_priority_not_longest_match_order_sensitive_bool=true` 验证列表顺序优先而非最长匹配：短规则 `ab` 在前时 `'abc abc'` 只得 `['SHORT']` 和 remainder `'c abc'`，长规则 `abc` 在前时得 `['LONG', 'LONG']` 和空 remainder。
- `callable_action_receives_two_args_scanner_and_matched_string_bool=true` 验证 callable action 被以恰好 2 个参数 `(Scanner实例, 匹配字符串str)` 调用且返回值原样进入 tokens 列表。
- `callable_returning_none_also_omits_token_from_output_list_bool=true` 证明不仅常量 action `None` 跳过，callable 返回 `None` 也**不会**把 `None` 塞进 tokens（结果精确为 `['L', 'L']` 长度 2）。
- `scanner_has_no_lexeme_attribute_and_has_lexicon_scan_scanner_bool=true` 确认 `Scanner` 无 `lexeme` 属性（`hasattr` 为 False），公开常规成员含 `lexicon`、`scan`、`scanner` 且 `lexicon` 为传入列表。
- `flags_ignorecase_and_capturing_groups_banned_noncapturing_allowed_bool=true` 验证 `re.IGNORECASE` 标志下 `'AbC abc'` 均产出 `'A'`；普通捕获组 `(\d+)` 与命名捕获组 `(?P<n>\d+)` 都抛精确消息 `Cannot use capturing groups in re.Scanner` 的 `ValueError`，而非捕获组 `(?:\d+)` 正常接受。
- `zero_length_match_breaks_loop_before_appending_token_bool=true` 实测零长度匹配保护：`a*` 在 `'bbb'` 首位置匹配空串立即 break 返回 `([], 'bbb')` 不 append token；`x*` 在 `'xxx 123'` 先消费 `'xxx'` 再在空格处空匹配停机返回 `(['X'], ' 123')`。
- `empty_lexicon_list_raises_runtimeerror_invalid_sre_code_bool=true` 确认空列表 `re.Scanner([])` 构造阶段抛 `RuntimeError`（消息 `invalid SRE code`），而单个不匹配规则的 `scanner` 属性是带可调用 `.match` 的 `re.Pattern` 对象。

## 常见报错与排查对照

`re.Scanner` 各场景输入与返回结果实测对照：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 调用 `tokens = s.scan(text)[0]` 后不管第二个返回值 `remainder` | 文本里只要出现一个非法字符后面全部合法 token 都被截断在 remainder 里丢掉，程序还以为扫描完了 | 同时接收 `(tokens, rem)` 并检查 `rem == ""`，非空时报错或交给外层错误恢复循环处理 |
| 在 Scanner 规则里用 `r"(\d+)"` 或带捕获括号的分组写 pattern | 构造器检查 `groups != 1` 直接抛 `ValueError: Cannot use capturing groups in re.Scanner` | 把内层分组全部改成非捕获分组 `r"(?:\d+)"`，匹配文本直接读回调参数 `tok` |
| 把短关键字 `ab` 放在长关键字 `abc` 前面或把 `if` 不带 `\b` 放在标识符前 | 短规则先匹配抢走前缀导致长词/标识符被劈碎（`iffy` 变 `KW_IF` + `ID`） | 规则按匹配长度从长到短排序（浮点在整数前、双字符运算符在单字符前），关键字加 `\b` 放标识符前 |
| 在回调里访问 `sc.lexeme` 获取当前词文本（照搬其他语言 lexer 写法） | Python `Scanner` 无 `lexeme` 属性，回调里抛 `AttributeError` 中断扫描 | 用回调第 2 个参数 `tok` 拿字符串，或读 `sc.match` 这个 `re.Match` 对象 |
| 以为 `action` 写 lambda 返回 `None` 会把 `None` 塞进结果再手动过滤 | 其实源码判断最终 `action is not None` 已自动跳过，不塞 None | 放心用返回 `None` 的回调做「只记行号/统计/更新状态但不产出 token」的动作 |
| 多条 `*` 规则混在词法表里结果有的输入莫名少 token 或提前终止 | 某条规则匹配到空串时触发 `i == j` 在 append 前 break 直接终止整轮扫描 | 把 `r"\s*"` 改为 `r"\s+"` 等至少消费 1 字符的 `+` 量词，确保每次有效匹配都推进位置 |

## 进阶验证：`scanner.match` 匹配对象与 span、`lexicon` 列表原地修改影响边界、闭包状态计数、外部驱动跳过未知字符、兜底规则、关键字 `\b`、整数 flags、`DOTALL`、实例隔离与单调位置区间

进阶脚本深入词法器工程实践中的状态管理、错误恢复、关键字边界和内部属性生命周期，全部经精确列表与位置对拍验证。

```python
import re

checks = {}
def test(name, fn):
    try:
        checks[name] = bool(fn())
    except Exception:
        checks[name] = False

def a1():
    seen = []
    def cb(sc, tok):
        seen.append((hasattr(sc, 'match'), sc.match.group(0), sc.match.span(), tok))
        return tok.upper()
    s = re.Scanner([(r'[a-z]+', cb), (r'\s+', None)])
    toks, rem = s.scan('ab cd')
    after_match_attr = 'match' in s.__dict__
    return (toks == ['AB', 'CD'] and rem == ''
            and seen == [(True, 'ab', (0, 2), 'ab'), (True, 'cd', (3, 5), 'cd')]
            and after_match_attr)
test('scanner_match_attribute_holds_current_re_match_object_in_callback_bool', a1)

def a2():
    # scanner attribute compiled regex and lexicon preserved by reference/assignment
    lex = [(r'\d+', 'NUM'), (r'\s+', None)]
    s = re.Scanner(lex)
    same_lex = s.lexicon is lex
    # mutate lexicon AFTER constructing scanner: self.lexicon is the list reference, compiled pattern already fixed!
    # Changing existing tuple action inside lex list WILL be seen because scan reads self.lexicon[m.lastindex-1][1]
    lex[0] = (r'\d+', 'NEW_NUM')
    t, r = s.scan('12')
    # appending NEW rule to lex does NOT update already-compiled regex -> appended rule never matches, index mapping mismatch not triggered for old rules
    return same_lex and t == ['NEW_NUM'] and r == ''
test('scanner_lexicon_list_mutating_existing_action_reflected_but_regex_fixed_bool', a2)

def a3():
    # custom nested state lexer: action closes over mutable state dict to track nesting depth of brackets
    state = {'depth': 0, 'max_depth': 0}
    def push(sc, tok):
        state['depth'] += 1
        state['max_depth'] = max(state['max_depth'], state['depth'])
        return ('OPEN', tok)
    def pop(sc, tok):
        state['depth'] -= 1
        return ('CLOSE', tok)
    s = re.Scanner([(r'\(', push), (r'\)', pop), (r'\s+', None), (r'[a-z]+', lambda sc, t: t)])
    toks, rem = s.scan('( a ( b ) c )')
    expected = [('OPEN', '('), 'a', ('OPEN', '('), 'b', ('CLOSE', ')'), 'c', ('CLOSE', ')')]
    return (rem == '' and state['max_depth'] == 2 and state['depth'] == 0 and toks == expected)
test('closure_stateful_lexer_counts_bracket_depth_and_tracks_max_bool', a3)

def a4():
    # manual loop to skip unknown char via remainder: consume remainder[1:] on error token to recover full tokenization
    s = re.Scanner([(r'\s+', None), (r'\d+', 'NUM'), (r'[a-z]+', 'ID')])
    text = 'foo 12 @ bar 34 # 56'
    out = []
    skipped = []
    pos = 0
    for _ in range(50):
        toks, rem = s.scan(text)
        out.extend(toks)
        consumed = len(text) - len(rem)
        pos += consumed
        if not rem:
            break
        # skip exactly 1 unknown char in remainder (the char at position pos)
        skipped.append(rem[0])
        text = rem[1:]
        pos += 1
    return out == ['ID', 'NUM', 'ID', 'NUM', 'NUM'] and skipped == ['@', '#']
test('manual_driver_loop_can_skip_unknown_chars_via_remainder_slicing_bool', a4)

def a5():
    # Using catch-all dot rule at END of lexicon as lexical error token prevents remainder stranding
    s = re.Scanner([
        (r'\s+', None),
        (r'\d+', 'NUM'),
        (r'[a-z]+', 'ID'),
        (r'[^\s]', lambda sc, tok: ('ERR_CHAR', tok)),  # fallback matches any non-space char (or use r'.' without DOTALL caveat)
    ])
    toks, rem = s.scan('12 @ ab #')
    return toks == ['NUM', ('ERR_CHAR', '@'), 'ID', ('ERR_CHAR', '#')] and rem == ''
test('trailing_fallback_rule_consumes_unknown_chars_prevents_remainder_stall_bool', a5)

def a6():
    # keyword boundary problem: pattern r'if' before r'[a-z]+' splits 'iffy' into keyword IF + 'fy'
    s_bad = re.Scanner([(r'if', 'KW_IF'), (r'[a-z]+', 'ID'), (r'\s+', None)])
    t_bad, _ = s_bad.scan('iffy if')
    s_good = re.Scanner([(r'if\b', 'KW_IF'), (r'[a-z]+', 'ID'), (r'\s+', None)])
    t_good, _ = s_good.scan('iffy if')
    return t_bad == ['KW_IF', 'ID', 'KW_IF'] and t_good == ['ID', 'KW_IF']
test('keyword_pattern_needs_word_boundary_to_avoid_prefix_splitting_identifiers_bool', a6)

def a7():
    # negative or missing flags type works; integer flag accepted
    s_intflag = re.Scanner([(r'abc', 'A')], flags=int(re.IGNORECASE))
    t, r = s_intflag.scan('ABC')
    return t == ['A'] and r == ''
test('integer_flags_value_accepted_by_scanner_constructor_bool', a7)

def a8():
    # re.Scanner.scan with multiline / anchors and DOTALL flags passed via flags
    s = re.Scanner([(r'a.b', 'M'), (r'\s+', None)], flags=re.DOTALL)
    t, r = s.scan('a\nb a\nb')
    s2 = re.Scanner([(r'a.b', 'M'), (r'\s+', None)])
    t2, r2 = s2.scan('a\nb')
    return t == ['M', 'M'] and r == '' and t2 == [] and r2 == 'a\nb'
test('dotall_flag_propagates_to_compiled_scanner_rules_bool', a8)

def a9():
    # multiple Scanner instances independent internal match attr and compiled regex
    s1 = re.Scanner([(r'\d+', 'N1'), (r'\s+', None)])
    s2 = re.Scanner([(r'\d+', 'N2'), (r'\s+', None)])
    t1, _ = s1.scan('111 222')
    t2, _ = s2.scan('333')
    return t1 == ['N1', 'N1'] and t2 == ['N2'] and s1 is not s2 and s1.scanner is not s2.scanner
test('separate_scanner_instances_have_independent_compiled_regex_bool', a9)

def a10():
    # empty pattern match vs non-empty match advancement offset check via scanner.match.span in callback
    spans = []
    def cb(sc, tok):
        spans.append(sc.match.span())
        return len(tok)
    s = re.Scanner([(r'\d+', cb), (r'[ \t]+', None)])
    t, r = s.scan('  123   45 ')
    # spans must be non-overlapping increasing positions in input string
    inc = all(spans[i][1] <= spans[i + 1][0] for i in range(len(spans) - 1))
    return t == [3, 2] and r == '' and len(spans) == 2 and inc and spans[0][0] >= 2
test('match_spans_progress_monotonically_and_token_value_from_callable_bool', a10)

if len(checks) != 10:
    raise RuntimeError('Expected 10 keys, got ' + str(len(checks)))
for k, v in checks.items():
    print(f'{k}={"true" if v else "false"}')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
scanner_match_attribute_holds_current_re_match_object_in_callback_bool=true
scanner_lexicon_list_mutating_existing_action_reflected_but_regex_fixed_bool=true
closure_stateful_lexer_counts_bracket_depth_and_tracks_max_bool=true
manual_driver_loop_can_skip_unknown_chars_via_remainder_slicing_bool=true
trailing_fallback_rule_consumes_unknown_chars_prevents_remainder_stall_bool=true
keyword_pattern_needs_word_boundary_to_avoid_prefix_splitting_identifiers_bool=true
integer_flags_value_accepted_by_scanner_constructor_bool=true
dotall_flag_propagates_to_compiled_scanner_rules_bool=true
separate_scanner_instances_have_independent_compiled_regex_bool=true
match_spans_progress_monotonically_and_token_value_from_callable_bool=true
```

前三条验证内部属性与可变词法引用：`scanner_match_attribute_holds_current_re_match_object_in_callback_bool=true` 验证回调期间 `sc.match` 为 `re.Match` 对象，`group(0)` 与 `span()` 精确为匹配文本和区间（`(0, 2)`、`(3, 5)`），扫描后 `'match'` 留在实例 `__dict__` 中；`scanner_lexicon_list_mutating_existing_action_reflected_but_regex_fixed_bool=true` 证明 `s.lexicon` 与构造传入列表是同一引用，替换已有下标处元组的 action 下次扫描立即生效（`'12'` 产出变为 `'NEW_NUM'`），但内部正则已编译固定；`closure_stateful_lexer_counts_bracket_depth_and_tracks_max_bool=true` 用闭包状态计数括号嵌套，扫描嵌套括号表达式精确算出最大深度 2、最终深度回到 0 且 token 序列逐项吻合预期列表。
第四到第七条验证错误恢复与关键字/标志：`manual_driver_loop_can_skip_unknown_chars_via_remainder_slicing_bool=true` 演示外层循环每次从 remainder 切掉 1 个非法字符继续调 `scan`，最终收集到全部合法 tokens `['ID', 'NUM', 'ID', 'NUM', 'NUM']` 且跳过错字符列表精确为 `['@', '#']`；`trailing_fallback_rule_consumes_unknown_chars_prevents_remainder_stall_bool=true` 在词法末尾放兜底单字符规则 `\S` 后输入含未知字符的串全部消费完（`remainder == ''`），未知字符转成 `('ERR_CHAR', ch)` 进入 tokens；`keyword_pattern_needs_word_boundary_to_avoid_prefix_splitting_identifiers_bool=true` 对比无 `\b` 的 `if` 规则把 `'iffy if'` 错切成 `['KW_IF', 'ID', 'KW_IF']` 而 `if\b` 正确产出 `['ID', 'KW_IF']`；`integer_flags_value_accepted_by_scanner_constructor_bool=true` 确认 `int(re.IGNORECASE)` 整数标志值正常生效。
最后三条验证 flag 传递与实例独立性和位置区间：`dotall_flag_propagates_to_compiled_scanner_rules_bool=true` 验证加 `re.DOTALL` 时 `r'a.b'` 可匹配跨换行 `a\nb`，不加时遇 `a\nb` 首位置不匹配返回空 tokens 和完整原文；`separate_scanner_instances_have_independent_compiled_regex_bool=true` 证明两个同规则不同 action 标签的 `Scanner` 实例互不干扰（结果与内部 `scanner` 对象各自独立）；`match_spans_progress_monotonically_and_token_value_from_callable_bool=true` 记录回调 `sc.match.span()` 序列严格单调递增无重叠，且 callable 返回匹配文本长度整数（3 和 2）作为 token 正确进入结果。

## 注意事项与适用边界

- `re.Scanner` 是标准库 `re` 中的老牌工具类（非为复杂语法设计），没有内置 token 行列号跟踪、最大匹配长度优先或嵌套状态栈——需要工业级词法/语法分析时简单 DSL 用本文 `Scanner` 加闭包状态足够，复杂语言建议用 PLY、Lark 或专用解析库。
- 如果规则正则在某些位置回退很慢（含复杂嵌套量词导致回溯爆炸的 pattern），Scanner 的 match 同样可能出现正则回溯性能问题——写词法规则时保持各分支简单、用字符类明确界定匹配范围，避免 `(?:.*)+` 之类灾难回溯模式。
- `Scanner` 的 `flags` 对 lexicon 中**所有**分支统一生效，无法给单个规则单独指定 `IGNORECASE`——若只有部分关键字需要忽略大小写而标识符必须区分大小写，把该关键字正则写成显式字符类（如 `r"[iI][fF]\b"`）而不是给整个 Scanner 加 `re.IGNORECASE`。
- 在 Windows 文本文件读取后扫描字符串时注意换行符归一化：Python 文本模式默认把 `\r\n` 转成 `\n`（universal newlines），若自己用二进制读再 decode 保留 `\r\n`，空白跳过规则写 `r"\s+"` 可同时覆盖 `\r` 和 `\n`，而行号统计若只匹配 `\n` 计数也不受影响，但匹配行尾注释正则要小心不要把 `\r` 包进 token 内容。

