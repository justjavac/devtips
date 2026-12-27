---
title: pydoc.render_doc 纯文本渲染与 plain 去退格控制符
slug: python-pydoc-render-doc-plain
summary: render_doc 默认含退格粗体符，传 plaintext 渲染器可源头免清洗。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-29'
publishedAt: '2026-08-29'
tags:
- python
- pydoc
- stdlib
- documentation
- cli
---

pydoc.render_doc 能把函数、类或内置对象直接渲染成纯文本文档字符串，配合 pydoc.plain 函数或 pydoc.plaintext 渲染器对象可去除其中模拟终端粗体的退格控制字符，适合接入离线手册、命令行扩展帮助与文档快照提取流程。

日常开发者接触 pydoc 大多停留在执行 `python -m pydoc` 命令或调用 `help(obj)` 把帮助信息打印到终端，这两条路径都把文本直接送往分页器或标准输出，不方便继续做结构化处理。而 `pydoc.render_doc` 是标准的库函数接口，返回值就是普通的 `str` 对象，不会自动 print 到屏幕。它在 Python 3.13.10 上的精确签名是 4 个形参，依次为目标对象、标题模板、`forceload` 与 `renderer`，完整签名文本可由 `inspect.signature` 直接打印核对。第一个参数接收任意可文档化对象，第四个参数 `renderer` 默认是 `None`，内部回退到模块级共享实例 `pydoc.text`。需要注意 `pydoc.text` 是一个已经构造好的 `TextDoc` 实例，而不是 `TextDoc` 类本身，所以传 `renderer` 为该实例时与默认不传渲染器得到的结果逐字符相等。

真正容易踩坑的地方在于默认渲染结果的字符构成：它并不是可以直接塞进 JSON、Markdown 或日志系统的干净文本。用本文固定的样本函数 `dt_add` 实测，默认 `render_doc` 产出字符串长度是 229 个字符，其中包含恰好 6 个码位为 8 的退格控制字符（在文档转义记号里写作 `\x08`，程序内建议用 `chr(8)` 构造以避免源码夹带裸控制字节）。这些退格来自老式终端的 overstrike 叠印排版传统：打印一个字符、退一格、再叠印一次来模拟粗体。如果直接把这串文本写进 HTML 段落、Markdown 正文或结构化日志，轻则看到字符重叠或显示异常，重则触发严格日志管道的控制字符过滤规则导致整条记录被丢弃。

清洗时还有一个与直觉相反的实测结论：`pydoc.plain` 并不是简单地删掉所有退格符，也不能盲目相信它对任意拼接文本只跑一遍就绝无残余。用 `inspect.getsource` 查看其源码可以看到函数体核心只有一句 `re.sub` 替换，模式是点号加退格符，含义是匹配「任意一个字符紧跟一个退格符」并把这两个字符一并删除。因此手工构造的 `ab` 后退格再接 `c`，返回结果是 `ac` 而不是 `abc`——字符 `b` 被当作叠印底字连同退格一起抹掉了。面对标准库 `render_doc` 自身产出的规范叠印格式，一次 `plain` 就能把 229 字符清成 217 字符且退格数归零；但如果解析来源混杂的外部文本，连续两个退格符的非重叠匹配会留下残余。工程上更省心的源头方案是直接给 `renderer` 传 `pydoc.plaintext` 实例，让渲染器一开始就不生成叠印控制符，本文会把这两种方案及其边界全部实测讲透。

## 操作与核心参数

下面这段核心代码固定定义函数 `dt_add` 与类 `DTBox`，对比默认 `render_doc`、显式 `pydoc.text` 渲染器、`plain` 清洗与 `plaintext` 渲染器四者的长度、退格计数与签名行保留情况。

后三行演示 overstrike 边界：手工 `ab` 加退格加 `c` 清洗后得到 `ac`，连续双退格经一次 `plain` 仍残余 1 个退格，最后用 `replace` 兜底清除残余。输出全部为纯 ASCII 数值、布尔值或 `ascii()` 可见转义，跨终端复跑一致。

```python
import pydoc


def dt_add(a, b=3):
    """Add two numbers.

    Parameters:
        a: first operand
        b: second operand with default

    Returns:
        integer sum
    """
    return a + b


class DTBox:
    """Small container for a value."""

    def get_value(self):
        """Return stored value."""
        return 42


BS = chr(8)
raw = pydoc.render_doc(dt_add)
clean = pydoc.plain(raw)
rp = pydoc.render_doc(dt_add, renderer=pydoc.plaintext)
cls_txt = pydoc.render_doc(DTBox, renderer=pydoc.plaintext)
print('raw_len_and_bs:', len(raw), raw.count(BS))
print('default_eq_text_renderer:', pydoc.render_doc(dt_add, renderer=pydoc.text) == raw)
print('plain_len_and_bs:', len(clean), clean.count(BS))
print('signature_line_present:', 'dt_add(a, b=3)' in clean.splitlines())
print('plaintext_eq_plain_clean:', rp == clean and BS not in rp)
print('class_base_line_present:', 'class DTBox(builtins.object)' in cls_txt.splitlines())
print('overstrike_pair_result:', ascii(pydoc.plain('ab' + BS + 'c')))
residual = pydoc.plain('ab' + BS + BS + 'cd')
print('double_bs_after_plain_bs_count:', residual.count(BS))
print('fallback_replace_clears_bs:', BS not in residual.replace(BS, ''))
```

| 本机实测行为与边界 | 作用与默认值 | 本机实测行为与边界 |
|---|---|---|
| `thing`（第 1 位置参数） | 必填，要生成文档的目标对象，可传函数、类、模块对象或内置函数等 | 传样本函数得到 `str`，首行含模块名；传内置函数 `len` 同样返回含签名的文档 |
| `title`（第 2 参数） | 标题模板字符串，默认值为 `'Python Library Documentation: %s'`，含 `%s` 占位符 | 默认把对象描述短语填入 `%s`；改传自定义带 `%s` 模板后首行前缀随之改变 |
| `forceload`（第 3 参数） | 整数开关，默认 0，主要配合字符串形式的模块名控制是否强制加载 | 操作已存在的函数或类对象时保持默认 0 即可，避免对未知模块名触发额外导入 |
| `renderer`（第 4 参数） | 渲染器实例，默认 `None`，内部等价于使用 `pydoc.text` 实例 | 显式传 `pydoc.text` 与默认输出完全相等，样本默认结果含 6 个退格符 |
| `pydoc.text` 与 `TextDoc` | `pydoc.text` 是 `TextDoc` 的现成实例，`TextDoc` 是终端纯文本排版器类 | 实测 `type(pydoc.text)` 就是 `pydoc.TextDoc`，不要误把类对象当实例传给 `renderer` |
| `pydoc.plain(text)` | 字符串到字符串的清洗函数，内部用正则删除字符与退格符组合 | 对标准 `render_doc` 输出可把长度从 229 降到 217 且退格清零；对连续退格非递归 |
| `pydoc.plaintext` 渲染器 | 现成的免叠印纯文本渲染器实例，类型名为 `_PlainTextDoc` | 继承自 `TextDoc`，用它渲染样本直接得到 217 字符零退格，且与 `plain` 清洗结果相等 |

## 为内部命令行工具生成干净的离线帮助文本

假设你在维护一个内部 Python 命令行工具集，团队希望在不启动外部文档生成框架、也不手工同步两份说明的前提下，为十几个核心子命令处理函数和配置类生成一份离线纯文本手册，随发布包一起分发。如果直接在脚本里调用 `help(fn)`，文本会被分页器或标准输出接管，脚本后续无法统一追加版本页眉，也无法批量检查每个条目是否包含签名信息。把 `help` 换成 `pydoc.render_doc(fn)` 后，每一步拿到的都是内存中的 `str`，可以先存进列表统一排序、加上自定义 `title` 模板前缀（例如改成工具名加 `%s` 的格式），再按固定规则写入文本文件。

动手接入时第一步先做字符卫生检查，而不是直接落盘。对默认渲染结果执行 `raw.count(chr(8))`，本机样本函数返回的计数是 6，若直接把 `raw` 交给下游的 Markdown 转换器或 JSON 日志采集器，控制字符就会原封不动进入产物。这里有两条可落地的路线：追求最少事后处理时直接调用 pydoc.render_doc(fn, renderer=pydoc.plaintext)，本文对函数 `dt_add`、类 `DTBox` 和内置函数 `len` 三组对象实测，渲染结果里的退格计数全部为 0；如果团队已有代码大量调用默认 `render_doc` 不便改动，就在出口统一套一层清洗函数：先跑 `pydoc.plain(text)`，再检查 `chr(8)` 是否仍在字符串中，只有极少数外部拼接文本会在这里触发 `.replace(chr(8), "")` 兜底清理。

第二步是按产物形态选择合适的消费方式。`TextDoc` 产出的版式是面向终端屏幕设计的：用等号和减号横线划分章节，类成员前面带竖线引导符，正文块统一缩进 4 个空格。这样的文本写进 `.txt` 文件、嵌入终端分页器、放进 `--help-full` 的附录，或者塞进 HTML 的 `<pre>` 标签里都非常合适；但不要不加处理地当成 Markdown 段落拼接——纯文本里的硬换行在 Markdown 普通段落中会被合并，连续的减号分隔线还可能被解析成标题下划线或分割线。验收时建议断言关键结构行仍然存在，例如样本中 'dt_add(a, b=3)' 这种带默认值的签名行、类签名行 `'class DTBox(builtins.object)'` 与方法行 `'|  get_value(self)'`（对行做 `strip` 后比较）都在清洗后的行列表里，确保清洗只去掉了粗体控制符而没有破坏有效正文。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import pydoc


def dt_add(a, b=3):
    """Add two numbers.

    Parameters:
        a: first operand
        b: second operand with default

    Returns:
        integer sum
    """
    return a + b


BS = chr(8)
results = []


def run_case(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def case_symbols():
    picked = sorted(
        n for n in dir(pydoc)
        if 'doc' in n.lower() or 'plain' in n.lower() or n in ('text', 'html', 'visiblename')
    )
    expected = [
        'Doc', 'HTMLDoc', 'TextDoc', '_PlainTextDoc', '__doc__', '_finddoc',
        '_getdoc', '_getowndoc', 'doc', 'getdoc', 'html', 'plain', 'plain_pager',
        'plainpager', 'plaintext', 'render_doc', 'splitdoc', 'text', 'visiblename',
        'writedoc', 'writedocs',
    ]
    return picked == expected and len(picked) == len(set(picked))


def case_signature():
    sig = str(inspect.signature(pydoc.render_doc))
    return sig == "(thing, title='Python Library Documentation: %s', forceload=0, renderer=None)"


def case_renderer_objects():
    return (
        type(pydoc.text) is pydoc.TextDoc
        and isinstance(pydoc.text, pydoc.TextDoc)
        and not isinstance(pydoc.text, type)
        and callable(getattr(pydoc, 'plain', None))
    )


def case_default_overstrike():
    raw = pydoc.render_doc(dt_add)
    return type(raw) is str and len(raw) == 229 and raw.count(BS) == 6 and BS in raw


def case_explicit_text_renderer():
    raw = pydoc.render_doc(dt_add)
    explicit = pydoc.render_doc(dt_add, renderer=pydoc.text)
    return explicit == raw and explicit.count(BS) == 6 and type(explicit) is str


def case_plain_shrinks_cleanly():
    raw = pydoc.render_doc(dt_add)
    clean = pydoc.plain(raw)
    return (
        type(clean) is str
        and len(clean) == 217
        and clean.count(BS) == 0
        and BS not in clean
        and len(raw) - len(clean) == 12
    )


def case_rendered_lines():
    lines = pydoc.plain(pydoc.render_doc(dt_add)).splitlines()
    return (
        lines[0] == 'Python Library Documentation: function dt_add in module __main__'
        and 'dt_add(a, b=3)' in lines
        and '    Add two numbers.' in lines
        and '    Parameters:' in lines
        and '        integer sum' in lines
    )


def case_custom_title():
    txt = pydoc.plain(pydoc.render_doc(dt_add, title='DT Custom Title: %s'))
    return txt.splitlines()[0] == 'DT Custom Title: function dt_add in module __main__'


def case_plain_pair_semantics():
    return (
        pydoc.plain('ab' + BS + 'c') == 'ac'
        and pydoc.plain('a' + BS + 'b') == 'b'
        and pydoc.plain('plain_no_bs') == 'plain_no_bs'
        and type(pydoc.plain('ab' + BS + 'c')) is str
    )


def case_plain_double_bs_residue():
    out = pydoc.plain('ab' + BS + BS + 'cd')
    return out == 'a' + BS + 'cd' and out.count(BS) == 1 and BS in out


run_case('symbol_filter_list_exact', case_symbols)
run_case('render_sig_exact_match', case_signature)
run_case('text_renderer_is_instance', case_renderer_objects)
run_case('default_render_has_backspaces', case_default_overstrike)
run_case('explicit_text_renderer_equal', case_explicit_text_renderer)
run_case('plain_output_clean_and_shrunk', case_plain_shrinks_cleanly)
run_case('signature_and_doc_lines_kept', case_rendered_lines)
run_case('custom_title_changes_header', case_custom_title)
run_case('plain_removes_pair_not_bs', case_plain_pair_semantics)
run_case('plain_double_bs_leaves_residue', case_plain_double_bs_residue)

assert len(results) == 10 and len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
if not all(v for _, v in results):
    raise SystemExit(1)
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
symbol_filter_list_exact=true
render_sig_exact_match=true
text_renderer_is_instance=true
default_render_has_backspaces=true
explicit_text_renderer_equal=true
plain_output_clean_and_shrunk=true
signature_and_doc_lines_kept=true
custom_title_changes_header=true
plain_removes_pair_not_bs=true
plain_double_bs_leaves_residue=true
```

![pydoc.render_doc 纯文本渲染与 plain 去退格控制符 终端实测输出截图](/images/python-pydoc-render-doc-plain-output.png)

basic 脚本用 10 个独立检查函数覆盖了符号面、函数签名、默认渲染器关系与 `plain` 清洗的核心不变量，全部检查通过并输出 =true 结尾的纯 ASCII 行。首先看符号与类型三行：`symbol_filter_list_exact=true` 表示按名字含 `doc` 或 `plain`（忽略大小写）或等于 `text`、`html`、`visiblename` 的条件筛选 `dir(pydoc)` 并排序后，精确得到 20 个名字组成的列表。这个列表里既有 `render_doc`、`plain`、`TextDoc` 等主角，也有模块自身的文档字符串属性 `__doc__`——因为它只是字符串属性但名字里带 `doc`，同样会被名字过滤命中，所以做符号盘点时不能只看名字猜类型。`render_sig_exact_match=true` 钉死了 `inspect.signature(pydoc.render_doc)` 的字符串形式，确认 4 个形参的名称、顺序以及 `title`、`forceload`、`renderer` 的默认值都与文档约定一致。`text_renderer_is_instance=true` 则确认 `pydoc.text` 的类型就是 `pydoc.TextDoc` 本身，同时 `pydoc.plain` 是可调用函数，并且 `pydoc.text` 不是类对象。

接下来两行对应默认渲染与显式渲染器的等价关系。`default_render_has_backspaces=true` 证明 `render_doc(dt_add)` 返回类型严格为 `str`，长度精确为 229，包含 6 个退格符且 `chr(8) in raw` 为真。这 6 个退格符并不是脏数据错误，而是 `TextDoc` 用来模拟终端粗体的 overstrike 编码：一个加粗字母在输出中占 3 个字符位置（字符、退格、同一字符再叠印一次），例如字母 b 加粗存储为 b、退格、b 三字符序列。`explicit_text_renderer_equal=true` 进一步验证显式把 `renderer` 设为 `pydoc.text` 与省略 `renderer`（即默认 `None`）产生的字符串完全相等、退格数同为 6，说明 `renderer` 为 `None` 的分支就是直接复用模块级单例 `pydoc.text`。理解了三字符一组的结构，就能立刻看懂后面的长度差：为什么每个退格符对应净减 2 个字符，以及为什么标准渲染结果一次清洗就能彻底干净。

`plain_output_clean_and_shrunk=true` 把上述算式落到了精确整数上：清洗后字符串长度变成 217，减少了整整 12 个字符（6 组 × 每组净减 2 字符），退格数从 6 直接降到 0，`chr(8) in clean` 为 `False`，且返回对象类型严格为 `str`。每组三字符变成一字符，是因为正则删掉了前两个字符（底字加退格），留下最后那个叠印字符作为最终显示结果。这也解释了为什么真实 `render_doc` 输出跟手工乱造退格串的表现不同：真实 `TextDoc` 生成的是规整的 `c`、退格、`c` 配对，每组都能被 `'.'` 加退格模式完整匹配并折叠成一个字符，6 组之间互不重叠，自然一次扫描就干干净净；而手工写的 `ab` 后接单个退格再接 `c` 根本不符合叠印配对格式，才会出现底字被误删的情况。

`signature_and_doc_lines_kept=true` 与 `custom_title_changes_header=true` 检查的是标题模板与正文结构行。默认首行精确等于 `'Python Library Documentation: function dt_add in module __main__'`：模板里的 `%s` 被替换成了带类型与模块位置的描述短语（`function dt_add in module __main__`），而不只是光秃秃的函数名。因为 basic 脚本以 `python -X utf8 script.py` 作为顶层脚本运行，目标函数所在模块名就是 `__main__`；如果改成从业务模块导入后再渲染，首行末尾的模块名会变成真实模块名，所以跨模块复用断言时建议只锁前缀或使用 `startswith`。把 `title` 改成 `'DT Custom Title: %s'` 后，首行精确变为 `'DT Custom Title: function dt_add in module __main__'`，证明 `title` 就是直接做 `%` 格式化用的模板字符串，想加工具名前缀只需要替换模板里的固定文案部分。

该行还断言 'dt_add(a, b=3)' 这一整行在 `splitlines()` 结果里原样存在。这说明 pydoc 并不只是把 docstring 原封不动贴出来，它还会通过内省读取函数签名并单独渲染出调用形式，连默认值 `3` 都被保留下来；因此即使 docstring 里漏写了参数默认值，读者依然能从签名行看到真实调用约定。另外三行精确缩进断言 `'    Add two numbers.'`、`'    Parameters:'`（均 4 空格缩进）与 `'        integer sum'`（8 空格缩进）揭示了 pydoc 的排版规则：docstring 先经标准库 `getdoc` 清理公共前导缩进，再作为正文块统一加 4 空格缩进；原文里 `Returns:` 段落内部的相对缩进会被保留，但 `Parameters:`、`Returns:` 这类 Google 风格章节标题并不会被 pydoc 解析成参数表格，它只当普通文本行按块缩进输出。最后 `plain_removes_pair_not_bs=true` 与 `plain_double_bs_leaves_residue=true` 给出边界铁证：`'ab'` 加退格加 `'c'` 返回 `'ac'`，`'a'` 加退格加 `'b'` 返回 `'b'`，无退格输入 `'plain_no_bs'` 原样返回；而 `'ab'` 加两个连续退格再加 `'cd'` 经一次 `plain` 返回长度为 4 的结果（`'a'`、一个残余退格、`'c'`、`'d'`），退格计数精确为 1。原因是非重叠扫描在位置 1 消费了 `'b'` 与第一个退格后，从第二个退格位置继续匹配时点号位置是退格、下一字符却是 `'c'`，第二个退格因此落单残留。

## 常见报错与排查对照

下表汇总了程序化调用 `pydoc` 生成与清洗纯文本文档时最常见的异常表现、背后的触发机制以及经过本机实测验证的处理办法，便于在接入文档流水线时快速对照定位。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 落盘文本含乱码或控制字符 | `render_doc` 默认使用带 overstrike 粗体的 `pydoc.text` 渲染器 | 改用 `renderer` 为 `pydoc.plaintext` 源头渲染，或在出口调用 `pydoc.plain` 清洗 |
| 调 `plain` 后正文少了字母 | 把 `plain` 当成只删退格符的工具，但正则会把退格前一个字符一起删 | 不要手写非叠印退格串喂给 `plain`；免清洗场景直接用 `pydoc.plaintext` 渲染 |
| 清洗后仍检测到残余退格符 | 输入存在连续两个退格等非重叠模式，`re.sub` 单遍扫描留下残余 | 清洗后断言退格计数为 0，必要时用 `replace` 删除残余 `chr(8)` 做最后兜底 |
| 首行末尾模块名断言失败 | 函数从业务模块导入后首行显示真实模块名而非 `__main__` | 断言标题前缀或用 `startswith` 匹配函数部分，避免把顶层脚本模块名写死 |
| 误把 `TextDoc` 类当实例使用 | 把类对象误当成已实例化的渲染器，`pydoc.text` 本身才是实例 | 传现成实例 `pydoc.text` 或 `pydoc.plaintext` 给 `renderer` 参数 |
| 生成文本贴进 Markdown 换行丢失 | `TextDoc` 按终端屏幕习惯硬换行并输出横线与竖线引导符 | 离线手册写 `.txt`；嵌入网页时用 `<pre>` 保留空白与换行结构 |
| 自定义标题首行格式不符合预期 | `title` 默认含 `%s` 占位符，自定义模板漏写或错写格式占位符 | 自定义 `title` 保持只含一个 `%s` 占位符，与默认模板写法保持一致 |

## 纯文本渲染器选型与退格清洗边界实测

adv 脚本深入 `pydoc.plaintext` 渲染器的类继承关系，验证它在函数、类与内置函数上与 `plain` 清洗默认结果的等价性，并检查类签名行与竖线引导成员行的精确排版。

脚本后半段用 `inspect.getsource` 核对 `plain` 的正则实现源码，构造前导、末尾与连续退格序列验证非递归匹配边界，同时实测 `getdoc` 与 `splitdoc` 摘要辅助函数。

```python
import inspect
import pydoc


def dt_add(a, b=3):
    """Add two numbers.

    Parameters:
        a: first operand
        b: second operand with default

    Returns:
        integer sum
    """
    return a + b


class DTBox:
    """Small container for a value."""

    def get_value(self):
        """Return stored value."""
        return 42


BS = chr(8)
results = []


def run_case(key, fn):
    try:
        ok = bool(fn())
    except Exception:
        ok = False
    results.append((key, ok))


def case_plaintext_type():
    cls = type(pydoc.plaintext)
    mro_names = [c.__name__ for c in cls.__mro__]
    return (
        cls.__name__ == '_PlainTextDoc'
        and issubclass(cls, pydoc.TextDoc)
        and mro_names[:3] == ['_PlainTextDoc', 'TextDoc', 'Doc']
        and isinstance(pydoc.plaintext, pydoc.TextDoc)
    )


def case_plaintext_zero_bs():
    rp = pydoc.render_doc(dt_add, renderer=pydoc.plaintext)
    return type(rp) is str and BS not in rp and rp.count(BS) == 0 and len(rp) == 217


def case_plaintext_eq_plain_default():
    rp = pydoc.render_doc(dt_add, renderer=pydoc.plaintext)
    pd = pydoc.plain(pydoc.render_doc(dt_add))
    return rp == pd and rp == pydoc.plain(rp)


def case_plaintext_class_render():
    rpc = pydoc.render_doc(DTBox, renderer=pydoc.plaintext)
    return (
        BS not in rpc
        and rpc == pydoc.plain(pydoc.render_doc(DTBox))
        and 'get_value(self)' in rpc
        and 'Small container for a value.' in rpc
    )


def case_builtin_len_cleanable():
    r_len = pydoc.render_doc(len)
    r_plt = pydoc.render_doc(len, renderer=pydoc.plaintext)
    return (
        type(r_len) is str
        and 'len' in r_len
        and r_len.count(BS) == 3
        and BS in r_len
        and BS not in pydoc.plain(r_len)
        and r_plt == pydoc.plain(r_len)
        and r_plt.count(BS) == 0
    )


def case_class_lines_exact():
    clean_cls = pydoc.plain(pydoc.render_doc(DTBox))
    stripped = [ln.strip() for ln in clean_cls.splitlines() if ln.strip()]
    return (
        clean_cls.count(BS) == 0
        and 'class DTBox(builtins.object)' in clean_cls.splitlines()
        and '|  get_value(self)' in stripped
        and 'Small container for a value.' in clean_cls
        and 'get_value' in clean_cls
    )


def case_plain_source_regex():
    src = inspect.getsource(pydoc.plain)
    return (
        'def plain(' in src
        and 're.sub(' in src
        and ('.' + chr(92) + 'b') in src
        and 'import re' in inspect.getsource(pydoc)
    )


def case_plain_edge_sequences():
    return (
        pydoc.plain('x' + BS + BS + 'y') == BS + 'y'
        and pydoc.plain(BS + 'ab') == BS + 'ab'
        and pydoc.plain('ab' + BS) == 'a'
        and BS in pydoc.plain('x' + BS + BS + 'y')
    )


def case_fallback_replace_limits():
    once = pydoc.plain('ab' + BS + BS + 'cd')
    stripped = once.replace(BS, '')
    return (
        once != stripped
        and BS not in stripped
        and stripped == 'acd'
        and stripped != 'abcd'
    )


def case_doc_helpers():
    summary, rest = pydoc.splitdoc(dt_add.__doc__)
    s2 = pydoc.splitdoc('First line.\n\nBody text')
    return (
        summary == 'Add two numbers.'
        and isinstance(rest, str)
        and len(rest) == 93
        and pydoc.getdoc(dt_add).splitlines()[0] == 'Add two numbers.'
        and s2[0] == 'First line.'
        and 'Body text' in s2[1]
    )


run_case('plaintext_type_subclass', case_plaintext_type)
run_case('plaintext_render_zero_bs', case_plaintext_zero_bs)
run_case('plaintext_render_eq_plain_default', case_plaintext_eq_plain_default)
run_case('plaintext_class_render_clean', case_plaintext_class_render)
run_case('builtin_len_render_cleanable', case_builtin_len_cleanable)
run_case('class_signature_and_member_lines', case_class_lines_exact)
run_case('plain_regex_impl_verified', case_plain_source_regex)
run_case('plain_nonrecursive_overlap_cases', case_plain_edge_sequences)
run_case('fallback_strip_removes_residue', case_fallback_replace_limits)
run_case('doc_helpers_summary_split', case_doc_helpers)

assert len(results) == 10 and len({k for k, _ in results}) == 10
for k, v in results:
    print(f"{k}={'true' if v else 'false'}")
if not all(v for _, v in results):
    raise SystemExit(1)
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
plaintext_type_subclass=true
plaintext_render_zero_bs=true
plaintext_render_eq_plain_default=true
plaintext_class_render_clean=true
builtin_len_render_cleanable=true
class_signature_and_member_lines=true
plain_regex_impl_verified=true
plain_nonrecursive_overlap_cases=true
fallback_strip_removes_residue=true
doc_helpers_summary_split=true
```

进阶脚本前两项 `plaintext_type_subclass=true` 与 `plaintext_render_zero_bs=true` 揭示了「源头免清洗」方案的底层依据。`pydoc.plaintext` 的类型名精确为 `_PlainTextDoc`，它的方法解析顺序（MRO）前三位依次是 `_PlainTextDoc`、`TextDoc`、`Doc`——也就是说它并不是另起炉灶写的一套文档生成器，而是 `TextDoc` 的一个子类实例，完整继承了 `TextDoc` 提取签名、缩进段落、画等号减号分隔线以及排版类方法的整套逻辑，只是在文字加粗这一步改写了行为，不再往字符串里插入 overstrike 退格序列。`plaintext` 这个实例属性名本身不带下划线，而它的类名 `_PlainTextDoc` 带单下划线，体现了 CPython 标准库内部实现细节命名与模块级可用单例并存的常见风格。实际渲染结果上，用 `plaintext` 渲染 `dt_add` 返回 `str`，长度精确为 217，退格计数为 0，字符串里完全不含 `chr(8)`。

`plaintext_render_eq_plain_default=true` 与 `plaintext_class_render_clean=true` 回答了使用者最关心的问题：源头换用 `plaintext` 渲染器，会不会导致排版内容跟默认渲染再清洗不一样？实测表明对样本函数 `dt_add`，render_doc(dt_add, renderer=pydoc.plaintext) 与 `pydoc.plain(pydoc.render_doc(dt_add))` 两个字符串直接做相等比较结果完全一致，而且把 `plaintext` 的结果再喂给 `pydoc.plain` 仍然保持不变（幂等）。对类 `DTBox` 同样成立：`plaintext` 渲染结果零退格、与 `plain` 清洗默认类文档的结果逐字符相同，且里面包含方法调用形式 `get_value(self)` 与类说明 `Small container for a value.`。这说明两者产出的差异仅仅在于叠印控制符是否被插入，纯文本内容、空格缩进和换行位置没有任何偏移。`builtin_len_render_cleanable=true` 把结论扩展到了内置函数 `len`：直接渲染 `len` 得到的原始字符串长度是 137、含 3 个退格符（内置函数签名部分同样有粗体叠印），经 `plain` 清洗后所有退格消失，同时用 `plaintext` 渲染 `len` 的结果也与清洗默认结果完全相等且退格为 0。

`class_signature_and_member_lines=true` 把类文档的典型排版细节用精确字符串固定了下来。对 `DTBox` 清洗后的行列表做精确包含断言：未做 `strip` 的原始行中存在 `'class DTBox(builtins.object)'` 这一行，注意基类写的是完整限定名 `builtins.object` 而不是简写 `object`，这能帮助阅读者区分自定义基类与内置根基类；对各行执行 `strip` 后的非空列表里精确存在 `'|  get_value(self)'`（竖线后两个空格再接方法签名，注意比较时把竖线引导看作内容的一部分）。结合探针阶段观察到的类文档行序列可以看到，类说明行同样带竖线引导前缀（strip 后形如 `'|  Small container for a value.'`），章节标题行 strip 后为 `'|  Methods defined here:'`，方法说明缩进更深（strip 后形如 `'|      Return stored value.'`）。全篇类清洗文本退格数为 0，类 docstring 与 `'get_value'` 子串也都在文本中。这类竖线加空格的引导符和 `builtins.` 前缀正是终端手册的典型视觉记号，也是判断「这段文本适合终端阅读而非直接当 Markdown」的具体证据。

`plain_regex_impl_verified=true` 和 `plain_nonrecursive_overlap_cases=true` 从源码与边界输入两端把 `plain` 的行为彻底说透。前者用 `inspect.getsource(pydoc.plain)` 取出函数定义源码文本，确认里面同时包含 `def plain(`、`re.sub(`、以及源码中的转义写法点号加反斜杠 b（测试脚本里用 `'.' + chr(92) + 'b'` 拼出可见字符序列去匹配源码文本，因此测试脚本自身无需出现真实控制字节），并且 `pydoc` 模块整体源码里存在 `import re`。这从代码层面证明 `plain` 就是一句非循环的 `re.sub` 调用，没有任何后处理循环去清扫漏网之鱼。后者用三组精确等式验证非重叠正则的自然推论：输入 `'x'` 加两个连续退格再加 `'y'`，返回字符串的 `ascii()` 可见转义形式是 `'\x08y'`（即首字符为退格、后接 `'y'`，长度 2）；输入以退格符开头再接 `'ab'` 时返回原字符串不变，因为第一个字符就是退格、点号无法在它前面找到可配对的普通字符再构成字符加退格；输入以 `'ab'` 加一个末尾退格结尾时返回 `'a'`（末尾 `'b'` 与退格配对被删掉）。

最后两行 `fallback_strip_removes_residue=true` 和 `doc_helpers_summary_split=true` 分别给出工程兜底边界与摘要辅助工具。把连续双退格样本先经 `pydoc.plain` 得到含 1 个残余退格的中间串后，再执行 `.replace(chr(8), '')` 确实能做到退格计数归零；但断言里同时检查了清理后字符串等于 `'acd'` 以及不等于 `'abcd'`——这个细节极其重要：最初的 `'b'` 已经被第一步正则不可逆地删掉了，后面就算把残余退格符全部删光，也救不回丢失的字符 `'b'`。这从实验上说明「事后删控制符」永远比不上「源头不生成控制符」干净可靠：能控制渲染参数时首选传 `pydoc.plaintext`，只有处理外部已有文本时才用 `plain` 加残余检查。最后的辅助函数检查显示，`pydoc.splitdoc(dt_add.__doc__)` 把 docstring 拆成摘要行 `'Add two numbers.'` 与剩余正文（剩余部分长度实测为 93 字符），`pydoc.getdoc(dt_add)` 返回清理缩进后的文档文本且第一行就是 `'Add two numbers.'`；对手工传入包含两个段落 `'First line.'` 与 `'Body text'` 的字符串，`splitdoc` 前半段精确等于 `'First line.'` 且后半段包含 `'Body text'`。当你只想在 CLI 列表里展示一行摘要、进入详情再调 `render_doc` 时，`splitdoc`/`getdoc` 与 `render_doc` 搭配使用非常自然。

## 注意事项与适用边界

- `pydoc.render_doc` 默认产出带 overstrike 退格符的 `str`，不要未清洗就直接写入 JSON、HTML 或日志采集管道；文档中展示转义请写反斜杠加 x08 的可见文本，代码里用 `chr(8)` 构造。
- `pydoc.plain` 内部是单遍非递归正则替换，会把退格符连同前一个字符一起删除；手工拼接的双退格文本清洗后仍可能残余退格且已丢失底字，必须再检查 `chr(8)` 是否存在。
- 跨模块调用 `render_doc` 时首行模块名会随目标定义模块变化：顶层脚本里是 `__main__`，导入自其他模块时显示真实模块名，断言标题应优先锁定前缀而非写死整行。
- `TextDoc` 纯文本面向终端屏幕排版，含硬换行、横线和竖线引导符，不适合直接当作 Markdown 段落渲染；需要网页展示时放入 `<pre>` 标签保留空白结构。

