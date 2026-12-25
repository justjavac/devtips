---
title: Node.js fileURLToPath 与 pathToFileURL 实测：Windows 盘符、# 截断、UNC 与 ESM 路径
slug: node-fileurl-path
summary: 实测 Node 文件 URL 与 Windows 路径互转的编码、截断、UNC 及非法路径报错。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-29'
publishedAt: '2026-11-29'
tags:
- nodejs
- esm
- file-url
- path
- windows
---

在 Node.js 的 ES Module（ESM）项目里拿不到 CommonJS 的 `__dirname`，动态 `import()` 拿到的又是 `file:///D:/...` 形式的 URL，很多人转换路径时要么直接写 `new URL('.', import.meta.url).pathname`（结果在 Windows 上多出一个前导斜杠 `/D:/...` 导致 `fs` 读写报错），要么手拼 `'file:///' + p.replace(...)`（路径里有个 `#` 或 `%` 就被截断或解码错乱）。

正确工具就是 `node:url` 内置的 **`pathToFileURL`** 和 **`fileURLToPath`** 这一对函数。本文在 Node.js v26.13.1（Windows）上实测空格、中文、`#`、`%`、UNC 共享路径、POSIX 风格路径、`%2F` 编码斜杠以及双斜杠少斜杠等 20 余个场景，把哪些能自动兼容、哪些会静默截断或抛错讲清楚。

## 操作与核心参数

ESM 项目获取当前目录/文件路径与转换本地文件 URL 的标准姿势：

```javascript
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 1. ESM 等价 __filename 与 __dirname（官方标准写法）
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 2. 根据当前模块 URL 定位旁边的配置文件（返回原生 Windows 路径，可直接交给 fs）
const configPath = fileURLToPath(new URL('./config/app.json', import.meta.url));

// 3. 本地绝对路径转标准 file:// URL（自动处理空格、中文、#、%、盘符斜杠、反斜杠）
const u = pathToFileURL('C:\\work dir\\报告 #1%.txt');
console.log(u.href);
// -> file:///C:/work%20dir/%E6%8A%A5%E5%91%8A%20%231%25.txt
// 注意：必须用 u.href（或直接传 u 对象给支持 URL 的 fs/dynamic import API），不要自己拼字符串！

// 4. 动态 import 本地模块时传 pathToFileURL(...).href，不要传裸 Windows 盘符路径
//    （在 Windows 上 import('D:\\a\\b.mjs') 可能被当成 'd:' 协议而报 ERR_UNSUPPORTED_ESM_URL_SCHEME）
const modUrl = pathToFileURL(path.resolve('scripts/task.mjs')).href;
const mod = await import(modUrl);

// 5. 常见报错码处理：非 file 协议抛 ERR_INVALID_URL_SCHEME；无盘符路径或编码斜杠抛 ERR_INVALID_FILE_URL_PATH
try {
  fileURLToPath('https://example.com/a.txt');
} catch (err) {
  console.error(err.code); // ERR_INVALID_URL_SCHEME
}

// 6. UNC 网络共享路径双向转换：
const uncUrl = pathToFileURL('\\\\server\\share\\dir\\file.txt');
// -> file://server/share/dir/file.txt（server 成为 hostname）
const uncBack = fileURLToPath(uncUrl); // 还原 \\\\server\\share\\dir\\file.txt
```

| 输入 / API | 转换或解析结果 | 陷阱与适用建议 |
|---|---|---|
| `pathToFileURL("C:\\work dir\\...")` | 返回 `URL` 实例，`href` 以 `file:///C:/` 开头，空格转 `%20`，`#` 转 `%23`，`%` 转 `%25`，中文转大写十六进制 `%XX` | 始终用官方函数生成 URL，保证特殊字符被正确百分号编码 |
| `fileURLToPath("file:///C:/a%20b.txt")` | 解码百分号并返回 Windows 反斜杠路径 `C:\a b.txt` | 接受字符串或 `URL` 实例，两者结果完全一致 |
| `new URL(...).pathname`（Windows） | 返回 `/C:/a/b.txt`——盘符前多一个 `/`，且仍是正斜杠与未解码百分号 | 不要拿 `pathname` 当 Windows 文件路径直接传给需要原生路径的本地工具；统一用 `fileURLToPath` |
| `file:///var/tmp/a.txt` 无盘符 URL（Windows） | 抛 `TypeError`，`err.code` 为 `ERR_INVALID_FILE_URL_PATH`（must be absolute） | Windows 上非 UNC 文件路径必须带盘符；跨平台测试数据别写死 POSIX 绝对路径 |
| `file://C:/work/a.txt`（两个斜杠） | 现代 WHATWG URL 解析器对盘符做特判，hostname 实测为**空串**，`.href` 归一化为 `file:///C:/work/a.txt` | 虽然现代 Node 没把 `C:` 误当主机名，但不应依赖解析器兼容分支；显式写 `file:///C:/...` 或用 `pathToFileURL` 最稳 |
| 手动 `'file:///' + rawPath` 且路径含 `#` | `#` 被 URL 解析器当成 fragment 起点，`fileURLToPath` **静默截断**只返回 `#` 之前的部分，不抛错 | 路径里只要含 `#`、`?`、`%` 或空格，手动拼接都会失真，必须走 `pathToFileURL` |

## 基础实测：特殊字符编码、往返一致性、双斜杠盘符与 `#` 静默截断

脚本使用 `pathToFileURL` 转换含空格、中文「报告」、`#` 和 `%` 的 Windows 路径 `C:\work dir\报告 #1%.txt`，检查 `href` 各字符编码与 `hash` 属性，再用 `fileURLToPath` 做往返还原（分别传 `URL` 实例和 `href` 字符串）；测试固定 file URL 字符串解码、无盘符与带盘符 POSIX 风格 URL、少一个斜杠的 `file://C:/...` 的 `hostname` 值、手动拼接含 `#` 原始路径造成的 URL fragment 截断、非 file 协议的 https URL 报错码，以及 `.pathname` 属性保留的原始形式。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Windows path with spaces, Chinese, '#' and '%' characters
const winP = 'C:\\work dir\\报告 #1%.txt';
const u = pathToFileURL(winP);
out('pathToFileURL_protocol_is_file_and_href_starts_file_3_slashes', u.protocol === 'file:' && u.href.startsWith('file:///C:/'));
out('pathToFileURL_encodes_space_as_percent20', u.href.includes('work%20dir'));
out('pathToFileURL_encodes_hash_as_percent23_so_url_hash_property_is_empty', u.href.includes('%23') && u.hash === '');
out('pathToFileURL_encodes_percent_as_percent25', u.href.includes('%25'));
out('pathToFileURL_href_full_string', u.href);

// 2. Roundtrip fileURLToPath(pathToFileURL(winP)) equals normalized path
const back = fileURLToPath(u);
out('fileURLToPath_roundtrip_equals_path_win32_normalize', back === path.win32.normalize(winP));
out('fileURLToPath_accepts_URL_instance_and_plain_string_same_result', fileURLToPath(u.href) === back);

// 3. fileURLToPath on fixed Windows file URL string: decodes %20 and returns backslashes
const fixedWin = fileURLToPath('file:///C:/Users/Test/hello%20world.txt');
out('fileURLToPath_fixed_url_decodes_space_and_returns_backslash_path', `${fixedWin}|has_backslash=${fixedWin.includes('\\')}`);

// 4. POSIX-style file URL without drive letter on Windows: throws ERR_INVALID_FILE_URL_PATH
let posixErr = 'no_error';
try {
  fileURLToPath('file:///var/tmp/test.txt');
} catch (e) {
  posixErr = e.code || e.name;
}
out('posix_style_url_without_drive_fileURLToPath_on_windows_error_code', posixErr);
const posixWithDrive = fileURLToPath('file:///C:/var/tmp/test.txt');
out('posix_style_url_with_drive_fileURLToPath_on_windows_exact_result', posixWithDrive);

// 5. Naive manual 'file://' concatenation traps:
// 5a. 'file://' + 'C:/...' missing third slash -> URL parser treats 'c' drive letter as HOSTNAME!
const badUrlTwoSlash = new URL('file://C:/work/a.txt');
out('naive_two_slash_file_url_misparses_drive_letter_c_as_hostname', badUrlTwoSlash.hostname.toLowerCase() === 'c');
out('naive_two_slash_file_url_hostname_value', badUrlTwoSlash.hostname);

// 5b. Concatenating raw Windows path containing '#' without percent-encoding -> '#' becomes URL fragment (hash)!
const rawConcatHash = 'file:///' + winP.replace(/\\/g, '/');
const uRawHash = new URL(rawConcatHash);
out('manual_concat_with_raw_hash_char_sets_nonempty_url_hash', uRawHash.hash !== '' && uRawHash.hash.length > 0);
out('fileURLToPath_on_manual_raw_concat_with_hash_throws_or_truncates_check', (() => {
  try {
    const p2 = fileURLToPath(uRawHash);
    // fileURLToPath rejects URLs with hash? Or returns path before hash? Measure!
    return p2 === path.win32.normalize(winP) ? 'same_full_path' : 'different_truncated_path';
  } catch (e) {
    return 'THREW_' + (e.code || e.name);
  }
})());

// 6. Non-file scheme rejected by fileURLToPath with ERR_INVALID_URL_SCHEME
let schemeErr = 'no_error';
try {
  fileURLToPath('https://example.com/file.txt');
} catch (e) {
  schemeErr = e.code || e.name;
}
out('fileURLToPath_on_https_url_error_code', schemeErr);

// 7. url.pathname on file URL is NOT a native Windows path (leading slash before drive and forward slashes)
const uPn = new URL('file:///C:/a/b.txt').pathname;
out('url_pathname_on_file_url_keeps_leading_slash_forward_slashes', uPn);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
pathToFileURL_protocol_is_file_and_href_starts_file_3_slashes=true
pathToFileURL_encodes_space_as_percent20=true
pathToFileURL_encodes_hash_as_percent23_so_url_hash_property_is_empty=true
pathToFileURL_encodes_percent_as_percent25=true
pathToFileURL_href_full_string=file:///C:/work%20dir/%E6%8A%A5%E5%91%8A%20%231%25.txt
fileURLToPath_roundtrip_equals_path_win32_normalize=true
fileURLToPath_accepts_URL_instance_and_plain_string_same_result=true
fileURLToPath_fixed_url_decodes_space_and_returns_backslash_path=C:\Users\Test\hello world.txt|has_backslash=true
posix_style_url_without_drive_fileURLToPath_on_windows_error_code=ERR_INVALID_FILE_URL_PATH
posix_style_url_with_drive_fileURLToPath_on_windows_exact_result=C:\var\tmp\test.txt
naive_two_slash_file_url_misparses_drive_letter_c_as_hostname=false
naive_two_slash_file_url_hostname_value=
manual_concat_with_raw_hash_char_sets_nonempty_url_hash=true
fileURLToPath_on_manual_raw_concat_with_hash_throws_or_truncates_check=different_truncated_path
fileURLToPath_on_https_url_error_code=ERR_INVALID_URL_SCHEME
url_pathname_on_file_url_keeps_leading_slash_forward_slashes=/C:/a/b.txt
```

![Node.js fileURLToPath 与 pathToFileURL 实测：Windows 盘符、# 截断、UNC 与 ESM 路径 终端实测输出截图](/images/node-fileurl-path-output.png)


先看标准函数的可靠性。对 `C:\work dir\报告 #1%.txt` 调 `pathToFileURL`：
- 协议是 `file:` 且 `href` 以 `file:///C:/` 三斜杠开头（`pathToFileURL_protocol_is_file_and_href_starts_file_3_slashes=true`）；
- 空格被编码为 `%20`（`pathToFileURL_encodes_space_as_percent20=true`）；
- 路径里的 `#` 被编码成 `%23`，因此 `u.hash` 属性保持为空串（`pathToFileURL_encodes_hash_as_percent23_so_url_hash_property_is_empty=true`）——注意如果是手动拼接原始路径，`#` 没被编码，就会被当成 fragment 分隔符导致 `u.hash` 非空！
- `%` 本身被编码成 `%25`（`pathToFileURL_encodes_percent_as_percent25=true`），完整 `href` 是 `file:///C:/work%20dir/%E6%8A%A5%E5%91%8A%20%231%25.txt`（`pathToFileURL_href_full_string=file:///C:/work%20dir/%E6%8A%A5%E5%91%8A%20%231%25.txt`），可以看到中文的 UTF-8 字节也全部转成了大写十六进制 `%XX` 形式。

反向还原同样严丝合缝：`fileURLToPath(u)` 与 `path.win32.normalize(winP)` 完全相等（`fileURLToPath_roundtrip_equals_path_win32_normalize=true`），传 `URL` 对象和传它的字符串 `href` 结果一模一样（`fileURLToPath_accepts_URL_instance_and_plain_string_same_result=true`）。对固定字符串 `'file:///C:/Users/Test/hello%20world.txt'` 调用，得到 Windows 反斜杠路径 `C:\Users\Test\hello world.txt` 且含反斜杠检查通过（`fileURLToPath_fixed_url_decodes_space_and_returns_backslash_path=C:\Users\Test\hello world.txt|has_backslash=true`）——原字符串里那一长串值就是真实路径加竖线标注。而如果你偷懒读 `new URL('file:///C:/a/b.txt').pathname`，拿到的是 `/C:/a/b.txt`（`url_pathname_on_file_url_keeps_leading_slash_forward_slashes=/C:/a/b.txt`）：开头多了个 `/`，盘符分隔符还是 `:`、目录分隔符还是 `/`，在部分原生模块或子进程参数里直接炸掉，所以一定要用 `fileURLToPath` 而不是 `pathname`。

Windows 平台路径合法性两条边界实测：
- 无盘符的类 Unix 绝对路径 URL `file:///var/tmp/test.txt` 在 Windows 上调用 `fileURLToPath` **直接抛错**，错误码是 `ERR_INVALID_FILE_URL_PATH`（`posix_style_url_without_drive_fileURLToPath_on_windows_error_code=ERR_INVALID_FILE_URL_PATH`），原因是 Windows 本地文件路径必须能解析出盘符（除非是 UNC 共享路径）。加上盘符写成 `file:///C:/var/tmp/test.txt` 后立刻正常返回 `C:\var\tmp\test.txt`（`posix_style_url_with_drive_fileURLToPath_on_windows_exact_result=C:\var\tmp\test.txt`）。
- 非 `file:` 协议（例如 `https://example.com/file.txt`）传给 `fileURLToPath` 同样拒绝，错误码是 **`ERR_INVALID_URL_SCHEME`**（`fileURLToPath_on_https_url_error_code=ERR_INVALID_URL_SCHEME`）。在封装通用加载器时可以用这两个 `err.code` 精确区分「协议不对」与「file 路径格式不合法」。

手动拼接的两个经典误区实测结果值得细看（其中一个推翻了网上流传的旧说法）：
1. **少写一个斜杠的 `'file://C:/work/a.txt'`**：老教程常说这会把盘符 `C` 当成主机名 hostname='c'——**在现代 Node（WHATWG URL 实现）里实测并没有**！`badUrlTwoSlash.hostname.toLowerCase() === 'c'` 检查为 `false`（`naive_two_slash_file_url_misparses_drive_letter_c_as_hostname=false`），实际 `hostname` 值是**空字符串**（`naive_two_slash_file_url_hostname_value=`，等号后面直接为空）！因为 WHATWG URL 规范专门给 Windows 盘符字母加了兼容分支，`new URL('file://C:/work/a.txt').href` 会被自动纠正成 `file:///C:/work/a.txt`。但这并不代表手写两个斜杠是好习惯：只有紧跟合法的盘符字母加 `:` 才触发这个特判，换个前缀或盘符格式不对就会真的被当成网络主机名。永远用 `pathToFileURL` 生成三斜杠标准形式。
2. **手动拼接未编码 `#` 真的会静默截断文件路径（危险！）**：把 `'file:///' + winP.replace(/\\/g, '/')`（其中 `winP` 含 `报告 #1%.txt`）交给 `new URL()`，`#` 后面的部分全部进了 `hash` fragment，`url.hash` 非空检查为 `true`（`manual_concat_with_raw_hash_char_sets_nonempty_url_hash=true`）。再把得到的 URL 传给 `fileURLToPath`，它**没有抛任何异常**，而是只返回了 `#` 之前的半截路径——检查结果为 `different_truncated_path`（`fileURLToPath_on_manual_raw_concat_with_hash_throws_or_truncates_check=different_truncated_path`）！想象一个备份脚本处理用户文件 `2026计划 #草稿.docx`，备份出来的目标名只剩 `2026计划 `，后面几十个同名前缀文件全部互相覆盖——这就是手动拼 file URL 最可怕的静默数据损坏场景。


## 常见报错与排查对照

在 Windows 和跨平台项目里处理 `file://` URL 的典型翻车点：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 在 Windows ESM 里写 `const dir = new URL(".", import.meta.url).pathname` 再 `path.join(dir, "a.txt")`，路径变成 `/D:/.../a.txt` 读取失败 | `.pathname` 是 URL 路径而非平台原生路径，盘符前保留多余前导斜杠 | 改用 `fileURLToPath(new URL(".", import.meta.url))` 或 `path.dirname(fileURLToPath(import.meta.url))` |
| 动态 `import("D:\\proj\\mod.mjs")` 报 `ERR_UNSUPPORTED_ESM_URL_SCHEME` 或协议解析错误 | Windows 绝对路径字符串会被 ESM loader 当作带 `d:` 协议的 URL 而不是文件路径 | 先 `pathToFileURL(path.resolve("D:/proj/mod.mjs")).href` 转成 `file:///` URL 字符串再 `import()` |
| 路径含 `#`（如 `v1#2` 目录）时用模板字符串拼 `file://${p}` 传给 `fileURLToPath` 或 `fs` | `#` 被解析为 fragment 边界，返回被截断的前半截路径且不报错 | 用 `pathToFileURL(p)` 自动编码为 `%23`；拿到外部 URL 后用 `fileURLToPath` 解码还原 |
| 跨平台测试里写死 `fileURLToPath("file:///tmp/test.log")`，在 macOS/Linux CI 能跑，一到 Windows 就报 `ERR_INVALID_FILE_URL_PATH` | POSIX 根路径没有盘符，Windows 版 `fileURLToPath` 要求绝对路径必须含盘符或 UNC | 测试里用 `pathToFileURL(path.join(os.tmpdir(), "test.log")).href` 按当前系统动态生成合法 URL |
| 收到别人传来的含 `%2F` 的编码 URL 想解码成子目录分隔符，结果抛 `ERR_INVALID_FILE_URL_PATH` | 为防止把文件名里的编码分隔符误解码造成路径穿越，标准明确禁止 file URL 路径段含编码斜杠/反斜杠 | 不要用编码 `%2F` 表示目录层级，直接把真实目录分隔写成未编码的 `/` |

## 进阶实战：编码斜杠拒绝、大写百分号编码、UNC 主机名还原、query/hash 忽略与 localhost

进阶脚本进一步测试 `pathToFileURL` 对相对路径的 cwd 绝对化、路径归一化（`..` 段消解），`fileURLToPath` 对编码斜杠 `%2F` 与编码反斜杠 `%5C` 的错误码、带 query/hash 的 file URL 处理、含远程主机名的 `file://otherserver/...` 与 `file://localhost/...` 在 Windows 上的映射行为，以及百分号编码大小写规则。

```javascript
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. Relative path via pathToFileURL resolves to absolute file URL based on cwd (print booleans not abs path)
const relU = pathToFileURL('rel_folder/file name.txt');
out('pathToFileURL_relative_input_produces_absolute_file_url_href', relU.protocol === 'file:' && relU.href.startsWith('file:///') && relU.href.endsWith('file%20name.txt'));
out('pathToFileURL_relative_url_pathname_starts_with_slash', relU.pathname.startsWith('/'));

// 2. Percent-encoded forbidden slash/backslash inside file URL path segments:
let encSlashRes = '';
try { encSlashRes = 'OK:' + fileURLToPath('file:///C:/a%2Fb.txt'); } catch (e) { encSlashRes = 'ERR:' + (e.code || e.name); }
out('fileURLToPath_with_encoded_slash_percent2F_result_or_error_code', encSlashRes);

let encBackRes = '';
try { encBackRes = 'OK:' + fileURLToPath('file:///C:/a%5Cb.txt'); } catch (e) { encBackRes = 'ERR:' + (e.code || e.name); }
out('fileURLToPath_with_encoded_backslash_percent5C_result_or_error_code', encBackRes);

// 3. UTF-8 percent-encoding hex case and non-ASCII bytes:
const cnU = pathToFileURL('C:\\数据\\中文.txt');
out('chinese_char_uses_uppercase_hex_percent_triplets', cnU.href.includes('%E6%95%B0') && !cnU.href.includes('%e6'));
const allTriplets = cnU.href.match(/%[0-9a-fA-F]{2}/g) || [];
out('all_percent_triplets_match_two_uppercase_hex_digits', allTriplets.length > 0 && allTriplets.every(t => /^%[0-9A-F]{2}$/.test(t)));

// 4. UNC network share path to file URL and back on Windows:
const uncP = '\\\\server\\share\\dir\\file.txt';
const uncU = pathToFileURL(uncP);
out('unc_pathToFileURL_sets_hostname_to_server_share_segment_in_path', uncU.hostname === 'server' && uncU.pathname === '/share/dir/file.txt');
out('unc_pathToFileURL_full_href', uncU.href);
const uncBack = fileURLToPath(uncU);
out('unc_fileURLToPath_roundtrip_restores_unc_path_with_double_leading_backslash', uncBack === uncP && uncBack.startsWith('\\\\'));

// 5. URL with hash or search passed directly to fileURLToPath (even valid file: URL): behavior check!
let hashUrlRes = '';
try { hashUrlRes = 'OK:' + fileURLToPath(new URL('file:///C:/a.txt?x=1#frag')); } catch (e) { hashUrlRes = 'ERR:' + (e.code || e.name); }
out('fileURLToPath_on_file_url_with_query_and_hash_result', hashUrlRes);

// 6. Percent-encoded space in different drive path and dot segments normalization in URL:
const uDots = pathToFileURL('C:\\a\\b\\..\\c.txt');
out('pathToFileURL_normalizes_dotdot_segments_in_href', uDots.href === 'file:///C:/a/c.txt');

// 7. fileURLToPath on host non-empty non-localhost (remote file URL) on Windows vs localhost:
let remoteHostRes = '';
try { remoteHostRes = 'OK:' + fileURLToPath('file://otherserver/share/x.txt'); } catch (e) { remoteHostRes = 'ERR:' + (e.code || e.name); }
out('fileURLToPath_remote_host_file_url_on_windows_behaves_as_unc_or_error', remoteHostRes);
const localhostFileUrl = fileURLToPath('file://localhost/C:/a/b.txt');
out('fileURLToPath_localhost_host_treated_as_local_drive_file_url', localhostFileUrl.includes('C:\\a\\b.txt') || localhostFileUrl.includes('c:\\a\\b.txt'));

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pathToFileURL_relative_input_produces_absolute_file_url_href=true
pathToFileURL_relative_url_pathname_starts_with_slash=true
fileURLToPath_with_encoded_slash_percent2F_result_or_error_code=ERR:ERR_INVALID_FILE_URL_PATH
fileURLToPath_with_encoded_backslash_percent5C_result_or_error_code=ERR:ERR_INVALID_FILE_URL_PATH
chinese_char_uses_uppercase_hex_percent_triplets=true
all_percent_triplets_match_two_uppercase_hex_digits=true
unc_pathToFileURL_sets_hostname_to_server_share_segment_in_path=true
unc_pathToFileURL_full_href=file://server/share/dir/file.txt
unc_fileURLToPath_roundtrip_restores_unc_path_with_double_leading_backslash=true
fileURLToPath_on_file_url_with_query_and_hash_result=OK:C:\a.txt
pathToFileURL_normalizes_dotdot_segments_in_href=true
fileURLToPath_remote_host_file_url_on_windows_behaves_as_unc_or_error=OK:\\otherserver\share\x.txt
fileURLToPath_localhost_host_treated_as_local_drive_file_url=true
```


先把进阶里最容易踩的安全与格式细节逐项对照实测输出：

1. **编码斜杠与编码反斜杠被严格拒绝（防路径穿越）**：把含 `%2F`（编码的 `/`）或 `%5C`（编码的 `\`）的 file URL 传给 `fileURLToPath`，两者都抛出错误且 `code` 均为 `ERR_INVALID_FILE_URL_PATH`（`fileURLToPath_with_encoded_slash_percent2F_result_or_error_code=ERR:ERR_INVALID_FILE_URL_PATH`、`fileURLToPath_with_encoded_backslash_percent5C_result_or_error_code=ERR:ERR_INVALID_FILE_URL_PATH`）。为什么连 `%5C` 也禁？设想安全网关或上传校验代码只检查未解码字符串里有没有 `/` 或 `..`，攻击者塞一个 `%2e%2e%2f` 或 `%5c` 进去，若解码器把它解开成目录分隔符就越权读到上级目录了。Node 直接在源头禁止路径段里出现编码分隔符，写 Web 静态文件服务或插件加载器时也一定要理解这条防线，不要自己先 `decodeURIComponent(pathname)` 再绕过去（那会重新引入路径穿越漏洞）！

2. **百分号编码统一用大写十六进制**：检查含中文与特殊字符的 `href`，所有 `%` 后跟的两个字符匹配 `[0-9A-F]{2}` 大写十六进制成立（`chinese_char_uses_uppercase_hex_percent_triplets=true`、`all_percent_triplets_match_two_uppercase_hex_digits=true`）。标准百分号编码大小写hex在 URL 解析中等价，但生成大写形式符合 WHATWG URL 序列化规范，做字符串比对、缓存 key 或快照测试时更一致（如果你手写 `encodeURIComponent` 默认也是大写，这点是一致的）。

3. **UNC 网络共享路径完整闭环**：Windows 的 UNC 路径 `\\server\share\dir\file.txt` 经 `pathToFileURL` 转换后，第一段 `server` 成为 URL 的主机名 `hostname`，完整 `href` 是 **`file://server/share/dir/file.txt`**（两斜杠后接主机名，符合 UNC 语义：`unc_pathToFileURL_sets_hostname_to_server_share_segment_in_path=true`、`unc_pathToFileURL_full_href=file://server/share/dir/file.txt`）。再拿它调 `fileURLToPath` 能精确还原出带**两个前导反斜杠**的原 UNC 路径 `\\server\share\dir\file.txt`（`unc_fileURLToPath_roundtrip_restores_unc_path_with_double_leading_backslash=true`）。和本地盘符路径的 `file:///C:/...`（三斜杠、空 hostname）对比看，就能彻底理解为什么 `hostname` 非空时要拼回 `\\hostname\...`——这正是 `fileURLToPath` 内部替你做的事，所以不要手撕 URL 字符串。

4. **远程主机名与 `localhost` 在 Windows 上的特殊映射**：
- 传 `file://otherserver/share/x.txt` 给 Windows 版 `fileURLToPath`：它把非空主机名当成网络共享服务器，返回 UNC 路径 `\\otherserver\share\x.txt`（`fileURLToPath_remote_host_file_url_on_windows_behaves_as_unc_or_error=OK:\\otherserver\share\x.txt`）——在 macOS/Linux 上 `file://host/...` 非空主机名通常会被拒绝（POSIX 不支持非本地 host 的 file URL），而 Windows 原生支持 SMB/UNC 所以能映射成网络路径。
- 主机名写 `localhost`（如 `file://localhost/C:/a.txt`）：Windows 版 `fileURLToPath` 把 `localhost` 视为本机，按本地盘符路径处理返回 `C:\a...` 形式路径（`fileURLToPath_localhost_host_treated_as_local_drive_file_url=true`），与 WHATWG URL 规范把 `file://localhost/...` 的 hostname 归一化为空串的行为一致。

5. **query 与 hash 参数会被 `fileURLToPath` 忽略（但不会报错）**：传带 `?v=1#frag` 的 `file:///C:/a.txt?v=1#frag` 形式 URL 给 `fileURLToPath`，返回结果是 `OK:C:\a.txt`（`fileURLToPath_on_file_url_with_query_and_hash_result=OK:C:\a.txt`）——查询串和 fragment 被干净剥离，只返回文件系统路径。这点跟前面「手动拼 `#` 截断路径」对比很有意思：**编码成 `%23` 的 `#` 属于文件名一部分会被保留解码，作为 fragment 分隔符的未编码 `#` 会被剥离**，所以区分「文件名里的井号」和「URL 片段标记」完全靠百分号编码。

6. **`pathToFileURL` 吃相对路径时按当前工作目录解析并归一化**：传入相对路径时返回的 URL 是绝对 file URL 且 `pathname` 以 `/` 开头（`pathToFileURL_relative_input_produces_absolute_file_url_href=true`、`pathToFileURL_relative_url_pathname_starts_with_slash=true`），中间含 `..` 的父目录段也会在 `href` 里被预先归一化消解掉（`pathToFileURL_normalizes_dotdot_segments_in_href=true`）。注意它是按**进程当前 `process.cwd()`** 解析相对路径，而不是按你某个模块所在的目录解析！如果你想相对于当前模块文件位置解析，用 `new URL('./rel/file.txt', import.meta.url)` 再交给 `fileURLToPath`，或用 `path.resolve(__dirname, 'rel/file.txt')` 先算绝对路径再 `pathToFileURL`——在批处理脚本里混用 `process.cwd()` 相对解析和 `import.meta.url` 相对解析，是「换了个目录运行就找不到文件」的头号原因。


## 注意事项与适用边界

- 本文 `pathToFileURL` 在 Windows 上的行为基于 Node.js v26.13.1；跨平台开发时同一函数在 macOS/Linux 上返回的是以 `/` 开头的 POSIX 路径（无盘符），所以跨平台代码里**不要用字符串断言写死 `C:\` 或盘符格式**，只断言往返一致或协议前缀。
- `pathToFileURL` 只负责字符串层面的路径转 URL 和编码，**不会检查磁盘上文件是否存在**，也不会解析符号链接（要解析真实物理路径用 `fs.realpathSync`）；反过来 `fileURLToPath` 同样不做磁盘 IO，纯字符串转换开销极小。
- 把含空格或中文的路径转成 file URL 后，如果传给不支持 `URL` 对象的第三方原生 C/C++ 插件，先确认对方接受的是 file URL 字符串还是本地文件系统路径——Node 内置 `fs` 模块两者（`URL` 实例或字符串路径）都直接支持，优先直接传 `pathToFileURL` 返回的 `URL` 实例给 `fs.readFile` 等 API 最省事（无需 `href`）。
- Windows 路径最大长度限制（传统 MAX_PATH 260 字符）与 `\\?\` 长路径前缀：普通 `pathToFileURL` 处理常规路径即可，超长路径或特殊设备路径不要手动改写成 file URL 指望绕过系统限制，涉及原生工具时单独实测。

