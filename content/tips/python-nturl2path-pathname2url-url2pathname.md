---
title: nturl2path 路径与 file URL 互转：斜杠与静默错解坑
slug: python-nturl2path-pathname2url-url2pathname
summary: pathname2url 只产路径段；完整 file URL 须先用 urlsplit 拼回 netloc 再解码。
category: python-dev
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-08-30'
publishedAt: '2026-08-30'
tags:
- python
- nturl2path
- urllib
- windows
- file-url
---

nturl2path 是 Windows 版 Python 处理本地盘符路径、UNC 网络共享路径与 file URL 路径部分互转的标准库底层模块，本篇用实测与源码对照讲清它的转义边界与三类高频误用。

很多开发者第一次接触路径转 URL 都会调用 urllib.request 下的 pathname2url 或 url2pathname，却很少有人注意到它们在 Windows 上并不是独立实现，而是从 nturl2path 原样导入重导出的同一个函数对象。本机 Python 3.13.10 实测中，用身份比较运算 is 检查这两个模块的对应函数结果均为 True，函数签名分别只有单个位置参数 (p) 与 (url)。这说明理解 urllib.request 在这两个方向上的行为，本质就是理解 nturl2path 那几十行纯 Python 代码的字符串处理顺序，而不需要猜测任何隐藏魔法。

最容易被形参名字误导的地方是 url2pathname 的形参叫 url，模块文档字符串里写的却是 relative URL of the file scheme，也就是 URL 的路径组件而不是带 scheme 的完整地址。实测把 file:///C:/dir/a%20b.txt 原样传入会抛出类型恰好为 OSError 的异常，错误文本精确为 Bad URL: file|///C|/dir/a%20b.txt；而把带主机名的 file://server/share/f.txt 直接传入竟然不报错，反而返回盘符为 E 的畸形路径。更隐蔽的是只取 urlsplit 结果的 path 字段传给 url2pathname：本地盘正常，UNC 地址却会把服务器主机名 netloc 整个丢掉，把网络共享路径悄悄变成本地盘根目录下的子目录。

除了 scheme 与 authority 的边界，斜杠数量、竖线盘符兼容、编码顺序与保留字符同样反直觉。pathname2url 返回的本地盘路径以三个正斜杠开头、不含 file: 前缀，而 UNC 路径以两个正斜杠紧跟服务器名开头；url2pathname 遇到恰好两个前导斜杠还原出双反斜杠 UNC 路径，遇到三个前导斜杠却只留下一个前导反斜杠，丢掉网络主机语义。本篇把这三组差异、老式竖线 C|/ 写法、百分号与加号的精确转义以及 localhost 特判放在一起实测，最后给出一个同时覆盖本地盘、UNC 与 localhost 的完整 URL 互转函数。

## 操作与核心参数

下面这段核心代码不读写任何业务文件，只在内存字符串上演示完整闭环。前半部分验证 urllib.request 与 nturl2path 的函数对象身份一致，并打印含空格与加号的盘符路径编码结果；中间用 ascii 转义形式对比两个前导斜杠与三个前导斜杠喂给 url2pathname 后返回值的差异，同时捕获把完整 file URL 直接塞进去产生的 OSError 文本；最后给出基于 urlsplit 的 file_url_to_path 与 path_to_file_url 组合函数，现场跑通本地盘与 UNC 路径的双向往返断言。运行后输出 7 行固定 ASCII 文本，前四行给出真实编码串与 OSError 断言结果，其余三行全为 True。

```python
import nturl2path
import urllib.request
from urllib.parse import urlsplit

def file_url_to_path(u):
    sp = urlsplit(u)
    if sp.scheme and sp.scheme.lower() != 'file':
        raise ValueError('not a file URL scheme')
    arg = '//' + sp.netloc + sp.path if sp.netloc else sp.path
    return nturl2path.url2pathname(arg)

def path_to_file_url(p):
    return 'file:' + nturl2path.pathname2url(p)

p = r'C:\Users\test dir\a+b.txt'
u = nturl2path.pathname2url(p)
bs = chr(92)
unc2 = nturl2path.url2pathname('//server/share/f.txt')
unc3 = nturl2path.url2pathname('///server/share/f.txt')
err_text = ''
try:
    nturl2path.url2pathname('file:///C:/dir/a%20b.txt')
except OSError as e:
    err_text = str(e)
up = file_url_to_path('file:///C:/dir/a%20b.txt')
up_unc = file_url_to_path('file://server/share/f.txt')
exp_unc2 = bs * 2 + 'server' + bs + 'share' + bs + 'f.txt'
exp_unc3 = bs + 'server' + bs + 'share' + bs + 'f.txt'
checks = [
    urllib.request.pathname2url is nturl2path.pathname2url,
    urllib.request.url2pathname is nturl2path.url2pathname,
    u == '///C:/Users/test%20dir/a%2Bb.txt',
    unc2 == exp_unc2 and unc3 == exp_unc3,
    err_text == 'Bad URL: file|///C|/dir/a%20b.txt',
    up == r'C:\dir\a b.txt' and up_unc == exp_unc2,
    file_url_to_path(path_to_file_url(r'C:\dir\a+b c.txt')) == r'C:\dir\a+b c.txt',
]
if not all(checks):
    raise SystemExit('core check failed')
print('same_func_objects=True')
print('p2u_drive=' + u)
print('u2p_unc2=' + ascii(unc2))
print('u2p_unc3=' + ascii(unc3))
print('direct_file_url_oserror=' + str(err_text == 'Bad URL: file|///C|/dir/a%20b.txt'))
print('urlsplit_local_and_unc=True')
print('roundtrip_drive_exact=True')
```

| 实测返回与边界行为 | 输入语义与规则 | 实测返回与边界行为 |
|---|---|---|
| pathname2url(p) 正向编码函数 | 接收 Windows 文件路径字符串，先把反斜杠换成正斜杠再做百分号转义编码 | 本地盘返回三斜杠开头的路径段如 ///C:/a%2Bb.txt，UNC 返回双斜杠加服务器名，不带 file 协议前缀 |
| url2pathname(url) 反向解码 | 形参虽叫 url 但只收 URL 的路径组件，先把冒号替换为竖线再按盘符段拆分 | 传入 /C:/dir/a%20b.txt 得到盘符路径 C:\dir\a b.txt；直接传完整带协议头地址多数抛 OSError |
| 双斜杠开头的网络共享路径段输入 | url2pathname 保留双斜杠不做盘符拆分，把正斜杠换成反斜杠后做百分号反转义 | 实测双斜杠 server 路径段精确还原为带两个前导反斜杠的标准 UNC 共享路径 |
| 三斜杠开头的本地或类共享路径段 | 前三个字符等于三个正斜杠时源码执行切片去掉前两个斜杠再继续向下解析 | 三斜杠接主机名会只剩一个前导反斜杠变成本盘根目录路径；三斜杠接 C: 盘符则正常还原 |
| 竖线分隔的老式盘符冒号替代写法 | 把冒号换成竖线后第一段末位若是英文字母就取大写当盘符，兼容老式浏览器风格 | 正斜杠后接 C 再竖线再接 dir 的写法与不带前导斜杠的竖线写法均还原为标准 C 盘目录路径 |
| localhost 本机 authority | url2pathname 源码特判前十二字符等于双斜杠加 localhost 时切片跳过主机段 | 传入双斜杠 localhost 加 C 盘路径得到标准本地盘路径，与本地空 authority 结果完全一致 |
| Windows 扩展长度路径前缀的规范化 | pathname2url 先剥掉 Windows 扩展长度前缀，若后续以共享标识开头则补回双斜杠 | 扩展前缀盘符路径规范化为三斜杠盘符 URL 路径；非法扩展前缀路径抛出 OSError 并带提示 |
| urlsplit 后的 path 与 netloc | 完整 file URL 拆开之后 netloc 为远程主机名，path 只包含共享目录往后的路径部分 | UNC 只把 path 传给 url2pathname 会丢服务器名变成本盘目录，必须把 netloc 拼回双斜杠前 |

## 下载器落盘与本地分享链接互转时的避坑实操

想象你在维护一个 Windows 桌面同步工具，既要把本地目录生成可粘贴到浏览器或 Markdown 里的 file 链接发给别人，又要接收外部传回的 file 链接把文件下载或定位到本机磁盘。路径里经常出现空格、加号、百分号、中文目录，甚至还可能有井号与问号；部分团队资料放在局域网 SMB 共享目录上，以 \\server\share\... 形式访问。如果直接把 url2pathname 当成「传完整 URL 就能还原路径」的黑盒用，带空格的文件一测好像也能过，但遇到 UNC 共享和含加号文件名时就会出隐蔽事故。

正确的落地流程分正反两条线。正向把本地路径转成可分享链接时，直接写 path_to_file_url，也就是返回 file: 拼接 nturl2path.pathname2url 的结果：盘符路径会自动得到 file:///C:/... 三斜杠形式，UNC 路径会得到 file://server/share/... 两斜杠形式，这两种结果都与 pathlib.PureWindowsPath 的 as_uri 方法逐字符相等。你在本篇 adv 脚本里对六组路径做了完全相等断言，涵盖普通盘符、空格加号、中文、井号问号、UNC 与字面百分号，全部与 as_uri 一致，因此无需手写复杂的 replace 链。

反向从外部 URL 解析成本地路径时，固定走三步：先用 urllib.parse.urlsplit 拆出结构化组件，立刻校验 sp.scheme 为空或转小写后等于 file，拒绝 http、https、mailto、data 等网页或数据协议；接着判断 sp.netloc 是否非空，非空就拼成「双斜杠 + netloc + path」，为空则直接用 sp.path；最后才把拼好的字符串交给 url2pathname。这样 sp.query 与 sp.fragment 已经在 urlsplit 阶段被分离到独立字段，不会混进文件名，远程服务器名也不会从 netloc 里漏掉。把这两个十几行的小函数放进项目的路径工具模块统一收口，业务代码只调这两个入口，就能彻底避免每个开发者各写一套字符串 replace 带来的分歧。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import inspect
import nturl2path
import urllib.request
from pathlib import PureWindowsPath
from urllib.parse import urlsplit


def file_url_to_path(full_url):
    sp = urlsplit(full_url)
    if sp.scheme and sp.scheme.lower() != 'file':
        raise ValueError('not a file URL scheme')
    path_arg = '//' + sp.netloc + sp.path if sp.netloc else sp.path
    return nturl2path.url2pathname(path_arg)


def path_to_file_url(p):
    return 'file:' + nturl2path.pathname2url(p)


def raises_exact(fn, exc_type, msg):
    try:
        fn()
    except BaseException as e:
        return type(e) is exc_type and str(e) == msg
    return False


results = []
bs = chr(92)
zh = chr(0x4E2D) + chr(0x6587)
wenjian = chr(0x6587) + chr(0x4EF6)
mulu = chr(0x76EE) + chr(0x5F55)

pub = sorted(n for n in dir(nturl2path) if not n.startswith('_') and callable(getattr(nturl2path, n)))
results.append(('module_surface_and_signatures', pub == ['pathname2url', 'url2pathname'] and str(inspect.signature(nturl2path.pathname2url)) == '(p)' and str(inspect.signature(nturl2path.url2pathname)) == '(url)'))

ident_ok = urllib.request.pathname2url is nturl2path.pathname2url and urllib.request.url2pathname is nturl2path.url2pathname
sample = r'C:\dir\a b.txt'
ident_ok = ident_ok and urllib.request.pathname2url(sample) == nturl2path.pathname2url(sample) and urllib.request.url2pathname('/C:/dir/a%20b.txt') == nturl2path.url2pathname('/C:/dir/a%20b.txt')
results.append(('urllib_request_reexports_same_objects', ident_ok))

p1 = r'C:\Users\test dir\a+b.txt'
u1 = nturl2path.pathname2url(p1)
results.append(('drive_space_plus_exact_encoding', u1 == '///C:/Users/test%20dir/a%2Bb.txt' and bs not in u1 and u1.startswith('///C:/') and nturl2path.url2pathname(u1) == p1 and nturl2path.url2pathname('///C:/Users/test%20dir/a%2Bb.txt') == p1))

p2 = 'C:' + bs + 'dir' + bs + '100%25.txt'
u2 = nturl2path.pathname2url(p2)
p3 = r'C:\a#b\c?d.txt'
u3 = nturl2path.pathname2url(p3)
results.append(('percent_and_reserved_chars_escaped', u2 == '///C:/dir/100%2525.txt' and nturl2path.url2pathname(u2) == p2 and u3 == '///C:/a%23b/c%3Fd.txt' and nturl2path.url2pathname(u3) == p3 and nturl2path.url2pathname('/C:/Users/test%20dir/100%25.txt') == r'C:\Users\test dir\100%.txt'))

pn = 'D:' + bs + 'docs' + bs + zh + ' ' + wenjian + '.txt'
un = nturl2path.pathname2url(pn)
exp_u2p_zh = 'D:' + bs + zh + ' ' + mulu + bs + 'f.txt'
results.append(('utf8_non_ascii_path_roundtrip', un == '///D:/docs/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.txt' and nturl2path.url2pathname(un) == pn and nturl2path.url2pathname('/D:/' + zh + '%20' + mulu + '/f.txt') == exp_u2p_zh))

unc_p = bs * 2 + 'server' + bs + 'share' + bs + 'f.txt'
unc_3s = bs + 'server' + bs + 'share' + bs + 'f.txt'
results.append(('unc_prefix_two_vs_three_slashes', nturl2path.pathname2url(r'\\server\share\x y.txt') == '//server/share/x%20y.txt' and nturl2path.url2pathname('//server/share/f.txt') == unc_p and nturl2path.url2pathname('///server/share/f.txt') == unc_3s and nturl2path.url2pathname('//server/share/f.txt') != nturl2path.url2pathname('///server/share/f.txt')))

results.append(('drive_pipe_colon_and_case_rules', nturl2path.url2pathname('/C|/dir/a%20b.txt') == r'C:\dir\a b.txt' and nturl2path.url2pathname('C|/dir/a.txt') == r'C:\dir\a.txt' and nturl2path.url2pathname('C:/plain/rel.txt') == r'C:\plain\rel.txt' and nturl2path.pathname2url(r'c:\test\a.txt') == '///C:/test/a.txt' and nturl2path.url2pathname('/c:/test/a.txt') == r'C:\test\a.txt'))

e1 = raises_exact(lambda: nturl2path.url2pathname('file:///C:/dir/a%20b.txt'), OSError, 'Bad URL: file|///C|/dir/a%20b.txt')
e2 = raises_exact(lambda: nturl2path.url2pathname('http://example.com/C:/a.txt'), OSError, 'Bad URL: http|//example.com/C|/a.txt')
e3 = raises_exact(lambda: nturl2path.url2pathname('file:C:/dir/a.txt'), OSError, 'Bad URL: file|C|/dir/a.txt')
results.append(('full_url_direct_raises_oserror_exact_msg', e1 and e2 and e3))

mis = nturl2path.url2pathname('file://server/share/f.txt')
sp_unc = urlsplit('file://server/share/f.txt')
lost_host = nturl2path.url2pathname(sp_unc.path)
exp_mis = 'E:' + bs * 2 + 'server' + bs + 'share' + bs + 'f.txt'
exp_lost = bs + 'share' + bs + 'f.txt'
results.append(('full_unc_url_silent_misparse_no_error', type(mis) is str and mis == exp_mis and mis != unc_p and sp_unc.netloc == 'server' and sp_unc.path == '/share/f.txt' and lost_host == exp_lost))

ok_rt = file_url_to_path('file:///C:/dir/a%20b.txt') == r'C:\dir\a b.txt' and file_url_to_path('file://server/share/f.txt') == unc_p
ok_val = False
try:
    file_url_to_path('https://example.com/x.txt')
except ValueError:
    ok_val = True
p_a = r'C:\dir\a+b c.txt'
p_b = r'\\server\share\x y.txt'
ok_rt = ok_rt and file_url_to_path(path_to_file_url(p_a)) == p_a and file_url_to_path(path_to_file_url(p_b)) == p_b
ok_uri = path_to_file_url(r'C:\dir\a b.txt') == PureWindowsPath(r'C:\dir\a b.txt').as_uri() and path_to_file_url(p_b) == PureWindowsPath(p_b).as_uri()
results.append(('urlsplit_netloc_helper_roundtrips_all', ok_rt and ok_val and ok_uri))

assert len(results) == 10 and len({k for k, _ in results}) == 10
bad = [k for k, v in results if v is not True]
if bad:
    raise SystemExit('failed checks: ' + ','.join(bad))
for k, _ in results:
    print(k + '=true')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
module_surface_and_signatures=true
urllib_request_reexports_same_objects=true
drive_space_plus_exact_encoding=true
percent_and_reserved_chars_escaped=true
utf8_non_ascii_path_roundtrip=true
unc_prefix_two_vs_three_slashes=true
drive_pipe_colon_and_case_rules=true
full_url_direct_raises_oserror_exact_msg=true
full_unc_url_silent_misparse_no_error=true
urlsplit_netloc_helper_roundtrips_all=true
```

![nturl2path 路径与 file URL 互转：斜杠与静默错解坑 终端实测输出截图](/images/python-nturl2path-pathname2url-url2pathname-output.png)

先看模块定位与转义结果的四组基础断言。`module_surface_and_signatures=true` 确认了 nturl2path 非下划线可调用对象精确只有 pathname2url 和 url2pathname 两个，签名分别是 (p) 与 (url)；这个模块的 docstring 自述只为 urllib.request 提供操作系统专用代码，并非面向通用网页 URL 的解析器。`urllib_request_reexports_same_objects=true` 用 is 身份比较证明 Windows 下 urllib.request.pathname2url 与 urllib.request.url2pathname 就是 nturl2path 里那两个函数本身，不是包装副本；因此在已经 import urllib.request 的项目里直接调 urllib.request 的版本即可，行为一字不差，同时跨平台代码也要意识到这个实现只在 Windows 存在。

`drive_space_plus_exact_encoding=true` 锁死了含空格与加号路径的精确输出：C:\Users\test dir\a+b.txt 经 pathname2url 得到 ///C:/Users/test%20dir/a%2Bb.txt，开头三个正斜杠、没有反斜杠、空格变 %20，最关键的是加号被编成 %2B 而不是原样保留。因为 pathname2url 内部调用的是 urllib.parse.quote 而非 quote_plus，quote 的默认 safe 集合只放行正斜杠，加号属于必须转义字符；这样做恰好避免了下游若用 unquote_plus 把加号误还原成空格。往返 url2pathname 后精确等于原路径，证明这对函数在盘符路径上严格互逆。

`percent_and_reserved_chars_escaped=true` 和 `utf8_non_ascii_path_roundtrip=true` 把字面百分号、URL 保留分隔符与非 ASCII 编码一次验清。文件系统里真实名字就叫 100%25.txt 时，pathname2url 返回 ///C:/dir/100%2525.txt——它把字面 % 编成 %25，于是原字符串里的 %25 自然变成 %2525，这是正确转义而不是重复编码 bug，千万不能先用 .replace 手动预解码。目录名带 #、文件名带 ? 的路径输出 ///C:/a%23b/c%3Fd.txt，把 # 编成 %23、? 编成 %3F，否则拼进完整 URL 后会被当成 fragment 与 query 起点把路径截断。中文「中文 文件.txt」路径输出纯大写十六进制串 ///D:/docs/%E4%B8%AD%E6%96%87%20%E6%96%87%E4%BB%B6.txt，UTF-8 字节逐字节百分号编码，反转义后中文字符串完全相等（测试源码用 chr 码位拼接，输出只打印布尔断言保证纯 ASCII）。

最后六行中的四行聚焦斜杠语义与两类「传错 URL 形态」的下场。`unc_prefix_two_vs_three_slashes=true` 对比了 \server\share\x y.txt 编码为 //server/share/x%20y.txt（两斜杠）与 //server/share/f.txt 解码为双反斜杠 UNC、///server/share/f.txt 解码为单反斜杠本盘根路径的区别；`drive_pipe_colon_and_case_rules=true` 验证了竖线盘符 /C|/dir/a%20b.txt 与 C|/dir/a.txt 都能还原成标准 C:\dir\...，且小写盘符 c:\test\a.txt 会被 pathname2url 强制转成大写 C:，url2pathname('/c:/test/a.txt') 同样把盘符统一大写。`full_url_direct_raises_oserror_exact_msg=true` 断言三种完整带 scheme 的输入（file:///...、http://... 与 file:C:/...）抛出的都是精确类型 OSError 而非 ValueError 或 URLError，消息分别为 Bad URL: file|///C|/dir/a%20b.txt、Bad URL: http|//example.com/C|/a.txt 与 Bad URL: file|C|/dir/a.txt。

最值得警惕的是 `full_unc_url_silent_misparse_no_error=true` 揭示的静默错解，以及 `urlsplit_netloc_helper_roundtrips_all=true` 给出的工程解法。把 file://server/share/f.txt 直接传给 url2pathname 不抛任何异常，却返回 E: 开头紧跟双反斜杠再接 server\share\f.txt 的怪路径，完全不等于正确 UNC；对照源码就能看清原因——冒号先被替换为竖线得到 file|//server/share/f.txt，split('|') 恰好切成两段，代码取第一段末尾字符也就是 file 的词尾 e 大写成 E 充当盘符，后面 //server/... 被换成 \\server\... 直接接在 E: 后面。与此同时 urlsplit 后的 path 只是 /share/f.txt，单独传给 url2pathname 会得到 \share\f.txt 把服务器名丢掉。只有把 scheme 校验、netloc 非空时拼双斜杠前缀的逻辑组合起来，本地盘与 UNC 往返、PureWindowsPath.as_uri 对照以及非 file scheme 抛 ValueError 才全部成立，这也是上面这条断言同时覆盖本地、UNC、异常分支与 as_uri 等价性的原因。

## 常见报错与排查对照

下面这张排查表把使用 nturl2path 与 urllib.request 路径转换函数时最常见的报错和「不报错但结果错了」现象放在一起。重点不在背异常句子——OSError 消息里本来就带输入内容，而在识别触发输入属于哪种格式偏差：是塞进了带 scheme 的完整 URL、多写或漏写了斜杠、漏拼了 netloc，还是对百分号做了多余的手工预处理。遇到文件找不到或路径指向错位时，先用表中的输入特征对照，再按右列方法改到统一入口函数上。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| url2pathname 抛 OSError 且消息以 Bad URL 开头 | 把带 scheme 的完整 file: 或 http: URL 直接传给 url2pathname，冒号换成竖线后切出三段 | 先用 urllib.parse.urlsplit 拆 URL，只把 path 或拼接 netloc 后的部分交给 url2pathname |
| 转换 UNC 后主机名丢失变成单反斜杠路径 | 只取 urlsplit 结果的 path 字段，服务器名留在 netloc 里被丢弃；或手写了三个前导斜杠 | netloc 非空时拼成双斜杠加 netloc 加 path 再转换，核对结果以两个反斜杠开头 |
| 含加号文件名经 URL 往返后加号变空格 | 编码方用了 quote_plus 思路或解码方误用 unquote_plus 处理文件名，把 + 当空格 | 固定使用 pathname2url 与 url2pathname 配对，它们分别用 quote 与 unquote 不动加号规则 |
| 中文路径百分号串被人为拼接后乱码 | 手动把 UTF-8 中文按单字节编码或用非 UTF-8 方式解码百分号序列 | 不要手工拼 %XX，直接调 pathname2url 编码并用 url2pathname 解码，UTF-8 自动一致 |
| 文件名里的 # 或 ? 导致路径被截断 | 路径没有走百分号编码就被拼进完整 URL，被 URL 解析器当成片段或查询串起点 | 先调 pathname2url 让 # 变 %23、? 变 %3F 再拼 file: 前缀，解析侧走 urlsplit 分离字段 |
| pathname2url 报 Bad path 类 OSError | 路径冒号前段长度大于一个字符，或含多个冒号导致 maxsplit=2 切出三段以上 | 传入合法 Windows 路径而不是带协议前缀字符串，网络路径请走标准双反斜杠 UNC 形式 |
| file://server 转成了陌生盘符的畸形路径 | 把完整带主机的 file URL 直接喂给 url2pathname，词尾字母被误当盘符 | 检查转换函数入口是否仍允许未 urlsplit 的裸字符串，强制所有外部 URL 先经 file_url_to_path |

## 进阶：特殊前缀特判与反转义顺序边界

基础脚本验证了常用路径与错误输入，进阶脚本则直接对照 Python 3.13.10 里 nturl2path 的源码分支做边界推导，覆盖 localhost authority 特判、扩展长度路径 \\?\ 规范化、无冒号相对路径、百分号编码斜杠与冒号的反转义先后顺序、query 与 fragment 是否被剥离、Bad path 异常触发条件，以及 urlsplit 与 urlunsplit 的结构对称性。这十条断言全部通过，能把「知其然」推进到「任意字符串都能预判输出」。

```python
from pathlib import PureWindowsPath
from urllib.parse import urlsplit, urlunsplit
import nturl2path


def file_url_to_path(full_url):
    sp = urlsplit(full_url)
    if sp.scheme and sp.scheme.lower() != 'file':
        raise ValueError('not a file URL scheme')
    path_arg = '//' + sp.netloc + sp.path if sp.netloc else sp.path
    return nturl2path.url2pathname(path_arg)


def path_to_file_url(p):
    return 'file:' + nturl2path.pathname2url(p)


def raises_exact(fn, exc_type, msg):
    try:
        fn()
    except BaseException as e:
        return type(e) is exc_type and str(e) == msg
    return False


results = []
bs = chr(92)
zh = chr(0x4E2D) + chr(0x6587)
wenjian = chr(0x6587) + chr(0x4EF6)

results.append(('localhost_authority_special_skip', nturl2path.url2pathname('//localhost/C:/dir/a%20b.txt') == r'C:\dir\a b.txt' and file_url_to_path('file://localhost/C:/dir/a%20b.txt') == r'C:\dir\a b.txt' and urlsplit('file://localhost/C:/dir/a%20b.txt').netloc == 'localhost'))

ext1 = nturl2path.pathname2url(bs * 2 + '?' + bs + 'C:' + bs + 'dir' + bs + 'a b.txt')
ext2 = nturl2path.pathname2url(bs * 2 + '?' + bs + 'UNC' + bs + 'server' + bs + 'share' + bs + 'a b.txt')
results.append(('extended_length_prefix_normalization', ext1 == '///C:/dir/a%20b.txt' and ext2 == '//server/share/a%20b.txt' and nturl2path.pathname2url('C:' + bs) == '///C:/' and nturl2path.pathname2url(bs * 2 + 'server' + bs + 'share') == '//server/share'))

results.append(('relative_no_colon_uses_plain_quote', nturl2path.pathname2url('dir/sub/a b.txt') == 'dir/sub/a%20b.txt' and nturl2path.url2pathname('dir/sub/a%20b.txt') == 'dir' + bs + 'sub' + bs + 'a b.txt' and nturl2path.url2pathname('/dir/a.txt') == bs + 'dir' + bs + 'a.txt'))

q1 = nturl2path.url2pathname('/C:/dir/a%2Fb.txt')
q2 = nturl2path.url2pathname('/C:/dir/a%3Ab.txt')
results.append(('encoded_slash_and_colon_unquote_order', q1 == 'C:' + bs + 'dir' + bs + 'a/b.txt' and q2 == 'C:' + bs + 'dir' + bs + 'a:b.txt'))

raw_q = nturl2path.url2pathname('/C:/dir/a.txt?x=1')
raw_f = nturl2path.url2pathname('/C:/dir/a.txt#frag')
sp_qf = urlsplit('file:///C:/dir/a.txt?x=1#frag')
results.append(('query_and_fragment_not_stripped_by_u2p', raw_q == 'C:' + bs + 'dir' + bs + 'a.txt?x=1' and raw_f == 'C:' + bs + 'dir' + bs + 'a.txt#frag' and sp_qf.path == '/C:/dir/a.txt' and sp_qf.query == 'x=1' and sp_qf.fragment == 'frag' and file_url_to_path('file:///C:/dir/a.txt?x=1#frag') == r'C:\dir\a.txt'))

bad_p1 = raises_exact(lambda: nturl2path.pathname2url('ab:/foo'), OSError, 'Bad path: ab:/foo')
bad_p2 = raises_exact(lambda: nturl2path.pathname2url('a:b:c'), OSError, 'Bad path: a:b:c')
bad_p3 = raises_exact(lambda: nturl2path.pathname2url(bs * 2 + '?' + bs + 'foo' + bs + 'bar'), OSError, 'Bad path: foo/bar')
results.append(('bad_path_colon_prefix_oserror_rule', bad_p1 and bad_p2 and bad_p3))

results.append(('root_and_empty_url_edge_inputs', nturl2path.url2pathname('') == '' and nturl2path.url2pathname('/') == bs and nturl2path.url2pathname('///C:/') == 'C:' + bs and nturl2path.url2pathname('C:') == 'C:' and nturl2path.pathname2url('C:/') == '///C:/'))

non_file_all = True
for bad_u in ('https://example.com/x.txt', 'mailto:a@b.com', 'data:text/plain,hi'):
    non_file_all = non_file_all and raises_exact(lambda u=bad_u: file_url_to_path(u), ValueError, 'not a file URL scheme')
case_ok = file_url_to_path('FILE:///C:/dir/a.txt') == r'C:\dir\a.txt' and file_url_to_path('/C:/dir/a%20b.txt') == r'C:\dir\a b.txt'
results.append(('file_url_helper_rejects_non_file_schemes_case', non_file_all and case_ok))

zh_path = 'D:' + bs + 'docs' + bs + zh + ' ' + wenjian + '.txt'
matrix = [r'C:\a.txt', r'C:\Users\test dir\a+b.txt', zh_path, r'C:\a#b\c?d.txt', bs * 2 + 'server' + bs + 'share' + bs + 'x y.txt', 'C:' + bs + '100%25.txt']
parity = all(path_to_file_url(p) == PureWindowsPath(p).as_uri() and file_url_to_path(PureWindowsPath(p).as_uri()) == p for p in matrix)
results.append(('pathlib_pure_windows_as_uri_parity_matrix', parity and len(matrix) == 6))

u_drive = path_to_file_url(r'C:\dir\a b.txt')
u_unc = path_to_file_url(r'\\server\share\x y.txt')
sp_d, sp_u = urlsplit(u_drive), urlsplit(u_unc)
recompose = urlunsplit(sp_d) == u_drive and urlunsplit(sp_u) == u_unc and urlunsplit(('file', sp_u.netloc, sp_u.path, '', '')) == u_unc
host_ok = sp_d.scheme == 'file' and sp_d.netloc == '' and sp_d.hostname is None and sp_d.path == '/C:/dir/a%20b.txt' and sp_u.netloc == 'server' and sp_u.hostname == 'server' and sp_u.path == '/share/x%20y.txt'
results.append(('urlsplit_recompose_via_urlunsplit_roundtrip', recompose and host_ok))

assert len(results) == 10 and len({k for k, _ in results}) == 10
bad = [k for k, v in results if v is not True]
if bad:
    raise SystemExit('failed checks: ' + ','.join(bad))
for k, _ in results:
    print(k + '=true')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
localhost_authority_special_skip=true
extended_length_prefix_normalization=true
relative_no_colon_uses_plain_quote=true
encoded_slash_and_colon_unquote_order=true
query_and_fragment_not_stripped_by_u2p=true
bad_path_colon_prefix_oserror_rule=true
root_and_empty_url_edge_inputs=true
file_url_helper_rejects_non_file_schemes_case=true
pathlib_pure_windows_as_uri_parity_matrix=true
urlsplit_recompose_via_urlunsplit_roundtrip=true
```

前两项看源码开头的三段前导处理逻辑。`localhost_authority_special_skip=true` 对应 url2pathname 里的 elif url[:12] == '//localhost/' 分支：当输入以精确小写的 //localhost/ 开头时执行 url[11:] 跳过 authority（第 11 个字符下标处恰好保留分隔斜杠），因此 //localhost/C:/dir/a%20b.txt 与 urlsplit('file://localhost/...') 组合出来的 path_arg 都精确还原成 C:\dir\a b.txt。这也顺带解释了为什么 urlsplit 的 hostname 会把 localhost 当主机名提取、而 nturl2path 又不把它当远程盘符——因为 localhost 代表本机空 authority。`extended_length_prefix_normalization=true` 验证了 pathname2url 对 Windows 扩展长度前缀的处理：源码先把反斜杠换成正斜杠，若开头是 //?/ 就切掉前四字符，随后若以 UNC/ 开头补回双斜杠，否则要求第二个字符是冒号。于是 \\?\C:\dir\a b.txt 输出标准三斜杠 ///C:/dir/a%20b.txt，\\?\UNC\server\share\a b.txt 输出双斜杠共享路径 //server/share/a%20b.txt，普通根目录 C:\ 输出 ///C:/、UNC 根 \\server\share 输出 //server/share，规范化得很干净。

第三到第五项揭示了「只做字符串替换不做 URL 语义解析」带来的三个直接后果。`relative_no_colon_uses_plain_quote=true` 说明 pathname2url 判断不到冒号时直接返回 urllib.parse.quote(p)，不补三斜杠，所以相对路径 dir/sub/a b.txt 变成 dir/sub/a%20b.txt；对称地 url2pathname 找不到竖线时只把正斜杠换成反斜杠再 unquote，因此 dir/sub/a%20b.txt 解成相对反斜杠路径、以单个正斜杠开头的 /dir/a.txt 解成根下相对盘符路径 \dir\a.txt。`encoded_slash_and_colon_unquote_order=true` 是顺序敏感的经典细节：url2pathname 先做 url.replace(':','|')，再对后半段执行 replace('/','\')，最后才调用 urllib.parse.unquote。因为把斜杠换成反斜杠发生在 unquote 之前，百分号编码的 %2F 此时还没变成斜杠，等 unquote 执行时才释放成正斜杠 /，于是 /C:/dir/a%2Fb.txt 得到 C:\dir\a/b.txt（目录分隔是反斜杠而文件名里的转义斜杠保留正斜杠），而 %3A 不受冒号替换影响最终还原成文件名里的普通冒号 a:b.txt。

`query_and_fragment_not_stripped_by_u2p=true` 与 `bad_path_colon_prefix_oserror_rule=true` 进一步划清了它的职责边界。url2pathname 内部根本没有调用 urlsplit，所以传 '/C:/dir/a.txt?x=1' 或 '/C:/dir/a.txt#frag' 时它把 ?x=1 和 #frag 当成路径普通字符原样保留在返回路径里，绝不帮你剥离查询串与片段；只有先经 urlsplit 分离出 sp.path，再传进转换函数或组合助手，才能稳定得到干净的 C:\dir\a.txt。反向的 pathname2url 对冒号结构检查很严格：p.split(':', maxsplit=2) 的结果长度不为 2，或者第一段长度大于 1（不是单字母盘符），都会抛出精确类型 OSError 且消息为 Bad path: 加处理后路径。实测 ab:/foo、a:b:c 分别报 Bad path: ab:/foo 与 Bad path: a:b:c；而带非法 \?\ 前缀的 \?\foo\bar 被剥掉前缀后因为既非盘符也非 UNC/ 触发 Bad path，消息里的路径是已被切去前缀的 foo/bar——这条精确消息相等断言也在脚本里通过了。

最后四行覆盖了空值边界、协议白名单与高层封装一致性。`root_and_empty_url_edge_inputs=true` 验证了极端小输入的行为：空字符串进 url2pathname 原样返回空串，单个正斜杠 '/' 变成单个反斜杠，'C:' 没有冒号拆分以外的盘符配对所以原样返回 'C:'（并不是当前盘根目录转换魔法），而 '///C:/' 经 url[2:] 变 '/C:/' 后正常得到 C: 加反斜杠的根目录。`file_url_helper_rejects_non_file_schemes_case=true` 证明我们的包装函数对 https、mailto、data 三种协议统一抛出 ValueError 且消息固定，同时对大小写混合的 FILE: scheme（urlsplit 会归一 scheme 为小写，双保险再 .lower()）和无 scheme 的裸路径段都正常放行，兼顾安全与便利。

`pathlib_pure_windows_as_uri_parity_matrix=true` 把自写的 path_to_file_url 和 file_url_to_path 与标准库 pathlib.PureWindowsPath 做了六组矩阵互验：普通盘符、空格加号、中文目录文件名、含井号问号、UNC 网络路径、含字面百分号的名字，正向生成 URL 与 p.as_uri() 逐字符相等，反向从 as_uri() 还原也与原路径完全相等。这说明「'file:' + pathname2url(p)」在 Windows 上就是标准库 as_uri 的等价实现（前提是 p 走标准 Windows 路径形态）。最后 `urlsplit_recompose_via_urlunsplit_roundtrip=true` 检查了结构化组件本身：本地 file URL 的 scheme 为 file、netloc 为空串、hostname 为 None、path 为 /C:/dir/a%20b.txt；UNC file URL 的 netloc 与 hostname 均为 server、path 为 /share/x%20y.txt；用 urlunsplit 把拆开的组件原样拼回（包括清掉 query 与 fragment 的五元组拼法）都能精确复现原 URL 字符串。至此从字符串表层、异常消息到 urlsplit 组件层完成了闭环验证。

## 注意事项与适用边界

- nturl2path 是 Windows（NT）专用标准库模块，非 Windows 平台不存在该模块；跨平台代码请通过 urllib.request 导入函数让解释器按平台自动分派。
- url2pathname 不会剥离 URL 的 query 与 fragment，也不会解析 scheme；任何外部完整 URL 都必须先经 urllib.parse.urlsplit 拆开并校验 scheme 为 file。
- 处理不可信来源传入的 file URL 时务必检查转换后的本地路径是否落在允许的根目录内，本篇转换函数只负责语法映射，不做目录穿越与符号链接权限防护。
- UNC 路径依赖两个前导斜杠表达主机名；手写或拼接时多写一个斜杠会静默降级为当前盘根目录路径，写完转换后建议断言结果形态符合预期。

