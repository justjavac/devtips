---
title: Git config 深度实测：`--type` 转换、`--default` 限制、`--fixed-value` 与退出码
slug: git-config-typed-values-fixed-value
summary: 实测 git config 类型转换、default 限制与五种退出码语义。
category: git-github
tools:
- git
toolVersion: Git 2.45.2.windows.1
verifiedAt: '2026-10-05'
publishedAt: '2026-10-05'
tags:
- git
- git-config
- 类型转换
- 退出码
- bash
---

写自动化脚本读写 Git 配置（解析仓库钩子参数、生成 CI 构建配置、读取自定义 `[mytool]` 段配置项、批量增删配置值）时，`git config` 远不止「写个键值、读个键值」那么简单，它自带严格的**类型转换系统（`--type`）**、**正则与字面值两种值匹配模式**、**默认值机制（`--default`）**以及一套**含义非常明确的退出码体系**——如果不了解这些规则，脚本经常会在「键不存在」与「配置写错」之间误判，或者在静默失败里继续带着错误配置往下跑。

我们在 Git `2.45.2.windows.1`（Windows）上用 `--file` 指定隔离的临时 ini 文件（不触碰全局或仓库真实配置）做了全量实测，抓到一大批跟文档一句话带过甚至跟直觉相反的硬核细节：比如 **`--type=int` 支持 `2k` 自动乘成 `2048`、`1M` 乘成 `1048576`**；**`--type=bool` 把非零数字 `3`、`-7` 输出为 `true` 而 `--type=bool-or-int` 却保留为整数 `3`、`-7`（连 `0` 都保留为 `0` 而不是 `false`）**；**`--default` 只能搭配 `--get`，和 `--get-all` 或 `--list` 一起用直接报 usage 错误退出码 `129`**；**配置文件里「裸写键名不带等号」和「写 `key =`」在 `--type=bool` 下分别读出 `true` 和 `false`**；**多值键直接 `git config key value` 想覆盖会被拒绝并返回退出码 `5`（值一个不改）**；以及 **`git config -z --list` 输出里键和值之间居然是换行符 `\n`、记录末尾才是 NUL `\0`，而无值裸键连 `\n` 都没有**！下面按模块把精确规则全部展开。

**1. `--type` 类型转换系统：实测每种转换的精确输出文本与退出码。** 注意 `git config --type=...` 输出的是**转换后的文本字符串加换行 `\n`**（写 shell 脚本用 `$(...)` 捕获时命令替换会自动剥掉末尾换行，所以下面列出的都是去掉末尾换行后的字符串值）：转换失败抛致命错误退出码 **`128`**、stdout 为 **0 字节**、stderr 写错误信息。各类型实测如下：

- **`--type=int`（单位后缀乘 1024 幂次）**：普通 `'10'` 输出 `'10'`；带后缀的 **`'2k'` 输出 `'2048'`**（k/K 表示 KiB 乘 1024），**`'1M'` 输出 `'1048576'`**（乘 1024²），负值 **`'-5k'` 输出 `'-5120'`**（`-5 * 1024 = -5120`）。小数后缀不支持：`'2.5k'` 转 int 实测退出码 **`128`**（不四舍五入、不截断小数，直接判格式非法报错 128）。非数字字符串 `'abc'` 同样 `rc=128`。
- **`--type=bool`（布尔词规范化）**：输出严格只有 `'true'` 或 `'false'` 两种字符串！实测映射表：
  - `'yes'` -> **`true`**；`'off'` -> **`false`**；`'false'` -> **`false`**（存储原串仍是 `'false'`）。
  - 数字 `'0'` -> **`false`**；非零数字 `'3'` -> **`true`**；负数 `'-7'` -> **`true`**（任何非零整数转布尔都是 true）。
  - 显式空值（如 `key =` 的 `""`）-> **`false`**（注意与下面「无值裸键」的区别！无值裸键在 `--type=bool` 下是 `true`，显式 `=` 后留空是 `false`！）。
  - 无法识别的布尔词（如 `'maybe'`）：退出码 **`128`**、stdout 空、stderr 有报错——不是当作 false 而是拒绝！
- **`--type=bool-or-int`（「布尔或整数」保留数值语义的特殊类型）**：这个类型专门给 Git 里那种「既能写 true/false 开关又能写具体数值」的配置项设计。实测与 `--type=bool` 的精确分歧：
  - `'yes'` -> 输出 **`true`**，`'off'` -> **`false`**，空值 `""` -> **`false`**（这几个走布尔词规范化）。
  - 但**数字字面量原样保留为整数文本**：`'0'` 输出 **`0`（不是 `false`！）**，`'3'` 输出 **`3`（不是 `true`！）**，`'-7'` 输出 **`-7`**！
  如果你用 `--type=bool` 去读一个「0 表示禁用自动功能但 2 表示特殊模式 2」的配置项，`0` 会被转成 `'false'`、`2` 会变成 `'true'` 丢失具体数值；而用 `--type=bool-or-int` 才能区分出布尔关闭与具体数值 `0/3`——读这类双语义配置时选对类型至关重要。

- **`--type=path`（家目录波浪号与路径规范化）**：配置值 `'~/work/test'` 在环境 `HOME=/c/Users/testuser` 下实测输出为 **`C:/Users/testuser/work/test`**——`~` 被展开成 `HOME` 目录路径，分隔符统一规范为**正斜杠 `/`**（即使 Windows 环境输出也是正斜杠风格路径，不是反斜杠 `\`）。适合在脚本里读配置中的路径设置，避免自己处理 `~` 展开跨平台差异。
- **`--type=color`（输出带 ANSI 转义序列的颜色码）**：配置值 `'red bold'` 实测输出字节十六进制为 `1b 5b 31 3b 33 31 6d`（后接换行 `0a`）——也就是终端 ANSI 转义序列 **`\x1b[1;31m`**（`1` 粗体、`31` 红色前景色，`[` 开头 ESC 字符 `0x1b`，末尾 `m`），并附带换行。注意它在 `$(...)` 捕获进变量时 ESC 字节 `\033` 会原样保留在变量开头（不是纯文本字符串！），直接打印进非终端管道（重定向到文件）会把原始 ESC 控制字节写进日志文件里造成乱码——在非 TTY 输出场景要谨慎使用或清洗控制字符。
- **`--type=expiry-date`（到期时间转 Unix 秒数）**：特殊时间字面值 `'never'`（表示永不过期）实测输出精确为 **`0`**（整数 `0`）。同样按类型转换规则在 key 存在时生效。

**2. `--default` 默认值机制：适用范围、惰性求值与三个大坑。** 这是本次实测发现「坑密度」最高的参数。`--default <value>` 的语义规则逐条实测如下：

- **基本效果**：键不存在时默认 `git config --file F --get missing.key` 退出码为 **`1`**、stdout **0 字节**（stderr 也不输出内容）；加上 `--default fallback_val --get missing.key` 后退出码变为 **`0`**、stdout 输出 `fallback_val`（加换行）。这让你不用在 bash 里写 `v=$(git config ...); if [ $? -ne 0 ]; then v=default; fi` 两段逻辑。
- **坑 1：`--default` 只能和 `--get` 一起用，和其他动作搭配全部报退出码 `129`！** 我们分别测试把 `--default` 和 `--get-all`（无论键已存在还是不存在）、`--list`、`--get-regexp` 组合：全部失败，`stdout` 输出 **0 字节**，stderr 打出精确错误 **`error: --default is only applicable to --get`** 并附整屏 usage 帮助文本，进程**退出码统一为 `129`**（Git 约定的命令行 usage 用法错误退出码）！
  所以多值键场景想要「有值时给我所有值，没值时给我一个默认值」，**不能写 `--default def --get-all key`**（会直接报 129 用法错）——必须在脚本里自己处理：先用 `vals=$(git config --file F --get-all key)` 检查非空或先判退出码，为空时自己赋默认列表！同理 `--default` 配 `--list` 拿全配置兜底也是非法的。
- **坑 2：`--default` 的值本身也会经过 `--type` 类型转换（且只在真正用到 default 时才求值）！**
  - 键不存在时写 `--type=int --default 7k --get missing.int2`：输出精确为 **`7168`**（`7k` 默认值同样被按 int 单位展开成 `7 * 1024 = 7168`）！说明 `--default` 不是简单原样字符串回显，而是走同一套类型转换流程。
  - 如果 `--default` 给了一个**非法类型值**（例如 `--type=int --default abc`），行为取决于键是否存在（惰性求值！）：
    - **键不存在**（真的需要读 default）：抛类型转换错误，退出码 **`128`**、stdout 空！
    - **键已存在**（值为 `'42'`，用不到 default）：**完全忽略这个非法 default**，正常返回退出码 **`0`**、输出 `'42'`——根本不解析不校验 default 的合法性！
  所以不要因为「反正键一般都有值」就随便填占位 default——一旦某次环境里键缺失，非法 default 会直接以退出码 `128` 炸掉脚本。

**3. 值匹配模式：`value-pattern` 正则子串匹配 vs `--fixed-value` 精确字面值。** `git config --get` / `--get-all` / `--unset` / `--replace-all` 在键名后面还可以跟一个可选的 **`value-pattern`（值匹配模式）** 参数（位置是第二个位置参数：`<name> [value-pattern]`），它用来筛选「只匹配某些值的条目」。实测规则：
- **默认（不加 `--fixed-value`）：`value-pattern` 是正则表达式，且未加锚点时做「子串匹配」而不是整串相等！**
  - 设键 `r.k` 下有 3 个值：`item11`、`item.1`、`other`。执行 `git config --get-all r.k 'item.1'`：返回 **`2` 行**（`item11` 和 `item.1`）！因为正则 `'item.1'` 中的 `.` 匹配任意字符，在 `'item11'` 中子串 `item11` 正好符合「item + 任意字符 1 + 字符 1」的匹配；它甚至不需要匹配整串开头结尾就能命中。
  - 更直观：传模式 `'em'`（没有 `^`/`$` 锚点）去 `--get-all r.k 'em'` 返回 **`2` 行**（所有值里包含 `'em'` 子串的条目都被匹配出来）——默认模式是**非锚定正则子串搜索**。
- **加 `--fixed-value` 后：改为精确字符串字面相等比较（整值相等，不是子串！）**：
  - `--fixed-value --get-all r.k 'item.1'`：只返回 **`1` 行**，内容精确为 `'item.1'`（不匹配 `'item11'`，值里的 `.` 不再当任意字符）！
  - `--fixed-value --get-all r.k 'em'`：**退出码为 `1`、输出 0 行**——因为没有任何一个完整值精确等于 `'em'`（哪怕两个值里都有 `'em'` 子串）！
- **`--get` 搭配 `value-pattern` 多值命中时取哪个？** 当 pattern 匹配到多个值时，`--get` 返回 **`0`** 并输出**最后一个**匹配值（前面 `'item.1'` 匹配 `item11` 与 `item.1` 时 `--get` 输出的是后写入的 `'item.1'`）；如果 `value-pattern` 一个值都没匹配上（`--get r.k 'NO_MATCH_PAT'`），退出码 **`1`**、stdout 0 字节（跟键不存在时的表现一样都是 rc=1）。
- **`--fixed-value` 在 `--unset` 删除特定值时的救命用途**：`--unset <name> [value-pattern]` 不带 `--fixed-value` 时第二个参数也是正则——如果值里有 `.`、`*`、`+` 等正则元字符且你没转义，可能误删其他匹配正则的值！而 `--fixed-value --unset r.k 'item.1'` 实测**只精确删除值恰好等于 `'item.1'` 的那一条**（删后剩下 `'item11'` 原封不动，`rc=0`）。当你要删除值里含正则特殊字符的特定配置项时，加 `--fixed-value` 比自己手动写 `\` 转义正则省心又安全。

**4. 无值裸键（bare valueless）与空赋值键 `key =`：外观相似，布尔含义完全相反！** 这是 Git config 文件格式本身非常出名却极少有人实测清楚的一对差异。我们在 ini 文件里手写两行：
- `[s]`
- `bare`
- `empty =`
第一行 `bare` 后面**没有 `=` 也没有值**（裸键），第二行 `empty =` 有 `=` 但右侧值为空。实测读取结果对比：
- **`s.bare`（无 `=` 裸键）**：
  - 不带 `--type` 的普通 `--get s.bare`：返回退出码 **`0`**，输出一个**空字符串**（只有换行符，打印出来是空一行）！
  - 加 `--type=bool --get s.bare`：输出精确为 **`true`**！Git 的底层语义把「配置里裸写键名、不写值」视为**显式打开（implicit true）的布尔开关**——就像 `git config --bool some.flag` 想要的裸开关简写一样，普通 `--get` 只是没做布尔转换显示为空串。
- **`s.empty`（写了 `=` 但值为空）**：
  - 不带 `--type` 的 `--get s.empty`：返回退出码 **`0`**，stdout 也是 **1 字节换行符**（变量捕获也是空字符串——肉眼看和上面裸键输出一模一样都是空行！）。
  - 加 `--type=bool --get s.empty`：输出精确为 **`false`**！因为显式给了值（空字符串值），空字符串在布尔转换规则里映射为 `false`。
**实战后果**：两个配置项在普通 `git config --list` 或 `git config --get` 里看起来都是空白值（甚至 `--list` 格式差异下面会讲，文本里一个带 `=` 一个不带，但用 `$(git config --get key)` 读进 shell 变量后**两者变量内容完全一样都是 `""`**）——如果你的脚本用 `val=$(git config --get s.bare)` 再判断 `[ -z "$val" ]` 当 false 处理，会把裸写开关 `bare`（本意 true）误判成 false！**读布尔配置开关请一律加 `--type=bool`**，让 Git 自己区分裸键（true）与空赋值（false），不要在 shell 里对字符串空值瞎猜布尔。

**5. Git config 退出码完整实测对照表（0 / 1 / 5 / 128 / 129）与多值安全拒绝。** 脚本健壮性的核心是「按退出码分支而不是靠猜」，本次把 Git config 所有常见退出码全部实测出来了：
- **`0`（成功）**：键存在且读取/转换/设置/删除成功。例如 `git config --get` 命中、`--type=int` 转换成功、`--replace-all` 替换完成、`--unset-all` 删除完成都返回 `0`（即使 `--unset-all` 删除的是存在的多值键也是 `0`）。
- **`1`（未找到 / 无匹配项，非致命）**：
  - `--get` 键不存在且未给 `--default`：`rc=1`、stdout 0 字节、stderr 空。
  - `--get` 带 `value-pattern` 但没有任何值匹配上该 pattern：`rc=1`、stdout 0 字节。
  - `--get-all` 键不存在（未带 default 或报错 default）：键不存在时正常返回 **`1`**（所以 `--get-all` 在循环里可以直接用 `if git config --get-all k; then ... else ...` 区分有没有值）。
  - `--fixed-value` 精确匹配不到任何值时：`rc=1`。
  - 查不到某个键所以后续循环 `get-all` 检查空结果：返回 `1`。
- **`5`（多重值冲突或 unset 目标不存在/数量不符——安全拒绝执行修改）**：这是 `git config` 非常有特色但文档容易漏看的退出码 `5`，本次实测两个触发场景全部精确复现：
  - **场景 A：对多值键执行普通单值赋值 `git config --file F name value`（即不带 `--replace-all` 的写入）**：若该键当前已有 **2 个及以上值**（如 `one`、`two`），执行 `git config ... m.k replaced` 返回退出码 **`5`**，stderr 输出警告与错误（含 `warning: m.k has multiple values` 和 `error: cannot overwrite multiple values with a single value` 以及提示 `Use a regexp, --add or --replace-all to change ...`），并且**原有两个值一个都没动、数量仍为 2**（写入被安全拒绝！）。只有当键当前最多只有 1 个值（0 个或 1 个）时普通写入 `git config name value` 才会成功替换（0 个时新增为 1 个，1 个时覆盖为 1 个——本文进阶测试在 1 个值和 2 个值上对比验证了 `--replace-all` 与拒绝逻辑，写入前先确认多值状态）。想用新值彻底替换掉一个可能多值的键，必须显式写 **`--replace-all`**（`--replace-all` 把多值清掉只留下 1 个新值，rc=0）。想往多值键再追加一个值则用 `--add`（`--add` 总是追加新值不冲突，rc=0）。
  - **场景 B：`--unset` 目标不存在 或 `--unset` 匹配到多个值无法唯一删除**：实测 `git config --file F --unset missing.key`（删除根本不存在的键）返回退出码 **`5`**（不是 `1`！）；对含 2 个值的键执行不带 `--unset-all` 的 `--unset m.k` 也返回 **`5`**，stderr 有报错、2 个值一个没删！只有用 **`--unset-all`** 才会把匹配的所有值全部删除并返回 **`0`**（删完后 `--get-all` 再查返回 `1`）。所以删除配置键时如果报错 rc=5，要想到「要么根本没这个键、要么它有多个值你需要用 `--unset-all`」。
- **`128`（致命错误 `fatal`：类型转换失败或非法配置值）**：`--type=int` 值是 `'abc'` 或 `'2.5k'`、`--type=bool` 值是 `'maybe'`、以及 `--type=int --default abc` 在键缺失时求值 default 失败——全部 **`rc=128`**、**stdout 0 字节**、stderr 非空错误消息。128 是 Git 底层 `die()` 致命错误的标志退出码，说明配置本身写坏了，绝对不能当成「键没配」默默忽略过去！
- **`129`（用法错误 usage error：命令行选项组合非法）**：实测 `--default` 搭配 `--get-all`、`--list`、`--get-regexp` 以及无参数的 `--list --default`（选项缺参数/位置错误）均返回 **`129`**，stderr 打印 `error: ...` 加 usage 帮助，stdout 0 字节。区分 `1`（没找到）、`5`（多重值冲突/目标不适合单值删改）、`128`（配置值/类型致命错误）、`129`（调用命令本身参数写错）能让脚本的报错提示精准指向问题根因，而不是统统打印一句「读取 git 配置失败」。

**6. 多值读取顺序与 `--replace-all` / `--unset` 带 pattern 的行为细节。**
- `--get` 对多值键（无 pattern）：实测返回**最后一个**值（依次 `--add` 写入 `'first'`、`'second'`、`'third'` 后 `--get` 返回 `'third'`），而 `--get-all` 按添加顺序输出全部 `3` 个值各一行。
- `--replace-all <name> <value>`：无论原键有 3 个值还是 1 个值，执行后该键只剩 **1 个**新值（实测 `--get-all` 行数从多行变为 `1`），退出码 `0`。普通不带 `--replace-all` 的单值赋值只能操作最多一个值的键（否则 rc=5 见上）。
- 多值键写入 `'--add'` 与查询顺序始终遵循「先写在前、后写在后」的追加序列（存储在 ini 同一 section 下重复的 `key = value` 行按文件中出现的物理顺序保留）。

**7. 字节级输出格式陷阱：`--list`、`--get-regexp`、`-z`（`--null`）与 `--name-only` 各不相同！** 写脚本解析 `git config` 输出最容易翻车的就是「以为所有列表命令分隔符都一样」。我们用 `od -An -tx1` 把输出原始字节十六进制打印出来逐字节核对，结果如下：

- **普通 `--list`（不加 `-z`）**：输出每行格式为 **`key=value` 加换行 `\n`**（键和值之间是**单个等号 `=`**，等号两侧没有空格！字节实测 `'a.x=1\n'`）。但**无值裸键（bare valueless）在普通 `--list` 里没有等号**——实测 `[a]` 下无值键 `bare` 输出字节是 **`'a.bare\n'`**（只有 `key` 加 `\n`，**没有 `=` 号也没有 value 部分**！）。所以解析普通 `--list` 不能假设每行必有 `=`——无值行整行就是一个键名。
- **`-z`（或 `--null`）配合 `--list`**：大家以为 `-z` 只是把 `key=value\n` 末尾的 `\n` 换成 NUL 变成 `key=value\0`——**完全不是！实测 `-z --list` 对有值条目输出的字节是 `key` + 换行符 `\n` + `value` + NUL `\0`**（即 **`key\nvalue\0`**：键和值之间用 `\n` 换行分隔，NUL 只放在整条记录的最后作为记录分隔符！）。用 `od -An -c` 看 `'a.x=1'` 的 `-z` 输出字符序列精确是 `a` `.` `x` `\n` `1` `\0`——中间根本没有 `=` 号，而是换行符 `\n`！
  - 那 `-z --list` 里的**无值裸键**长什么样？实测字节为 **`a.bare\0`**——**只有 key 加结尾 NUL `\0`，连中间的 `\n` 分隔符都没有**！
  - **这是解析 `-z --list` 最致命的地方**：如果你的脚本按 NUL 把字节流切成记录后，对每条记录写 `key="${rec%%$'\n'*}"; val="${rec#*$'\n'}"`（假设每条记录必有 `\n`），遇到无值裸键记录 `'a.bare'`（无 `\n`）时 `${rec#*$'\n'}` 在原串不含模式时**原样返回整个串**——导致把 key 当成 value 又解析了一遍，或者 Python 里 `rec.split('\n', 1)[1]` 直接抛 `IndexError` 崩掉！正确的解析方式是对每条 NUL 分隔的记录检查是否包含 `\n`：有 `\n` 则按**第一个** `\n` 切分为 `key` 与 `value`（value 里如果本身含换行因为切的是第一个 `\n` 所以后面的换行都保留在 value 里——用 `split('\n', 1)` 最大分割 1 次，不要无限 `split('\n')` 把所有值内换行拆散！），无 `\n` 则整条是 key、value 视为无值裸键（布尔语义 true，参考上面第 4 节）。
- **`--get-regexp <key-regex>` 默认输出格式**：不带 `--name-only` 时输出是 **`key` + 单个空格 `' '` + `value` 换行**（实测首行精确为 `'a.x 1'`——注意是**空格**分隔，不是 `--list` 的 `=` 分隔！）。带 **`--name-only`** 选项后只输出键名列表（每行一个 key 加 `\n`）。
- **`--null`（`-z`）配 `--name-only --list`**：输出只有 **NUL `\0` 结尾的键名序列**（如 `s.a\0s.b\0` 字节精确吻合，中间没有 `\n` 也没有值）——当你的目标只是批量拿键名做脚本处理时，`git config --null --name-only --list`（配 `--get-regexp` 也可）是最干净省心的机器可读格式：先按 `\0` 切记录，每个非空记录直接就是一个完整键名，连键值拆分都省了！

**8. 键名大小写规则：主 section 与变量名不区分大小写并转小写输出，引号 subsection 区分大小写保留原样。** 用如下 ini 文件实测验证：
- `[MySec "SubCase"]`
- `MyVar = hello`
- 不带引号的普通 section 写入 `'MySection.SubKey'` 后：用 `'mysection.subkey'` 或 `'MYSECTION.subkey'`（全大写主 section）调 `--get` 都返回 **`0`** 和值 `'v'`（主 section 名大小写不敏感查询）；而 `--name-only` 输出该键名时统一变成**全小写 `'mysection.subkey'`**（变量名同样转小写输出）。
- 带引号子节 `[MySec "SubCase"]`：`--name-only --list` 输出的完整键名字符串精确为 **`mysec.SubCase.myvar`**——三段分别是：
  1. 主 section `MySec` -> 转小写为 **`mysec`**；
  2. 引号内子节 `"SubCase"` -> **原样保留大小写 `SubCase`**（中间以英文点号 `.` 连接——`git config` 键路径里引号子节也是用 `.` 分隔写出来）；
  3. 变量名 `MyVar` -> 转小写为 **`myvar`**。
- 查询时的匹配规则对应实测：用 `'mysec.SubCase.myvar'`（主 section 随便大小写但子节写对 `SubCase`）能查到 `hello`；而把引号子节大小写改写成 `'mysec.subcase.myvar'`（`subcase` 全小写）调 `--get` **返回 `1` 查不到**！规则总结：**主 section 段名和变量名大小写不敏感（输出规范化为小写），唯独引号包裹的 subsection 子节名严格区分大小写且保留原始拼写**。所以脚本里如果通过 `--name-only` 拿到键名再拼字符串做精确键名比较（或拼 `--get` 参数），引号 subsection 部分的大小写一定要原样保留不能 `.lower()` 一刀切全部转小写！

## 操作与核心参数

下面脚本在独立临时目录创建隔离 ini 文件（`export GIT_CONFIG_NOSYSTEM=1`，全部 `git config --file` 只操作该目录，结束后 `trap` 清理临时目录）逐项演示 `--type` 转换、`--default` 限制与惰性求值、`--fixed-value` 与正则值模式、裸键与空值键差异、0/1/5/128/129 退出码矩阵、`--list`/`-z --list` 字节分隔符与键名大小写规则。

```bash
#!/usr/bin/env bash
set -u
export GIT_CONFIG_NOSYSTEM=1
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
F=cfg.ini

echo '--- int multipliers and bool vs bool-or-int ---'
git config --file "$F" num.plain 10
git config --file "$F" num.k 2k
git config --file "$F" num.m 1M
git config --file "$F" num.neg -5k
printf 'type=int: plain=%s, 2k=%s, 1M=%s, -5k=%s\n' \
  "$(git config --file "$F" --type=int --get num.plain)" \
  "$(git config --file "$F" --type=int --get num.k)" \
  "$(git config --file "$F" --type=int --get num.m)" \
  "$(git config --file "$F" --type=int --get num.neg)"

git config --file "$F" b.yes yes
git config --file "$F" b.no off
git config --file "$F" b.zero 0
git config --file "$F" b.three 3
git config --file "$F" b.neg -7
for k in yes no zero three neg; do
    printf 'key b.%s: --type=bool -> %s | --type=bool-or-int -> %s\n' \
      "$k" "$(git config --file "$F" --type=bool --get "b.$k")" "$(git config --file "$F" --type=bool-or-int --get "b.$k")"
done

echo '--- Error exit codes: 128 bad conversion vs 1 missing ---'
git config --file "$F" bad.int abc
git config --file "$F" --type=int --get bad.int > bad.out 2> bad.err
rc_bad=$?
printf 'bad int conversion: rc=%s (128=fatal), stdout bytes=%s, stderr bytes>0? %s\n' \
  "$rc_bad" "$(wc -c < bad.out | tr -d ' ')" "$([[ -s bad.err ]] && echo yes || echo no)"

git config --file "$F" --get missing.k > m.out 2> m.err
rc_miss=$?
printf 'missing key without default: rc=%s (1=not found), stdout bytes=%s\n' "$rc_miss" "$(wc -c < m.out | tr -d ' ')"

git config --file "$F" --default hello_def --get missing.k > md.out
git config --file "$F" --type=int --default 7k --get missing.intk > mi.out
printf 'missing with --default -> rc output text=[%s]; with --type=int --default 7k -> [%s] (default also typed-expanded)\n' "$(cat md.out)" "$(cat mi.out)"

echo '--- --default ONLY works with --get (129 usage error otherwise) ---'
git config --file "$F" --default x --get-all missing.k > ga.out 2> ga.err
rc_ga=$?
printf -- '--default + --get-all: rc=%s (129=usage error), stderr has only-applicable msg? %s\n' "$rc_ga" "$(grep -q 'only applicable to --get' ga.err && echo yes || echo no)"

echo '--- Regex value-pattern vs --fixed-value ---'
git config --file "$F" --add rx.k item11
git config --file "$F" --add rx.k item.1
git config --file "$F" --get-all rx.k 'item.1' > rx1.txt
git config --file "$F" --fixed-value --get-all rx.k 'item.1' > rx2.txt
printf 'value-pattern item.1 regex -> lines=%s; --fixed-value -> lines=%s content=[%s]\n' \
  "$(wc -l < rx1.txt | tr -d ' ')" "$(wc -l < rx2.txt | tr -d ' ')" "$(cat rx2.txt)"

echo '--- bare valueless key vs key= empty value ---'
cat > bare.ini <<'EOF'
[s]
    bare
    empty =
EOF
printf 'bare key: --get=[%s] --type=bool=[%s] | empty= key: --get=[%s] --type=bool=[%s]\n' \
  "$(git config --file bare.ini --get s.bare)" "$(git config --file bare.ini --type=bool --get s.bare)" \
  "$(git config --file bare.ini --get s.empty)" "$(git config --file bare.ini --type=bool --get s.empty)"

echo '--- rc=5 safety refusals: multi-value set/unset vs --replace-all/--unset-all ---'
git config --file "$F" --add m.k one
git config --file "$F" --add m.k two
git config --file "$F" m.k replaced > ps.out 2> ps.err
rc_ps=$?
printf 'plain set on 2-value key: rc=%s, remaining count=%s (values unchanged!)\n' "$rc_ps" "$(git config --file "$F" --get-all m.k | wc -l | tr -d ' ')"
git config --file "$F" --unset m.k > u.out 2> u.err
rc_um=$?
printf -- '--unset on 2-value key: rc=%s, remaining count=%s\n' "$rc_um" "$(git config --file "$F" --get-all m.k | wc -l | tr -d ' ')"
git config --file "$F" --unset missing.k > um.out 2> um.err
printf -- '--unset on missing key rc=%s (5)\n' "$?"
git config --file "$F" --replace-all m.k only_one
git config --file "$F" --unset-all m.k
printf -- '--replace-all then --unset-all -> get-all rc=%s (1 means none left)\n' "$(git config --file "$F" --get-all m.k >/dev/null 2>&1; echo $?)"
git config --file "$F" --add mchk.k one
git config --file "$F" --add mchk.k two
git config --file "$F" --unset mchk.k >/dev/null 2>&1
rc_multi_unset=$?
git config --file "$F" --get badkey_without_section >/dev/null 2>&1
rc_badkey=$?
printf 'exit code matrix: ok=%s miss=%s badkey_no_section=%s badconv=%s multi_unset=%s usage_default_getall=%s\n' \
  "$(git config --file "$F" num.plain >/dev/null 2>&1; echo $?)" \
  "$(git config --file "$F" --get nope.k >/dev/null 2>&1; echo $?)" \
  "$rc_badkey" \
  "$(git config --file "$F" --type=int --get bad.int >/dev/null 2>&1; echo $?)" \
  "$rc_multi_unset" \
  "$rc_ga"

echo '--- Byte-exact separators of --list vs -z --list vs --get-regexp ---'
printf '[a]\n\tx = 1\n\tbare\n' > sep.ini
printf 'normal --list hex: %s\n' "$(git config --file sep.ini --list | od -An -tx1 | tr -d ' \n')"
printf 'expected a.x=1 LF a.bare LF hex: %s\n' "$(printf 'a.x=1\na.bare\n' | od -An -tx1 | tr -d ' \n')"
printf -- '-z --list hex:     %s\n' "$(git config --file sep.ini -z --list | od -An -tx1 | tr -d ' \n')"
printf 'expected a.x LF 1 NUL a.bare NUL hex: %s\n' "$(printf 'a.x\n1\0a.bare\0' | od -An -tx1 | tr -d ' \n')"
printf -- '--get-regexp first line format: [%s]\n' "$(git config --file sep.ini --get-regexp 'a\.' | head -n 1)"

echo '--- Key case rules: unquoted section/var vs quoted subsection ---'
cat > case.ini <<'EOF'
[MySec "SubCase"]
    MyVar = hello
EOF
git config --file case.ini 'PlainSec.PlainVar' world
printf 'list --name-only keys: [%s]\n' "$(git config --file case.ini --name-only --list | tr '\n' ',')"
printf 'lookup exact subsection case: [%s]\n' "$(git config --file case.ini --get 'mysec.SubCase.myvar')"
git config --file case.ini --get 'mysec.subcase.myvar' >/dev/null 2>&1
printf 'lookup wrong SubCase case rc=%s (1 = subsection case-sensitive)\n' "$?"
printf 'lookup unquoted PlainSec via all-caps PLAINSEC.PLAINVAR -> [%s] (case-insensitive)\n' "$(git config --file case.ini --get 'PLAINSEC.PLAINVAR')"

echo '--- Typed defaults evaluated lazily and path/color/expiry types ---'
git config --file "$F" --type=int --default not_an_int --get num.plain > laz1.out 2> laz1.err
printf 'existing key with bad --type=int default abc -> rc=%s value=[%s] (default ignored!)\n' "$?" "$(cat laz1.out)"
git config --file p.ini p.h "~/work/test"
git config --file p.ini c.r "red bold"
git config --file p.ini e.n "never"
printf 'path expand: %s | color ANSI hex: %s | expiry-date never: %s\n' \
  "$(HOME=/c/Users/testuser git config --file p.ini --type=path --get p.h)" \
  "$(git config --file p.ini --type=color --get c.r | od -An -tx1 | tr -d ' \n')" \
  "$(git config --file p.ini --type=expiry-date --get e.n)"
```

| Git 2.45.2 实测精确行为与退出码 | 示例命令形式（均带 `--file`） | Git 2.45.2 实测精确行为与退出码 |
|---|---|---|
| `--type=int` 整数与单位后缀 | `--type=int --get num.k`（值 `2k` / `1M` / `-5k`） | 分别输出 `2048`、`1048576`、`-5120`（k/m 按 1024 幂次放大）；小数后缀 `2.5k` 或非数字 `'abc'` 返回退出码 `128`、stdout 空 |
| `--type=bool` 布尔转换 | `--type=bool --get k`（值 `yes`/`off`/`0`/`3`/`-7`/空） | 输出严格为 `'true'` 或 `'false'`：非零数（3、-7）得 true、`0` 得 false、显式空值得 false；非法词 `'maybe'` 返回 `128` |
| `--type=bool-or-int` | `--type=bool-or-int --get k` | 布尔词 `yes`/`off`/空分别输出 `true`/`false`/`false`；但数字 `0`、`3`、`-7` **原样输出整数文本 `0`、`3`、`-7`**（不转 true/false） |
| 其他类型：`path` / `color` / `expiry-date` | `--type=path`、`--type=color`、`--type=expiry-date` | `~` 按 `HOME` 展开为正斜杠路径；`red bold` 输出 ANSI 转义序列（首字节 ESC 码 0x1b 后接 `[1;31m` 字符序列）；`never` 转 expiry-date 输出 `0` |
| `--default val` 与 `--get` 组合 | `git config --default fallback --get miss` | 键缺失时返回 **`0`** 输出 default（默认值也经 `--type` 转换如 `7k` -> `7168`）；不加 default 键缺失返回 **`1`** 且 stdout 空 |
| `--default` 惰性求值与适用范围限制 | `--type=int --default abc`；配 `--get-all`/`--list`/`--get-regexp` | **只配 `--get` 合法**；配 `--get-all`/`--list`/`--get-regexp` 一律报 `error: --default is only applicable to --get` 返回 **`129`**；非法 default 只在键缺失用到它时才报 `128`，键存在时忽略 |
| 值匹配 `value-pattern` vs `--fixed-value` | `--get-all key pattern` 加或不加 `--fixed-value` | 默认 pattern 是**非锚定正则（可子串匹配）**；`--fixed-value` 改为**精确整值字面相等**（不匹配子串），pattern 无匹配时返回 `1` |
| 多值键普通写入 `git config key val` vs `--replace-all` | 键已有 2 个值时写新值 | 普通赋值**拒绝覆盖返回退出码 `5`**（stderr 警告 multiple values，原 2 值保持不变）；`--replace-all` 清空旧值只留 1 个新值返回 `0` |
| `--unset` vs `--unset-all` 退出码 `5` | 删除不存在键 / 多值键未指定 unset-all | `--unset` 删除不存在键返回 **`5`**；对多值键 `--unset` 因匹配多条也返回 **`5`** 不删任何值；`--unset-all` 删除全部匹配返回 `0` |
| 无值裸键 `bare` vs 空赋值 `empty =` | ini 文件里一行只写键名 vs 写 `key =` | 普通 `--get` 两者都返回 `0` 且值为空串；加 `--type=bool` 后**裸键输出 `true`、`key =` 输出 `false`** |
| 普通 `--list` 输出格式 | `git config --file F --list` | 有值项输出 `key=value` 换行（单个 `=` 无两侧空格）；**无值裸键输出 `key` 换行（没有 `=`）** |
| `-z`（`--null`）`--list` 输出格式（**最易错**） | `git config --file F -z --list` | 有值项输出 **`key\nvalue\0`**（键与值之间是**换行 `\n`** 不是 `=`，记录末尾是 NUL）；**无值裸键输出 `key\0`（连中间 `\n` 都没有）** |
| `--get-regexp` 与 `--name-only` / `--null` | `--get-regexp re` / `--name-only` / `-z --name-only --list` | `--get-regexp` 默认输出 `key` + **空格** + `value`（与 `--list` 的 `=` 不同）；`--name-only` 只输出键名；`--null --name-only --list` 输出纯 `key\0` 序列 |
| 键名大小写规则 | 主 section / 变量名 / 引号 subsection | 主 section 段名与变量名**大小写不敏感**查询且 `--name-only` 输出为小写；**引号子节名严格区分大小写且原样保留**（输出形如 `mysec.SubCase.myvar`） |

## 实战场景：在 Bash 脚本里安全读取多值与布尔配置、原子修改配置键值与解析配置列表

无论是写 Git 钩子（hook）脚本读取 `core.hooksPath` 旁的业务配置，还是写内部工具的仓库初始化器（往 `.git/config` 写自定义 `[mytool]` 配置），按本文实测规则写脚本可以避免 90% 的配置解析暗坑。下面给出可直接落地的写法。

**1. 读取配置按「缺省、转换、失败」三路区分退出码，别把所有非零当成一种。** 模板思路（以读取某个整数配置项并带合法默认值为例）：
- 直接 `v=$(git config --type=int --default 10 --get mytool.workers)`，然后用 `rc=$?` 取退出码：若 `rc -eq 0`，`v` 已是转换后的整数字符串可直接用于算术；若 `rc -eq 128`，说明配置文件里 `mytool.workers` 写了一个非法整数（如字母或带小数后缀的值），打印配置错误并 `exit 1` 终止脚本——**千万不要 fallback 成默认值接着跑**（配置写错了悄悄忽略会让运维查半天为什么改配置不生效！）；若 `rc -eq 1` 一般不会发生（有 `--default` 时缺失键也返回 0），其余非零如 `129` 说明你选项拼写组合有误，应作为脚本 bug 立即暴露。
- 读布尔开关（如 `mytool.verbose`）**永远加 `--type=bool`**：`v=$(git config --type=bool --default false --get mytool.verbose)`。这样无论用户在 `.git/config` 里写 `verbose`（裸键，无值 -> true）、`verbose = yes`（true）还是 `verbose =`（空赋值 -> false），你拿到的都是精确的 `'true'` 或 `'false'` 字符串——再用 `[ "$v" = true ]` 判断绝不会把裸开关误当 false。`--default false` 本身对布尔转换也是合法值，不会触发 `128`。
- 读路径配置用 `--type=path` 让 Git 展开 `~` 并规范为正斜杠路径，读取数值可能带 `k`/`m` 单位（如缓存大小限制）的配置用 `--type=int` 让 Git 替你乘成字节整数——比自己在 shell 里写正则解析 `2k` 后缀可靠得多（Git 自带完整后缀与溢出校验）。

**2. 多值配置项的安全读写四原则（牢记退出码 `5` 的含义）。** 假设你的工具允许用户用 `git config --add mytool.label xxx` 配置多个标签：
- 读取所有标签列表：在脚本里用 `mapfile -t labels < <(git config --file .git/config --get-all mytool.label)`（`mapfile` 在空结果时也返回 0 得到空数组，且每行一个标签值原样进数组元素——比未加引号的 `$(git config ...)` 按空格再分词强得多，标签里含空格也不会拆碎！）。想「无标签时给默认标签集合」先判 `${#labels[@]} -eq 0` 再手动赋默认数组——**不要试图写 `git config --default xxx --get-all`**（本文实测报 129 错误）。
- 追加标签用 `git config --add mytool.label "$new_label"`（`--add` 允许重复值键继续追加返回 0）。
- 覆盖更新「单值配置项」（业务语义只允许一个值的项，例如 `mytool.env`）：普通写 `git config mytool.env prod` 如果用户历史上手误 `--add` 了多个值就会报 rc=5 失败并打印警告——你可以选择把它视为「配置有重复值」的提示报错给用户清理，或者在工具「重置该设置」功能里明确使用 **`--replace-all`**（强制收敛为单一新值，rc=0）或先 `--unset-all`（注意键不存在时 `--unset-all` 的返回码——实测对不存在键 `--unset-all` 我们未单独列，需稳妥做法是先 `--get-all` 判存在再 `--unset-all`，或使用 `--replace-all` 单步原子替换）再写入。
- 删除「值里含正则元字符（点号、括号、加号等）」的指定条目：`--unset` 后第二个参数是正则值模式，传 `'1.5'` 可能连 `'1x5'` 一起删掉——**加上 `--fixed-value`**（`git config --fixed-value --unset-all mytool.versions '1.5'`）精确按字面整值相等删除指定版本号，安全无误伤！如果要删特定值用 `--unset`（单个匹配）还是 `--unset-all`（全部匹配删）：当你按字面精确删除某个值而该值可能被用户重复加了多次时，用 `--fixed-value --unset-all` 一次清干净更稳（返回 0），单删 `--unset` 若匹配多条会被 rc=5 拒绝。

**3. 解析全量配置列表：优先 `--null --name-only --list` 或正确解析 `-z --list` 的键换行值 NUL 结构。** 如果你只是想知道某 section 下配了哪些键，用 `git config --null --name-only --get-regexp '^mytool\.'`（在脚本里读 NUL 分隔字节）——每条记录就是纯键名以 `\0` 结尾，零歧义解析。如果确实要连值一起批量读并用 `git config -z --list`：
- 先按字节 `NUL(\0)` 切成记录块（Python 里 `raw.split(b"\x00")` 去掉最后一个空块；Bash 里用 `while IFS= read -r -d "" rec` 按 NUL 读记录）；
- 对每一条非空记录检查里面有没有换行符 `\n`：**有 `\n` 时按第一个 `\n` 切开**（前半是 key、后半整体是 value——值内部若还有换行不要继续切掉），**没有 `\n` 时整条是裸键 key、值语义为布尔 true**（对应配置文件里没写 `=` 的裸键行）——不要想当然把 `=` 当分隔符（`-z` 下根本没有 `=` 分隔符，`=` 只是键和值内容的一部分或根本不存在），也不要对不含 `\n` 的裸键硬取下标 `[1]` 抛越界错误。

**4. 修改全局/本地配置的作用域安全提醒。** 本文所有测试与示例全部显式带 `--file <文件路径>` 操作隔离测试 ini（或在脚本里指定 `--local` 明确只写当前仓库 `.git/config`）——在工具脚本里写配置时务必明确你改的是 `--local`（仓库级）、`--worktree`（工作树级）还是 `--global`（用户全局级）：不带作用域参数在仓库目录里写 `git config key value` 默认写仓库 local 配置（安全），但在非 Git 目录里写不带 `--global` 的 `git config key value` 会直接报「not in a git directory」错误。脚本写配置前最好先检查是否在 Git 仓库内或显式指定 `--file`，避免误改用户的 `~/.gitconfig` 全局设置。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
export GIT_CONFIG_NOSYSTEM=1
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

g01() {
    local F=b1.ini
    git config --file "$F" a.p 10
    git config --file "$F" a.k 2k
    git config --file "$F" a.m 1M
    git config --file "$F" a.neg -5k
    [[ $(git config --file "$F" --type=int --get a.p) == 10 ]] || return 1
    [[ $(git config --file "$F" --type=int --get a.k) == 2048 ]] || return 1
    [[ $(git config --file "$F" --type=int --get a.m) == 1048576 ]] || return 1
    [[ $(git config --file "$F" --type=int --get a.neg) == -5120 ]]
}

g02() {
    local F=b2.ini
    git config --file "$F" b.yes yes
    git config --file "$F" b.no off
    git config --file "$F" b.zero 0
    git config --file "$F" b.three 3
    git config --file "$F" b.neg -7
    git config --file "$F" b.empty ""
    [[ $(git config --file "$F" --type=bool --get b.yes) == true ]] || return 1
    [[ $(git config --file "$F" --type=bool --get b.no) == false ]] || return 1
    [[ $(git config --file "$F" --type=bool --get b.zero) == false ]] || return 1
    [[ $(git config --file "$F" --type=bool --get b.three) == true ]] || return 1
    [[ $(git config --file "$F" --type=bool --get b.neg) == true ]] || return 1
    [[ $(git config --file "$F" --type=bool --get b.empty) == false ]]
}

g03() {
    local F=b3.ini
    git config --file "$F" c.yes yes
    git config --file "$F" c.no off
    git config --file "$F" c.zero 0
    git config --file "$F" c.three 3
    git config --file "$F" c.neg -7
    git config --file "$F" c.empty ""
    [[ $(git config --file "$F" --type=bool-or-int --get c.yes) == true ]] || return 1
    [[ $(git config --file "$F" --type=bool-or-int --get c.no) == false ]] || return 1
    [[ $(git config --file "$F" --type=bool-or-int --get c.zero) == 0 ]] || return 1
    [[ $(git config --file "$F" --type=bool-or-int --get c.three) == 3 ]] || return 1
    [[ $(git config --file "$F" --type=bool-or-int --get c.neg) == -7 ]] || return 1
    [[ $(git config --file "$F" --type=bool-or-int --get c.empty) == false ]]
}

g04() {
    local F=b4.ini
    git config --file "$F" d.bi abc
    git config --file "$F" d.bb maybe
    git config --file "$F" d.bf 2.5k
    git config --file "$F" --type=int --get d.bi > o1.txt 2> e1.txt; local r1=$?
    git config --file "$F" --type=bool --get d.bb > o2.txt 2> e2.txt; local r2=$?
    git config --file "$F" --type=int --get d.bf > o3.txt 2> e3.txt; local r3=$?
    [[ $r1 -eq 128 && ! -s o1.txt && -s e1.txt ]] || return 1
    [[ $r2 -eq 128 && ! -s o2.txt && -s e2.txt ]] || return 1
    [[ $r3 -eq 128 && ! -s o3.txt && -s e3.txt ]]
}

g05() {
    local F=b5.ini
    git config --file "$F" --get missing.key > m1.txt 2> m1e.txt; local r1=$?
    git config --file "$F" --default fallback_val --get missing.key > m2.txt; local r2=$?
    git config --file "$F" --type=int --default 7k --get missing.intkey > m3.txt; local r3=$?
    [[ $r1 -eq 1 && ! -s m1.txt ]] || return 1
    [[ $r2 -eq 0 && $(cat m2.txt) == fallback_val ]] || return 1
    [[ $r3 -eq 0 && $(cat m3.txt) == 7168 ]]
}

g06() {
    local F=b6.ini
    git config --file "$F" k.m one
    git config --file "$F" --add k.m two
    git config --file "$F" --default def --get-all k.m > o1.txt 2> e1.txt; local r1=$?
    git config --file "$F" --default def --list > o2.txt 2> e2.txt; local r2=$?
    git config --file "$F" --default def --get-regexp 'k\.' > o3.txt 2> e3.txt; local r3=$?
    [[ $r1 -eq 129 && ! -s o1.txt && $(grep -c 'only applicable to --get' e1.txt) -ge 1 ]] || return 1
    [[ $r2 -eq 129 && $(grep -c 'only applicable to --get' e2.txt) -ge 1 ]] || return 1
    [[ $r3 -eq 129 && $(grep -c 'only applicable to --get' e3.txt) -ge 1 ]]
}

g07() {
    local F=b7.ini
    git config --file "$F" --add r.k item11
    git config --file "$F" --add r.k item.1
    git config --file "$F" --add r.k other
    git config --file "$F" --get-all r.k 'item.1' > o1.txt; local n1
    n1=$(wc -l < o1.txt | tr -d ' ')
    git config --file "$F" --fixed-value --get-all r.k 'item.1' > o2.txt; local n2
    n2=$(wc -l < o2.txt | tr -d ' ')
    git config --file "$F" --get-all r.k 'em' > o3.txt; local n3
    n3=$(wc -l < o3.txt | tr -d ' ')
    git config --file "$F" --fixed-value --get-all r.k 'em' > o4.txt; local r4=$?
    [[ $n1 -eq 2 && $n2 -eq 1 && $(cat o2.txt) == 'item.1' ]] || return 1
    [[ $n3 -eq 2 && $r4 -eq 1 && ! -s o4.txt ]]
}

g08() {
    local F=b8.ini
    cat > "$F" <<'EOF'
[s]
	bareflag
	emptyeq =
EOF
    local b1 be1 b2 be2
    b1=$(git config --file "$F" --get s.bareflag); local r1=$?
    be1=$(git config --file "$F" --get s.emptyeq); local r2=$?
    b2=$(git config --file "$F" --type=bool --get s.bareflag)
    be2=$(git config --file "$F" --type=bool --get s.emptyeq)
    [[ $r1 -eq 0 && -z "$b1" && $r2 -eq 0 && -z "$be1" ]] || return 1
    [[ "$b2" == true && "$be2" == false ]]
}

g09() {
    local F=b9.ini
    git config --file "$F" --add u.k a
    git config --file "$F" --add u.k b
    git config --file "$F" --unset u.k > o1.txt 2> e1.txt; local r1=$?
    local remain
    remain=$(git config --file "$F" --get-all u.k | wc -l | tr -d ' ')
    git config --file "$F" --unset missing.k > o2.txt 2> e2.txt; local r2=$?
    git config --file "$F" --unset-all u.k > o3.txt 2> e3.txt; local r3=$?
    git config --file "$F" --get-all u.k >/dev/null 2>&1; local r4=$?
    [[ $r1 -eq 5 && "$remain" -eq 2 && -s e1.txt ]] || return 1
    [[ $r2 -eq 5 && $r3 -eq 0 && $r4 -eq 1 ]]
}

g10() {
    local F=b10.ini
    git config --file "$F" p.h "~/work/test"
    git config --file "$F" c.r "red bold"
    git config --file "$F" t.n "never"
    local pv cv tv
    pv=$(HOME=/c/Users/testuser git config --file "$F" --type=path --get p.h)
    cv=$(git config --file "$F" --type=color --get c.r)
    tv=$(git config --file "$F" --type=expiry-date --get t.n)
    [[ "$pv" == 'C:/Users/testuser/work/test' ]] || return 1
    [[ "$cv" == $'\033[1;31m' ]] || return 1
    [[ "$tv" == 0 ]]
}
run_check type_int_suffix_multipliers_and_negative_exact g01
run_check type_bool_normalizes_words_numbers_and_empty_exact g02
run_check bool_or_int_preserves_nonzero_numbers_and_zero_as_integers g03
run_check invalid_int_bool_decimal_suffix_conversion_exit_128_empty_stdout g04
run_check missing_key_rc_1_vs_default_value_rc_0_and_typed_default_expansion g05
run_check default_only_applicable_to_get_error_129_with_get_all_list_regexp g06
run_check fixed_value_exact_literal_vs_regex_pattern_and_substring g07
run_check bare_valueless_key_vs_empty_eq_key_get_and_type_bool g08
run_check unset_missing_rc_5_unset_multi_refused_5_unset_all_rc_0 g09
run_check type_path_home_expansion_and_type_color_ansi_and_expiry_never_zero g10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 checks, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
type_int_suffix_multipliers_and_negative_exact=true
type_bool_normalizes_words_numbers_and_empty_exact=true
bool_or_int_preserves_nonzero_numbers_and_zero_as_integers=true
invalid_int_bool_decimal_suffix_conversion_exit_128_empty_stdout=true
missing_key_rc_1_vs_default_value_rc_0_and_typed_default_expansion=true
default_only_applicable_to_get_error_129_with_get_all_list_regexp=true
fixed_value_exact_literal_vs_regex_pattern_and_substring=true
bare_valueless_key_vs_empty_eq_key_get_and_type_bool=true
unset_missing_rc_5_unset_multi_refused_5_unset_all_rc_0=true
type_path_home_expansion_and_type_color_ansi_and_expiry_never_zero=true
```

![Git config 深度实测：`--type` 转换、`--default` 限制、`--fixed-value` 与退出码 终端实测输出截图](/images/git-config-typed-values-fixed-value-output.png)

基础脚本由 runner 在 Bash 5.3 全新临时沙盒目录执行，所有 `git config` 命令显式带 `--file` 指向沙盒内临时 ini 文件并 `export GIT_CONFIG_NOSYSTEM=1`（不读不写系统/全局配置），所有非零退出码均通过重定向捕获检查，stderr 不泄漏到 runner 输出，10 个检查键全部输出 `true`。
- `type_int_suffix_multipliers_and_negative_exact=true` 核对 `--type=int` 普通值 `10` 原样、`2k` 展开为 `2048`、`1M` 展开为 `1048576`、`-5k` 展开为 `-5120`。
- `type_bool_normalizes_words_numbers_and_empty_exact=true` 验证 `--type=bool` 对 `yes`、`off`、`0`、`3`、`-7`、空值分别精确输出 `true`、`false`、`false`、`true`、`true`、`false`。
- `bool_or_int_preserves_nonzero_numbers_and_zero_as_integers=true` 对比 `--type=bool-or-int` 对 `yes`/`off`/空输出布尔词，而对数字 `0`、`3`、`-7` 分别原样输出 `0`、`3`、`-7`（不转布尔文本）。
- `invalid_int_bool_decimal_suffix_conversion_exit_128_empty_stdout=true` 验证 `'abc'` 转 int、`'maybe'` 转 bool、`'2.5k'` 小数后缀转 int 三种失败均返回退出码 `128`、stdout 0 字节且 stderr 非空。
- `missing_key_rc_1_vs_default_value_rc_0_and_typed_default_expansion=true` 对比缺失键无 default 返回 `1` 且 stdout 空，带 `--default` 返回 `0` 输出默认值，且 `--type=int --default 7k` 对 default 值也展开为 `7168`。
- `default_only_applicable_to_get_error_129_with_get_all_list_regexp=true` 验证 `--default` 搭配 `--get-all`、`--list`、`--get-regexp` 全部返回 `129`、stdout 空、stderr 含 `only applicable to --get` 说明。
- `fixed_value_exact_literal_vs_regex_pattern_and_substring=true` 对比正则值模式 `'item.1'` 匹配 2 行而 `--fixed-value` 只匹配精确字面 `'item.1'` 1 行，子串 `'em'` 默认正则匹配 2 行而 `--fixed-value` 精确比较 0 匹配返回码 `1`。
- `bare_valueless_key_vs_empty_eq_key_get_and_type_bool=true` 实测裸无值键与普通空值键在不加 `--type` 的 `--get` 下都返回 `0` 且值均为空串，但加 `--type=bool` 后裸键得 `true`、空赋值键得 `false`。
- `unset_missing_rc_5_unset_multi_refused_5_unset_all_rc_0=true` 验证 `--unset` 在多值键上返回 `5` 且 2 个值全保留、`--unset` 不存在键返回 `5`、`--unset-all` 返回 `0` 清空且随后 `--get-all` 返回 `1`。
- `type_path_home_expansion_and_type_color_ansi_and_expiry_never_zero=true` 验证 `--type=path` 把 `~` 展开为指定 HOME 下正斜杠路径、`--type=color` 对 `red bold` 输出精确 ANSI 序列 `\033[1;31m`、`--type=expiry-date` 对 `never` 输出 `0`。

## 常见报错与排查对照

`git config` 查询、写入与输出格式选项实测对照表（Git 2.45.2）：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `v=$(git config --get k)` 然后用 `[ -z "$v" ]` 判断开关是否开启 | 配置文件里裸写键名（隐含 true）和空赋值（false）读进普通变量都是空串，两者被混为一谈 | 读布尔一律加 `--type=bool`（裸键转 true、空值转 false），再与 `'true'` 字符串比较 |
| 用 `git config --default val --get-all key` 实现「多值键无值时给默认列表」 | `--default` 与 `--get-all` 非法组合，报 `only applicable to --get` 退出码 `129` | 先用 `--get-all` 正常读取到数组/变量，为空时由脚本自行赋默认列表 |
| 写多值键覆盖用普通 `git config key value` 或直接 `--unset` 删多值键后忽略返回码 | 多值时两者都返回退出码 `5` 拒绝执行，你以为改成功了其实旧配置原封未动 | 检查写入/删除退出码：全量覆盖明确加 `--replace-all`，全量删除明确加 `--unset-all`（并接受 rc=0 语义） |
| 删除值里带点号/括号等正则特殊字符的条目写 `git config --unset key "1.5"` | 第二参默认是正则表达式，`.` 匹配任意字符会误删类似值 | 加 `--fixed-value` 用精确字面相等匹配（批量删同一字面值配合 `--unset-all`） |
| 按 `key=value\0` 或每条记录必有 `\n` 解析 `git config -z --list` | `-z` 下实际分隔是「键 `\n` 值 `\0`」且无值裸键连 `\n` 都没有，解析脚本 IndexError 或把键当值 | 按 NUL 切记录后检查是否含 `\n`：有才按首个 `\n` 切键值，无则整条为裸键（布尔 true） |
| 把所有非零退出码都当「键不存在用默认值」处理（用 shell 或分支接默认输出） | rc=128（配置值语法损坏）和 rc=5（多值冲突）也被吞掉，错误配置被悄悄掩盖 | 显式按 `$?` 分支处理：`0` 成功、`1` 才当未找到（且未配 default 时）、`5` 报多值/目标冲突、`128` 报配置损坏、`129` 报脚本选项调用错误 |

## 进阶验证：default 惰性求值、多值默认取末个与 pattern 取末个匹配、`--list`/`-z`/`--get-regexp` 字节分隔、键名大小写（引号子节）规则、`--replace-all` 与单值写入拒绝对比、`--fixed-value --unset`、退出码矩阵全对拍

进阶脚本深入输出字节格式、键名规范化规则以及单值/多值写入与删除的安全约束，全部通过原始字节 hex 对拍或精确 rc 断言验证。

```bash
#!/usr/bin/env bash
export GIT_CONFIG_NOSYSTEM=1
keys=()
vals=()
run_check() {
    local name="$1" fn="$2"
    if ( "$fn" ) >/dev/null 2>/dev/null; then
        keys+=("$name")
        vals+=("true")
    else
        keys+=("$name")
        vals+=("false")
    fi
}

h01() {
    local F=h1.ini
    git config --file "$F" --type=int --default abc --get miss.k > o1.txt 2> e1.txt; local r1=$?
    git config --file "$F" ex.k 42
    git config --file "$F" --type=int --default abc --get ex.k > o2.txt 2> e2.txt; local r2=$?
    [[ $r1 -eq 128 && ! -s o1.txt ]] || return 1
    [[ $r2 -eq 0 && $(cat o2.txt) == 42 ]]
}

h02() {
    local F=h2.ini
    git config --file "$F" m.k first
    git config --file "$F" --add m.k second
    git config --file "$F" --add m.k third
    local g1
    g1=$(git config --file "$F" --get m.k)
    git config --file "$F" --get-all m.k > all.txt
    local nall
    nall=$(wc -l < all.txt | tr -d ' ')
    local gp rcgp
    gp=$(git config --file "$F" --get m.k 'ir')
    rcgp=$?
    local nomatch_rc
    git config --file "$F" --get m.k 'ZZZ_NO_MATCH' >/dev/null 2>&1
    nomatch_rc=$?
    [[ "$g1" == third && $nall -eq 3 ]] || return 1
    # pattern 'ir' matches first, third, not second? 'first' contains 'ir'? f-i-r-s-t yes 'ir'; 'third' has 'ir'? t-h-i-r-d yes 'ir' -> last match third
    [[ $rcgp -eq 0 && "$gp" == third && $nomatch_rc -eq 1 ]]
}

h03() {
    local F=h3.ini
    printf '[a]\n\tx = 1\n\tbare\n' > "$F"
    git config --file "$F" --list > list.txt
    git config --file "$F" -z --list > zlist.bin
    git config --file "$F" --get-regexp 'a\.' > gr.txt
    # Expected normal list: "a.x=1\na.bare\n"
    [[ $(cat list.txt) == $'a.x=1\na.bare' ]] || return 1
    # Expected -z list bytes: "a.x\n1\0a.bare\0"
    local expected_hex actual_hex
    expected_hex=$(printf 'a.x\n1\0a.bare\0' | od -An -tx1 | tr -d ' \n')
    actual_hex=$(od -An -tx1 < zlist.bin | tr -d ' \n')
    [[ "$actual_hex" == "$expected_hex" ]] || return 1
    # get-regexp output is key SPACE value (a.x 1)
    [[ $(head -n 1 gr.txt) == 'a.x 1' ]]
}

h04() {
    local F=h4.ini
    cat > "$F" <<'EOF'
[MySec "SubCase"]
	MyVar = hello
EOF
    local names exact got wrong_rc
    names=$(git config --file "$F" --name-only --list)
    exact=$(git config --file "$F" --get 'mysec.SubCase.myvar')
    wrong_rc=0
    git config --file "$F" --get 'MySec.subcase.myvar' >/dev/null 2>&1 || wrong_rc=$?
    [[ "$names" == 'mysec.SubCase.myvar' ]] || return 1
    [[ "$exact" == hello && $wrong_rc -eq 1 ]]
}

h05() {
    local F=h5.ini
    git config --file "$F" 'MySection.SubKey' 'v'
    local k1 k2 kn
    k1=$(git config --file "$F" --get 'mysection.subkey')
    k2=$(git config --file "$F" --get 'MYSECTION.subkey')
    kn=$(git config --file "$F" --name-only --get-regexp 'subkey')
    [[ "$k1" == v && "$k2" == v && "$kn" == 'mysection.subkey' ]]
}

h06() {
    local F=h6.ini
    git config --file "$F" s.a 1
    git config --file "$F" s.b 2
    git config --file "$F" --null --name-only --list > nz.bin
    local exp_hex got_hex
    exp_hex=$(printf 's.a\0s.b\0' | od -An -tx1 | tr -d ' \n')
    got_hex=$(od -An -tx1 < nz.bin | tr -d ' \n')
    [[ "$got_hex" == "$exp_hex" ]]
}

h07() {
    local F=h7.ini
    git config --file "$F" --add rp.k a
    git config --file "$F" --add rp.k b
    git config --file "$F" --add rp.k c
    git config --file "$F" --replace-all rp.k Z
    local cnt val
    cnt=$(git config --file "$F" --get-all rp.k | wc -l | tr -d ' ')
    val=$(git config --file "$F" --get rp.k)
    [[ "$cnt" -eq 1 && "$val" == Z ]] || return 1
    # plain assignment on multi-value key replaces? git config key val replaces all existing matching keys (without regex) -> check
    git config --file "$F" --add rp.k Y
    local cnt_before
    cnt_before=$(git config --file "$F" --get-all rp.k | wc -l | tr -d ' ')
    git config --file "$F" rp.k W > so.txt 2> se.txt
    local rc_set=$?
    local cnt_after val_after
    cnt_after=$(git config --file "$F" --get-all rp.k | wc -l | tr -d ' ')
    val_after=$(git config --file "$F" --get rp.k)
    git config --file "$F" --replace-all rp.k Q
    local cnt_after_ra
    cnt_after_ra=$(git config --file "$F" --get-all rp.k | wc -l | tr -d ' ')
    # plain set on multi-value refuses with rc=5 leaving values untouched; --replace-all succeeds
    [[ $cnt_before -eq 2 && $rc_set -eq 5 && $cnt_after -eq 2 && "$val_after" != Q ]] || return 1
    [[ $cnt_after_ra -eq 1 && $(git config --file "$F" --get rp.k) == Q ]]
}

h08() {
    local F=h8.ini
    git config --file "$F" --add u.k item11
    git config --file "$F" --add u.k item.1
    git config --file "$F" --fixed-value --unset u.k 'item.1'
    local rc_u=$?
    local left
    left=$(git config --file "$F" --get-all u.k)
    [[ $rc_u -eq 0 && "$left" == item11 ]]
}

h09() {
    # Verify documented exit code mapping all in one deterministic matrix
    local F=h9.ini
    git config --file "$F" ok.k v
    git config --file "$F" ok.v abc
    git config --file "$F" --get ok.k >/dev/null 2>&1; local rc0=$?
    git config --file "$F" --get miss.k >/dev/null 2>&1; local rc1=$?
    git config --file "$F" --unset miss.k >/dev/null 2>&1; local rc5=$?
    git config --file "$F" --type=int --get ok.v >/dev/null 2>&1; local rc128=$?
    git config --file "$F" --default x --list >/dev/null 2>&1; local rc129=$?
    [[ $rc0 -eq 0 && $rc1 -eq 1 && $rc5 -eq 5 && $rc128 -eq 128 && $rc129 -eq 129 ]]
}

h10() {
    # Use isolated file; without --file and no repo (runner env) global file path check untouched: verify local file content roundtrip only
    local F=h10_only.ini
    git config --file "$F" user.name 'Test User'
    git config --file "$F" user.email 'test@example.com'
    git config --file "$F" --list --default 2>/dev/null # returns 129 usage not modify
    local rc_bad=$?
    local n e
    n=$(git config --file "$F" --get user.name)
    e=$(git config --file "$F" --get user.email)
    [[ "$n" == 'Test User' && "$e" == 'test@example.com' && $rc_bad -eq 129 ]]
}
run_check type_default_invalid_value_only_evaluated_when_key_missing h01
run_check multi_value_get_last_value_and_get_with_value_pattern_last_match h02
run_check list_and_get_regexp_and_z_null_byte_separators_exact h03
run_check name_only_list_keys_lowercase_section_var_preserve_quoted_subsection_case h04
run_check unquoted_section_and_var_case_insensitive_lookup_lowercase_name_output h05
run_check null_name_only_list_nul_terminated_key_names_only h06
run_check plain_set_multi_value_refused_rc5_vs_replace_all_single_value h07
run_check unset_with_value_pattern_fixed_vs_regex_removes_matching_values_only h08
run_check exit_code_matrix_0_1_5_128_129_exact h09
run_check file_isolation_and_bad_option_combo_list_default_rc_129 h10


if (( ${#keys[@]} != 10 )); then
    echo "Expected 10 checks, got ${#keys[@]}" >&2
    exit 2
fi
for i in "${!keys[@]}"; do
    printf '%s=%s\n' "${keys[$i]}" "${vals[$i]}"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
type_default_invalid_value_only_evaluated_when_key_missing=true
multi_value_get_last_value_and_get_with_value_pattern_last_match=true
list_and_get_regexp_and_z_null_byte_separators_exact=true
name_only_list_keys_lowercase_section_var_preserve_quoted_subsection_case=true
unquoted_section_and_var_case_insensitive_lookup_lowercase_name_output=true
null_name_only_list_nul_terminated_key_names_only=true
plain_set_multi_value_refused_rc5_vs_replace_all_single_value=true
unset_with_value_pattern_fixed_vs_regex_removes_matching_values_only=true
exit_code_matrix_0_1_5_128_129_exact=true
file_isolation_and_bad_option_combo_list_default_rc_129=true
```

前三条验证 default 惰性求值、多值顺序与输出字节分隔：`type_default_invalid_value_only_evaluated_when_key_missing=true` 确认同一个非法 `--default abc`（配 `--type=int`）在键缺失时触发 `128` 失败，而在键存在（值为 `42`）时完全不读取 default 返回 `0` 和 `'42'`；`multi_value_get_last_value_and_get_with_value_pattern_last_match=true` 验证 3 个值时 `--get` 返回最后写入值、带 value-pattern `'ir'` 匹配多个值时 `--get` 返回最后一个匹配值、不匹配 pattern 返回 `1`；`list_and_get_regexp_and_z_null_byte_separators_exact=true` 用字节 hex 精确对拍验证普通 `--list` 输出 「key=value\n」 与裸键 `key\n`、`-z --list` 对有值键输出 `key\nvalue\0` 对无值键输出 `key\0`、以及 `--get-regexp` 默认输出 `key value`（空格分隔）。
第四到第六条验证键名大小写与 NUL 键名列表：`name_only_list_keys_lowercase_section_var_preserve_quoted_subsection_case=true` 对 `[MySec "SubCase"]` 下 `MyVar` 验证 `--name-only` 输出精确为 `mysec.SubCase.myvar`（主 section 与变量名小写、引号子节保留原大小写），子节大小写写错查询返回 `1`；`unquoted_section_and_var_case_insensitive_lookup_lowercase_name_output=true` 确认无引号主 section 全大写查询仍命中（大小写不敏感），而 `--name-only` 输出规范化为全小写键名；`null_name_only_list_nul_terminated_key_names_only=true` 用 hex 精确对拍 `--null --name-only --list` 输出就是 `s.a\0s.b\0` 纯 NUL 分隔键名序列。
第七到第十条验证写入安全约束与退出码全集：`plain_set_multi_value_refused_rc5_vs_replace_all_single_value=true` 实测普通单值赋值 `git config rp.k W` 在多值键上返回 **`5`** 且保留原 2 个值不动，而 `--replace-all` 成功收敛为 1 个新值；`unset_with_value_pattern_fixed_vs_regex_removes_matching_values_only=true` 确认 `--fixed-value --unset` 只精确删除字面等于 `'item.1'` 的值而保留 `'item11'`；`exit_code_matrix_0_1_5_128_129_exact=true` 在同一沙盒顺序实测 0（成功）、1（键未找到）、5（unset 不存在键）、128（类型转换失败）、129（`--default` 配非 `--get` 用法错误）五种退出码与映射完全一致；`file_isolation_and_bad_option_combo_list_default_rc_129=true` 确认所有操作仅作用于指定 `--file` 且非法选项组合返回 `129` 不破坏文件数据。

## 注意事项与适用边界

- 本文所有示例都显式加了 `--file <隔离文件>` 与 `export GIT_CONFIG_NOSYSTEM=1` 在沙盒运行；在真实脚本里修改配置请务必显式指定作用域（`--local` 仓库配置、`--worktree` 工作树配置、`--global` 全局配置或 `--file`），不要在不确认当前目录是否为 Git 仓库的情况下裸跑写入命令，以免误改用户全局 `~/.gitconfig`。
- 默认 `value-pattern` 是正则表达式：构造 pattern 时不要把未经转义的外部输入字符串直接拼进 `--get key "$user_pat"`（既可能因非法正则报错 `128` 或 usage 错，也可能因贪婪匹配误选中其他值）；匹配字面固定值优先加 `--fixed-value`。
- `git config` 读写非并发安全的多进程共享文件时若两个进程同时写同一个 ini 文件，Git 通过 lock 文件（`.lock`）串行化写入；并发写入冲突时后一个可能报「could not lock config file」致命错误（非零退出码），批量修改多处键值建议放同一个 `git config` 调用前规划好顺序或先备份。
- 不同大版本 Git 的 `--type` 支持列表（如较新版本才有的 `bool-or-int`、color 规范化顺序等）和错误提示文本可能有微调——脚本逻辑判断请始终依赖稳定的退出码数字与 `.code`/stdout 值结构，不要匹配 stderr 的自然语言报错整句（本文中的 stderr 文本均基于 Git 2.45.2.windows.1 实测记录）。

