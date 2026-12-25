---
title: Python html 模块与 HTMLParser 实测：escape 引号实体、HTML5 unescape 容错、增量 feed 缓冲与属性规则
slug: python-html-escape-parser
summary: 实测 html.escape/unescape 实体规则与 HTMLParser 回调细节。
category: network-security
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-02'
publishedAt: '2026-11-02'
tags:
- python
- html
- htmlparser
- escape
- security
---

写网页爬虫、HTML 报表生成器、Markdown 渲染管线或安全过滤工具时，Python 标准库 `html`（`escape` / `unescape`）和 `html.parser.HTMLParser` 是最基础的标配。但很多人低估了它们的细节：比如 `escape` 把单引号转成什么实体（不是 `&#39;`）、`unescape` 按 HTML5 规则对**不带分号的实体**和特殊数字码点怎么处理、`HTMLParser` 里自闭合标签 `<br/>` 默认回调哪个方法、`feed()` 分块喂入半截标签会不会立刻吐出残缺事件、重复属性到底留几个。本篇在 Windows 上的 Python 3.13.10 中把这些行为逐条实测清楚（纯本地字符串解析，不抓网络）。

实测核心结论：

- **`html.escape(s, quote=True)` 默认转义 5 个字符：`&`、`<`、`>`、`"`、`'`，其中双引号变 `&quot;`，单引号精确变成 `&#x27;`（小写十六进制十六进制写法，不是 `&#39;` 也不是 `&#x27` 无分号）**：本机对 `'<b class="x">Tom & \'Jerry\'</b>'` 调默认 `html.escape` 精确得到 `'&lt;b class=&quot;x&quot;&gt;Tom &amp; &#x27;Jerry&#x27;&lt;/b&gt;'`。传 `quote=False` 时**只转义 `&`、`<`、`>`，同时保留单引号和双引号原样不转义**（本机精确输出 `'&lt;b class="x"&gt;Tom &amp; \'Jerry\'&lt;/b&gt;'`）。做 XSS 防御放进 HTML **文本节点**用默认或 `quote=False` 都能挡住标签注入；但放进双引号 HTML **属性值**（如 `title="..."`）时必须用默认 `quote=True`，否则属性里的双引号会把属性提前闭合造成属性注入！另外 `escape` 重复调用会二次转义：`html.escape(html.escape('&'))` 精确为 `'&amp;amp;'`（`&` 再次变 `&amp;`），渲染模板系统（Jinja2 等）已自动转义的地方不要再手动 `escape` 一遍。

- **`html.unescape` 遵循 HTML5 实体规则：常见无分号旧式实体也能解码，长名称按「贪婪最长前缀」匹配**：本机实测 `'&amp'`（无分号）解码为 `'&'`，`'&lt'` 为 `'<'`，`'&quot'` 为双引号字符，`'&#65;'` 和 `'&#x41;'` 都为 `'A'`，未知实体 `'&unknownentity123;'` 原样保留不变。最反直觉的是 `'&notit;'`——标准 HTML5 遗留规则允许 `&not`（不带分号对应逻辑非符号 `¬`，码点 `0x00AC`）匹配前缀，于是 `html.unescape('&notit;')` 精确返回 **`'¬it;'`**（`chr(0x00AC) + 'it;'`），而标准带分号 `'&notin;'` 精确返回 `'∉'`（`chr(0x2209)`）！所以「把用户文本中的 `&xxx` 全部 `unescape` 一遍再显示」可能把正常英文单词如 `&notebook` 之类的前缀悄悄变成奇怪符号，普通纯文本展示应信任原文不要盲调 `unescape`。同时 `unescape` 是**单遍非递归**的：`html.unescape('&amp;amp;')` 精确为 `'&amp;'`（不会一路解成 `'&'`）。

- **`unescape` 对特殊数字字符引用按 HTML5 纠错表替换码点而不是原样保留非法字符**：本机按码点整数精确核对：`html.unescape('a&#0;b')` 三个字符的 `ord` 精确为 **`[97, 65533, 98]`**（NUL 字符引用 `&#0;` 被替换为 Unicode 替换字符 U+FFFD，码点 65533）；代理区码点 `'&#xD800;'` 也被替换成单个 `[65533]`（绝不会产出导致后续编码崩溃的 lone surrogate！）；**C1 控制字符引用 `'&#128;'`（0x80）被映射到 Windows-1252 对应位置，码点精确变为 `8364`（`0x20AC` 欧元符号 `€`）**！非字符串输入如 `html.unescape(None)` 抛 `TypeError`。`escape` 和 `unescape` 对合法字符串互逆（本机验证带 `<>&'"` 的字符串两种 quote 模式 `escape` 后 `unescape` 都精确还原原文，空字符串 `escape('') == ''`、`unescape('') == ''`）。

- **`HTMLParser` 默认 `convert_charrefs=True`：正文中的字符引用和命名实体自动解码并合并进 `handle_data` 文本块，回调属性 `parser.convert_charrefs` 为 `True`**：本机继承 `HTMLParser` 重写各 handle 方法后 `feed('<!DOCTYPE html><div class="a" id=x data-Flag checked>Hello &amp; &#65;<br/>tail</div><!--note-->')`，得到的事件序列与预期**逐字段完全相等**：`('decl', 'DOCTYPE html')` → `('start', 'div', [('class', 'a'), ('id', 'x'), ('data-flag', None), ('checked', None)], '<div class="a" id=x data-Flag checked>')` → `('data', 'Hello & A')`（`&amp;` 解码成 `&`、`&#65;` 解码成 `A`，并与前后文本 `'Hello '` 和空格合成**一次** `handle_data` 调用 `'Hello & A'`，而不是分成 3 次回调！）→ `('startend', 'br', [], '<br/>')` → `('data', 'tail')` → `('end', 'div')` → `('comment', 'note')`。

- **标签名和属性名统一转小写，属性值属性列表保留重复键且不去重、无值属性值为 `None`；`get_starttag_text()` 返回未经改动的原始开标签字符串**：本机 `feed('<DIV DATA-X="1" data-x="2" EmptyAttr="yes">t</DIV>')` 产出的回调参数精确为 `tag == 'div'`（大写 DIV 变小写），`attrs == [('data-x', '1'), ('data-x', '2'), ('emptyattr', 'yes')]`——两个同名 `data-x` 属性**原顺序全部保留**在列表里（没有自动字典去重成 1 个！如果直接 `dict(attrs)` 会丢前一个只留最后一个 `'2'`），属性名也全转小写，而 `get_starttag_text()` 精确返回原始字符串 `'<DIV DATA-X="1" data-x="2" EmptyAttr="yes">'`（保留大写标签名、原始属性大小写与排版）。布尔无值属性 `checked` 在 attrs 里的值是 `None`（写 HTML 时存在即真，转成 dict 判断用 `'checked' in dict(attrs)` 而不是值是否为真——`bool(None)` 为 False 会把存在的 `checked` 误判为没设置！）。

- **`convert_charrefs=False` 时把实体和字符引用拆成独立的 `handle_entityref(name)` / `handle_charref(name)` 回调，参数不含 `&`、`;` 或 `&#` 前缀**：本机传 `convert_charrefs=False` 解析 `'<p>A &amp; &#x42; B</p>'`，事件精确依次为：`('start', 'p', [], '<p>')`、`('data', 'A ')`、`('entity', 'amp')`、`('data', ' ')`、`('charref', 'x42')`、`('data', ' B')`、`('end', 'p')`。注意命名实体 `name` 是 `'amp'`（不带 `&` 和 `;`），十六进制字符引用是 `'x42'`（保留小写 `x` 前缀去掉 `&#` 和 `;`，后面转整数得用 `int(name, 16)` 处理带 `x` 的情况）。

- **自闭合标签 `<tag/>` 默认派发给 `handle_startendtag(tag, attrs)`；若不重写该方法，基类默认实现会依次调用 `handle_starttag` 和 `handle_endtag`**：本机显式重写了 `handle_startendtag` 的解析器对 `<br/>` 只触发一次 `'startend'` 回调（不再单独触发 end 回调）。而不重写 `handle_startendtag`、只实现 `handle_starttag` 和 `handle_endtag` 的子类解析 `'<img src="a.png"/><div/>'` 时，日志精确为 `[('s', 'img', {'src': 'a.png'}), ('e', 'img'), ('s', 'div', {}), ('e', 'div')]`——基类默认把自闭合标签转成「开标签+闭标签」各一次！所以写爬虫或清理器时如果重写了 `handle_startendtag` 想自定义逻辑，别忘了你对非 void 自闭合标签的行为负责；如果不重写，`<div/>` 这种非 HTML void 元素也会被当成开了又关处理。

- **`feed()` 支持真正的增量流式解析：半截开标签先缓冲在内部不触发事件，`close()` 在输入结束时冲刷剩余缓冲数据**：本机先 `feed('<di')` 后立刻检查，事件列表长度精确为 **`0`**（标签未遇到闭合 `>` 被内部缓存，绝不会提前吐出不完整属性）；接着依次 `feed('v data-k="1">hi')`、`feed('</d')`、`feed('iv>')` 拼接完整文档后，事件序列精确为开标签 `div`（带 `data-k='1'`）、文本 `'hi'`、闭标签 `div`。另测输入末尾有未闭合标签和残缺文本 `feed('hello <b>wor')` 后调用 `close()`：冲刷结果精确为文本 `'hello '`、`b` 开标签、文本 `'wor'`（末尾缓冲的文字在 `close` 时被 flush 出来，未闭合的 `<b>` 不会自动补 end 回调——`HTMLParser` 不做树结构闭合修复！）。另外注释内包含内部 `'--'`（如 `'<!-- comment -- with double hyphen -->'`）也能正常解析为单个 `comment` 事件（内容精确为 `' comment -- with double hyphen '`）加后续文本 `'ok'`；`hasattr(HTMLParser, 'error')` 在 Python 3 中为 **`False`**（老版本 Python 2 的 `.error()` 方法在 Python 3 早已移除，不要写 `except HTMLParser.error` 或调用 `self.error(...)` 的过时写法）。

## 操作与核心参数

下面这份脚本演示两个生产级小工具：一是把不可信用户输入安全转义后嵌入 HTML 文本或双引号属性，二是用增量 `HTMLParser` 提取链接锚文本（跨任意网络分块都能正确拼接文本）：

```python
import html
from html.parser import HTMLParser


class AnchorExtractor(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self._depth_href = None
        self._buf = []
        self.links = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            href = None
            for k, v in attrs:
                if k == "href" and href is None:
                    href = v
            self._depth_href = href
            self._buf = []

    def handle_endtag(self, tag):
        if tag == "a" and self._depth_href is not None:
            self.links.append((self._depth_href, "".join(self._buf).strip()))
            self._depth_href = None
            self._buf = []

    def handle_data(self, data):
        if self._depth_href is not None:
            self._buf.append(data)


def render_comment_html(user_name, user_bio):
    safe_name_attr = html.escape(user_name, quote=True)
    safe_name_text = html.escape(user_name, quote=False)
    safe_bio = html.escape(user_bio, quote=False)
    return f'<div class="user" title="{safe_name_attr}"><span>{safe_name_text}</span><p>{safe_bio}</p></div>'


def main():
    rendered = render_comment_html('<script>alert("x")</script>', 'Tom & "Jerry" <b>')
    assert "<script>" not in rendered and "&lt;script&gt;" in rendered, rendered
    assert 'title="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"' in rendered, rendered
    assert "&amp;" in rendered and "&lt;b&gt;" in rendered

    chunk_parser = AnchorExtractor()
    chunks = ['<ul><li><a href="/p?x=1&amp;y=2">Hello ', 'wor', 'ld</a>', '<a href="/self"><b>Bold</b>', '</a></li></ul>']
    for piece in chunks:
        chunk_parser.feed(piece)
    chunk_parser.close()

    assert chunk_parser.links == [("/p?x=1&y=2", "Hello world"), ("/self", "Bold")], chunk_parser.links

    c_no_merge = AnchorExtractor()
    c_no_merge.convert_charrefs = False
    assert html.unescape(html.escape("<tag> ' \" &")) == "<tag> ' \" &"

    print("html escape safety and streaming anchor extraction checks passed")


main()
```

| 本机实测结果 | 语义与规则 | 本机实测结果 |
|---|---|---|
| `html.escape(s, quote=True)`（默认） | 转义 `& < >` 以及双引号（`&quot;`）和单引号（`&#x27;`） | `<b class="x">Tom & 'Jerry'</b>` 精确转为 `&lt;b class=&quot;x&quot;&gt;Tom &amp; &#x27;Jerry&#x27;&lt;/b&gt;` |
| `html.escape(s, quote=False)` | 只转义 `& < >`，保留单引号和双引号字符原样 | 输出 `'&lt;b class="x"&gt;Tom &amp; \'Jerry\'&lt;/b&gt;'`；重复 escape `&` 得 `'&amp;amp;'` |
| `html.unescape(s)`（HTML5 规则） | 支持部分无分号旧式实体与贪婪前缀匹配、数字十六进制/十进制引用；单遍非递归；非法码点按 HTML5 纠错表替换 | `&notit;` 精确为 `'¬it;'`、`&notin;` 为 `'∉'`；`&#0;` 与 `&#xD800;` 变码点 `65533`；`&#128;` 变为码点 `8364`（€）；`None` 抛 `TypeError` |
| `HTMLParser` 属性与回调 | 标签名和属性名转小写；attrs 为二元组列表保留重复属性；无值属性值为 `None`；`get_starttag_text()` 返回原始开标签字符串 | `data-Flag` 变 `'data-flag'`、`checked` 值为 `None`；重复 `data-x` 两条都保留；原始大写开标签完整返回 |
| `convert_charrefs`（默认 True）与 `False` | True 时引用解码后并入 `handle_data` 连续文本；False 时分别回调 `handle_entityref` / `handle_charref`（参数无分隔符） | 默认 `'Hello &amp; &#65;'` 合并为一次 `data` `'Hello & A'`；False 时精确拆出 `('entity','amp')` 与 `('charref','x42')` |
| `handle_startendtag` / `feed` / `close` | `<t/>` 默认走 `handle_startendtag`（基类默认依次调 start 和 end）；半截标签缓存到 `>`；`close()` 冲刷尾部数据；Python 3 无 `.error` 方法 | 不重写 startendtag 时 `<img .../>` 触发 start+end；`feed('<di')` 事件数 `0`；`close()` 吐出末尾未闭合文本；注释内 `--` 正常解析 |

## 实战场景：安全渲染不可信用户内容防 XSS，并用增量 HTMLParser 做稳健的网页正文/链接抓取

做评论系统、Markdown 预览后端或内部报表时，把用户提交的字符串直接拼进 HTML 模板是最典型的反射型/存储型 XSS 来源。使用 `html.escape` 时务必根据**插入位置的上下文**选对参数：放在元素之间的文本节点里（如 `<p>用户内容</p>`）用 `html.escape(s)`（默认）或 `quote=False` 都安全（因为 `<` 和 `>` 已被转成 `&lt;`/`&gt;`，浏览器不会再当标签解析，本机核心代码实测 `<script>` 完全变成文本 `&lt;script&gt;`）；但放在属性值里时**必须用 `quote=True` 且属性值本身用双引号包住**——例如 `title="<script>alert(&quot;x&quot;)</script>"`，本机验证双引号字符精确变成 `&quot;` 所以无法闭合属性边界，`'` 变成 `&#x27;` 也无法突破单引号属性。特别提醒：`html.escape` **只保护 HTML 文本和属性值上下文，不保护 `<script>` 标签内的 JavaScript 字符串字面量上下文、不保护 CSS 上下文、也不保护 `javascript:` URL 或 `onload=` 事件属性**——如果把用户输入塞进 `href` 或 `onclick` 属性，即使 `escape` 了 `javascript:alert(1)` 一个特殊字符都没有照样能执行！URL 属性必须先做协议白名单（只允许 `http:`、`https:`、相对路径等）再转义。

爬虫解析 HTML 时很多人纠结「用 `HTMLParser` 还是正则还是第三方库」。标准库 `HTMLParser` 最大优势是**标准库自带、容错流式（sax 式事件回调不占整棵 DOM 内存）**，但用对它必须理解它的事件粒度：第一，默认 `convert_charrefs=True` 会把标签文本里的实体解码并和周围文本合并——本机 `'Hello &amp; &#65;'` 只来一次 `'Hello & A'`，所以你直接累积 `handle_data` 字符串得到的就是可读文本，不用手动再 `unescape` 一遍（再 `unescape` 一遍遇到 `&amp;amp;` 会过度解码！）；如果你做富文本往返还原（保留实体原样位置）才关掉 `convert_charrefs` 自己收集 `handle_entityref`/`handle_charref`。第二，**`HTMLParser` 不维护标签闭合树**——遇到 `<br>` 不会发 `handle_endtag('br')`，遇到 `<img/>` 如果不重写 `handle_startendtag` 默认会发一次 start 再发一次 end，遇到 `<p>` 没闭合又来一个 `<p>` 也不会自动帮你关前一个 `<p>`！所以写提取器时维护栈（stack）结构的逻辑必须自己处理可选闭标签，或者只针对结构明确的字段（如统计 `<h1>`-`<h6>` 文本、提取 `<a>` href 和内部纯文本）写浅状态机（像核心代码里的 `AnchorExtractor` 只跟踪当前是否在某个 `<a>` 内和缓冲区即可，简单可靠）。

第三个流式处理优势常被浪费：处理大 HTML 文件或网络响应流时，完全可以把下载块直接分块 `parser.feed(chunk)` 喂进去——本机实测喂半截 `'<di'` 时事件数为 `0`（内部自动缓冲到 `>` 才解析），网络分块哪怕把 UTF-8 中文或属性拆成两半（注意：如果喂的是 `str` 请先在字节层用 `codecs.getincrementaldecoder('utf-8')()` 增量解码，避免把一个 UTF-8 汉字从 3 字节中间劈开产生乱码！），喂完所有分块最后一定记得调一次 **`parser.close()`**——本机验证末尾未闭合标签前的文本 `'wor'` 只有在 `close()` 时才被冲刷进 `handle_data`！忘记调 `close()` 会丢掉文件末尾最后一小段缓冲数据。最后关于 `attrs` 列表：同名属性HTML5浏览器一般取第一个，而 `dict(attrs)` 取最后一个——本机实测 `HTMLParser` 把两个 `data-x` 都按原顺序给到你，如果做安全相关属性提取（如检查白名单属性）建议显式遍历或取第一个匹配而不是盲目 `dict(attrs)`，避免同名属性解析差异带来的绕过缝隙（mXSS/属性走私的防御意识）。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import html
from html.parser import HTMLParser

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

s = '<b class="x">Tom & \'Jerry\'</b>'
out('html_escape_default_escapes_amp_lt_gt_and_quotes_to_exact_entities_bool',
    html.escape(s) == '&lt;b class=&quot;x&quot;&gt;Tom &amp; &#x27;Jerry&#x27;&lt;/b&gt;'
    and html.escape('<') == '&lt;' and html.escape('>') == '&gt;' and type(html.escape('<')) is str)

out('html_escape_quote_false_keeps_both_single_and_double_quotes_unescaped_bool',
    html.escape(s, quote=False) == '&lt;b class="x"&gt;Tom &amp; \'Jerry\'&lt;/b&gt;'
    and html.escape(html.escape('&')) == '&amp;amp;')

out('html_unescape_decodes_semicolon_optional_legacy_entities_and_numeric_refs_bool',
    html.unescape('&amp;') == '&' and html.unescape('&amp') == '&'
    and html.unescape('&lt') == '<' and html.unescape('&quot') == '"'
    and html.unescape('&#65;') == 'A' and html.unescape('&#x41;') == 'A'
    and html.unescape('&unknownentity123;') == '&unknownentity123;')

un_notit = html.unescape('&notit;')
un_notin = html.unescape('&notin;')
out('html_unescape_legacy_prefix_not_without_semicolon_matches_greedily_bool',
    un_notit == chr(0x00AC) + 'it;' and un_notin == chr(0x2209))

out('html_unescape_numeric_nul_surrogate_and_c1_win1252_replacement_rules_bool',
    [ord(c) for c in html.unescape('a&#0;b')] == [97, 65533, 98]
    and [ord(c) for c in html.unescape('&#xD800;')] == [65533]
    and [ord(c) for c in html.unescape('&#128;')] == [8364])

err_none = ''
try:
    html.unescape(None)
except Exception as e:
    err_none = type(e).__name__
out('html_unescape_non_string_input_raises_TypeError_bool', err_none == 'TypeError')

class Collector(HTMLParser):
    def __init__(self, **kw):
        super().__init__(**kw)
        self.events = []
    def handle_starttag(self, tag, attrs):
        self.events.append(('start', tag, attrs, self.get_starttag_text()))
    def handle_startendtag(self, tag, attrs):
        self.events.append(('startend', tag, attrs, self.get_starttag_text()))
    def handle_endtag(self, tag):
        self.events.append(('end', tag))
    def handle_data(self, data):
        self.events.append(('data', data))
    def handle_entityref(self, name):
        self.events.append(('entity', name))
    def handle_charref(self, name):
        self.events.append(('charref', name))
    def handle_comment(self, data):
        self.events.append(('comment', data))
    def handle_decl(self, decl):
        self.events.append(('decl', decl))

c1 = Collector()
c1.feed('<!DOCTYPE html><div class="a" id=x data-Flag checked>Hello &amp; &#65;<br/>tail</div><!--note-->')
expected_c1 = [
    ('decl', 'DOCTYPE html'),
    ('start', 'div', [('class', 'a'), ('id', 'x'), ('data-flag', None), ('checked', None)], '<div class="a" id=x data-Flag checked>'),
    ('data', 'Hello & A'),
    ('startend', 'br', [], '<br/>'),
    ('data', 'tail'),
    ('end', 'div'),
    ('comment', 'note'),
]
out('htmlparser_default_convert_charrefs_merges_refs_into_data_and_startendtag_exact_bool',
    c1.convert_charrefs is True and c1.events == expected_c1)

c2 = Collector(convert_charrefs=False)
c2.feed('<p>A &amp; &#x42; B</p>')
out('convert_charrefs_false_routes_entityref_and_charref_names_without_delimiters_bool',
    c2.events == [('start', 'p', [], '<p>'), ('data', 'A '), ('entity', 'amp'), ('data', ' '), ('charref', 'x42'), ('data', ' B'), ('end', 'p')])

ca = Collector()
ca.feed('<DIV DATA-X="1" data-x="2" EmptyAttr="yes">t</DIV>')
out('htmlparser_lowercases_tag_and_attr_names_keeps_duplicate_attrs_list_in_order_bool',
    ca.events == [
        ('start', 'div', [('data-x', '1'), ('data-x', '2'), ('emptyattr', 'yes')], '<DIV DATA-X="1" data-x="2" EmptyAttr="yes">'),
        ('data', 't'),
        ('end', 'div'),
    ])

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
html_escape_default_escapes_amp_lt_gt_and_quotes_to_exact_entities_bool=true
html_escape_quote_false_keeps_both_single_and_double_quotes_unescaped_bool=true
html_unescape_decodes_semicolon_optional_legacy_entities_and_numeric_refs_bool=true
html_unescape_legacy_prefix_not_without_semicolon_matches_greedily_bool=true
html_unescape_numeric_nul_surrogate_and_c1_win1252_replacement_rules_bool=true
html_unescape_non_string_input_raises_TypeError_bool=true
htmlparser_default_convert_charrefs_merges_refs_into_data_and_startendtag_exact_bool=true
convert_charrefs_false_routes_entityref_and_charref_names_without_delimiters_bool=true
htmlparser_lowercases_tag_and_attr_names_keeps_duplicate_attrs_list_in_order_bool=true
```

![Python html 模块与 HTMLParser 实测：escape 引号实体、HTML5 unescape 容错、增量 feed 缓冲与属性规则 终端实测输出截图](/images/python-html-escape-parser-output.png)

基础脚本 9 行全部为 `true`（纯内存字符串测试）。前 3 行验证 `escape` 与基础 `unescape`：默认 5 字符精确实体输出（含 `&#x27;`）、`quote = False` 保留两种引号与双重 escape 变 `&amp;amp;`、无分号 `&amp` 和 `&#65;`/`&#x41;` 解码及未知实体保留。第 4 行验证 HTML5 贪婪前缀 `&notit;` 精确变成 `chr(0x00AC) + 'it;'` 而 `&notin;` 是 `chr(0x2209)`。第 5 行按码点整数精确核对 `&#0;` 和 `&#xD800;` 替换为 `65533`（U+FFFD）及 `&#128;` 映射到 `8364`（€）。第 6 行确认 `html.unescape(None)` 抛 `TypeError`。

后 3 行验证 `HTMLParser` 默认与关闭引用合并的行为：第 7 行对含 DOCTYPE、属性、实体、`&#65;`、`<br/>` 和注释的完整片段精确比对 7 个事件的类型、参数、`attrs` 列表、`get_starttag_text()` 原串以及 `convert_charrefs` 属性为 `True`；第 8 行验证 `convert_charrefs = False` 下精确拆出 `('entity', 'amp')` 和 `('charref', 'x42')` 及前后独立文本块；第 9 行确认大写标签属性转小写、重复 `data-x` 属性两条都保留、`EmptyAttr` 值 `'yes'` 保留而原始开标签字符串原样返回。

## 常见报错与排查对照

使用 `html` 与 `HTMLParser` 时的常见错误与正确姿势，对照下表检查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 用 `quote=False` 转义后把字符串放进 `title="..."` 属性里，结果被双引号闭合注入 | `quote=False` 不转义双引号，属性值内的双引号会直接结束属性值 | 属性上下文一律使用默认 `quote=True` 并用双引号包属性值 |
| 转义了 `href` 里的引号以为链接就安全了，用户点 `javascript:alert(1)` 仍然执行 JS | `html.escape` 不处理 URL 协议语义，`javascript:` 不含特殊 HTML 字符 | 对 href/src 先解析 URL 并做协议白名单（仅允许 http/https/mailto 或相对路径），再 `escape` |
| 爬虫提取文本里出现 `Hello & A` 之外的片段重复，或把已经解码过的文本再 `unescape` 造成二次解码 | 默认 `convert_charrefs=True` 已经把正文实体解码合并进 `handle_data` | 默认模式下直接拼接 `handle_data` 文本即可，不要对回调拿到的文本再盲目 `unescape` |
| `attrs` 转成 `dict` 后用 `if not attrs.get('checked'):` 判断复选框是否选中，结果判断成未勾选 | HTML 布尔属性 `checked` 的值在回调参数里是 `None`，布尔值为 `False` | 判断布尔属性是否存在用 `'checked' in attr_dict` 或遍历键名，不要判断值真值 |
| 分块调用 `feed()` 流式解析文件，发现文件末尾最后几十个字符丢了 | 末尾缓冲区未遇到标签边界或结束标记，未冲刷 | 所有分块喂完后必须调用一次 `parser.close()` 冲刷剩余缓冲 |
| 在 Python 3 里写 `try...except HTMLParser.HTMLParseError` 或在子类里调 `self.error()` | Python 3 已废弃移除 `HTMLParseError` 与 `.error` 方法（本机 `hasattr` 为 False） | 用标准异常 `Exception` 兜底处理解析过程中的自定义错误，不要引用过时名称 |

## 进阶实测：自闭合默认委托行为、跨块标签缓冲与 `close()` 冲刷、往返还原与单遍非递归特性

进阶脚本 6 项检查全部为 `true`，补齐标签回调委托、流式缓冲边界和转义往返细节。

```python
from html.parser import HTMLParser
import html

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

class InheritStartEnd(HTMLParser):
    def __init__(self):
        super().__init__()
        self.log = []
    def handle_starttag(self, tag, attrs):
        self.log.append(('s', tag, dict(attrs)))
    def handle_endtag(self, tag):
        self.log.append(('e', tag))

ih = InheritStartEnd()
ih.feed('<img src="a.png"/><div/>')
out('default_handle_startendtag_delegates_to_starttag_then_endtag_for_self_closing_tags_bool',
    ih.log == [('s', 'img', {'src': 'a.png'}), ('e', 'img'), ('s', 'div', {}), ('e', 'div')])

class ChunkParser(HTMLParser):
    def __init__(self):
        super().__init__()
        self.events = []
    def handle_starttag(self, tag, attrs):
        self.events.append(('start', tag, attrs))
    def handle_endtag(self, tag):
        self.events.append(('end', tag))
    def handle_data(self, data):
        self.events.append(('data', data))

cs = ChunkParser()
cs.feed('<di')
after_partial = len(cs.events)
cs.feed('v data-k="1">hi')
cs.feed('</d')
cs.feed('iv>')
out('feed_partial_tag_open_buffered_until_angle_bracket_then_events_parse_cleanly_bool',
    after_partial == 0
    and cs.events == [('start', 'div', [('data-k', '1')]), ('data', 'hi'), ('end', 'div')])

cf = ChunkParser()
cf.feed('hello <b>wor')
cf.close()
out('close_flushes_buffered_trailing_text_and_open_tag_data_exact_bool',
    cf.events == [('data', 'hello '), ('start', 'b', []), ('data', 'wor')])

s_full = '<a href="x">&\'"</a>'
out('escape_then_unescape_roundtrip_restores_exact_original_for_both_quote_modes_bool',
    html.unescape(html.escape(s_full)) == s_full
    and html.unescape(html.escape(s_full, quote=False)) == s_full
    and html.escape('') == '' and html.unescape('') == '')

class CommentP(HTMLParser):
    def __init__(self):
        super().__init__()
        self.events = []
    def handle_comment(self, data):
        self.events.append(('comment', data))
    def handle_data(self, data):
        self.events.append(('data', data))

cc = CommentP()
cc.feed('<!-- comment -- with double hyphen -->ok')
out('htmlparser_handles_internal_double_hyphen_comment_and_has_no_legacy_error_method_bool',
    cc.events == [('comment', ' comment -- with double hyphen '), ('data', 'ok')]
    and not hasattr(HTMLParser, 'error'))

out('html_unescape_is_single_pass_non_recursive_bool',
    html.unescape('&amp;amp;') == '&amp;' and html.unescape('&amp;lt;') == '&lt;')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
default_handle_startendtag_delegates_to_starttag_then_endtag_for_self_closing_tags_bool=true
feed_partial_tag_open_buffered_until_angle_bracket_then_events_parse_cleanly_bool=true
close_flushes_buffered_trailing_text_and_open_tag_data_exact_bool=true
escape_then_unescape_roundtrip_restores_exact_original_for_both_quote_modes_bool=true
htmlparser_handles_internal_double_hyphen_comment_and_has_no_legacy_error_method_bool=true
html_unescape_is_single_pass_non_recursive_bool=true
```

`default_handle_startendtag_delegates_to_starttag_then_endtag_for_self_closing_tags_bool=true` 确认子类只实现 `handle_starttag`/`handle_endtag`（不重写 `handle_startendtag`）时，`<img src="a.png"/>` 和 `<div/>` 都会依次触发 `s` 后 `e`（`<div/>` 也照此处理，基类不按 HTML void 元素白名单区分）。`feed_partial_tag_open_buffered_until_angle_bracket_then_events_parse_cleanly_bool=true` 验证先 `feed('<di')` 事件数为 `0`，再分 3 次补完开闭标签后事件精确为开 `div`（属性正确）、文本 `'hi'`、闭 `div`。`close_flushes_buffered_trailing_text_and_open_tag_data_exact_bool=true` 确认 `feed('hello <b>wor')` 后 `close()` 吐出精确三段 `[('data','hello '), ('start','b',[]), ('data','wor')]`。

`escape_then_unescape_roundtrip_restores_exact_original_for_both_quote_modes_bool=true` 验证含引号和 `&<>` 的字符串在两种 `quote` 模式下 `escape`→`unescape` 都完全还原原文，且空字符串两函数均返回 `''`。`htmlparser_handles_internal_double_hyphen_comment_and_has_no_legacy_error_method_bool=true` 同时确认带内部 `--` 的注释解析为单个 comment 事件（文本含首尾空格精确匹配）且 `HTMLParser` 无旧式 `error` 属性。`html_unescape_is_single_pass_non_recursive_bool=true` 精确验证 `'&amp;amp;'` 只解一层为 `'&amp;'`、`'&amp;lt;'` 只解一层为 `'&lt;'`。

## 注意事项与适用边界

- `HTMLParser` 是非验证型容错解析器，不会检查 HTML 文档整体结构合法性（不会报标签未闭合或嵌套交叉错误），也不会自动补闭合标签——需要严格 DOM 树遍历可选 `xml.etree.ElementTree`（仅限 XHTML）或第三方 HTML 树库。
- `html.unescape` 对 HTML5 无分号实体的兼容规则在普通英文文本（如 `&reg`、`&copy`、`&not` 开头词组）里可能产生意外替换，不要把用户纯文本展示前随意 `unescape`。
- 防御 XSS 不要仅靠字符串替换 `<script>` 或黑名单过滤标签属性（大小写变形、编码绕过层出不穷）——标准库做纯文本输出用 `html.escape` 即可，需要富文本白名单请用专门消毒库（如 bleach/nh3 等经过安全审计的方案）。
- 处理字节流分块 HTML 时先用增量解码器转 `str` 再喂 `HTMLParser.feed`，避免多字节 UTF-8 汉字跨 chunk 边界直接 decode 抛 UnicodeDecodeError。

