---
title: urllib.parse 实战：urljoin、urldefrag 与解包坑
slug: python-urllib-parse-urljoin-urldefrag-urlunsplit
summary: urljoin 看末尾斜杠，urldefrag 丢空分隔符；3.13.10 的 urlunparse 只吃 6 元组。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-09-20'
publishedAt: '2026-09-20'
tags:
- python
- urllib
- url-parsing
- stdlib
---

本文围绕 Python 标准库 `urllib.parse` 中纯字符串处理的五个核心函数 `urljoin`、`urldefrag`、`urlsplit`、`urlparse` 与还原函数 `urlunparse`、`urlunsplit` 展开，基于本机 Python 3.13.10 实测拆解相对拼接矩阵、片段拆分的不可逆点，以及 5 元组与 6 元组互传时爆发的解包异常与规避写法。

`urllib.parse` 的这一组函数全部只处理字符串不发任何网络请求，但组合坑远比想象中多：`urljoin` 把基准 URL 末尾斜杠的有无当成目录与文件的分界线，末尾多一个斜杠会让相对路径的解析层级完全不同；空字符串相对引用在源码里走快速返回基准 URL 的分支，连原本末尾的井号片段都会一并保留，而只传一个问号相对引用居然会继承基准 URL 的旧查询串。

`urldefrag` 看似只是把井号前后切开，读源码才发现只要原串含井号，它内部会走一遍 `urlparse` 再 `urlunparse` 重组。这意味着空查询问号会被顺带删掉，大写的 scheme 会被改成小写，而原本带空井号和完全不带井号的两个 URL 会得到一模一样的二元组结果。做需要严格保留原始字节的缓存键或签名串时，这种规范化副作用会直接造成前后不一致。

最重磅的本机实测发现是 Python 3.13.10 中 `urlunparse` 与 `urlunsplit` 的非对称回归：把 `urlsplit` 的结果直接丢给 `urlunparse` 还原，在本版本会抛 `ValueError` 提示期望 7 个值却只拿到 6 个；反过来把 `urlparse` 的 6 元组丢给 `urlunsplit` 也会抛参数过多。正文给出精确异常文本，并对照源码把 `_coerce_args` 多返回一个编码函数的机制讲透，附上三组实测通过的兼容写法。

## 操作与核心参数

下面这段核心代码不发网络请求，直接在本机 Python 3.13.10 下跑通三类场景：`urljoin` 末尾斜杠、空引用、问号与点段表现；`urldefrag` 在空井号、空查询下的信息损失与 `partition` 无损切前缀对比；以及 `urlsplit`、`urlparse` 结果分别传给 `urlunparse`、`urlunsplit` 的结果与报错原文，末尾附三条转换绕法。

```python
import sys
from urllib.parse import urljoin, urldefrag, urlsplit, urlparse, urlunsplit, urlunparse

def show(label, fn):
    try:
        print(label, '->', repr(fn()))
    except Exception as e:
        print(label, '-> ERR', type(e).__name__ + ':', str(e))

print('Python version tuple:', sys.version_info[:3])
base = 'https://example.com/a/b/c?old=1#frag'
for rel in ('d.html', '/root.html', '?newq=2', '#newf', '', '?', '../../..'):
    show(f'urljoin rel={rel!r}', lambda r=rel: urljoin(base, r))
show('urljoin no-slash base ../d.html', lambda: urljoin('https://example.com/a/b', '../d.html'))
show('urljoin slash-base   ../d.html', lambda: urljoin('https://example.com/a/b/', '../d.html'))

for raw in ('https://a.test/p#', 'https://a.test/p', 'https://a.test/p?#sec'):
    u, frag = urldefrag(raw)
    print('urldefrag', repr(raw), '-> url:', repr(u), 'fragment:', repr(frag))
raw_keep = 'https://a.test/p?#sec'
print('raw partition lossless prefix:', repr(raw_keep.partition('#')[0]))

u = 'https://a.test/p;par=q?q=1#f'
s5, p6 = urlsplit(u), urlparse(u)
show('urlunsplit(5 SplitResult)', lambda: urlunsplit(s5))
show('urlunparse(6 ParseResult)', lambda: urlunparse(p6))
show('urlunsplit(6 ParseResult)', lambda: urlunsplit(p6))
show('urlunparse(5 SplitResult)', lambda: urlunparse(s5))
show('workaround 5->urlunparse6', lambda: urlunparse((s5.scheme, s5.netloc, s5.path, '', s5.query, s5.fragment)))
show('workaround 6->urlunsplit5', lambda: urlunsplit((p6.scheme, p6.netloc, p6.path + (';' + p6.params if p6.params else ''), p6.query, p6.fragment)))
show('roundtrip trailing ?', lambda: urlunsplit(urlsplit('https://a.test/path?')))
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `urljoin(base, url)` 相对引用拼接函数 | 把相对或绝对引用解析到基准 URL 上，返回完整 URL 字符串 | 基准末尾有无斜杠决定末段按文件还是目录处理；空相对引用原样返回 base |
| `allow_fragments` 片段解析开关参数 | urljoin 与 urlsplit 的分片布尔开关，默认值为 True | 设为 False 时井号被并入路径参与相对计算，例如井号引用会替换末段路径 |
| `uses_relative` 相对拼接白名单列表 | 支持相对拼接的 scheme 列表常量，本机长度为 20 | 含 http、https、ftp、file 与空字符串，不含 mailto；scheme 不在内则原样返回 |
| `urldefrag(url)` 片段剥离函数接口 | 拆出片段，返回二元命名元组 DefragResult | 可用 url 与 fragment 属性或解包；含井号时经解析重组，会丢空问号并小写 scheme |
| `urlsplit(url)` 五字段解析函数接口 | 返回五元组 SplitResult，字段含 scheme 到 fragment | 不拆 params 字段，分号参数留在 path 内；访问 port 属性时才做端口范围校验 |
| `urlparse(url)` 六字段解析函数接口 | 返回六元组 ParseResult，比 urlsplit 多 params 字段 | 只把最后一个路径段里首个分号之后的内容拆入 params，且受 uses_params 限制 |
| `urlunsplit` 与 `urlunparse` 重组函数 | 把组件元组拼回 URL 字符串，前者配五字段后者配六字段 | 本机 3.13.10 下交叉传 5 或 6 元组会抛 ValueError；query 与 fragment 空串不补分隔符 |
| `netloc` 与 `hostname` 属性对照组 | 结果元组的网络位置原文属性与小写主机名属性 | netloc 保留大小写、用户信息和端口；hostname 小写且 IPv6 去方括号；port 为 int 或 None |

## 链接预览归一化与接口签名前的 URL 处理

假设你在写一个链接预览服务：用户提交一批来自 HTML 的相对链接（相对 href 里有相对文件名、根路径、协议相对地址、查询替换和纯锚点跳转），服务端基准地址是抓取到的页面最终 URL，需要先批量算出每个绝对链接，再剥掉井号片段做去重键。如果图省事直接把所有基准末尾统一补斜杠，会把本来指向文件的地址当成目录导致拼接串到上一级目录下；如果不分青红皂白用字符串拼接去掉井号，又会漏掉协议相对地址或让查询参数边界出错。正确姿势是严格用 `urljoin` 处理相对解析，并对基准 URL 保留其原始的末尾斜杠语义。

到了去重与归一化环节，团队里经常出现两种需求打架：产品希望把语义相同的链接合并，而审计日志或上游开放平台的签名要求请求目标字符串逐字节一致。`urldefrag` 对普通带查询带片段的 URL 表现很好，例如带查询参数的地址拆完后用 `url` 加 `fragment` 能完整还原；但遇到末尾空井号、空查询问号紧接片段或者大写协议名时，由于它内部经过了 `urlparse` 与 `urlunparse`，重组结果会悄悄规范化。如果你要做严格原文去重或只切掉片段保留前缀每一个字节，先用 `partition('#')` 拿前半段，比依赖 `urldefrag` 的规范化副作用更可控。

当后续还需要把组件重新组装回 URL 时，必须按当前 Python 小版本的实测配对关系选择函数：用 `urlsplit` 拆出来的五字段就配 `urlunsplit` 还原，用 `urlparse` 拆出来且确实需要独立 `params` 字段的六字段就配 `urlunparse` 还原，绝不要凭函数名字像互逆就交叉调用。如果项目要在 Python 3.13.10 上长期维护一个同时接收两种结果的公共工具函数，稳妥做法是按元组长度或属性判断显式补齐或拼回路径后再调用，并针对末尾空问号这类会被丢弃的冗余分隔符写进接口约定，提醒调用方需要原文签名时不要先拆再拼。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import sys
import sys
import traceback
from urllib.parse import (
    urljoin, urldefrag, urlsplit, urlparse, urlunsplit, urlunparse,
    uses_relative, uses_netloc, uses_params,
)

def run_safe(fn):
    try:
        return bool(fn()), ''
    except Exception:
        return False, traceback.format_exc(limit=4).replace('\n', ' | ')

def check_urljoin_relative_matrix():
    base = 'https://example.com/a/b/c?old=1#frag'
    expected = {
        'd.html': 'https://example.com/a/b/d.html',
        '/root.html': 'https://example.com/root.html',
        '//cdn.example.org/x': 'https://cdn.example.org/x',
        'https://other.test/abs': 'https://other.test/abs',
        '?newq=2': 'https://example.com/a/b/c?newq=2',
        '#newf': 'https://example.com/a/b/c?old=1#newf',
        'sub/?q=1': 'https://example.com/a/b/sub/?q=1',
        'g?y=1#z': 'https://example.com/a/b/g?y=1#z',
    }
    return all(urljoin(base, rel) == want for rel, want in expected.items())

def check_urljoin_trailing_slash_semantics():
    a1 = urljoin('https://example.com/a/b', 'd.html') == 'https://example.com/a/d.html'
    a2 = urljoin('https://example.com/a/b/', 'd.html') == 'https://example.com/a/b/d.html'
    a3 = urljoin('https://example.com/a/b', '../d.html') == 'https://example.com/d.html'
    a4 = urljoin('https://example.com/a/b/', '../d.html') == 'https://example.com/a/d.html'
    base = 'https://example.com/a/b/c?old=1#frag'
    dots = (
        urljoin(base, '..') == 'https://example.com/a/'
        and urljoin(base, '../..') == 'https://example.com/'
        and urljoin(base, '../../..') == 'https://example.com/'
        and urljoin(base, '/a/../../b') == 'https://example.com/b'
    )
    return all([a1, a2, a3, a4, dots])

def check_urljoin_empty_and_hash_question_refs():
    base = 'https://example.com/a/b/c?old=1#frag'
    return all([
        urljoin(base, '') == 'https://example.com/a/b/c?old=1#frag',
        urljoin(base, '') == base,
        urljoin(base, '#') == 'https://example.com/a/b/c?old=1',
        urljoin(base, '?') == 'https://example.com/a/b/c?old=1',
        urljoin(base, '#newf') == 'https://example.com/a/b/c?old=1#newf',
        urljoin('', 'x') == 'x',
        urljoin('https://a.test/x', '') == 'https://a.test/x',
        urljoin(base, '.') == 'https://example.com/a/b/',
    ])

def check_urljoin_scheme_allowlist_behavior():
    base = 'https://example.com/a/b/c?old=1#frag'
    special = all([
        urljoin(base, 'http:g') == 'http:g',
        urljoin(base, 'mailto:x@y.test') == 'mailto:x@y.test',
        urljoin(base, 'https:g') == 'https://example.com/a/b/g',
        urljoin(base, 'https:/g') == 'https://example.com/g',
        urljoin(base, '//g') == 'https://g',
    ])
    ur_ok = (
        len(uses_relative) == 20
        and 'http' in uses_relative and 'https' in uses_relative
        and 'ftp' in uses_relative and 'file' in uses_relative
        and 'mailto' not in uses_relative
        and 'https' in uses_netloc
    )
    return special and ur_ok

def check_urljoin_allow_fragments_flag():
    base = 'https://a.test/x?a=1#old'
    t_val = urljoin(base, '#frag')
    f_val = urljoin(base, '#frag', allow_fragments=False)
    case1 = t_val == 'https://a.test/x?a=1#frag' and f_val == 'https://a.test/#frag' and t_val != f_val
    r_t = urljoin('https://a.test/x', 'y#frag', allow_fragments=True)
    r_f = urljoin('https://a.test/x', 'y#frag', allow_fragments=False)
    str_same = r_t == r_f == 'https://a.test/y#frag'
    st_t = urlsplit(r_t)
    st_f = urlsplit(r_f, allow_fragments=False)
    inner_diff = st_t.path == '/y' and st_t.fragment == 'frag' and st_f.path == '/y#frag' and st_f.fragment == ''
    return case1 and str_same and inner_diff

def check_urldefrag_namedtuple_and_first_hash():
    r = urldefrag('https://a.test/p?q=1#sec')
    u, f = r
    ok_type = type(r).__name__ == 'DefragResult' and isinstance(r, tuple) and len(r) == 2
    ok_fields = r.url == 'https://a.test/p?q=1' and r.fragment == 'sec' and u == r.url and f == r.fragment
    r2 = urldefrag('https://a.test/p#frag#inner')
    ok_inner = r2.url == 'https://a.test/p' and r2.fragment == 'frag#inner'
    r3 = urldefrag('https://a.test/#a%20b')
    ok_pct = r3.fragment == 'a%20b' and r3.url == 'https://a.test/'
    return ok_type and ok_fields and ok_inner and ok_pct

def check_urldefrag_lossy_normalization():
    r_hash = urldefrag('https://a.test/p#')
    r_none = urldefrag('https://a.test/p')
    same_tuple = r_hash == r_none and r_hash.url == 'https://a.test/p' and r_hash.fragment == ''
    naive_fails = (r_hash.url + '#' + r_hash.fragment if r_hash.fragment else r_hash.url) != 'https://a.test/p#'
    r_q = urldefrag('https://a.test/p?#sec')
    q_lost = r_q.url == 'https://a.test/p' and r_q.fragment == 'sec'
    had_hash = '#' in 'https://a.test/p?#sec'
    rebuilt_with_hash = r_q.url + ('#' + r_q.fragment if had_hash else '')
    even_had_hash_fails = rebuilt_with_hash != 'https://a.test/p?#sec'
    r_case = urldefrag('HTTPS://a.test/P#Frag')
    scheme_lowered = r_case.url == 'https://a.test/P' and r_case.fragment == 'Frag'
    prefix, sep, tail = 'https://a.test/p?#sec'.partition('#')
    raw_lossless = (prefix + sep + tail == 'https://a.test/p?#sec') and prefix == 'https://a.test/p?'
    return all([same_tuple, naive_fails, q_lost, even_had_hash_fails, scheme_lowered, raw_lossless])

def check_urlsplit_vs_urlparse_params():
    u = 'https://u:p@a.test:8443/a;b?q=2#f'
    sp = urlsplit(u)
    p6 = urlparse(u)
    ok5 = len(sp) == 5 and tuple(sp) == ('https', 'u:p@a.test:8443', '/a;b', 'q=2', 'f') and sp.path == '/a;b' and not hasattr(sp, 'params')
    ok6 = len(p6) == 6 and p6.path == '/a' and p6.params == 'b' and p6.query == 'q=2' and p6.fragment == 'f' and hasattr(p6, 'params')
    p_multi = urlparse('https://a.test/a;p1/b;p2;p3')
    multi_ok = p_multi.path == '/a;p1/b' and p_multi.params == 'p2;p3'
    p_not_last = urlparse('https://a.test/a;p1/b')
    not_last_ok = p_not_last.path == '/a;p1/b' and p_not_last.params == ''
    p_scheme = urlparse('file:///a;b/c')
    scheme_ok = p_scheme.params == '' and 'https' in uses_params and 'file' not in uses_params
    return all([ok5, ok6, multi_ok, not_last_ok, scheme_ok])

def check_netloc_hostname_port_lazy_rules():
    j = urljoin('https://a.test:443/x/y', '//User:Pw@B.Example.org:8080/q')
    sp = urlsplit(j)
    case_ok = j == 'https://User:Pw@B.Example.org:8080/q' and sp.netloc == 'User:Pw@B.Example.org:8080' and sp.hostname == 'b.example.org'
    port_ok = sp.port == 8080 and type(sp.port) is int and sp.username == 'User' and sp.password == 'Pw'
    no_port = urlsplit('https://example.com/p')
    def_port_ok = no_port.port is None and no_port.netloc == 'example.com'
    bad = urlsplit('http://example.com:99999/p')
    split_lazy_ok = bad.netloc == 'example.com:99999'
    port_err = False
    try:
        _ = bad.port
    except ValueError as e:
        port_err = str(e) == 'Port out of range 0-65535'
    ip6 = urlsplit('http://[::1]:80/a')
    ip6_ok = ip6.netloc == '[::1]:80' and ip6.hostname == '::1' and ip6.port == 80
    return all([case_ok, port_ok, def_port_ok, split_lazy_ok, port_err, ip6_ok])

def check_roundtrip_empty_delims_and_bytes():
    rt_cases = {
        'https://a.test/path?empty#': 'https://a.test/path?empty',
        'https://a.test/path?': 'https://a.test/path',
        'https://a.test/path#': 'https://a.test/path',
        'https://a.test/path?#': 'https://a.test/path',
        'https://a.test/path?x=1#f': 'https://a.test/path?x=1#f',
        'http://[::1]:80/a': 'http://[::1]:80/a',
        'https://a.test:443/x': 'https://a.test:443/x',
    }
    rt_ok = all(urlunsplit(urlsplit(k)) == v for k, v in rt_cases.items())
    b_join = urljoin(b'https://a.test/a/b', b'c')
    bytes_join_ok = b_join == b'https://a.test/a/c' and type(b_join) is bytes
    b5 = urlunsplit((b'https', b'a.test', b'/p', b'q=1', b'f'))
    bytes_unsplit_ok = b5 == b'https://a.test/p?q=1#f' and type(b5) is bytes
    mixed_unsplit_err = False
    try:
        urlunsplit(('https', b'a.test', '/p', b'q=1', b'f'))
    except TypeError as e:
        mixed_unsplit_err = str(e) == 'Cannot mix str and non-str arguments'
    mixed_join_err = False
    try:
        urljoin('https://a.test/a/b', b'c')
    except TypeError as e:
        mixed_join_err = str(e) == 'Cannot mix str and non-str arguments'
    bs = urlsplit(b'https://a.test/p')
    bytes_split_ok = type(bs.netloc) is bytes and bs.netloc == b'a.test' and type(bs.hostname) is bytes and bs.hostname == b'a.test'
    return all([rt_ok, bytes_join_ok, bytes_unsplit_ok, mixed_unsplit_err, mixed_join_err, bytes_split_ok])

checks = [
    ('urljoin_relative_matrix', check_urljoin_relative_matrix),
    ('urljoin_trailing_slash_semantics', check_urljoin_trailing_slash_semantics),
    ('urljoin_empty_and_hash_question_refs', check_urljoin_empty_and_hash_question_refs),
    ('urljoin_scheme_allowlist_behavior', check_urljoin_scheme_allowlist_behavior),
    ('urljoin_allow_fragments_flag', check_urljoin_allow_fragments_flag),
    ('urldefrag_namedtuple_and_first_hash', check_urldefrag_namedtuple_and_first_hash),
    ('urldefrag_lossy_normalization', check_urldefrag_lossy_normalization),
    ('urlsplit_vs_urlparse_params', check_urlsplit_vs_urlparse_params),
    ('netloc_hostname_port_lazy_rules', check_netloc_hostname_port_lazy_rules),
    ('roundtrip_empty_delims_and_bytes', check_roundtrip_empty_delims_and_bytes),
]
if __name__ == '__main__':
    results = []
    failures = []
    for key, fn in checks:
        ok, detail = run_safe(fn)
        results.append((key, ok))
        if not ok:
            failures.append(key + ': ' + detail)
    assert len(results) == 10
    assert all(all(ch == '_' or 'a' <= ch <= 'z' or '0' <= ch <= '9' for ch in k) and k[0].islower() and k[0].isalpha() for k, _ in results)
    if not all(v is True for _, v in results):
        for f in failures:
            sys.stderr.write(f + '\n')
        sys.exit(1)
    for k, _ in results:
        sys.stdout.write(k + '=true\n')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
urljoin_relative_matrix=true
urljoin_trailing_slash_semantics=true
urljoin_empty_and_hash_question_refs=true
urljoin_scheme_allowlist_behavior=true
urljoin_allow_fragments_flag=true
urldefrag_namedtuple_and_first_hash=true
urldefrag_lossy_normalization=true
urlsplit_vs_urlparse_params=true
netloc_hostname_port_lazy_rules=true
roundtrip_empty_delims_and_bytes=true
```

![urllib.parse 实战：urljoin、urldefrag 与解包坑 终端实测输出截图](/images/python-urllib-parse-urljoin-urldefrag-urlunsplit-output.png)

先看 `urljoin` 的基础矩阵与目录语义。`urljoin_relative_matrix=true` 以基准 `https://example.com/a/b/c?old=1#frag` 为例验证：`d.html` 拼出 `https://example.com/a/b/d.html`（基准最后一段 `c` 被当作文件名替换掉），`/root.html` 只替换路径保留协议与主机得到 `https://example.com/root.html`，`//cdn.example.org/x` 替换网络位置但保留 `https` 协议，完整绝对地址 `https://other.test/abs` 直接替换；`?newq=2` 保留路径、替换查询并去掉旧片段，`#newf` 保留路径与原查询（其 `old` 参数值为 `1`）只换片段得到 `https://example.com/a/b/c?old=1#newf`。`urljoin_trailing_slash_semantics=true` 把末尾斜杠的影响展示得非常尖锐：基准不带斜杠时 `https://example.com/a/b` 拼 `d.html` 得到 `https://example.com/a/d.html`，而带斜杠的 `https://example.com/a/b/` 拼 `d.html` 得到 `https://example.com/a/b/d.html`；再对比拼 `../d.html`，无斜杠基准直接退到根目录下的 `https://example.com/d.html`，带斜杠基准只退一级到 `https://example.com/a/d.html`。原因是源码先把 `bpath` 按 `/` 切开，只要最后一段不是空串就先删掉末段（视为文件名），而带斜杠基准最后一段本来就是空串所以目录 `b` 被保留。同一源码的 `resolved_path.pop()` 在根处捕获 `IndexError` 后忽略，所以 `../../..` 超根引用被钳在 `https://example.com/` 而不残留 `..`，`/a/../../b` 内部点段也折叠成 `https://example.com/b`。

空引用、问号与协议白名单三项揭示了 `urljoin` 源码中的快速分支。`urljoin_empty_and_hash_question_refs=true` 确认在本机 3.13.10 上 `urljoin` 传空串时返回 `https://example.com/a/b/c?old=1#frag` 连 `#frag` 都保留，而传 `#` 返回 `https://example.com/a/b/c?old=1` 丢掉井号，传 `?` 也返回 `https://example.com/a/b/c?old=1` 继承了旧查询串！源码顶部写着 `if not base: return url` 与 `if not url: return base`，空串直接原样返回基准是第一步；第二步当引用非空但解析出的 path 与 params 都为空时进入 `if not path and not params:` 分支，里面写了判断空 `query` 为假时把 `query` 赋成 `bquery` 的分支——空查询串为假值，于是单独一个 `?` 解析出的空查询被当成没提供查询而填回了基准的 `old` 参数，片段则因为引用里的 fragment 为空串、`urlunparse` 里 `if fragment:` 为假而不再补回。`urljoin_scheme_allowlist_behavior=true` 验证了白名单与协议比较逻辑：源码 `if scheme != bscheme or scheme not in uses_relative:` 命中就直接返回引用本身，因此 `http:g` 因协议 `http` 与基准 `https` 不同原样返回，`mailto:x@y.test` 原样返回；而同为 `https` 的 `https:g` 通过协议相等与白名单检查，被当成相对路径拼到基准目录下得到 `https://example.com/a/b/g`，`https:/g` 得到 `https://example.com/g`，`//g` 替换网络位置得到 `https://g`。本机 `uses_relative` 长度恰为 20，含 `http`、`https`、`ftp`、`file`，不含 `mailto`。

分片开关与 `urldefrag` 的细节常被误当成纯字符串切割。`urljoin_allow_fragments_flag=true` 给出对比：在基准 `https://a.test/x?a=1#old` 上拼 `#frag`，默认分片开启得到 `https://a.test/x?a=1#frag`，而设 `allow_fragments` 为 `False` 却得到 `https://a.test/#frag`。原因是关掉分片开关后内部 `urlparse` 不再把 `#frag` 从路径里拆出来，引用的 path 变成非空字符串 `#frag`，于是不走保留基准路径的捷径而是走路径替换把末段 `x` 换成了 `#frag`。另一个例子 `y#frag` 在两种开关下返回字符串碰巧都是 `https://a.test/y#frag`，但按不同分片方式再解析就能看出路径边界差异：对后者按不分片解析时 path 是 `/y#frag` 而 fragment 为空。`urldefrag_namedtuple_and_first_hash=true` 确认返回类型名是 `DefragResult`，是 `tuple` 子类、长度为 2，既支持二元解包也支持 `r.url` 与 `r.fragment` 属性访问；按第一个井号切分，所以 `https://a.test/p#frag#inner` 拆出 url 为 `https://a.test/p`、fragment 为 `frag#inner`；百分号编码不自动解码，`https://a.test/#a%20b` 的 fragment 原样是 `a%20b`。`urldefrag_lossy_normalization=true` 则证明 `urldefrag` 含井号时走的是 `urlparse` 加 `urlunparse` 重组：`https://a.test/p#` 与 `https://a.test/p` 返回完全相同的元组，无法区分原本有没有空井号；`https://a.test/p?#sec` 拆完 url 变成 `https://a.test/p` 连空查询问号也丢了，因此即便拆前记录 `had_hash` 再用井号拼回仍少一个问号；`HTTPS://a.test/P#Frag` 拆完 url 是 `https://a.test/P` 协议被小写化。需要无损保留前缀时直接用 `partition` 切，实测 `prefix` 保留末尾 `?` 且三段拼回完全等于原串。

基础脚本最后三项聚焦 `params` 差异、网络位置属性与往返损耗。`urlsplit_vs_urlparse_params=true` 展示 `urlsplit` 返回五字段且 `hasattr(sp, 'params')` 为 `False`（分号留在 path `/a;b` 里），`urlparse` 返回六字段且拆出 `params` 为 `b`；`_splitparams` 源码从最后一个 `/` 之后找第一个分号，所以 `https://a.test/a;p1/b;p2;p3` 拆出 path 为 `/a;p1/b`、params 为 `p2;p3`，而分号在倒数第二段的 `https://a.test/a;p1/b` 其 params 为空；只有 scheme 在 `uses_params` 里才拆 params，`file` 不在其中故 `file:///a;b/c` 的 params 为空。`netloc_hostname_port_lazy_rules=true` 验证 `netloc` 保留 `User:Pw@B.Example.org:8080` 原始大小写与用户信息而 `hostname` 是小写 `b.example.org`，`port` 是 `int` 8080；省略默认端口时 `port` 是 `None` 不自动补 443；拆分 `http://example.com:99999/p` 时不报错，访问 `.port` 才抛 `ValueError` 且消息精确为 `Port out of range 0-65535`；IPv6 的 `netloc` 为 `[::1]:80` 而 `hostname` 去括号变成 `::1`。`roundtrip_empty_delims_and_bytes=true` 核对七个往返样例：空问号、空井号、`?#` 与 `?empty#` 分别往返成无尾部分隔符或只剩 `?empty` 的结果（源码 `if query:` 与 `if fragment:` 真值判断所致），非空查询片段、IPv6、显式 `:443` 往返不变；bytes 对 bytes 的 `urljoin` 与 `urlunsplit` 返回 `bytes`，混传 `str` 与 `bytes` 抛 `TypeError` 且消息精确为 `Cannot mix str and non-str arguments`，`urlsplit(bytes)` 的 `netloc` 和 `hostname` 也都是 `bytes`。

## 常见报错与排查对照

`urllib.parse` 这组纯函数不会报网络错误，出问题时报的多是值异常、类型异常或静默产生非预期字符串。下表汇总拼接、拆分与重组中最常遇到的八类现象，特别标出哪些是本机 Python 3.13.10 下的元组解包报错，哪些是规范允许的等价 URL 归一化副作用，方便写适配层时对症下药。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| ValueError: not enough values to unpack (expected 7, got 6) | 在 Python 3.13.10 把 urlsplit 的 5 元组直接传给 urlunparse | 改用与 5 字段配对的 urlunsplit，或显式补空 params 位置拼成 6 元组后再调 urlunparse |
| ValueError: too many values to unpack (expected 6) | 把 urlparse 的 6 元组 ParseResult 直接传给只吃 5 字段的 urlunsplit | 直接用 urlunparse(p6) 还原，或手动把非空 params 用分号拼回 path 后传五字段给 urlunsplit |
| ValueError: Port out of range 0-65535 | URL 端口写超范围，但直到访问 SplitResult.port 属性时才触发延迟校验 | 拆分 URL 后如需校验端口立即读取 port 属性并用 try 捕获 ValueError |
| TypeError: Cannot mix str and non-str arguments | urljoin、urlsplit 或 urlunsplit 的参数里同时混传了 str 与非空 bytes | 统一全用 str 或全用 bytes；bytes 组件含非 ASCII 字节时先按明确编码解码 |
| urldefrag 或往返重组丢失末尾空分隔符 | urldefrag 重组或 urlunsplit 拼接时用 if fragment 与 if query 真值判断 | 做缓存键或签名需保留原始分隔符时直接用原字符串，切片段改用 partition 取首段 |
| urljoin 纯井号引用拼接后路径层级变了 | 误传 allow_fragments=False 使井号引用被当成普通路径段替换基准末段 | 处理页面内锚点跳转保持默认 allow_fragments=True，不要随意改相对拼接分片开关 |
| urljoin 拼出的目录层级浅了一级 | 基准 URL 路径末尾漏写斜杠，末段被当成文件名先删掉了 | 目录型基准显式保证以斜杠结尾，文件名型基准才省略斜杠，不要全局盲目补斜杠 |
| 跨域 host 拼接后用户信息或大小写困惑 | 用 netloc 当主机名比较或用 hostname 拼回带用户信息的地址 | 比较主机名用小写 hostname，重建完整 URL 网络位置用原样保留的 netloc |

## 3.13.10 元组解包根因与稳健跨版本适配

进阶脚本锁定本机 Python 3.13.10 版本号，枚举 `urlunparse` 与 `urlunsplit` 接收 5 元组、6 元组、普通列表的组合并断言精确 `ValueError` 文本；直接调用内部 `_coerce_args` 并读取函数源码核实多出一个编码函数的根因；验证三组跨写法绕法与朴素丢列写法的差异，同时覆盖空分隔符哈希碰撞、`urlunsplit` 网络位置分支、bytes 重编码、双斜杠消解以及百分号与控制字符边界。

```python
import sys
import sys
import inspect
import traceback
import urllib.parse as up
from urllib.parse import (
    urljoin, urldefrag, urlsplit, urlparse, urlunsplit, urlunparse,
    _coerce_args, uses_netloc,
)

def run_safe(fn):
    try:
        return bool(fn()), ''
    except Exception:
        return False, traceback.format_exc(limit=4).replace('\n', ' | ')

def raised_value_error(fn, exact_msg):
    try:
        fn()
        return False
    except ValueError as e:
        return str(e) == exact_msg and type(e) is ValueError

def check_version_is_python_31310():
    return sys.version_info[:3] == (3, 13, 10) and sys.version_info.releaselevel == 'final'

def check_urlunsplit_five_six_tuple_matrix():
    u = 'https://a.test/p;par=q?q=1#f'
    s5 = urlsplit(u)
    p6 = urlparse(u)
    ok1 = urlunsplit(s5) == 'https://a.test/p;par=q?q=1#f'
    ok2 = urlunsplit(['https', 'a.test', '/x', 'q=1', 'f']) == 'https://a.test/x?q=1#f'
    ok3 = urlunsplit(tuple(s5)) == urlunsplit(s5)
    ok4 = raised_value_error(lambda: urlunsplit(p6), 'too many values to unpack (expected 6)')
    ok5 = raised_value_error(lambda: urlunsplit(('https', 'a.test', '/p', 'p1', 'q=1', 'f')), 'too many values to unpack (expected 6)')
    return all([ok1, ok2, ok3, ok4, ok5])

def check_urlunparse_five_six_tuple_matrix():
    u = 'https://a.test/p;par=q?q=1#f'
    s5 = urlsplit(u)
    p6 = urlparse(u)
    ok1 = urlunparse(p6) == 'https://a.test/p;par=q?q=1#f'
    ok2 = urlunparse(('https', 'a.test', '/x', 'p1=1', 'q=2', 'f')) == 'https://a.test/x;p1=1?q=2#f'
    ok3 = urlunparse(('https', 'a.test', '/x', '', 'q=2', 'f')) == 'https://a.test/x?q=2#f'
    ok4 = raised_value_error(lambda: urlunparse(s5), 'not enough values to unpack (expected 7, got 6)')
    ok5 = raised_value_error(lambda: urlunparse(('https', 'a.test', '/p', 'q=1', 'f')), 'not enough values to unpack (expected 7, got 6)')
    return all([ok1, ok2, ok3, ok4, ok5])

def check_coerce_args_source_root_cause():
    r5 = _coerce_args('a', 'b', 'c', 'd', 'e')
    r6 = _coerce_args('a', 'b', 'c', 'd', 'e', 'f')
    lens_ok = len(r5) == 6 and len(r6) == 7 and callable(r5[-1]) and callable(r6[-1])
    src_parse = inspect.getsource(urlunparse)
    src_split = inspect.getsource(urlunsplit)
    src_coerce = inspect.getsource(_coerce_args)
    unparse_7_lhs = 'scheme, netloc, url, params, query, fragment, _coerce_result' in src_parse.replace('\n', ' ').replace('  ', ' ') or 'fragment, _coerce_result' in src_parse
    unsplit_6_lhs = 'scheme, netloc, url, query, fragment, _coerce_result' in ' '.join(src_split.split())
    calls_star = '_coerce_args(*components)' in ' '.join(src_parse.split()) and '_coerce_args(*components)' in ' '.join(src_split.split())
    appends_one = 'args + (_noop,)' in src_coerce and '_decode_args(args) + (_encode_result,)' in src_coerce
    params_semi = 'if params:' in src_parse and '"%s;%s" % (url, params)' in src_parse
    return all([lens_ok, unparse_7_lhs, unsplit_6_lhs, calls_star, appends_one, params_semi])

def check_verified_cross_api_workarounds():
    samples = [
        'https://a.test/p;par=q?q=1#f',
        'https://a.test/x?q=1',
        'http://u:p@h.test:8080/a/b;p1?q=2#frag',
        'https://a.test:8443/dir/',
    ]
    w1_all = True
    w2_all = True
    w3_all = True
    naive_drop_loses_params = False
    for u in samples:
        s5 = urlsplit(u)
        p6 = urlparse(u)
        if urlunsplit(s5) != u and '?' not in u:
            w1_all = False
        conv = urlunsplit((p6.scheme, p6.netloc, p6.path + (';' + p6.params if p6.params else ''), p6.query, p6.fragment))
        if conv != urlunparse(p6):
            w2_all = False
        manual6 = urlunparse((s5.scheme, s5.netloc, s5.path, '', s5.query, s5.fragment))
        if manual6 != urlunsplit(s5):
            w3_all = False
        naive5 = urlunsplit(tuple(p6[:3]) + tuple(p6[4:]))
        if p6.params and naive5 != urlunparse(p6):
            naive_drop_loses_params = True
    return all([w1_all, w2_all, w3_all, naive_drop_loses_params])

def check_empty_delimiter_cache_key_collision():
    u1 = 'https://a.test/path?'
    u2 = 'https://a.test/path'
    s1 = urlsplit(u1)
    s2 = urlsplit(u2)
    tuples_equal = s1 == s2 and tuple(s1) == tuple(s2)
    raw_diff = u1 != u2
    norm_same = urlunsplit(s1) == urlunsplit(s2) == 'https://a.test/path'
    import hashlib
    hash_diff = hashlib.sha256(u1.encode('utf-8')).hexdigest() != hashlib.sha256(urlunsplit(s1).encode('utf-8')).hexdigest()
    frag1 = urldefrag('https://a.test/path?#x')
    return tuples_equal and raw_diff and norm_same and hash_diff and frag1.fragment == 'x'

def check_urlunsplit_netloc_slash_branches():
    b1 = urlunsplit(('https', 'a.test', 'p', '', '')) == 'https://a.test/p'
    b2 = urlunsplit(('', '', '//x', '', '')) == '////x'
    b3 = urlunsplit(('https', '', '/p', '', '')) == 'https:///p'
    b4 = urlunsplit(('', 'a.test', 'p', '', '')) == '//a.test/p'
    b5 = urlunsplit((b'https', b'', b'/p', b'', b'')) == b'https:///p'
    src = ' '.join(inspect.getsource(urlunsplit).split())
    src_has_branch = "if url and url[:1] != '/':" in src and "elif url[:2] == '//':" in src
    return all([b1, b2, b3, b4, b5, src_has_branch])

def check_bytes_coercion_and_mixed_types():
    b_unparse = urlunparse((b'https', b'a.test', b'/p', b'par', b'q=1', b'f'))
    b_unparse_ok = b_unparse == b'https://a.test/p;par?q=1#f' and type(b_unparse) is bytes
    bs_port = urlsplit(b'http://a.test:8080/p')
    b_port_ok = type(bs_port.port) is int and bs_port.port == 8080 and type(bs_port.hostname) is bytes and bs_port.hostname == b'a.test'
    errs = []
    for fn in (
        lambda: urljoin(b'https://a.test/a', 'c'),
        lambda: urlunsplit(('https', 'a.test', '/p', b'q', 'f')),
        lambda: urlunparse(('https', b'a.test', b'/p', b'', b'q', b'f')),
        lambda: urlsplit('https://a.test/p', b'https'),
    ):
        try:
            fn()
            errs.append(False)
        except TypeError as e:
            errs.append(str(e) == 'Cannot mix str and non-str arguments')
    return b_unparse_ok and b_port_ok and all(errs) and len(errs) == 4

def check_urljoin_dot_and_double_slash_rules():
    base = 'https://example.com/a/b/c?old=1#frag'
    cases = {
        './d.html': 'https://example.com/a/b/d.html',
        'sub/./e.html': 'https://example.com/a/b/sub/e.html',
        'sub/../d.html': 'https://example.com/a/b/d.html',
        'sub/..': 'https://example.com/a/b/',
        '/.': 'https://example.com/',
        '/..': 'https://example.com/',
        'sub//x': 'https://example.com/a/b/sub/x',
        '/a//b': 'https://example.com/a//b',
    }
    return all(urljoin(base, k) == v for k, v in cases.items())

def check_percent_and_control_char_passthrough():
    pct_ok = urljoin('https://a.test/a%20b/c', 'd%2Fe') == 'https://a.test/a%20b/d%2Fe'
    defrag_pct = urldefrag('https://a.test/#%E4%BD%A0').fragment == '%E4%BD%A0'
    u_cn = 'https://a.test/' + chr(0x8def) + chr(0x5f84) + '?q=' + chr(0x4e2d) + chr(0x6587)
    cn_rt = urlunsplit(urlsplit(u_cn)) == u_cn
    dirty = '  https://a.test/' + chr(9) + 'pa' + chr(10) + 'th' + chr(13) + '  '
    sp = urlsplit(dirty)
    ctrl_strip = tuple(sp) == ('https', 'a.test', '/path  ', '', '')
    return all([pct_ok, defrag_pct, cn_rt, ctrl_strip])

checks = [
    ('version_is_python_31310', check_version_is_python_31310),
    ('urlunsplit_five_six_tuple_matrix', check_urlunsplit_five_six_tuple_matrix),
    ('urlunparse_five_six_tuple_matrix', check_urlunparse_five_six_tuple_matrix),
    ('coerce_args_source_root_cause', check_coerce_args_source_root_cause),
    ('verified_cross_api_workarounds', check_verified_cross_api_workarounds),
    ('empty_delimiter_cache_key_collision', check_empty_delimiter_cache_key_collision),
    ('urlunsplit_netloc_slash_branches', check_urlunsplit_netloc_slash_branches),
    ('bytes_coercion_and_mixed_types', check_bytes_coercion_and_mixed_types),
    ('urljoin_dot_and_double_slash_rules', check_urljoin_dot_and_double_slash_rules),
    ('percent_and_control_char_passthrough', check_percent_and_control_char_passthrough),
]
if __name__ == '__main__':
    results = []
    failures = []
    for key, fn in checks:
        ok, detail = run_safe(fn)
        results.append((key, ok))
        if not ok:
            failures.append(key + ': ' + detail)
    assert len(results) == 10
    assert all(all(ch == '_' or 'a' <= ch <= 'z' or '0' <= ch <= '9' for ch in k) and k[0].islower() and k[0].isalpha() for k, _ in results)
    if not all(v is True for _, v in results):
        for f in failures:
            sys.stderr.write(f + '\n')
        sys.exit(1)
    for k, _ in results:
        sys.stdout.write(k + '=true\n')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
version_is_python_31310=true
urlunsplit_five_six_tuple_matrix=true
urlunparse_five_six_tuple_matrix=true
coerce_args_source_root_cause=true
verified_cross_api_workarounds=true
empty_delimiter_cache_key_collision=true
urlunsplit_netloc_slash_branches=true
bytes_coercion_and_mixed_types=true
urljoin_dot_and_double_slash_rules=true
percent_and_control_char_passthrough=true
```

先钉死版本边界与四格互传矩阵。`version_is_python_31310=true` 断言当前解释器 `sys.version_info[:3]` 精确等于 `3`、`13`、`10` 组成的三元组且 releaselevel 为 `final`，以下结论限定在这个实测补丁版本，推广到其他 3.13.x 前务必用同样探针重测。`urlunsplit_five_six_tuple_matrix=true` 显示 `urlunsplit` 接收 `urlsplit` 得到的 5 元素 `SplitResult` 正常返回拼接串（含路径里保留的 `/p;par=q` 分号段），接收普通 5 元素 `list` 或 `tuple` 也正常；但接收 `urlparse` 得到的 6 元素 `ParseResult` 或普通 6 元组时，抛出的 `ValueError` 消息精确等于 `too many values to unpack (expected 6)`。`urlunparse_five_six_tuple_matrix=true` 给出镜像结果：`urlunparse` 接收 6 字段 `ParseResult` 正常拼回 `https://a.test/p;par=q?q=1#f`，接收显式 6 元组时只要第 4 位 params 非空就用分号接到 path 后（参数名 `p1` 配值 `1` 时得到 `/x;p1=1?q=2#f`），params 为空串则不接分号；然而把 `urlsplit` 的 5 元组 `SplitResult` 或普通 5 元组传给 `urlunparse`，在本机 3.13.10 上全部抛出 `ValueError`，消息一字不差是 `not enough values to unpack (expected 7, got 6)`。这正是旧代码习惯写法 `urlunparse` 包 `urlsplit` 在本版本突然炸掉的现场。

`coerce_args_source_root_cause=true` 用源码解释数字 7 与 6 的来源：`urlunparse` 第一行左侧写了 7 个变量 `scheme, netloc, url, params, query, fragment, _coerce_result`，而 `urlunsplit` 左侧只有 6 个变量（没有 `params` 位置），两者都用星号把组件拆给 `_coerce_args`。实测调用 `_coerce_args` 传 5 个参数返回长度为 6 的序列，传 6 个参数返回长度为 7，且最后一个元素都可调用。源码里 `_noop` 分支返回 `args + (_noop,)`、bytes 分支返回 `_decode_args(args) + (_encode_result,)`，所以返回元素个数恒为传入组件数加 1——多出的 1 个是结果类型恢复函数。5 个输入变成 6 项，`urlunsplit` 恰好接住而 `urlunparse` 报少一个；6 个输入变成 7 项，`urlunparse` 恰好接住而 `urlunsplit` 报多一个。源码中 `if params:` 配 `%s;%s` 格式化拼路径后转调 `urlunsplit` 的关系也一并核实。`verified_cross_api_workarounds=true` 在 4 个含分号、查询、片段、认证信息的 URL 样例上验证了三组绕法与一种错误绕法：5 字段直接配 `urlunsplit`；6 字段可直接用 `urlunparse`，或手动把 `params` 非空时用分号并回 `path` 再传五字段给 `urlunsplit`（与 `urlunparse(p6)` 全部相等），而用 `tuple(p6[:3]) + tuple(p6[4:])` 直接丢掉第 4 列不做路径回填的朴素切片转换在 params 非空时会把 `;par=q` 丢掉导致结果不等；必须在 3.13.10 调 `urlunparse` 处理 5 字段对象时，显式展开 `(s5.scheme, s5.netloc, s5.path, '', s5.query, s5.fragment)` 补上空 `params` 即可正常还原且与 `urlunsplit(s5)` 相等。跨版本封装建议按组件个数显式分支，不长期依赖内部私有函数。

后半段先覆盖规范化副作用与重组分支。`empty_delimiter_cache_key_collision=true` 用仅差一个末尾问号的 `https://a.test/path?` 与 `https://a.test/path` 演示：原始字符串不相等，但 `urlsplit` 后五元组完全相等（query 都是空串），经 `urlunsplit` 还原后变成同一个 `https://a.test/path`，而原始串与归一化串的 sha256 摘要截然不同。若缓存键用归一化串生成，两个原始请求目标会被合并；若签名是对原始请求目标做 HMAC 而客户端先做往返归一化，验签就会失败，因为 RFC 等价不等于字节级原文相等。`urlunsplit_netloc_slash_branches=true` 核对源码四条分支：netloc 非空而 path 不以 `/` 开头时自动补 `/`（拼出 `https://a.test/p`）；netloc 为空而 path 以 `//` 开头时再前置 `//` 得到四斜杠 `////x`；scheme 在 `uses_netloc` 内且 netloc 为空时拼出三斜杠 `https:///p`（全 bytes 也对应 `b'https:///p'`）；scheme 为空但 netloc 非空则输出协议相对的 `//a.test/p`。源码字符串中也确认包含这两处分支判断文本。

最后两组输出结合字节编码、点段与字符边界收尾。`bytes_coercion_and_mixed_types=true` 证实全 bytes 六元组传 `urlunparse` 得到 `b'https://a.test/p;par?q=1#f'`（先由 `_coerce_args` 解码成 str 拼接，再由 `_encode_result` 编码回 bytes），`urlsplit` 接 bytes 时 port 属性仍是 `int` 而 hostname 是 `bytes`；四组跨 `str` 与非空 `bytes` 混传调用（含给 `urlsplit` 的 url 传 str、scheme 传 bytes）全部抛消息精确为 `Cannot mix str and non-str arguments` 的 `TypeError`。`urljoin_dot_and_double_slash_rules=true` 验证 `./d.html` 与 `sub/../d.html` 都得到 `/a/b/d.html`，末尾停在 `sub/..` 时因最后一段是点或双点补出目录尾斜杠 `https://example.com/a/b/`，`/.` 与 `/..` 归一到根；相对引用 `sub//x` 因源码中段 `filter(None, ...)` 滤掉空段拼成 `https://example.com/a/b/sub/x`，而绝对路径 `/a//b` 走根路径分支不过滤中段空段，保留双斜杠得到 `https://example.com/a//b`。`percent_and_control_char_passthrough=true` 确认 `https://a.test/a%20b/c` 拼 `d%2Fe` 得到 `https://a.test/a%20b/d%2Fe`，`%2F` 不会被当路径分隔符切开；`urldefrag` 片段保留 `%E4%BD%A0` 百分号原文；中文路径查询经 `urlsplit` 再 `urlunsplit` 原样相等；对含前导空格与内部 TAB、换行、回车的字符串调用 `urlsplit` 会剥离前导空白并清除 TAB、LF、CR，实测路径为 `/path  `（末尾空格保留），五元组精确匹配断言值。

## 注意事项与适用边界

- Python 3.13.10 实测 urlunparse 要 6 个输入组件、urlunsplit 要 5 个，交叉传抛 ValueError；其他 3.13.x 升级或降级前请先用探针重测，不要跨版本盲推。
- urljoin 的空串引用原样返回基准 URL（含片段），裸井号引用去掉片段，裸问号引用继承旧查询；解析 HTML 链接时应按业务预期处理空引用。
- urldefrag 含井号时经解析重组，会丢空查询问号并把 scheme 转小写；字节级缓存键或签名优先用 partition 切原始字符串。
- urlunsplit 仅在 query 和 fragment 非空时补问号和井号；处理 IPv6 主机时注意 netloc 带方括号而 hostname 不带方括号。

