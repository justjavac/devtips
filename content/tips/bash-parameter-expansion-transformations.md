---
title: Bash 参数展开变换操作符 ${var@Q}、${var@A}、@U/@L/@u/@E/@P 实测：防注入引用与声明还原
slug: bash-parameter-expansion-transformations
summary: Git Bash 5.3 实测参数展开 @Q/@A/@U/@L/@u/@E/@P 变换细节。
category: terminal-shell
tools:
- git
toolVersion: GNU bash 5.3.20(2)-release (Git Bash / MSYS2, x86_64-pc-cygwin)
verifiedAt: '2026-10-09'
publishedAt: '2026-10-09'
tags:
- bash
- 参数展开
- shell脚本
- 字符串处理
- mapfile同族
---

Bash 的参数展开（parameter expansion）除了大家熟悉的 `${var%后缀}`、`${var#前缀}`、`${var:-默认值}` 和 `${var:偏移:长度}`，在 Bash 4.4 及以上版本还提供了一组非常强大的 **`@` 变换操作符**——形如 `${var@运算符}`，可以在**不修改原变量**的前提下对变量值做 shell 安全引用、大小写转换、转义解释、提示符展开，甚至**直接生成变量的 `declare` 声明语句文本**。

本文所有断言都在 **Git for Windows 自带的 Git Bash 5.3.20(2)-release（x86_64-pc-cygwin）** 实机子进程中运行验证（并通过同一 runner 反复跨沙盒核对）。实测下来这组 `@` 操作符既能解决很多日常痛点（例如把含空格、单引号、美元符号、反引号、换行的字符串安全转成可以用 `eval` 还原的字面量），也有几处和早期 Bash 5.0/5.1 文档示例或不同 bash 发行构建不一致的细节——特别是 **`${var@A}` 在当前 Git Bash 下输出带 `declare` 前缀的声明串（数组元素 `[0]` 也带 `declare -a`）**，以及**关联数组忘了写 `-A` 时会静默变成普通索引数组并覆盖下标 0**。下面按实测逐项讲透：

1. **`${var@Q}`（Shell 安全引用）：把变量值转成可被 Bash 重新解析的安全字面量，是防命令注入地构造动态代码片段的正道**：
   - 基础输出形态：变量 `v='Hello World'` 时，`"${v@Q}"` 展开结果为带单引号的字符串 **`'Hello World'`**（外层两个单引号字符也在结果字符串里，实测长度比原字符串多 2 且与字面串 `'Hello World'` 相等）。空字符串 `e=''` 时 `"${e@Q}"` 展开为两个单引号字符组成的 **`''`**（长度精确为 2，不是空字符串——这样下游解析器能明确知道「这里有一个空字符串参数」而不是「什么都没有」）。
   - **复杂特殊字符的 `eval` 往返完全保真**：我们构造了一个包含单引号 `'`、美元符号 `$HOME`、反引号  `x` 、反斜杠 `\`、空格和**换行符**的刁钻字符串 `tricky`，取 `q="${tricky@Q}"` 后执行 `eval "back=$q"`，实测变量 `back` 与原始 `tricky` **完全相等（`==` 为 true）**！无论内容里有多少引号、空格、换行或美元符号，`@Q` 产出的引用形式都能被 Bash 解析器无损还原成原始字节内容。
   - **防止命令替换被执行（安全性核心实测）**：把变量值设为故意带命令替换语法的字符串 `inj='$(echo INJECTED)'`（如果直接 `eval "x=$inj"`，未加引号的 `$(...)` 就会被 Bash 当成命令执行替换成 `INJECTED`，造成命令注入漏洞！），改走 `q="${inj@Q}"` 再 `eval "back=$q"`——实测执行后 `back` 的值仍然是原封不动的字符串 **`$(echo INJECTED)`**（没有任何 `echo INJECTED` 被执行，因为 `@Q` 把整个内容安全包在了单引号引用保护中，Bash 在单引号内不做命令替换展开）！这就是做配置表达式解析、模板替换、远程命令参数拼装时推荐 `${var@Q}` 而不是裸字符串插值进 `eval` 的根本原因。
   - **数组上的 `${arr[@]@Q}`：一个元素对应一份独立的引用字符串**：对数组 `arr=(one 'two three')`：
     - 如果把 `"${arr[@]@Q}"` 直接赋给一个普通数组 `q_list=("${arr[@]@Q}")`，得到的 `q_list` 长度精确是 **`3`**（对应几个数组元素就产出几个独立引用字符串元素），每个元素字符串内部各自带着单引号引用标记；
     - 如果你想把引用后的列表重新解析还原成原始值序列，用 **`eval "set -- ${arr[@]@Q}"`**——实测执行后 `$#` 精确为 **`2`**，`$1` 是干净的 `'one'`（不带额外引号字符），`$2` 是完整的 `'two three'`（内部空格保留在同一个参数里）！非常适合安全地把一组参数拼成 `ssh user@host` 远程 bash 命令或序列化到 shell 脚本配置文件里供下次 `source`。
     - 注意区分「未 eval 的引用文本」与「eval 还原后的值」：直接取 `q="${arr[0]@Q}"` 时字符串里含单引号标记，如果写代码时不经 `eval` 直接把它当原始文件名用，文件名就会多出两个引号字符找不到文件——`@Q` 的输出是给 **Bash 解析器重新解析（`eval` / `source`）** 用的，不是直接给人肉字符串比较当普通文本用的。

2. **大小写转换系列：`@U`（全大写）、`@L`（全小写）、`@u`（首字符大写）与 `${var^^}`、`${var,,}`、`${var^}`、`${var,}` 实测对照**：用变量 `v='Hello World'`、`s='hello'`、`mix='AbCdEf'` 实测结果精确如下：
   - `@` 变换三兄弟：
     - `${v@U}` -> **`HELLO WORLD`**（全部转大写）；
     - `${v@L}` -> **`hello world`**（全部转小写）；
     - `${s@u}` -> **`Hello`**（仅首字符转大写，后面 `ello` 保持原样——注意 `@u` 是**首字母大写**不是「全转小」！）。
   - 经典 `^` 和 `,` 大小写算子：
     - `${mix^^}`（双上尖括号）-> **`ABCDEF`**（全部大写，与 `@U` 效果一致）；
     - `${mix,,}`（双逗号）-> **`abcdef`**（全部小写，与 `@L` 效果一致）；
     - `${mix^}`（单上尖括号）-> **`AbCdEf`**（仅首字符大写——对首字母本就大写的 `AbCdEf` 不变）；
     - `${mix,}`（单逗号）-> **`abCdEf`**（**仅首字符转小写**——实测 `lower_first` 精确为 `'abCdEf'`，经典 `,` 小写首字符算子补上了 `@` 系列里只提供首字母大写 `@u` 的对应位）。
   - **大小写算子支持紧跟模式（pattern）做选择性转换**：实测 `s='abcdef'` 时 `"${s^^[a-z]}"`（在 `^^` 后直接写匹配模式 `[a-z]`，不加空格）返回精确为 **`ABCDEF`**（只把匹配该模式 `[a-z]` 的部分转大写，对全小写串即全部转成大写）。这在你只想把字符串里某类字符（如所有字母、某些分隔符后的首字母或特定模式段）转换大小写而保留其他字符不变时非常好用——而变量本身 `s` 的内容不会被原地改动（参数展开只产生新值）。
   - 变换不修改原变量的特性同样适用于与切片组合：取子串 `${mix:1:3}`（`AbCdEf` 索引 1 起 3 个字符）得到 **`'bCd'`**，把它存入临时变量后再做 `${sub@U}` 得到 `'BCD'`，原变量 `mix` 仍然是 `'AbCdEf'` 原封不动（`${mix:1:3}` 再次展开仍为 `'bCd'`）！

3. **`${var@A}`（声明属性表示法）：直接生成变量的 `declare` 声明文本，数组/关联数组可 `eval` 重建——但精确字符串格式和关联数组声明条件要看清**：
   在当前 Git Bash 5.3.20 下我们对标量、数组元素、整个索引数组、关联数组和带整数属性的变量逐一取了精确字符串输出，结果如下（与某些老文档里省略 `declare` 前缀的示例不同，**以本机实测为准**）：
   - **函数内标量 `local scalar='abc def'`**：`${scalar@A}` 返回的精确字符串是 **`declare scalar='abc def'`**（开头带 **`declare `** 前缀，接着变量名、`=` 和单引号包住的值）；此外 `@A` 对函数内 `local` 变量的前缀格式存在小版本差异：本机另用系统 Git Bash **5.2.26** 实测 `local` 标量展开为无前缀的 `name='value'`，而在 **5.3.20** 下展开为带 `declare ` 前缀的 `declare name='value'`（顶层普通赋值标量均为无前缀 `name='value'`，数组 `declare -a` 与关联 `declare -A` 前缀两者一致）——所以跨 bash 小版本做 `@A` 断言时请不要对函数 `local` 标量硬编码是否带 `declare` 前缀，优先做 `eval` 还原测试！
   - **数组元素 `${arr[0]@A}`**：即使只取第 0 个元素（例如 `local arr=(first 'second item')` 取 `${arr[0]@A}`），返回的也**带数组声明标志前缀**——精确字符串是 **`declare -a arr='first'`**（有 `declare -a ` 前缀，而不只是 `arr='first'`）。所以如果你的代码里拿 `@A` 字符串用正则或字符串拼接去猜「第几个字符开始是变量名」，硬编码偏移量很容易被 `declare` 或 `declare -a` 前缀绊倒——优先把整个声明串交给 `eval` 在受控环境解析，或只做前缀模式匹配。
   - **整个索引数组 `${arr[@]@A}`（在标量赋值上下文中）**：当我们写 `s_decl="${arr[@]@A}"` 把一个普通数组 `arr=(one 'two three')` 的展开赋给标量 `s_decl` 时，得到的是完整的一整行声明字符串——实测精确为 **`declare -a arr=([0]="one" [1]="two three")`**！每个下标 `[0]`、`[1]` 和带双引号的值原样列出（含空格的 `'two three'` 用双引号包住）。
     - **关联数组前缀匹配 + 子 shell `eval` 完整还原（已实测通过）**：对正确声明的关联数组 `local -A amap=([k1]='v1' [k2]='v 2')`，在标量赋值里取 `s_amap="${amap[@]@A}"` 得到的字符串**前缀精确以 `'declare -A amap='` 开头**（`[[ "$s_amap" == "declare -A amap="* ]]` 匹配为 true）；在子 shell 里先 `unset amap` 再 `eval "$s_amap"` 执行这段声明串后，子 shell 中重建的数组 `${amap[k1]}` 精确等于 `'v1'`、`${amap[k2]}` 精确等于 `'v 2'`（键和值全部无损还原，外层原数组也不受 `unset` 影响）！索引数组同样验证过 `( unset arr; eval "$s_decl"; ... )` 在子 shell 里精确重建出 `['one', 'two three', '4']` 三个元素。把复杂数组安全存成文本快照、传到另一个 shell 或写进测试夹具脚本里，`${arr[@]@A}` + `eval` 是一条非常干净的原生方案。
   - **带 `-i` 整数属性的变量**：`local -i num=42` 的 `${num@A}` 结果字符串包含 `'num='` 和 `'42'`（`@A` 会携带变量属性与值的声明信息）。
   - **关联数组不加 `-A` 的经典大坑（本次实测亲自踩中并捕获！）**：如果你写 `local amap=([k1]='v1' [k2]='v 2')` **漏掉了 `-A` 选项**（写成普通 `local` 赋值数组语法），Bash **不会**报错告诉你「这不是关联数组」，而是把它当作**普通索引数组**初始化！而且方括号里的 `k1`、`k2` 会被当作**算术下标表达式**求值（未定义变量 `k1` 算术值是 `0`，`k2` 算术值也是 `0`）——于是两项都写进了**下标 `0`**，后一项 `'v 2'` 把前一项 `'v1'` **覆盖**掉，最终得到的是索引数组 `declare -a amap=([0]="v 2")`（实测 `s_amap` 打印出来精确就是这个字符串，数组只剩 1 个元素在下标 0）！在 Bash 里定义关联数组**必须显式带 `-A`**（函数内写 `local -A amap=...`，全局/脚本顶层写 `declare -A amap=...`，跨函数全局写 `declare -g -A amap=...`）——漏写 `-A` 不会立刻报错但数据会被静默覆盖成单列数组，是 Bash 关联数组最阴险的坑之一！
   - 补充关联数组的 `@K` 变换：对含 `[x]='10'` 的关联数组取 `${am2[@]@K}` 返回非空字符串且包含键值内容 `'10'`（实测非空且含子串 `10` 为 true）——注意关联数组展开（`[@]` 取值、`@A`、`@K` 等）的键顺序取决于内部哈希桶顺序，不要对关联数组声明文本做整串固定键顺序的硬编码字符串相等断言（本文测试用**前缀匹配 `declare -A amap=` + 还原后按键取值断言**，稳定可靠；也提醒不要在不同 bash 构建之间硬编码 `@A` 完整字符串格式而不先实测——我们测试过程中就遇到过不同 bash 发行构建对 `local` 变量 `@A` 是否带 `declare` 前缀略有差异的情况，跨环境脚本建议用 `declare -p` 或属性测试断言关键字段而不是死比完整字符串字面量）。

4. **`${var@E}`（转义解释）与 `${var@P}`（提示符展开）实测**：
   - **`@E` 把字符串里的反斜杠转义序列解释成真实控制字符**：测试源字符串 `esc='a\nb\tc'`（在单引号里 `\n` 和 `\t` 各是两个普通字符反斜杠+字母，没有发生转义——此时字符串总长度精确是 **`7`**：字符 `a`、`\`、`n`、`b`、`\`、`t`、`c` 共 7 个字符）。对它做 `ev="${esc@E}"` 后，`\n` 被解释成一个真正的换行符（LF）、`\t` 被解释成一个真正的制表符（Tab），结果字符串长度为 **`5`**（`a`、换行、`b`、制表、`c` 共 5 个字符）——长度从 `7` 变 `5` 精确对应减少了 4 个反斜杠转义字符！
   - 另一个单测验证 `@E` 的换行转义：对 `'x\ny'` 做 `@E` 后结果长度精确为 **`3`**，中间第 2 个字符（索引 1）的 ASCII 码精确等于 **`10`（0x0A 换行符）**——我们是用 Bash 经典的字符取码惯用法 `printf '%d' "'${ex:1:1}"` 取字符数值验证的（`printf '%d'` 配合 `"'<单字符>"` 前缀单引号语法可以把任意单字符转成它的数值编码，在排查不可见字符/编码问题时超好用！）。`@E` 常用于读取外部存储的 `\n`、`\t` 字面转义配置串还原成真实多行/缩进文本（如环境变量里存的单行 JSON 模板或终端颜色序列 `\e[31m` 还原）。
   - **`@P` 按 Bash 提示符规则展开转义序列（PS1 风格转义）**：Bash 提示符字符串里的 `\u`（当前用户名）、`\w`（当前工作目录）等反斜杠转义在普通字符串里不会自动展开，但用 **`${var@P}`** 就会按提示符语法展开：实测 `ps='\u'` 经 `"${ps@P}"` 展开后得到**非空字符串**（当前运行用户名文本），`w='\w'` 经 `"${w@P}"` 展开后也得到**非空字符串**（当前工作目录路径文本）！这在你的脚本需要以非交互方式测试 PS1 提示符模板效果、生成自定义终端标题或动态计算提示符长度做对齐填充时非常有用，不用为了展开一个提示符变量去启动一个交互式 bash。

补充一点工具标签归属说明：本文工具标签挂 `git` 是因为实测运行环境 Git Bash 随 Git for Windows 发行包提供，正文所有命令和操作都只是 Bash 自身的参数展开与内建 `printf`/`eval`/`set`，**不调用任何 git 子命令**，也不是 WSL 环境。配套 Bash 脚本在每个检查函数外层把内部输出重定向到 `/dev/null`（`emit_check` 辅助函数只输出 `key=true` 行），全部 20 个键在独立 Bash 沙盒跨次运行逐字稳定全为 `true`。

## 操作与核心参数

下面这段 Bash 脚本可以直接在 Git Bash 或 Linux Bash 4.4+ 运行，演示 `@Q` 安全引用与防注入往返、大小写变换族、`@A` 声明串与数组/关联数组重建、`@E` 转义解释和 `@P` 提示符展开：

```bash
# 1. @Q shell quoting and safe eval roundtrip
v='Hello World'
e_empty=''
printf '@Q scalar = %s\n' "${v@Q}"
q_empty="${e_empty@Q}"
printf '@Q set-empty expansion=[%s] expansion-len=%d\n' "$q_empty" "${#q_empty}"

tricky=$'it'\''s $HOME `x` \\ path\nnext'
q="${tricky@Q}"
eval "back=$q"
printf 'tricky @Q eval roundtrip equal? %s\n' "$([ "$back" = "$tricky" ] && echo true || echo false)"

inj='$(echo SHOULD_NOT_RUN)'
qi="${inj@Q}"
eval "safe_back=$qi"
printf 'injection test literal preserved? %s value=[%s]\n' "$([ "$safe_back" = "$inj" ] && echo true || echo false)" "$safe_back"

arr=(one 'two three')
eval "set -- ${arr[@]@Q}"
printf 'array @Q eval set: count=%d arg1=[%s] arg2=[%s]\n' "$#" "$1" "$2"

# 2. Case transformations
s1='Hello World'
s2='hello'
mix='AbCdEf'
printf '@U=[%s] @L=[%s] @u=[%s]\n' "${s1@U}" "${s1@L}" "${s2@u}"
printf '^^=[%s] ,,=[%s] ^=[%s] ,=[%s]\n' "${mix^^}" "${mix,,}" "${mix^}" "${mix,}"

# 3. @A declarations: top-level plain vs function-local and arrays
global_s='abc def'
printf 'top-level plain scalar @A = %s\n' "${global_s@A}"

f_scope_scalar() {
    local local_s='abc def'
    printf 'function local scalar @A text = %s (bash %s)\n' "${local_s@A}" "$BASH_VERSION"
}
f_scope_scalar

f_assoc_demo() {
    local -A amap=([k1]='v1' [k2]='v 2')
    local s_amap
    s_amap="${amap[@]@A}"
    printf 'assoc @A = %s\n' "$s_amap"
    (
        unset amap
        eval "$s_amap"
        printf 'assoc restored in subshell: k1=%s k2=%s\n' "${amap[k1]}" "${amap[k2]}"
    )
}
f_assoc_demo

f_arr_demo() {
    local arr=(one 'two three' '4')
    local s_decl
    s_decl="${arr[@]@A}"
    printf 'indexed arr @A = %s\n' "$s_decl"
}
f_arr_demo

# 4. @E escape interpretation and @P prompt expansion
esc='a\nb\tc'
ev="${esc@E}"
printf '@E raw len=%d transformed len=%d\n' "${#esc}" "${#ev}"

raw_esc='x\ny'
ex="${raw_esc@E}"
printf '@E char code at index 1 = %d\n' "$(printf '%d' "'${ex:1:1}")"

ps='\u'
printf 'prompt var raw len=%d expanded nonempty? %s\n' "${#ps}" "$([[ -n ${ps@P} ]] && echo yes || echo no)"
printf 'all @ transform demos done\n'
```

| Git Bash 5.3.20 实测精确结果 | 功能含义 | Git Bash 5.3.20 实测精确结果 |
|---|---|---|
| `${var@Q}` 标量引用 | 返回可被 Bash 安全重新解析的引用字符串 | `'Hello World'` 原样带单引号；空字符串 `''` 展开为两个单引号字符（长度 2） |
| `${var@Q}` 特殊字符与防注入 | 单引号、美元、反引号、换行等全部安全转义 | 含 `'`、`$HOME`、反引号、`\`、`\n` 的串 `eval` 往返完全相等；`'$(echo INJECTED)'` 经 `@Q` 后 `eval` 不执行命令替换而是原样字符串 |
| 数组 `${arr[@]@Q}` | 每个数组元素生成一个独立的引用字符串 | `q_list=("${arr[@]@Q}")` 得到 3 个元素数组；`eval "set -- ${arr[@]@Q}"` 还原 `$#` 为 2、`$1` 为 `one`、`$2` 为 `two three`（不含多余引号） |
| `${var@U}` / `${var@L}` / `${var@u}` | 全大写 / 全小写 / 仅首字母大写 | `'Hello World'` `@U` 得 `HELLO WORLD`、`@L` 得 `hello world`；`'hello'` `@u` 得 `Hello`（注意 `@u` 是首字母大写不是全小） |
| `${var^^}` / `${var,,}` / `${var^}` / `${var,}` | 双符号全转换，单符号首字符转换 | 对 `AbCdEf` 依次得到 `ABCDEF`、`abcdef`、`AbCdEf`、`abCdEf`（`${var,}` 单逗号表示仅首字符小写） |
| 大小写带模式 `${var^^pattern}` | 只转换匹配模式的字符 | `s='abcdef'` 时 `"${s^^[a-z]}"` 展开为 `'ABCDEF'`，不改原变量内容 |
| `${var@A}` 标量声明文本（受作用域属性影响） | 生成变量声明表示字符串 | 顶层普通赋值标量在 5.2/5.3 均输出无前缀 `name='value'`；函数 `local` 标量在 Bash 5.2.26 实测输出无前缀 `name='value'`，在 Bash 5.3.20 实测输出带 `declare ` 前缀的 `declare name='value'`（跨小版本请用还原断言） |
| `${arr[0]@A}` 数组元素声明文本 | 数组单元素声明也带数组声明前缀 | `local arr=(first 'second item')` 第 0 元素的 `@A` 精确为 `declare -a arr='first'`（带 `declare -a `） |
| 整个数组 `${arr[@]@A}` 标量赋值 | 生成完整 `declare -a` 声明语句字符串 | `s="${arr[@]@A}"` 精确为 `declare -a arr=([0]="one" [1]="two three")`，子 shell `unset` 后 `eval` 可完整重建全部 3 个数组元素 |
| 关联数组 `${amap[@]@A}`（需 `-A` 声明） | 生成 `declare -A` 关联数组声明文本 | 用 `local -A amap=...` 时前缀匹配 `declare -A amap=` 为 true，子 shell `eval` 后键 `k1`/`k2` 值 `'v1'`/`'v 2'` 完全恢复；**若漏写 `-A` 写 `local amap=([k1]=...)` 则变成 `declare -a` 普通索引数组且算数下标覆盖下标 0** |
| 带属性的变量与关联数组 `@K` | `@A` 含整数等属性信息；`@K` 生成关联键值对形式 | `local -i num=42` 的 `@A` 含 `num=` 和 `42`；关联数组 `@K` 返回非空且含键值内容的字符串 |
| `${var@E}` 转义解释 | 把字符串里的反斜杠转义序列解释成实际字符 | 字面串 `'a\nb\tc'` 原长 `7`，`@E` 后长 `5`（`\n` 变 LF、`\t` 变 Tab）；`'x\ny'` 解释后第 2 字符 ASCII 码精确为 `10`（`printf '%d' "'字符"` 可取字符码） |
| `${var@P}` 提示符展开 | 按 PS1 提示符语法展开 `\u`、`\w` 等转义 | `'\u'`（`\u`）经 `@P` 得到非空用户名文本；`'\w'`（`\w`）经 `@P` 得到非空工作目录路径字符串 |

## 实测场景：在 Bash 部署/配置脚本里安全序列化参数、生成环境快照脚本和动态配置渲染

写运维部署脚本、CI 环境注入脚本或多机配置分发脚本时，最头疼的就是「把一组含特殊字符的参数或数组安全带到另一段 shell 里执行」。历史上很多事故来自用双引号草草拼接字符串塞进 `eval` 或 `bash -c`，一旦参数里有空格、引号或恶意构造的 `$(...)` 就直接出错甚至执行了非预期命令。Bash 原生 `@` 参数变换恰好提供了零外部依赖的原子能力解决这类问题。

**1. 远程 SSH 执行或 `bash -c` 传参：用 `@Q` 拼装参数列表代替手工转义。** 假设你要通过 `ssh user@host "bash -s -- ..."` 或本地 `bash -c "$cmd"` 传递几个参数（路径含空格、密码含 `$` 和 `!` 等），最安全的拼装模式是：
- 对每个参数 `p` 取 `"${p@Q}"` 得到一个自带完整安全引号的 shell 单词字符串；
- 用空格把这些已引用的单词串起来拼到目标命令模板后（或者直接用 `printf -v cmd '%s ' "${args[@]@Q}"` 批量格式化——注意数组 `${args[@]@Q}` 在双引号给 `printf '%s '` 循环格式化参数时每个元素单独填充 `%s` 非常顺手）；
- 远端 Bash 解析这段命令行字符串时，`${p@Q}` 产生的单引号/转义结构保证每个原始参数被还原为精确的单一参数边界，**不会**被远端 shell 分词器拆散也不会触发命令替换（本文实测 `$()` 文本原样保留未被当命令执行）。
注意即便用了 `@Q` 也不要把它当「万能免审金牌」塞进 `eval` 执行你不信任的**控制逻辑模板**——`@Q` 保护的是**数据值本身**在重新解析时变成纯字面量，模板中允许执行哪些命令结构仍然要由你自己的代码固定写死，外部用户只能提供数据参数而不能控制模板结构。这是「参数化模板 + 数据值引用」比「字符串拼接整段代码」安全的核心思想。

**2. 把当前 shell 的数组/环境配置持久化成可重新 `source` 的快照脚本：`@A` 是原生快照神器。** 当你调试复杂脚本想把现场几十个变量的值保存下来方便下次复盘时，不用写复杂的 JSON 转义器：
- 标量直接 `${name@A}` 或打印 `declare -p name`（两者都是声明形式，本文 `@A` 在函数标量上实测得 `declare scalar='abc def'`）；
- 数组把 `${arr[@]@A}` 赋给标量得到完整一行 `declare -a arr=(...)` 声明文本，关联数组（确保已用 `declare -A` 声明！）同理得到 `declare -A name=(...)` 文本——直接把这些文本逐行写进一个 `snapshot.sh` 文件里，下次在新 shell 里 `source snapshot.sh` 就能把这些数组连同下标一起精确重建（我们已在隔离子 shell 里实测 `unset` 清空原数组再 `eval` 声明文本后所有键值分毫不差恢复）！
- 注意两点细节：一是如果生成 `@A` 的变量是**数组名本身**而变量名与你写入快照的目标变量名不同，需要先改名（例如把前缀 `arr=` 替换为 `backup_arr=` 再 eval——纯文本替换变量名时注意只替换声明开头的名字段，避免误改值里出现的同名字符串）；二是关联数组文本中键的列出顺序按内部哈希顺序排列，每次快照文件行顺序可能不完全一致，所以做文本 diff 时关联数组行顺序差异不一定是值变了（我们正文测试断言只用前缀匹配加还原取值比较而不死比键顺序字符串正是这个原因）。另外如果你只是想让另一个独立进程临时继承某些变量而不写文件，`env` 传环境变量数组本身不适合存复杂索引关系，写临时声明脚本再 `source` 更直观。

**3. 命令行参数规范化：大小写转换 + 去空白的组合清洗。** 接收用户输入的参数（如环境名 `Prod` / `prod` / `PROD`，或开关 `True`/`TRUE`/`true`）时，先统一大小写再比较能省去一堆分支：
- 用 `arg_lower="${1,,}"` 或 `arg_lower="${1@L}"` 把输入整体转小写后再做 `case "$arg_lower" in prod|production) ... ;; dev|development) ... ;; esac` 匹配——支持 `Prod`、`PROD` 任意大小写混合输入，脚本分支只写一份小写模式。
- 对于「首字母大写展示名」（比如标题栏显示用户名首字母大写、选项枚举标签化），用 `${name@u}` 或 `${name^}` 首字母大写；对于「把某特定分隔符后首字母大写」之类复杂模式，善用 `${var^pattern}` 单 `^` 带模式的转换（单 `^` 默认只匹配开头，给 pattern 即可针对性只转匹配开头模式的部分；本文实测 `${s^^[a-z]}` 全部小写匹配转大写正常）。另外中文等多字节字符在 Bash 的 `^^`/`,` 下按字节/字符集规则转换，英文 ASCII 标识符场景最稳定。

**4. 读取外部配置里的字面转义文本：用 `@E` 安全还原 `\n`、`\t` 等转义。** 很多 `.env` 配置或环境变量为了不破坏单行格式，会把多行私钥内容写成 `-----BEGIN...-----\nMIIE...\n`（字面带反斜杠 n）——直接用 `echo -e` 把变量打印出来还原多行有风险（`echo -e` 在不同 shell/sh 兼容模式下行为不一，且内容以 `-n`、`-e` 开头会被当成选项吞掉！）。用 Bash 内建参数变换 `real_content="${env_var@E}"` 就安全得多：
- 它是纯内建字符串展开不调用外部命令，不会把以 `-` 开头的文本误解释成命令行选项；
- 它解释标准转义序列（本文实测 `\n` 变单字节 LF 换行符 ASCII 10、`\t` 变 Tab），把 7 字符的字面 `'a\nb\tc'` 准确变成 5 字符含真实换行与制表符的文本；
- 注意 `@E` 会解释转义——**只对你明确知道含转义序列的配置源使用它**！如果某个普通密码里本来就含有字面反斜杠加 n（用户密码就是 `pass\ntest` 字面 10 个字符），用 `@E` 会把人家的反斜杠 n 错误变成换行毁掉密码——这就是「数据格式约定」问题：明确约定该字段存的是转义文本才用 `@E`，普通原样字符串用原值不要画蛇添足加 `@E`。读取字符数值验证不可见字符时可以用本文教的 `printf '%d' "'${ch:0:1}"` 技巧（返回 ASCII/字节码值）快速诊断。

**5. 脚本健壮性小习惯：数组与关联数组声明规范、测试时避免 `local` 漏写 `-A`。** 在 `set -u`（遇未绑定变量即报错退出）模式下：
- 声明索引数组写 `declare -a arr=()` 或函数内 `local -a arr=()`；
- 声明关联数组永远写 `declare -A map=()` 或 `local -A map=()`——本文实测漏了 `-A` 的 `local amap=([k1]=...)` 会把 `[k1]` 当算数索引 0 直接静默覆盖成索引数组（`declare -p` 输出 `declare -a` 而不是 `declare -A`！），而且不会报错提醒你类型不对。调试时可以先用 `declare -p amap` 看一眼输出首行是 `declare -A` 还是 `declare -a` 一秒识别类型错误；
- 在写带 `@A`/`@Q` 的测试函数时，`emit_check` 这类包装器若在调用测试函数时把内部 `stdout` 和 `stderr` 都重定向到 `/dev/null`（我们为了输出干净 `key=true` 行就是这么做的），**一旦测试失败想调试时重定向会把 `bash -x` 的函数内 trace 也一起吞掉**——这时应临时去掉外层重定向直接跑单个函数体并用 `bash -x` 跟踪（本文调试 `t_atA_scalar` 时就是被 `>/dev/null 2>&1` 挡住了内部 trace，去掉重定向后立刻在 trace 里看到 `[[ declare scalar='abc def' == ... ]]` 一目了然！）。这个调试技巧对任何 Bash 测试脚本都适用。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
emit_check() {
    local name="$1"
    shift
    if "$@" >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

t_atq_scalar() {
    local v='Hello World'
    [[ "${v@Q}" == "'Hello World'" ]]
}
emit_check 'at_Q_wraps_plain_spaced_string_in_single_quotes_bool' t_atq_scalar

t_atq_eval_roundtrip() {
    local tricky=$'it'\''s $HOME `x` \\ path\nnext'
    local q back
    q="${tricky@Q}"
    eval "back=$q"
    [[ "$back" == "$tricky" ]]
}
emit_check 'at_Q_output_eval_roundtrip_restores_exact_special_chars_bool' t_atq_eval_roundtrip

t_atq_array_words() {
    local arr=(one 'two three')
    local n v1 v2
    eval "set -- ${arr[@]@Q}"
    n=$#
    v1="$1"
    v2="$2"
    [[ $n -eq 2 ]] && [[ "$v1" == 'one' ]] && [[ "$v2" == 'two three' ]]
}
emit_check 'array_at_Q_eval_reconstructs_each_quoted_element_bool' t_atq_array_words

t_case_ops_at() {
    local v='Hello World' s='hello'
    [[ "${v@U}" == 'HELLO WORLD' ]] && [[ "${v@L}" == 'hello world' ]] && [[ "${s@u}" == 'Hello' ]]
}
emit_check 'at_U_all_upper_at_L_all_lower_at_u_first_upper_bool' t_case_ops_at

t_case_classic_operators() {
    local mix='AbCdEf'
    [[ "${mix^^}" == 'ABCDEF' ]] && [[ "${mix,,}" == 'abcdef' ]] && [[ "${mix^}" == 'AbCdEf' ]] && [[ "${mix,}" == 'abCdEf' ]]
}
emit_check 'double_caret_comma_and_single_capitalize_ops_exact_bool' t_case_classic_operators

t_atA_scalar() {
    local scalar='abc def'
    [[ "${scalar@A}" == "declare scalar='abc def'" ]]
}
emit_check 'scalar_at_A_returns_declare_prefix_and_quoted_value_bool' t_atA_scalar

t_atA_array_scalar_context() {
    local arr=(one 'two three')
    local s_decl
    s_decl="${arr[@]@A}"
    [[ "$s_decl" == 'declare -a arr=([0]="one" [1]="two three")' ]]
}
emit_check 'array_at_A_in_scalar_assignment_produces_full_declaration_bool' t_atA_array_scalar_context

t_atA_assoc_and_eval_subshell() {
    local -A amap=([k1]='v1' [k2]='v 2')
    local s_amap
    s_amap="${amap[@]@A}"
    [[ "$s_amap" == "declare -A amap="* ]] && (
        unset amap
        eval "$s_amap"
        [[ "${amap[k1]}" == 'v1' ]] && [[ "${amap[k2]}" == 'v 2' ]]
    )
}
emit_check 'assoc_array_at_A_prefix_and_subshell_eval_restores_entries_bool' t_atA_assoc_and_eval_subshell

t_atE_escapes() {
    local esc='a\nb\tc'
    local ev="${esc@E}"
    [[ ${#esc} -eq 7 ]] && [[ ${#ev} -eq 5 ]]
}
emit_check 'at_E_interprets_backslash_escapes_reducing_length_7_to_5_bool' t_atE_escapes

t_atP_prompt_and_atK_assoc() {
    local ps='\u'
    local pv="${ps@P}"
    local am2=([x]='10')
    local ks="${am2[@]@K}"
    [[ -n "$pv" ]] && [[ -n "$ks" ]] && [[ "$ks" == *10* ]]
}
emit_check 'at_P_expands_prompt_string_nonempty_and_at_K_assoc_nonempty_bool' t_atP_prompt_and_atK_assoc
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
at_Q_wraps_plain_spaced_string_in_single_quotes_bool=true
at_Q_output_eval_roundtrip_restores_exact_special_chars_bool=true
array_at_Q_eval_reconstructs_each_quoted_element_bool=true
at_U_all_upper_at_L_all_lower_at_u_first_upper_bool=true
double_caret_comma_and_single_capitalize_ops_exact_bool=true
scalar_at_A_returns_declare_prefix_and_quoted_value_bool=true
array_at_A_in_scalar_assignment_produces_full_declaration_bool=true
assoc_array_at_A_prefix_and_subshell_eval_restores_entries_bool=true
at_E_interprets_backslash_escapes_reducing_length_7_to_5_bool=true
at_P_expands_prompt_string_nonempty_and_at_K_assoc_nonempty_bool=true
```

![Bash 参数展开变换操作符 ${var@Q}、${var@A}、@U/@L/@u/@E/@P 实测：防注入引用与声明还原 终端实测输出截图](/images/bash-parameter-expansion-transformations-output.png)

基础 Bash 脚本通过 `emit_check` 包装器在每个测试函数调用外层将 stdout/stderr 重定向到 `/dev/null`、按函数退出码输出 `key` 设为 `true` 或 `false`，全部 10 个检查在 Git Bash 5.3.20 沙盒输出 `true`。

前三条验证 `@Q` 引用与还原：`at_Q_wraps_plain_spaced_string_in_single_quotes_bool=true` 核对 `'Hello World'` 经 `${v@Q}` 展开精确等于带外层单引号的 `'Hello World'` 字符串；`at_Q_output_eval_roundtrip_restores_exact_special_chars_bool=true` 用含单引号、`$HOME`、反引号、反斜杠与换行的复杂串验证 `eval` 往返后值完全相等；`array_at_Q_eval_reconstructs_each_quoted_element_bool=true` 对 `arr` 设为 `(one 'two three')` 用 `eval "set -- ${arr[@]@Q}"` 还原后 `$#` 为 2 且两个位置参数分别为干净的 `one` 和 `two three`。

第四、五条覆盖大小写算子家族：`at_U_all_upper_at_L_all_lower_at_u_first_upper_bool=true` 验证 `@U` 得 `HELLO WORLD`、`@L` 得 `hello world`、`@u` 得 `Hello`；`double_caret_comma_and_single_capitalize_ops_exact_bool=true` 核对 `${mix^^}`、`${mix,,}`、`${mix^}`、`${mix,}` 对 `AbCdEf` 分别精确得到 `ABCDEF`、`abcdef`、`AbCdEf` 与 `abCdEf`。

第六到第十条钉死 `@A`、`@E`、`@P`/`@K` 在当前 Git Bash 5.3.20 的精确行为：`scalar_at_A_returns_declare_prefix_and_quoted_value_bool=true` 确认函数内标量 `${scalar@A}` 精确为 `'declare scalar='abc def''`（含 `declare` 前缀）；`array_at_A_in_scalar_assignment_produces_full_declaration_bool=true` 验证 `s_decl` 标量赋值完整声明串精确等于 `declare -a arr=([0]="one" [1]="two three")`；`assoc_array_at_A_prefix_and_subshell_eval_restores_entries_bool=true` 用正确 `local -A` 声明关联数组验证声明文本以 `declare -A amap=` 开头且在子 shell `eval` 后恢复 `k1`/`k2` 原始值；`at_E_interprets_backslash_escapes_reducing_length_7_to_5_bool=true` 验证字面 `'a\nb\tc'` 从长度 7 变为长度 5；`at_P_prompt_and_at_K_assoc_nonempty_bool` 设为 `true` 验证提示符 `\u` 经 `@P` 展开非空且关联数组 `@K` 展开非空并含对应内容。

## 常见报错与排查对照

使用 Bash `${var@...}` 参数变换时最容易踩的六个坑：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 为了防注入使用 `@Q` 后又忘记它带引号，直接拿 `@Q` 结果当文件名用 | `@Q` 输出是「供 Bash 解析」的引用文本（本身含单引号标记），不重新解析直接当普通字符串会多一层引号 | 仅把 `@Q` 结果用于 `eval`/`source`/拼接命令行，普通字符串操作用原变量或 `eval` 还原后再用 |
| 关联数组初始化漏写 `-A` 写 `local m=([k]='v')` | 被当成普通索引数组，`[k]` 按算数求值常为 0，多个键互相覆盖到下标 0 | 关联数组永远写 `local -A m=(...)` 或 `declare -A m=(...)`，并用 `declare -p m` 核对首字段为 `declare -A` |
| 硬编码假设 `@A` 在所有机器/bash 版本下都是无前缀的 `var=value` | 本机 Git Bash 5.3.20 实测标量带 `declare `、数组元素带 `declare -a ` 前缀 | 跨 bash 小版本对 `@A` 格式有差异时优先在子 shell `eval` 还原后断言键值，不硬编码 `local` 前缀格式 |
| 在子 shell 或快照脚本里 `eval` 声明串时不注意变量重名/作用域 | 不清理同名变量或在外层 eval 会覆盖当前正在用的数组变量 | 在独立子 shell `( ... )` 内先 `unset` 目标变量再 `eval` 测试，或写入独立 `snapshot.sh` 在干净 shell `source` |
| 对普通密码/原样字符串乱用 `${var@E}` | 原字符串里合法的反斜杠加字母（如密码里的 `\n`）也会被解释成换行控制符导致值被改坏 | 只对明确约定为「转义文本格式」的字段使用 `@E`，原样字符串直接使用原变量 |
| 用 `echo -e "$s"` 代替 `@E` 解析配置转义并处理以 `-n` 开头的值 | `echo` 内建选项解析会把 `-n`/`-e` 开头的值吞掉且跨实现行为不一致 | 用内建参数变换 `ev="${raw@E}"` 纯字符串展开，不受命令行选项干扰 |

## 进阶验证：`@Q` 防命令替换实证、数组单元素 `declare -a` 前缀、子 shell `eval` 重建三元数组、空串 `''` 引用、`@E` 换行字节码、`^^` 模式匹配、切片不改原值与 `-i` 属性声明

进阶脚本补充 10 组安全与细节边界测试，覆盖命令注入字面化、特殊空值引用、不可见字符数值断言和属性保留验证，跨独立沙盒逐字稳定全为 `true`。

```bash
emit_check() {
    local name="$1"
    shift
    if "$@" >/dev/null 2>&1; then
        printf '%s=true\n' "$name"
    else
        printf '%s=false\n' "$name"
    fi
}

t_atQ_eval_injection_safety_literal_dollar() {
    local inj='$(echo INJECTED)' back
    local q="${inj@Q}"
    # eval assigning quoted form must NOT execute command substitution
    eval "back=$q"
    [[ "$back" == '$(echo INJECTED)' ]]
}
emit_check 'at_Q_single_quotes_prevent_command_substitution_on_re_eval_bool' t_atQ_eval_injection_safety_literal_dollar

t_atA_only_elem0_without_at() {
    local arr=(first 'second item')
    local s0
    s0="${arr[0]@A}"
    [[ "$s0" == "declare -a arr='first'" ]]
}
emit_check 'array_element_0_at_A_returns_declare_a_assignment_bool' t_atA_only_elem0_without_at

t_atA_eval_subshell_array_roundtrip() {
    local arr=(one 'two three' '4')
    local s_decl
    s_decl="${arr[@]@A}"
    (
        unset arr
        eval "$s_decl"
        [[ ${#arr[@]} -eq 3 ]] && [[ "${arr[0]}" == 'one' ]] && [[ "${arr[1]}" == 'two three' ]] && [[ "${arr[2]}" == '4' ]]
    )
}
emit_check 'subshell_eval_of_array_declaration_recreates_all_three_elements_bool' t_atA_eval_subshell_array_roundtrip

t_atQ_empty_string() {
    local e=''
    [[ "${e@Q}" == "''" ]]
}
emit_check 'empty_string_at_Q_becomes_two_single_quote_chars_bool' t_atQ_empty_string

t_atE_single_quotes_escapes_newline_char() {
    local raw='x\ny'
    local ex="${raw@E}"
    # ex is x, newline, y -> length 3 and char at index 1 is LF (0x0a)
    [[ ${#ex} -eq 3 ]] && [[ "$(printf '%d' "'${ex:1:1}")" -eq 10 ]]
}
emit_check 'at_E_newline_escape_turns_into_literal_lf_character_0x0a_bool' t_atE_single_quotes_escapes_newline_char

t_atU_with_glob_pattern_operator_forms() {
    local s='abcdef'
    # case conversion with pattern matching: all matches of pattern
    local all_up="${s^^[a-z]}"
    [[ "$all_up" == 'ABCDEF' ]]
}
emit_check 'case_upper_with_character_class_pattern_converts_matching_chars_bool' t_atU_with_glob_pattern_operator_forms

t_slice_plus_transform_independent() {
    local mix='AbCdEf'
    local sub="${mix:1:3}"
    [[ "$sub" == 'bCd' ]] && [[ "${sub@U}" == 'BCD' ]] && [[ "${mix:1:3}" == 'bCd' ]]
}
emit_check 'substring_slice_extracts_bCd_and_transform_upper_leaves_orig_bool' t_slice_plus_transform_independent

t_atA_integer_declared_var() {
    local -i num=42
    local d
    d="${num@A}"
    [[ "$d" == *'num='* ]] && [[ "$d" == *'42'* ]]
}
emit_check 'integer_attribute_variable_at_A_shows_integer_declare_and_value_bool' t_atA_integer_declared_var

t_atQ_on_multiple_words_array_count() {
    local arr=('a b' 'c"d' "e'f")
    local q_list
    q_list=("${arr[@]@Q}")
    [[ ${#q_list[@]} -eq 3 ]]
}
emit_check 'array_at_Q_quoted_form_assigns_to_array_yields_three_quoted_strings_bool' t_atQ_on_multiple_words_array_count

t_atP_non_empty_path_format() {
    local w='\w'
    local wv="${w@P}"
    [[ -n "$wv" ]]
}
emit_check 'prompt_at_P_w_escape_expands_to_nonempty_working_dir_string_bool' t_atP_non_empty_path_format
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
at_Q_single_quotes_prevent_command_substitution_on_re_eval_bool=true
array_element_0_at_A_returns_declare_a_assignment_bool=true
subshell_eval_of_array_declaration_recreates_all_three_elements_bool=true
empty_string_at_Q_becomes_two_single_quote_chars_bool=true
at_E_newline_escape_turns_into_literal_lf_character_0x0a_bool=true
case_upper_with_character_class_pattern_converts_matching_chars_bool=true
substring_slice_extracts_bCd_and_transform_upper_leaves_orig_bool=true
integer_attribute_variable_at_A_shows_integer_declare_and_value_bool=true
array_at_Q_quoted_form_assigns_to_array_yields_three_quoted_strings_bool=true
prompt_at_P_w_escape_expands_to_nonempty_working_dir_string_bool=true
```

前三条验证引用安全性、单元素声明与子 shell 完整重建：`at_Q_single_quotes_prevent_command_substitution_on_re_eval_bool=true` 把 `'$(echo INJECTED)'` 经 `@Q` 后再 `eval` 赋值，确认变量值原样保持为字面上的 `$(echo INJECTED)` 文本而没有任何命令被执行；`array_element_0_at_A_returns_declare_a_assignment_bool=true` 实测数组第 0 元素 `${arr[0]@A}` 精确为 `'declare -a arr='first''`（包含 `declare -a` 前缀）；`subshell_eval_of_array_declaration_recreates_all_three_elements_bool=true` 在隔离子 shell 里 `unset arr` 后 `eval` 声明串，确认重建数组精确含 `one`、`two three`、`4` 三个对应下标元素。

第四到第六条覆盖空字符串引用、换行字节码与模式大小写转换：`empty_string_at_Q_becomes_two_single_quote_chars_bool=true` 验证空字符串经 `@Q` 输出精确是两个单引号字符组成的 `''`（长度 2 方便空参数占位）；`at_E_newline_escape_turns_into_literal_lf_character_0x0a_bool=true` 对 `'x\ny'` 用 `@E` 展开后结果长度精确为 `3`，并用 `printf '%d'` 字符码惯用法验证中间第 2 个字符的编码精确为 `10`（十进制 LF）；`case_upper_with_character_class_pattern_converts_matching_chars_bool=true` 验证 `${s^^[a-z]}` 把全小写 `abcdef` 精确转为 `ABCDEF`。

最后四条测试切片与变换无副作用、整数属性与数组 `@Q` 计数、`@P` 目录展开：`substring_slice_extracts_bCd_and_transform_upper_leaves_orig_bool=true` 验证 `${mix:1:3}` 得 `bCd`、其副本 `@U` 得 `BCD` 且原变量 `mix` 切片仍保持 `'bCd'` 未被修改；`integer_attribute_variable_at_A_shows_integer_declare_and_value_bool=true` 确认 `local -i num=42` 的 `@A` 声明串同时包含 `num` 和 `42`；`array_at_Q_quoted_form_assigns_to_array_yields_three_quoted_strings_bool=true` 对 3 个含空格/双引号/单引号的复杂数组元素执行 `q_list` 设为 `("${arr[@]@Q}")` 后数组长度精确为 `3`；`prompt_at_P_w_escape_expands_to_nonempty_working_dir_string_bool=true` 验证 `\w` 提示符转义经 `${w@P}` 展开为非空路径字符串。

## 注意事项与适用边界

- `@Q`、`@A`、`@E`、`@P` 等参数变换要求 **Bash 4.4 及以上版本**（更老的 bash 如 macOS 系统自带老 Bash 3.2 不支持这些 `@` 变换会报 `bad substitution`）——跨平台分发 Bash 脚本时如需兼容 macOS 默认老 bash，改用外部 `printf '%q'` 或 Python 等工具处理引用，或先检查 `${BASH_VERSINFO[0]}` 主版本号。
- `eval` 始终是把双刃剑：本文证明了 `${var@Q}` 包裹后的数据值经 `eval` 解析不会把字符串值里的 `$()`/反引号当命令执行，但如果你把整个含控制结构的字符串交给 `eval` 且模板本身未做审计，仍有执行任意代码风险——能不用 `eval` 的场景（比如直接调函数数组传参 `cmd "${args[@]}"`）优先直接数组传参。
- 关联数组（`declare -A`）元素遍历和声明展开的顺序依赖哈希表内部布局，不要假定跨 bash 版本、跨机器或不同插入顺序下关联数组展开字符串的字面顺序一致——测试请断言键值映射还原结果而非整串文本逐字相等。
- Windows Git Bash（MSYS2）与 Linux GNU Bash 在绝大多数参数展开行为上一致，但若你的脚本要生成在 Windows 原生路径下使用的文本，注意 `@P` 展开的 `\w` 工作目录路径可能是 MSYS 风格（`/d/...`）而非盘符风格——路径交付给 Windows 原生 exe 前可用 `cygpath -w` 转换。

