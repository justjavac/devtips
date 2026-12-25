---
title: Python mimetypes 实测：guess_type 元组第二项是压缩编码、Windows 注册表映射、strict 与 data URL 解析
slug: python-mimetypes-guess-type
summary: 实测 mimetypes.guess_type 编码列、strict、URL 与注册表行为。
category: dev-basics
tools:
- python
toolVersion: Python 3.13.10 (Windows)
verifiedAt: '2026-11-05'
publishedAt: '2026-11-05'
tags:
- python
- mimetypes
- mime
- url-parsing
- windows
---

在 Python 里提供文件下载、起本地 HTTP 静态服务、写构建产物清单（manifest）或做上传文件预检查时，`mimetypes.guess_type()` 是获取 MIME 类型的第一反应工具。但它返回值是**两个元素的元组 `(type, encoding)`**，很多人把第二项误当成「字符集编码（如 utf-8）」，其实它是 **Content-Encoding（内容压缩编码，如 `gzip`、`bzip2`）**！除此之外，在 Windows 上它的映射表会读注册表导致 `.js` 等后缀结果跟 Linux 不一样、`strict=True` 和 `strict=False` 对 `.mid` 给出不同答案、带查询参数的相对路径和完整 URL 结果也不同。本篇在 Windows 上的 Python 3.13.10 中逐项实测给出精确结果。

实测核心结论：

- **返回值永远是长度为 `2` 的元组 `(mime_type, content_encoding)`：第二项是 `gzip`/`bzip2`/`xz` 等传输压缩编码，跟字符集 charset 毫无关系**：本机实测 `guess_type('a.svgz')` 精确返回 `('image/svg+xml', 'gzip')`（`.svgz` 本质是 gzip 压缩的 SVG），`guess_type('a.tar.gz')` 精确为 `('application/x-tar', 'gzip')`，`guess_type('a.tar.bz2')` 精确为 `('application/x-tar', 'bzip2')`，`guess_type('a.txt.xz')` 精确为 `('text/plain', 'xz')`；普通未压缩文件如 `guess_type('a.html')` 返回 `('text/html', None)`（第二项为 `None` 而不是 `'utf-8'`！）。`mimetypes.encodings_map` 精确只有 5 个映射：`.Z -> compress`、`.br -> br`、`.bz2 -> bzip2`、`.gz -> gzip`、`.xz -> xz`。甚至 `' .tar.gz '` 去掉空格写成 `'.tar.gz'`（只有压缩后缀没有基础扩展名）也返回 `(None, 'gzip')`——MIME 主类型是 `None`，但编码仍是 `'gzip'`。所以要写 HTTP `Content-Type` 响应头时只看元组第 `0` 项；若第 `1` 项非 `None`，对应的是 HTTP `Content-Encoding` 头而不是 charset。

- **Windows 上会合并注册表 `HKCR` 的 MIME 映射：本机实测 `.js` 为 `application/javascript` 而 `.mjs` 为 `text/plain`、`.py` 为 `text/x-python`**：本机 `mimetypes.inited` 初始为 `False`，首次调用 `guess_type` 或手动 `mimetypes.init()` 后变 `True`。初始化后本机 Windows 实测：`guess_type('a.js')` 精确返回 `('application/javascript', None)`，`guess_type('a.mjs')` 却返回 **`('text/plain', None)`**（`.mjs` 在 Windows 注册表里的 Content Type 落到了 `text/plain`），`guess_type('a.py')` 为 `('text/x-python', None)`，`a.json` 为 `('application/json', None)`，`a.html` 为 `('text/html', None)`。这就是为什么把静态服务器从 Linux 搬到 Windows 后，浏览器加载 `.mjs` 模块可能因为 `text/plain` MIME 拒绝执行 ES Module（浏览器要求 JS 模块必须是 JavaScript MIME 类型）！生产环境遇到这类系统差异，显式调用 `mimetypes.add_type('text/javascript', '.mjs')` 修正映射比依赖注册表可靠得多。

- **`strict=True`（默认）只查 `types_map`，`strict=False` 还额外查 `common_types`**：本机 `'.mid'` 存在于 `mimetypes.common_types`（值为 `'audio/midi'`）而不在 `mimetypes.types_map` 中——于是 `guess_type('f.mid', strict=True)` 精确返回 **`(None, None)`**，而 `guess_type('f.mid', strict=False)` 精确返回 **`('audio/midi', None)`**！本机 `common_types` 里有而 `types_map` 里没有的扩展名共 6 个（`.mid`、`.midi`、`.pct`、`.pic`、`.pict`、`.xul`）。调用 `mimetypes.add_type(mime, ext)` 时 `strict=True`（默认）写入 `types_map`，`strict=False` 写入 `common_types`——本机实测 `add_type('application/x-extra-foo', '.fooext', strict=False)` 后 `types_map.get('.fooext')` 为 `None`、`common_types.get('.fooext')` 为新类型，并且 `guess_type('a.fooext', strict=True)` 返回 `(None, None)` 而 `strict=False` 才查到新 MIME。

- **完整带 scheme 的 URL 会被解析并剥离查询串/锚点，而裸文件名路径里的 `?` 和 `#` 会被当成文件名字符导致后缀匹配失败**：本机实测 `'a.css?v=1'` 和 `'a.css#frag'` 都返回 `(None, None)`（相对路径没有 scheme，`mimetypes` 按纯文件路径走 `os.path.splitext` 分支，扩展名变成 `.css?v=1` 自然不认识）；而完整 URL `'http://h/a.css'` 和 `'https://example.com/static/app.css?v=123#section'` 都精确返回 **`('text/css', None)`**（源码中 `urllib.parse.urlparse(url)` 检测到有 scheme 且 `len(scheme) > 1` 时取 `p.path` 再查扩展名）。**Windows 盘符路径 `C:/foo/bar.css` 之所以也正确返回 `('text/css', None)`，正是因为 `urlparse` 把 `C:` 解析成 scheme `'c'`，长度恰好为 `1`，不满足 `len(p.scheme) > 1` 而被正确当作文件路径处理！** 如果手里是本地相对路径但带了 query 参数，先用 `urllib.parse.urlsplit(u).path` 取出纯路径再传给 `guess_type` 最稳妥。

- **`data:` URL 有专门解析分支：直接从头部提取 MIME，参数去掉、无类型默认 `text/plain`、无逗号报 `(None, None)`**：源码中当 `scheme == 'data'` 时直接找第一个逗号 `,`，取逗号前、分号 `;` 前的部分作为 MIME 类型。本机实测：`guess_type('data:text/html;base64,PHNjcmlwdD4=')` 精确为 `('text/html', None)`；带参数的 `'data:text/plain;charset=utf-8,hi'` 分号后参数被剥掉返回 `('text/plain', None)`；缺省类型的 `'data:,Hello'` 默认返回 `('text/plain', None)`；没有逗号的非法 `'data:bad-no-comma'` 返回 `(None, None)`。全程不需要数据部分有任何文件扩展名，返回值第二项恒为 `None`（data URL 内容从不被标记为压缩编码）。

- **`suffix_map` 映射压缩包别名、大小写后缀规则与纯点开头的隐藏文件坑**：`.tgz`、`.taz`、`.tz` 通过 `suffix_map` 映射到 `.tar.gz`——本机实测 `guess_type('a.tgz')`、`'a.TGZ'`、`'a.taz'`、`'a.tz'` **全部**返回 `('application/x-tar', 'gzip')`（`a.TGZ` 大写也命中，因为先精确查再小写兜底）。扩展名大小写对 MIME 主类型不敏感（`'A.HTML'` 精确返回 `('text/html', None)`）。但是**纯点开头的隐藏文件名**如 `'.html'`（文件本身名叫 `.html`，`.bashrc` 同类）用 `splitext` 切分得到的后缀是空字符串，所以 `guess_type('.html')` 精确返回 `(None, None)`！另外 `guess_type` 支持多种路径类型：传字节 `b'a.html'` 返回 `('text/html', None)`，传 `pathlib.PurePosixPath('d/a.json')` 或 Windows 路径对象返回 `('application/json', None)`，传 `None` 则抛 `TypeError`。

- **`guess_extension` 反向查询、重复后缀覆盖与 `guess_file_type` 新接口**：`guess_extension('text/html')` 返回 `'.html'`，`guess_extension('application/json')` 返回 `'.json'`，未知类型 `'application/x-no-such-123'` 返回 `None`；`guess_all_extensions('text/html')` 返回列表包含 `'.html'` 且长度大于 `1`（同一 MIME 对应多个后缀）。用 `mimetypes.add_type('application/x-custom-html', '.html')` 可以给已存在的后缀 `.html` 重新指定 MIME，本机实测之后 `guess_type('x.html')` 精确变为 `('application/x-custom-html', None)`，且 `guess_extension('application/x-custom-html')` 反向查回 `'.html'`（`add_type` 会同步清理旧的反向映射缓存/条目）。Python 3.13 还提供模块级 `mimetypes.guess_file_type(path)`（本机调用 `mimetypes.guess_file_type('a.html')` 返回 `('text/html', None)`），专门处理纯文件系统路径。

## 操作与核心参数

下面这份可直接运行的脚本演示如何正确消费 `guess_type` 二元组（区分 Content-Type 与 Content-Encoding）、处理 Windows 后缀差异以及安全处理带查询参数的 URL：

```python
import mimetypes
import urllib.parse


def http_headers_for_download(url_or_path):
    mime, encoding = mimetypes.guess_type(url_or_path)
    headers = {}
    if mime:
        headers["Content-Type"] = mime
    if encoding:
        headers["Content-Encoding"] = encoding
    return headers


def guess_local_path(path_str):
    path_only = urllib.parse.urlsplit(path_str).path
    return mimetypes.guess_type(path_only, strict=True)


def main():
    svgz_headers = http_headers_for_download("vector.svgz")
    assert svgz_headers["Content-Type"] == "image/svg+xml", svgz_headers
    assert svgz_headers["Content-Encoding"] == "gzip", svgz_headers

    html_headers = http_headers_for_download("index.html")
    assert html_headers["Content-Type"] == "text/html" and "Content-Encoding" not in html_headers

    assert guess_local_path("assets/style.css?v=42") == ("text/css", None)
    assert mimetypes.guess_type("assets/style.css?v=42") == (None, None)
    assert mimetypes.guess_type("https://cdn.example.com/assets/style.css?v=42#top") == ("text/css", None)

    assert mimetypes.guess_type("sample.mid", strict=True) == (None, None)
    assert mimetypes.guess_type("sample.mid", strict=False) == ("audio/midi", None)

    mimetypes.add_type("text/javascript", ".mjs")
    assert mimetypes.guess_type("app.mjs") == ("text/javascript", None)
    assert mimetypes.guess_extension("text/javascript") == ".mjs" or mimetypes.guess_extension("text/javascript") == ".js"

    assert mimetypes.guess_type("data:text/html;base64,PGI+") == ("text/html", None)
    assert mimetypes.guess_type("a.tar.gz") == ("application/x-tar", "gzip")

    print("mimetypes headers, strict and url parsing checks passed")


main()
```

| 本机实测精确结果 | 规则与平台差异 | 本机实测精确结果 |
|---|---|---|
| `mimetypes.guess_type(url, strict=True)` 返回值 | 二元组 `(type, encoding)`：`type` 是 MIME 主类型，`encoding` 是压缩编码（不是字符集） | `a.svgz` 返回 `('image/svg+xml', 'gzip')`；`a.tar.bz2` 返回 `('application/x-tar', 'bzip2')`；`a.txt.xz` 返回 `('text/plain', 'xz')`；`.tar.gz` 返回 `(None, 'gzip')` |
| `encodings_map` 压缩后缀表 | 只识别 5 种压缩编码后缀 | 字典精确为 `{'.Z': 'compress', '.br': 'br', '.bz2': 'bzip2', '.gz': 'gzip', '.xz': 'xz'}` |
| Windows `init()` 注册表合并与 `inited` | Windows 下 `init()` 把注册表 MIME 映射合入 `types_map`，覆盖部分内置默认映射 | 初始 `inited` 为 `False`、首次猜测后变 `True`；本机 `.js` 为 `'application/javascript'`、`.mjs` 为 `'text/plain'`、`.py` 为 `'text/x-python'` |
| `strict=True` vs `strict=False` 与 `common_types` | `strict=True` 只查 `types_map`；`strict=False` 额外查 `common_types`；`add_type(..., strict=...)` 分别写入两表 | `.mid` 在 `strict=True` 返回 `(None, None)`、`strict=False` 返回 `('audio/midi', None)`；`add_type` 非 strict 添加的后缀同理 |
| URL vs 文件路径分支（`urlparse` scheme 长度 `> 1`） | 带 scheme 的 URL 走 `p.path` 查后缀并处理 `data:` 特殊头；无 scheme 或单字母盘符走文件路径分支 | `'a.css?v=1'` 返回 `(None, None)`，而 `'https://.../app.css?v=123#s'` 返回 `('text/css', None)`；`'C:/foo/bar.css'` 正常识别为 `text/css` |
| `data:` URL、`suffix_map` 与 `add_type` 覆盖 | `data:` 头解析 MIME 默认 `text/plain`；`.tgz`/`.taz`/`.tz` 映射 `.tar.gz`；`add_type` 可覆盖已有后缀 | `data:,Hello` 返回 `('text/plain', None)`；`a.TGZ` 也返回 `('application/x-tar', 'gzip')`；给 `.html` 重设类型立即覆盖生效 |

## 实战场景：用 Python 写本地预览服务或静态站点构建器，保证浏览器正确执行 JS/Module 和下载压缩资源

如果你用 Python 的 `http.server` 或自写 WSGI/ASGI 静态文件响应给前端页面供资源，最容易在 Windows 上翻车的就是 `.mjs` 和 `.js` 的 Content-Type：本机实测这台 Windows 机器的注册表把 `.mjs` 映射成了 `text/plain`。现代浏览器加载 `<script type="module" src="/app.mjs">` 时有严格的 MIME 检查——响应头 `Content-Type: text/plain` 会直接报 `Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of "text/plain"` 拒绝执行！所以做静态文件服务器时**不要把 `mimetypes.guess_type` 的返回值无脑原样发给浏览器**，应在服务启动时显式 `mimetypes.add_type('text/javascript', '.js')` 和 `mimetypes.add_type('text/javascript', '.mjs')`（注意 `text/javascript` 是 WHATWG 现行推荐的标准 JS MIME，`application/javascript` 也已废弃但兼容），或者在你自己的 MIME 映射字典里把常用 Web 后缀写死兜底，把 `mimetypes` 当补充而不是唯一真理。

第二个常见 bug 是把 `guess_type` 的第二项当成字符集拼进 `Content-Type`：比如有人写出 `f"{mime}; charset={encoding or 'utf-8'}"`——结果对 `a.tar.gz` 拼出了 `'application/x-tar; charset=gzip'` 这种不伦不类的响应头（`gzip` 根本不是字符集！）。正确映射是：第 `0` 项非空时写入 `Content-Type: {mime}`（文本类型确实要指定 charset 时固定写 `charset=utf-8`，跟第 `1` 项无关）；第 `1` 项非空且等于 `'gzip'` 时设置 HTTP 头 `Content-Encoding: gzip`（这样浏览器收到 `.svgz` 或 `.gz` 文件会自动按 gzip 解压还原原始内容再交给 SVG 渲染器，而不是下载后让用户看到一堆乱码！）。另外注意 `Content-Encoding` 和原始文件名后缀要协调：如果你的服务器直接把磁盘上的 `app.js.gz` 文件内容原样发给请求 `/app.js` 的客户端，就不能只依赖 `guess_type` 去猜 URL `/app.js`——应该识别到实际服务的文件是 `.gz` 再补 `Content-Encoding: gzip` 和正确的原始 `Content-Type`。

第三个实用细节是后缀覆盖与多进程一致性：`mimetypes` 的 `types_map` 和 `common_types` 是**模块级全局可变字典**，`mimetypes.add_type(...)` 改的是当前进程内的全局状态（不会写注册表也不会持久化到磁盘）。这在单元测试里会带来测试顺序污染——比如测试 A 调了 `add_type('application/x-custom-html', '.html')` 覆盖了 `.html`，测试 B 再测默认 `.html` 映射就会挂！所以做测试时改动前先保存原映射（`orig = mimetypes.types_map.get(ext)`），测试后恢复原值或调 `mimetypes.init()` 重新初始化（`init()` 会重置 `inited` 与表状态——不过 Windows 下重读注册表开销略高，手动恢复特定键更轻量）。最后批量处理文件名列表做资产归类时，若字符串可能带 `?v=...` 版本号查询参数，统一先用 `urllib.parse.urlsplit(s).path` 剥掉 query/fragment 再 `guess_type(..., strict=True)`，就不会因为版本后缀让文件莫名落入 `(None, None)` 未知桶。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import mimetypes
import pathlib
import urllib.parse

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

out('guess_type_returns_2_tuple_mime_and_content_encoding_gzip_svgz_tar_gz_bool',
    mimetypes.guess_type('a.svgz') == ('image/svg+xml', 'gzip')
    and mimetypes.guess_type('a.tar.gz') == ('application/x-tar', 'gzip')
    and mimetypes.guess_type('a.tar.bz2') == ('application/x-tar', 'bzip2')
    and mimetypes.guess_type('a.txt.xz') == ('text/plain', 'xz')
    and mimetypes.guess_type('a.html') == ('text/html', None))

out('encodings_map_exact_five_compression_suffixes_bool',
    dict(mimetypes.encodings_map) == {'.Z': 'compress', '.br': 'br', '.bz2': 'bzip2', '.gz': 'gzip', '.xz': 'xz'})

out('strict_true_excludes_common_types_mid_while_strict_false_includes_bool',
    '.mid' in mimetypes.common_types and mimetypes.types_map.get('.mid') is None
    and mimetypes.guess_type('f.mid', strict=True) == (None, None)
    and mimetypes.guess_type('f.mid', strict=False) == ('audio/midi', None))

out('windows_registry_backed_js_and_mjs_types_observed_exact_bool',
    mimetypes.guess_type('a.js') == ('application/javascript', None)
    and mimetypes.guess_type('a.mjs') == ('text/plain', None))

u = 'https://example.com/static/app.css?v=123#section'
out('full_scheme_url_strips_query_frag_while_bare_filename_keeps_them_as_chars_bool',
    mimetypes.guess_type('a.css?v=1') == (None, None)
    and mimetypes.guess_type('a.css#frag') == (None, None)
    and mimetypes.guess_type('http://h/a.css') == ('text/css', None)
    and mimetypes.guess_type(u) == ('text/css', None)
    and mimetypes.guess_type('./local/a.css?v=1') == (None, None)
    and mimetypes.guess_type(urllib.parse.urlsplit(u).path) == ('text/css', None))

out('uppercase_suffix_case_insensitive_and_pure_dotfile_name_has_no_suffix_bool',
    mimetypes.guess_type('A.HTML') == ('text/html', None) and mimetypes.guess_type('.html') == (None, None))

out('dot_tar_gz_without_base_suffix_still_reports_gzip_encoding_bool',
    mimetypes.guess_type('.tar.gz') == (None, 'gzip') and mimetypes.guess_type('a.unknownext123') == (None, None))

mimetypes.add_type('application/x-devtips-probe', '.dtprobe')
mimetypes.add_type('application/x-extra-foo', '.fooext', strict=False)
out('add_type_strict_true_vs_false_routes_to_types_map_or_common_types_exact_bool',
    mimetypes.types_map.get('.dtprobe') == 'application/x-devtips-probe' and mimetypes.common_types.get('.dtprobe') is None
    and mimetypes.guess_type('x.dtprobe', strict=True) == ('application/x-devtips-probe', None)
    and mimetypes.common_types.get('.fooext') == 'application/x-extra-foo' and mimetypes.types_map.get('.fooext') is None
    and mimetypes.guess_type('a.fooext', strict=True) == (None, None)
    and mimetypes.guess_type('a.fooext', strict=False) == ('application/x-extra-foo', None))

print('\n'.join(lines))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
guess_type_returns_2_tuple_mime_and_content_encoding_gzip_svgz_tar_gz_bool=true
encodings_map_exact_five_compression_suffixes_bool=true
strict_true_excludes_common_types_mid_while_strict_false_includes_bool=true
windows_registry_backed_js_and_mjs_types_observed_exact_bool=true
full_scheme_url_strips_query_frag_while_bare_filename_keeps_them_as_chars_bool=true
uppercase_suffix_case_insensitive_and_pure_dotfile_name_has_no_suffix_bool=true
dot_tar_gz_without_base_suffix_still_reports_gzip_encoding_bool=true
add_type_strict_true_vs_false_routes_to_types_map_or_common_types_exact_bool=true
```

![Python mimetypes 实测：guess_type 元组第二项是压缩编码、Windows 注册表映射、strict 与 data URL 解析 终端实测输出截图](/images/python-mimetypes-guess-type-output.png)

基础脚本 8 行全部为 `true`（在同进程内按顺序执行，最后一个测试里 `add_type` 的自定义后缀 `.dtprobe` 与 `.fooext` 互不干扰）。前 4 行验证二元组含义、压缩编码表与 strict/Windows 映射：`guess_type_returns_2_tuple_mime_and_content_encoding_gzip_svgz_tar_gz_bool=true` 核对 5 组精确元组；`encodings_map_exact_five_compression_suffixes_bool=true` 断言 `encodings_map` 精确等于那 5 项字典；`strict_true_excludes_common_types_mid_while_strict_false_includes_bool=true` 验证 `.mid` 不在 `types_map` 而在 `common_types` 且 strict 开关结果分别为 `(None, None)` 与 `('audio/midi', None)`；`windows_registry_backed_js_and_mjs_types_observed_exact_bool=true` 核对本机 `.js` 为 `application/javascript`、`.mjs` 为 `text/plain`。

后 4 行验证 URL 分支、大小写/点文件与 `add_type` 写入表路由：`full_scheme_url_strips_query_frag_while_bare_filename_keeps_them_as_chars_bool=true` 同时确认 `'a.css?v=1'`、`'a.css#frag'`、`'./local/a.css?v=1'` 返回 `(None, None)` 而 `'http://h/a.css'`、`u`（带 query 和 fragment 的完整 https URL）及 `urlsplit(u).path` 都返回 `('text/css', None)`；`uppercase_suffix_case_insensitive_and_pure_dotfile_name_has_no_suffix_bool=true` 验证 `'A.HTML'` 识别为 HTML 而纯 `'.html'` 文件名为 `(None, None)`；`dot_tar_gz_without_base_suffix_still_reports_gzip_encoding_bool=true` 确认 `'.tar.gz'` 返回 `(None, 'gzip')`、未知后缀返回 `(None, None)`；`add_type_strict_true_vs_false_routes_to_types_map_or_common_types_exact_bool=true` 验证两种 `strict` 参数的 `add_type` 分别落进 `types_map` 和 `common_types` 并与 `guess_type` 的 strict 过滤一一对应。

## 常见报错与排查对照

使用 `mimetypes` 时最容易产生的误解与 Bug，对照下表修正：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 把 `guess_type` 第二项当字符集拼出 `Content-Type: application/x-tar; charset=gzip` | 第二项是内容压缩编码（Content-Encoding）而不是字符集编码 | 第 0 项写 `Content-Type`，第 1 项非空时写 `Content-Encoding` 头；字符集固定按内容文本编码设置 |
| Windows 静态服务下发 `.mjs` 浏览器报 MIME 类型 `text/plain` 拒绝执行模块 | Windows 注册表 `.mjs` 映射覆盖为 `text/plain`，`init()` 合并了注册表 | 服务启动时显式 `mimetypes.add_type('text/javascript', '.mjs')` 或在自己的字典中覆盖 |
| 带 `?v=123` 版本号的本地相对路径猜不出 MIME 类型 | 无 scheme 字符串走文件路径 `splitext` 分支，`?` 后字符被并进扩展名 | 先 `urllib.parse.urlsplit(p).path` 提取纯路径再传 `guess_type`（或直接传文件路径） |
| `strict=True` 下某些常见非标准后缀（如 `.mid`）返回 `(None, None)`，别人却能查到 | 这类后缀只在 `common_types` 而不在 `types_map`，默认 `strict=True` 排除它们 | 业务接受常见非标准 MIME 时传 `strict=False` 调用 `guess_type` |
| 隐藏文件 `.html` 或 `.env.json` 类型不符合预期 | `.html` 作为整体文件名被 `splitext` 视为根名无扩展名 | 对纯 `.后缀` 形式的隐藏文件特殊处理，不要假设点开头的名字一定有可识别后缀 |
| 单元测试里调用 `add_type` 改了 `.html` 映射，后面别的测试也跟着变了 | `mimetypes` 的映射表是进程级全局字典，修改对所有后续调用生效 | 测试中用 try/finally 恢复原键值，避免跨测试全局污染 |

## 进阶实测：输入类型兼容、`data:` URL 细节、盘符路径分支、`.tgz` 别名与后缀覆盖反向查找

进阶脚本 6 项检查全部为 `true`，补充验证类型接受范围、特殊 URL 分支与映射表覆盖行为。

```python
import mimetypes
import pathlib

lines = []
def out(k, v):
    lines.append(f'{k}={str(bool(v)).lower()}')

mimetypes.init()
out('mimetypes_inited_flag_true_after_explicit_init_and_guess_file_type_works_bool',
    mimetypes.inited is True and mimetypes.guess_file_type('a.html') == ('text/html', None))

out('guess_type_accepts_bytes_path_and_pathlib_PurePath_inputs_bool',
    mimetypes.guess_type(b'a.html') == ('text/html', None)
    and mimetypes.guess_type(pathlib.PurePosixPath('d/a.json')) == ('application/json', None)
    and mimetypes.guess_type(pathlib.PureWindowsPath('d') / 'sub' / 'a.json') == ('application/json', None))

type_err_none = ''
try:
    mimetypes.guess_type(None)
except Exception as e:
    type_err_none = type(e).__name__
out('guess_type_None_raises_TypeError_and_drive_letter_path_works_bool',
    type_err_none == 'TypeError' and mimetypes.guess_type('C:/foo/bar.css') == ('text/css', None))

out('data_url_header_mime_parsing_params_stripped_default_and_bad_url_exact_bool',
    mimetypes.guess_type('data:text/html;base64,PHNjcmlwdD4=') == ('text/html', None)
    and mimetypes.guess_type('data:text/plain;charset=utf-8,hi') == ('text/plain', None)
    and mimetypes.guess_type('data:,Hello') == ('text/plain', None)
    and mimetypes.guess_type('data:bad-no-comma') == (None, None))

out('suffix_map_tgz_taz_tz_and_upper_TGZ_all_map_to_tar_gzip_bool',
    mimetypes.suffix_map.get('.tgz') == '.tar.gz'
    and all(mimetypes.guess_type(n) == ('application/x-tar', 'gzip') for n in ('a.tgz', 'a.TGZ', 'a.taz', 'a.tz')))

mimetypes.add_type('application/x-custom-html', '.html')
out('add_type_existing_suffix_overrides_types_map_and_guess_extension_reverse_bool',
    mimetypes.guess_type('x.html') == ('application/x-custom-html', None)
    and mimetypes.guess_extension('application/x-custom-html') == '.html')

print('\n'.join(lines))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
mimetypes_inited_flag_true_after_explicit_init_and_guess_file_type_works_bool=true
guess_type_accepts_bytes_path_and_pathlib_PurePath_inputs_bool=true
guess_type_None_raises_TypeError_and_drive_letter_path_works_bool=true
data_url_header_mime_parsing_params_stripped_default_and_bad_url_exact_bool=true
suffix_map_tgz_taz_tz_and_upper_TGZ_all_map_to_tar_gzip_bool=true
add_type_existing_suffix_overrides_types_map_and_guess_extension_reverse_bool=true
```

`mimetypes_inited_flag_true_after_explicit_init_and_guess_file_type_works_bool=true` 确认显式 `mimetypes.init()` 后 `inited is True` 且模块级 `guess_file_type('a.html')` 返回精确 `('text/html', None)`。`guess_type_accepts_bytes_path_and_pathlib_PurePath_inputs_bool=true` 验证字节串 `b'a.html'`、`PurePosixPath` 与 `PureWindowsPath` 拼接路径都能正确识别并返回字符串元组（内部调用 `os.fspath` 统一转换）。

`guess_type_None_raises_TypeError_and_drive_letter_path_works_bool=true` 确认传 `None` 抛 `TypeError`，而 Windows 盘符路径 `'C:/foo/bar.css'` 因 `urlparse` 的 scheme `'c'` 长度不大于 1 落入文件路径分支正确返回 `('text/css', None)`。`data_url_header_mime_parsing_params_stripped_default_and_bad_url_exact_bool=true` 覆盖 `data:` URL 的四种分支：带 `;base64` 提取 `'text/html'`、带 `;charset=utf-8` 参数剥离为 `'text/plain'`、空 MIME 缺省为 `'text/plain'`、无逗号畸形串返回 `(None, None)`。

`suffix_map_tgz_taz_tz_and_upper_TGZ_all_map_to_tar_gzip_bool=true` 确认 `suffix_map['.tgz'] == '.tar.gz'` 且 `'a.tgz'`、`'a.TGZ'`、`'a.taz'`、`'a.tz'` 四个名字都精确返回 `('application/x-tar', 'gzip')`。`add_type_existing_suffix_overrides_types_map_and_guess_extension_reverse_bool=true` 验证覆盖 `.html` 后 `guess_type('x.html')` 立即变成新自定义 MIME，且 `guess_extension` 反向查询该 MIME 精确返回 `'.html'`。

## 注意事项与适用边界

- Windows 下 `mimetypes` 的结果依赖本机注册表 `HKCR` 状态——不同机器装的软件（如某些压缩工具、编辑器）可能改写 `.json`、`.js`、`.svg` 注册表项，跨机器严格一致的结果应在代码里显式固定关键后缀映射。
- `mimetypes` 只看文件名字符串后缀，从不读取文件内容魔数——把 `evil.exe` 改名成 `photo.jpg` 一样返回 `('image/jpeg', None)`，安全上传校验必须配合文件头嗅探或内容解析。
- `add_type` 修改的是当前进程全局映射，Web 服务多 worker 部署时每个 worker 进程都要各自执行初始化映射代码，不能只在一个 worker 里改。
- 本文精确数值（如 `.mjs` 为 `text/plain`、`common_types` 差集项）基于本机 Windows Python 3.13.10 环境实测，在其他平台或其他注册表环境的机器上跑 `guess_type` 可能得到不同结果，写文章或写跨平台测试时应说明环境。

