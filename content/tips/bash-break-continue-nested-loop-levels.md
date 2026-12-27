---
title: Bash break 与 continue 层数参数轨迹、越层与非法参数实测
slug: bash-break-continue-nested-loop-levels
summary: break N 与 continue N 按层数跳转，超层静默退出码 0，非数字参数会杀子 shell
category: bash-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-08-26'
publishedAt: '2026-08-26'
tags:
- bash
- shell
- loop
- break
- posix
---

Bash 的 break 和 continue 可以带整数参数 N 指定要跨过的循环层数，用好了能省掉标志变量，用错了却会出现静默全跳出或杀掉子 shell 的情况，本文在双版本上实测讲透规律。

很多开发者写过多层嵌套循环后只知道无参 break 和内层 continue，遇到「从内层循环里一次性结束外层循环」的需求时，常写一个 found 标志变量或者 goto 风格的函数提前 return。其实 Bash 原生支持给 break 和 continue 传正整数 N：N 以当前语句所在位置为最内层第 1 层、向外逐层递增计数，break N 是「退出从里往外数第 N 层封闭循环及其内部所有循环」，而 continue N 是「跳到第 N 层封闭循环的下一次迭代开头继续执行」。注意 continue N 的 N 指的是第 N 层循环结构，不是第 N 次迭代——实测 continue 2 的外层计数循环里外层循环体跑了 3 次而不是只跑第 2 次，这个措辞误区通过轨迹字符串一眼就能看穿。

比正常用法更容易踩坑的是三类边界行为。第一类是层数写超了：在两层循环里写 break 5，Bash 既不报错也不打印警告，而是安静地跳出全部封闭循环、让循环之后的代码照常执行，子 shell 返回码还是 0。重构代码增减嵌套层数时，硬编码的数字 N 一旦写大就会无声地改变控制流。第二类是数字不合法但属于数字解析范围（0 或负数，例如 break 0）：它会往 stderr 打印 loop count out of range 错误、让循环体非正常收尾并返回状态码 1，但循环后面的成功赋值或 printf 会把整体退出码覆盖成 0——只看脚本最后的退出码会误判成功，错误痕迹只留在 stderr 里。第三类是非数字参数（例如 break abc）：它会触发 numeric argument required 错误并直接中止当前非交互 shell 进程，连循环后面的 printf 都来不及执行。如果你在顶层主脚本里直接测它而不套子 shell，整个脚本会在第一条测试处当场死掉。

本文的 basic 与 adv 脚本全部采用纯内建字符串轨迹累加，把每种跳转留下的精确字符序列直接做字符串相等断言，并用带 X 标记的外层后段代码区分 break 与 continue 的真实落点。针对非数字参数在两个 Bash 版本上退出码分别为 2（Bash 5.3.20）和 128（Git Bash 5.2.26）的差异，脚本断言统一使用「退出码非零、捕获标准输出为空、内层 stderr 文件非空」这组跨版本不变量，确保 basic 和 coreCode 在两端都稳定通过、输出逐字节一致。此外还会用补充探针实测循环外调用 break、前导零数字和正负号字符串等边缘输入，把数字校验与循环上下文校验的先后次序一并梳理清楚。

## 操作与核心参数

这段核心代码用 Bash 内建循环拼接轨迹并清理临时错误文件：演示无参 break 与 break 1 等价、break 2 与 continue 2 精确轨迹、break 5 超层静默退出、break 0 退出码被尾部语句洗成 0，以及非数字参数中止子 shell 的跨版本不变量；所有报错 stderr 均重定向到临时文件内核对，脚本自身 stderr 保持为空。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
run2() {
  b="$1"; n="$2"; tag="$3"
  ( trace=''
    for i in 1 2 3; do
      for j in 1 2 3; do
        if [ "$j" -eq 2 ]; then
          if [ -n "$n" ]; then $b "$n" 2>"$tmp/ie_$tag"; else $b 2>"$tmp/ie_$tag"; fi
        fi
        trace="${trace}${i}${j},"
      done
      trace="${trace}X${i},"
    done
    printf '%s' "$trace" ) 2>"$tmp/oe_$tag"
}
t_def=$(run2 break '' def)
t_b1=$(run2 break 1 b1)
t_b2=$(run2 break 2 b2)
t_c1=$(run2 continue 1 c1)
t_c2=$(run2 continue 2 c2)
t_over=$( ( trace=''; for i in 1 2; do for j in 1 2; do trace="${trace}${i}${j},"; break 5; done; done; trace="${trace}OUTER_AFTER,"; printf '%s' "$trace" ) 2>"$tmp/oe_over" )
r_over=$?
t_z=$( ( trace=''; for i in 1 2 3; do trace="${trace}$i"; break 0 2>"$tmp/ie_z"; trace="${trace}a"; done; trace="${trace}END"; printf '%s' "$trace" ) 2>"$tmp/oe_z" )
r_z=$?
t_a=$( ( for i in 1 2 3; do break abc 2>"$tmp/ie_a"; done; printf 'UNREACHABLE' ) 2>"$tmp/oe_a" )
r_a=$?
t_ca=$( ( for i in 1 2 3; do continue abc 2>"$tmp/ie_ca"; done; printf 'UNREACHABLE' ) 2>"$tmp/oe_ca" )
r_ca=$?
printf 'break_default=%s\n' "$t_def"
printf 'break1_equals_default=%s\n' "$([ "$t_b1" = "$t_def" ] && echo yes || echo no)"
printf 'break2_trace=%s\n' "$t_b2"
printf 'continue1_trace=%s\n' "$t_c1"
printf 'continue2_trace=%s\n' "$t_c2"
printf 'break5_over_levels=%s rc=%s err_empty=%s\n' "$t_over" "$r_over" "$([ ! -s "$tmp/oe_over" ] && echo yes || echo no)"
printf 'break0_trace=%s rc=%s inner_err=%s\n' "$t_z" "$r_z" "$([ -s "$tmp/ie_z" ] && echo yes || echo no)"
printf 'break_abc_out_empty=%s rc_nonzero=%s inner_err=%s\n' "$([ -z "$t_a" ] && echo yes || echo no)" "$([ "$r_a" -ne 0 ] && echo yes || echo no)" "$([ -s "$tmp/ie_a" ] && echo yes || echo no)"
printf 'continue_abc_out_empty=%s rc_nonzero=%s inner_err=%s\n' "$([ -z "$t_ca" ] && echo yes || echo no)" "$([ "$r_ca" -ne 0 ] && echo yes || echo no)" "$([ -s "$tmp/ie_ca" ] && echo yes || echo no)"
printf 'outer_err_all_empty=%s\n' "$([ ! -s "$tmp/oe_def" ] && [ ! -s "$tmp/oe_z" ] && [ ! -s "$tmp/oe_a" ] && [ ! -s "$tmp/oe_ca" ] && echo yes || echo no)"
```

| 实测精确轨迹与退出行为 | 目标循环层与执行位置 | 实测精确轨迹与退出行为 |
|---|---|---|
| 无参 `break` 与 `break 1` 写法 | 退出第 1 层最近封闭内层循环，落到内层循环之后 | 双层模板下精确轨迹均为 11,X1,21,X2,31,X3,，外层后段 X 标记照常执行 |
| `break 2` 一次跳出两层封闭循环写法 | 退出第 2 层封闭循环（双层模板里即外层 i 循环） | 双层模板轨迹精确为 11,，循环后语句照常执行；返回码为 0 且无 stderr |
| 无参 `continue` 与 `continue 1` | 跳到第 1 层内层循环的下一次迭代开头位置 | 双层模板精确轨迹为 11,13,X1,21,23,X2,31,33,X3,，只跳过内层 j 为 2 的后半段 |
| `continue 2` 跨层跳到外层下一轮写法 | 跳到第 2 层外层循环的下一次迭代开头，放弃本轮外层剩余部分 | 双层模板精确轨迹为 11,21,31,，内层剩余项和外层后段 X 标记全部被跳过 |
| 三层循环 `break 3` 与 `continue 3` | 第 3 层是最外层 i 循环；break 全退三层，continue 跳到外层下一轮 | break 3 轨迹停在 211 后跳到循环外；continue 3 轨迹精确为 111 空格接 211 空格 |
| 超嵌套层数 `break 5` 与 `break 4` 写法 | N 大于当前实际封闭循环层数（例如两层里写 5 或三层里写 4） | 静默跳出全部封闭循环且不报错：stderr 为空、返回码为 0、循环后代码照常执行 |
| 非正整数 `break 0` 与 `break -1` | 数字解析通过但层数小于 1 超出合法范围，打印 loop count out of range | 循环非正常终止并返回状态 1，随后尾部的成功语句把最终退出码洗成 0，stderr 非空 |
| 非数字 `break abc` 与 `continue abc` | 参数数字格式校验失败，打印 numeric argument required 致命错误 | 立即中止当前非交互子 shell：stdout 为空、stderr 非空、退出码非零（2 或 128） |

## 深嵌套循环重构前后的跳转轨迹审计

设想你接手了一段遗留的数据处理脚本，里面用三层 for 循环遍历批次、分片和记录行，内层某处写着硬编码的 break 2 和 continue 2，外层还套了一层子 shell 做临时环境封装。现在业务要求把最外面一层循环拆成两次独立调用，或者把内层循环挪进一个辅助子 shell 中执行。在这种重构里最大的风险不是语法报错，而是 Bash 的层数 N 只按「当前位置向外数第几层封闭循环」机械计算——你挪动了一层代码或增删了一层嵌套，原来的 break 2 就不再指向你以为的那一层了。更麻烦的是 Bash 对 N 超层数是静默放行的：N 写大了不会抛异常提醒开发者，只会让循环提前结束并返回成功状态 0，下游只检查脚本退出码根本发现不了漏处理数据。因此重构前第一步是建立一张可复现的「轨迹指纹」测试台：挑一组最小但包含关键分支点的固定输入（例如外层 i 取 1、2、3，内层 j 取 1、2、3，固定在内层 j 为 2 时触发跳转），在循环体跳转语句之后放记录语句 trace 拼接当前 i 和 j，在内层循环结束后、外层循环体内放标记 X 加上外层编号，最后在双层循环之外再加一个收尾标记。这四种位置缺一不可：跳转语句之后的字符能测出「当轮剩余部分有没有被跳过」，内层后的 X 标记能区分 break 1 与 continue 1（continue 1 照样走到 X，break 1 也走到 X，但两者前面记录的序列不同），而对比 break 2 与 continue 2 时看 X 是否出现就能立刻分清谁终止了外层循环、谁只是跳过当前外层这一轮去下一轮外层。把每个候选语句产生的完整轨迹字符串记下来作为黄金基准，重构后在同样测试输入上重跑比对，控制流一变轨迹立刻不同。

第二步是测试脚手架本身的安全隔离纪律，这一点做不好测试脚本自己就会先崩溃。脚本顶部必须写 set +e 严禁开启 set -e——因为测试集中包含故意触发非零状态的 break 0 和 break abc，开着 -e 外层脚本会在第一个非零返回处提前退出；同时 export 把 LC_ALL 设为 C，确保错误文本固定为英文格式。然后创建临时目录并用 trap 绑定 EXIT 清理，所有预期报错的 stderr 都显式重定向到该目录下独立命名的内层错误文件里，例如让循环里的 break 0 把 2 重定向到专属错误文件，外层子 shell 再把其余意外输出重定向到另一个外层错误文件。断言时务必核对 -s 检查的是那个真正接收了 stderr 的内层文件，而不是外层文件——只包住标准输出的文件当然大小是零，检查错文件会得出错误结论。对于 break abc、continue abc 这类会杀掉当前非交互 shell 的参数错误，每一条都必须单独放进圆括号子 shell 里运行，父 shell 只通过命令替换收集子 shell 标准输出并读取子 shell 退出码，这样即使子 shell 当场终止，父 shell 也能照常继续跑完后面所有检查并打印汇总结果。

第三步是跨版本与参数来源审查。本文所有常规轨迹与超层行为在 Bash 5.3.20 Cygwin 与 Git Bash 5.2.26 MSYS 上逐字节一致，唯一数值差异是非数字参数致命中止子 shell 时的具体退出码（前者为 2，后者为 128）。因此如果你在 CI 里写跨平台循环测试，断言退出码请写非零判断（test 加 -ne 0）而不是死磕等于 2，同时结合标准输出为空和 stderr 非空三个条件一起锁死失败类型。另外审查传入变量时确认 N 真的是十进制正整数字符串：Bash 的内建数字参数检查不接受算术表达式字符串，像带加号的 1+1 字符串、带小数的 2.0 或字母后缀的 1x 都会被当成非数字拒绝；需要先计算层数时用变量或算术扩展先算出整数再传给 break 或 continue，并尽量在循环旁写清注释标明这个 N 对应哪一层循环。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

t1=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then break; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_t1" )
r1=$?

t_b1=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then break 1; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_b1" )
r_b1=$?

t_b2=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then break 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_b2" )
r_b2=$?

t_c0=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then continue; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_c0" )
t_c1=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then continue 1; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_c1" )
rc1=$?

t_c2=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then continue 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; printf '%s' "$trace" ) 2>"$tmp/e_c2" )
rc2=$?

t_b2m=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then break 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; trace="${trace}AFTER,"; printf '%s' "$trace" ) 2>"$tmp/e_b2m" )

t_c2m=$( ( trace=''; for i in 1 2 3; do for j in 1 2 3; do if [ "$j" -eq 2 ]; then continue 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; trace="${trace}AFTER,"; printf '%s' "$trace" ) 2>"$tmp/e_c2m" )

t_3b2=$( ( trace=''; for i in 1 2 3; do for j in 1 2; do for k in 1 2; do trace="${trace}${i}${j}${k} "; if [ "$j" -eq 2 ] && [ "$k" -eq 1 ]; then break 2; fi; done; trace="${trace}endk "; done; trace="${trace}endj "; done; printf '%s' "$trace" ) 2>"$tmp/e_3b2" )
r_3b2=$?

t_o5=$( ( trace=''; for i in 1 2; do for j in 1 2; do trace="${trace}${i}${j},"; break 5; done; trace="${trace}INNER_AFTER,"; done; trace="${trace}OUTER_AFTER,"; printf '%s' "$trace" ) 2>"$tmp/e_o5" )
r_o5=$?

t_b4=$( ( trace=''; for i in 1 2 3; do for j in 1 2; do for k in 1 2; do trace="${trace}${i}${j}${k},"; break 4; done; done; done; trace="${trace}AFTER3,"; printf '%s' "$trace" ) 2>"$tmp/e_b4" )
r_b4=$?

ok1=false
[ "$t1" = '11,X1,21,X2,31,X3,' ] && [ "$r1" -eq 0 ] && [ ! -s "$tmp/e_t1" ] && ok1=true
ok2=false
[ "$t_b1" = '11,X1,21,X2,31,X3,' ] && [ "$t_b1" = "$t1" ] && [ "$r_b1" -eq 0 ] && [ ! -s "$tmp/e_b1" ] && ok2=true
ok3=false
[ "$t_b2" = '11,' ] && [ "$r_b2" -eq 0 ] && [ ! -s "$tmp/e_b2" ] && ok3=true
ok4=false
[ "$t_c0" = '11,13,X1,21,23,X2,31,33,X3,' ] && [ "$t_c1" = "$t_c0" ] && [ "$rc1" -eq 0 ] && [ ! -s "$tmp/e_c0" ] && [ ! -s "$tmp/e_c1" ] && ok4=true
ok5=false
[ "$t_c2" = '11,21,31,' ] && [ "$rc2" -eq 0 ] && [ ! -s "$tmp/e_c2" ] && ok5=true
ok6=false
[ "$t_b2m" = '11,AFTER,' ] && [ ! -s "$tmp/e_b2m" ] && ok6=true
ok7=false
[ "$t_c2m" = '11,21,31,AFTER,' ] && [ ! -s "$tmp/e_c2m" ] && ok7=true
ok8=false
[ "$t_3b2" = '111 112 endk 121 endj 211 212 endk 221 endj 311 312 endk 321 endj ' ] && [ "$r_3b2" -eq 0 ] && [ ! -s "$tmp/e_3b2" ] && ok8=true
ok9=false
[ "$t_o5" = '11,OUTER_AFTER,' ] && [ "$r_o5" -eq 0 ] && [ ! -s "$tmp/e_o5" ] && ok9=true
ok10=false
[ "$t_b4" = '111,AFTER3,' ] && [ "$r_b4" -eq 0 ] && [ ! -s "$tmp/e_b4" ] && ok10=true

all_ok=true
for v in "$ok1" "$ok2" "$ok3" "$ok4" "$ok5" "$ok6" "$ok7" "$ok8" "$ok9" "$ok10"; do
  [ "$v" = "true" ] || all_ok=false
done
[ "$all_ok" = "true" ] || exit 1

printf '%s\n' \
  'plain_break_trace_exact=true' \
  'break1_equals_plain_break=true' \
  'break2_two_levels_trace_exact=true' \
  'continue1_default_equals_explicit=true' \
  'continue2_outer_next_trace_exact=true' \
  'break2_runs_code_after_loops=true' \
  'continue2_skips_x_runs_after_loops=true' \
  'three_level_break2_middle_layer_exact=true' \
  'break_over_levels_silent_rc0_trace=true' \
  'break4_in_three_levels_silent_rc0=true'
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
plain_break_trace_exact=true
break1_equals_plain_break=true
break2_two_levels_trace_exact=true
continue1_default_equals_explicit=true
continue2_outer_next_trace_exact=true
break2_runs_code_after_loops=true
continue2_skips_x_runs_after_loops=true
three_level_break2_middle_layer_exact=true
break_over_levels_silent_rc0_trace=true
break4_in_three_levels_silent_rc0=true
```

![Bash break 与 continue 层数参数轨迹、越层与非法参数实测 终端实测输出截图](/images/bash-break-continue-nested-loop-levels-output.png)

`plain_break_trace_exact=true` 和 `break1_equals_plain_break=true` 先把最基础的等价关系与轨迹模板定下来。测试统一使用外层 i 遍历 1、2、3、内层 j 遍历 1、2、3 的双层结构：每次内层开头先判断若 j 等于 2 则执行目标跳转语句，判断之后才拼接当前两位数字加逗号的轨迹片段（形如 11、13），内层循环结束后再在外层循环体内拼接大写字母 X 加外层编号 i 和逗号作为外层后段标记。在无参 break 下，j 为 1 时记录 11 加逗号，j 为 2 时触发 break 直接结束内层循环，所以 12 没被记录、内层 j 为 3 也不执行，但紧接着内层循环之后的 X1 标记照常拼接，外层随后进入 i 为 2 和 i 为 3 重复同样过程，最终轨迹精确等于 '11,X1,21,X2,31,X3,'。第二个检查显式写 break 1，得到完全相同的字符串并且与无参 break 的输出做变量相等比较也通过，两个子 shell 返回码都是 0 且捕获 stderr 的文件大小为 0。这组对照直接证明 Bash 文档里「省略参数时默认跳出 1 层」的语义，而且 break 是结束目标循环本身，所以它会继续执行该目标循环之后的代码（这里正是外层后段的 X 标记）。

`break2_two_levels_trace_exact=true` 与 `continue1_default_equals_explicit=true` 对比了「跨两层全退」与「只跳内层当轮」的根本差别。在 break 2 检查中，外层 i 为 1、内层 j 为 1 时判断不触发，正常记录 '11,'；进入 j 为 2 后执行 break 2，一次性跳出内层 j 循环与外层 i 循环两层封闭结构——控制流直接落到双层循环全部结束之后，因此内层后面的 j 为 3 没跑、内层之后的 'X1,' 没拼接、外层后续的 i 为 2 和 i 为 3 更是整轮没进，最终捕获的字符串精确只有 3 个字符 '11,'（连一个 X 都没有），且返回码 0、stderr 文件为空。而 continue 的无参形式与显式 continue 1 都得到精确轨迹 '11,13,X1,21,23,X2,31,33,X3,' 且彼此相等：每轮外层中 j 为 1 时记录 '11,'，j 为 2 时 continue 1 只跳过内层当前这一轮迭代剩下的语句（所以 '12,' 没有出现），直接进入内层下一次迭代 j 为 3 记录 '13,'；内层循环正常结束后外层后段的 'X1,' 也照常执行。三个外层轮次合计缺了 12、22、32 三个片段，其余片段和 X 标记一个不少。

`continue2_outer_next_trace_exact=true` 和 `break2_runs_code_after_loops=true` 一起把 continue 2 的「跳过当轮外层剩余」讲清楚。先看 continue 2 的基础轨迹精确为 '11,21,31,'：外层 i 为 1 时内层 j 为 1 记录 '11,'，到 j 为 2 执行 continue 2——它的目标是往外数第 2 层封闭循环（也就是外层 for i 循环）的下一次迭代开头，于是当前外层这一轮剩余的所有内容全部被放弃：内层剩余的 j 为 3 不跑了，内层循环之后的 'X1,' 标记也被跳过，控制流直接跳到外层循环为 i 取下一个值 2 的位置开始新一轮。随后 i 为 2 记录 '21,'、j 为 2 再跳下一轮外层得到 i 为 3，最终只留下 '11,21,31,' 三个片段，没有任何 X 标记。这里专门提醒「第 2 层循环」不等于「第 2 次迭代」：轨迹里的 11、21、31 清楚显示外层 i 分别取了 1、2、3 三次值，每一轮外层迭代都开始了，只是每轮走到一半就被跳去了下一轮外层起点。第二个检查给 break 2 版本在双层循环之后额外拼接 'AFTER,' 收尾标记，实测完整轨迹精确为 '11,AFTER,'——证明 break 2 虽然跳出两层循环，但循环结构之后的正常语句不受任何影响、照样顺序执行。

`continue2_skips_x_runs_after_loops=true` 和 `three_level_break2_middle_layer_exact=true` 从落点位置进一步确认 continue 与 break 的方向差异。第一个检查给 continue 2 版本同样加上循环后的 'AFTER,' 标记，结果精确为 '11,21,31,AFTER,'：三个外层轮次的 X 标记依然一个都没执行（因为 continue 2 每轮都跳过了内层循环之后的语句），但双层循环之外的 'AFTER,' 只执行了一次——非常直观地画出 continue 2 的落点是「外层循环体的顶部下一轮迭代」，而 break 2 的落点是「外层循环结构结束之后」。第二个检查把舞台扩到三层嵌套来纠正「N 永远对应最外层」的误解：循环为 i 取 1、2、3，j 和 k 各取 1、2，在内层 k 循环体开头先拼接三位编号加空格，然后当 j 为 2 且 k 为 1 时执行 break 2，k 循环后拼 'endk '、j 循环后拼 'endj '。实测精确轨迹（末尾带一个空格）为 '111 112 endk 121 endj 211 212 endk 221 endj 311 312 endk 321 endj '。读这条轨迹最清楚：以 j 为 1 的正常轮看，k 跑完记录 '111 112' 然后拼 'endk '；到 j 为 2 时先拼 '121 ' 随即触发 break 2，跳过了本该属于 j 循环内部的 'endk ' 和剩余 k 迭代，结束的是 k 层（第 1 层）和 j 层（第 2 层），而 'endj ' 位于 j 循环之外、i 循环之内，所以 '121 endj' 照常出现，外层 i 也继续跑了 2 和 3（后面照样有 211 和 311 开头）。N 为 2 在三层嵌套里命中的正是中间那层 j 循环，位置感一下就立体了。

`break_over_levels_silent_rc0_trace=true` 和 `break4_in_three_levels_silent_rc0=true` 揭示了一个没有任何报错提示的高危重构坑。第一个测试在只有两层的循环里、第一次进入内层循环体时无条件执行 break 5（请求跳出 5 层，但实际只有 2 层封闭循环），内层循环后写 'INNER_AFTER,'、外层循环后写 'OUTER_AFTER,'。实测结果令人印象深刻：轨迹精确为 '11,OUTER_AFTER,'——刚记录第一个片段 '11,' 后，break 5 直接把实际存在的两层循环全部结束（'INNER_AFTER,' 没机会执行），随后循环外的 'OUTER_AFTER,' 正常执行；而且整个子 shell 返回码精确为 0，捕获 stderr 的文件为空（字节数为 0，连一行警告都没有）。第二个测试把场景放到三层循环里写 break 4（4 大于 3 层），第一次迭代拼接 '111,' 后直接结束全部三层循环并执行循环后的 'AFTER3,'，精确轨迹为 '111,AFTER3,'，返回码同样为 0、stderr 同样为空。这意味着 Bash 对「N 大于封闭循环层数」的处理策略是当成「退出全部循环」优雅放行而不是报错；如果重构时多写了一层循环导致层数参数对不上、或者本来就数错了层数，脚本依然绿灯通过，只能靠轨迹审查或代码评审发现。

## 常见报错与排查对照

下面这张排查表整理了多层循环使用 break N 与 continue N 时最隐蔽的八类故障现象，覆盖参数格式错误、退出码被覆盖、跨版本码值差异和子 shell 边界误判。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 报 break: 0: loop count out of range | 传给 break 或 continue 的层数是 0 或负数，小于合法下限 1 | 把层数改为大于等于 1 的正整数；脚本里检查 stderr 而不是只看循环块末尾状态码 |
| 循环里报错了但整体退出码仍是 0 | break 0 自身返回 1 并中断循环，但循环后的成功赋值或 printf 覆盖了状态码 | 单独捕获循环语句或把状态保存到变量立即判断，不要依赖后续命令执行完后的 $? |
| break abc 后整个脚本当场停止运行 | 非数字参数触发 numeric argument required 致命错误，中止非交互 shell | 测试时务必用圆括号子 shell 隔离；正式脚本确保传入参数先经数字格式校验 |
| 断言退出码等于 2 在 Git Bash 下失败 | 非数字参数中止子 shell 的退出码在 Bash 5.3 为 2，在 Git Bash 5.2 为 128 | 跨版本测试只断言退出码非零，并联合断言标准输出为空和 stderr 非空 |
| 写 break 5 后所有循环都静默没了 | N 大于实际封闭循环层数时 Bash 静默结束全部循环并返回成功码 0 | 减少 N 到真实嵌套层数，重构循环层级后逐项复核硬编码数字参数 |
| continue 2 跑出了 1、2、3 三轮开头 | continue 2 是跳到第 2 层循环的下一次迭代，不是跳到第 2 次迭代 | 理清目标是恢复外层下一轮（用 continue）还是彻底结束外层（用 break） |
| 子 shell 里写 break 2 跳不出外层循环 | break 只能在当前 shell 进程内数封闭循环层数，跨不过子 shell 边界 | 把循环放在同一 shell 层级内，或通过子 shell 退出码通知外层循环配合跳转 |
| 给 break 传 1+1 或 1x 字符串报非数字 | Bash 内建直接做数字字符串检查，不对参数字符串做算术表达式求值 | 先用变量或算术扩展计算出整数值再传入，不要传含运算符的原始字符串 |

## 三层跳转落点、退出码掩盖与子 shell 隔离实测

进阶脚本用纯内建字符串轨迹深挖更硬的机制：三层下 break 3、continue 3 与中间层 continue 2 的精确轨迹；用计数器量化 break 2 和 continue 2；验证子 shell 重置层数边界；对比 break 0 真实循环状态码与尾部语句掩盖后的退出码；在独立子 shell 里断言非数字参数的中止不变量，并实测 02、+2、-1 解析差异。

```bash
set +e
export LC_ALL=C
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

t_b3=$( ( trace=''; for i in 1 2; do for j in 1 2; do for k in 1 2; do trace="${trace}${i}${j}${k} "; if [ "$i" -eq 2 ] && [ "$j" -eq 1 ] && [ "$k" -eq 1 ]; then break 3; fi; done; trace="${trace}endj "; done; trace="${trace}endi "; done; printf '%s' "$trace" ) 2>"$tmp/e_b3" )
r_b3=$?

t_c3=$( ( trace=''; for i in 1 2; do for j in 1 2; do for k in 1 2; do trace="${trace}${i}${j}${k} "; if [ "$j" -eq 1 ] && [ "$k" -eq 1 ]; then continue 3; fi; done; trace="${trace}endk "; done; trace="${trace}endj "; done; printf '%s' "$trace" ) 2>"$tmp/e_c3" )
r_c3=$?

t_c2m3=$( ( trace=''; for i in 1 2 3; do for j in 1 2; do for k in 1 2; do trace="${trace}${i}${j}${k} "; if [ "$i" -eq 1 ] && [ "$j" -eq 1 ] && [ "$k" -eq 2 ]; then continue 2; fi; done; trace="${trace}endk "; done; trace="${trace}endj "; done; printf '%s' "$trace" ) 2>"$tmp/e_c2m3" )
r_c2m3=$?

cnt_b2=$( ( trace=''; cnt=0; for i in 1 2 3; do cnt=$((cnt + 1)); for j in 1 2 3; do if [ "$j" -eq 2 ]; then break 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; trace="${trace}DONE"; printf '%s:%s' "$cnt" "$trace" ) 2>"$tmp/e_cntb2" )
cnt_c2=$( ( trace=''; cnt=0; for i in 1 2 3; do cnt=$((cnt + 1)); for j in 1 2 3; do if [ "$j" -eq 2 ]; then continue 2; fi; trace="${trace}${i}${j},"; done; trace="${trace}X${i},"; done; trace="${trace}DONE"; printf '%s:%s' "$cnt" "$trace" ) 2>"$tmp/e_cntc2" )

t_sub=$( ( trace=''; for i in 1 2; do trace="${trace}O${i}["; inner=$( ( trace=''; for j in 1 2; do trace="${trace}$j,"; break 2; done; trace="${trace}SUB_END"; printf '%s' "$trace" ) 2>"$tmp/e_subin" ); trace="${trace}${inner}]"; done; trace="${trace}OUT_END"; printf '%s' "$trace" ) 2>"$tmp/e_subout" )

t_b0a=$( ( trace=''; for i in 1 2 3; do trace="${trace}$i"; break 0 2>"$tmp/ie_b0a"; trace="${trace}a"; done; r=$?; printf '%s' "$trace"; exit "$r" ) 2>"$tmp/oe_b0a" )
rc_b0a=$?

t_b0b=$( ( trace=''; for i in 1 2 3; do trace="${trace}$i"; break 0 2>"$tmp/ie_b0b"; trace="${trace}a"; done; r=$?; trace="${trace}END"; printf '%s' "$trace" ) 2>"$tmp/oe_b0b" )
rc_b0b=$?

t_babc=$( ( trace=''; for i in 1 2 3; do trace="${trace}$i"; break abc 2>"$tmp/ie_babc"; trace="${trace}b"; done; trace="${trace}END"; printf '%s' "$trace" ) 2>"$tmp/oe_babc" )
rc_babc=$?

t_cabc=$( ( trace=''; for i in 1 2 3; do trace="${trace}$i"; continue abc 2>"$tmp/ie_cabc"; trace="${trace}c"; done; trace="${trace}END"; printf '%s' "$trace" ) 2>"$tmp/oe_cabc" )
rc_cabc=$?

run_arg_tpl() {
  arg="$1"
  tag="$2"
  ( trace=''; for i in 1 2 3; do for j in 1 2 3; do trace="${trace}${i}${j},"; if [ "$j" -eq 2 ]; then break "$arg" 2>"$tmp/arg_ie_$tag"; fi; trace="${trace}b"; done; trace="${trace}X"; done; trace="${trace}END"; printf '%s' "$trace" ) 2>"$tmp/arg_oe_$tag"
}

t_02=$(run_arg_tpl '02' a02); rc_02=$?
t_2=$(run_arg_tpl '2' a2); rc_2=$?
t_p2=$(run_arg_tpl '+2' ap2); rc_p2=$?
t_m1=$(run_arg_tpl '-1' am1); rc_m1=$?

ok1=false
[ "$t_b3" = '111 112 endj 121 122 endj endi 211 ' ] && [ "$r_b3" -eq 0 ] && [ ! -s "$tmp/e_b3" ] && ok1=true
ok2=false
[ "$t_c3" = '111 211 ' ] && [ "$r_c3" -eq 0 ] && [ ! -s "$tmp/e_c3" ] && ok2=true
ok3=false
[ "$t_c2m3" = '111 112 121 122 endk endj 211 212 endk 221 222 endk endj 311 312 endk 321 322 endk endj ' ] && [ "$r_c2m3" -eq 0 ] && [ ! -s "$tmp/e_c2m3" ] && ok3=true
ok4=false
[ "$cnt_b2" = '1:11,DONE' ] && [ "$cnt_c2" = '3:11,21,31,DONE' ] && [ ! -s "$tmp/e_cntb2" ] && [ ! -s "$tmp/e_cntc2" ] && ok4=true
ok5=false
[ "$t_sub" = 'O1[1,SUB_END]O2[1,SUB_END]OUT_END' ] && [ ! -s "$tmp/e_subin" ] && [ ! -s "$tmp/e_subout" ] && ok5=true
ok6=false
[ "$t_b0a" = '1' ] && [ "$rc_b0a" -eq 1 ] && [ -s "$tmp/ie_b0a" ] && [ ! -s "$tmp/oe_b0a" ] && ok6=true
ok7=false
[ "$t_b0b" = '1END' ] && [ "$rc_b0b" -eq 0 ] && [ -s "$tmp/ie_b0b" ] && [ ! -s "$tmp/oe_b0b" ] && ok7=true
ok8=false
[ -z "$t_babc" ] && [ "$rc_babc" -ne 0 ] && [ -s "$tmp/ie_babc" ] && [ ! -s "$tmp/oe_babc" ] && ok8=true
ok9=false
[ -z "$t_cabc" ] && [ "$rc_cabc" -ne 0 ] && [ -s "$tmp/ie_cabc" ] && [ ! -s "$tmp/oe_cabc" ] && ok9=true
ok10=false
[ "$t_02" = '11,b12,END' ] && [ "$t_2" = '11,b12,END' ] && [ "$t_p2" = '11,b12,END' ] && [ "$t_m1" = '11,b12,END' ] && [ ! -s "$tmp/arg_ie_a02" ] && [ ! -s "$tmp/arg_ie_a2" ] && [ ! -s "$tmp/arg_ie_ap2" ] && [ -s "$tmp/arg_ie_am1" ] && [ "$rc_02" -eq 0 ] && [ "$rc_2" -eq 0 ] && [ "$rc_p2" -eq 0 ] && [ "$rc_m1" -eq 0 ] && [ ! -s "$tmp/arg_oe_a02" ] && [ ! -s "$tmp/arg_oe_am1" ] && ok10=true

all_ok=true
for v in "$ok1" "$ok2" "$ok3" "$ok4" "$ok5" "$ok6" "$ok7" "$ok8" "$ok9" "$ok10"; do
  [ "$v" = "true" ] || all_ok=false
done
[ "$all_ok" = "true" ] || exit 1

printf '%s\n' \
  'break3_three_level_trace_exact=true' \
  'continue3_three_level_trace_exact=true' \
  'continue2_middle_level_three_exact=true' \
  'break2_vs_continue2_outer_iter_counts=true' \
  'subshell_resets_loop_nesting_depth=true' \
  'break0_real_loop_rc1_skips_body_rest=true' \
  'break0_rc_masked_to_zero_by_tail=true' \
  'break_abc_subshell_abort_invariants=true' \
  'continue_abc_subshell_abort_invariants=true' \
  'break_numeric_syntax_02_plus2_neg1=true'
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
break3_three_level_trace_exact=true
continue3_three_level_trace_exact=true
continue2_middle_level_three_exact=true
break2_vs_continue2_outer_iter_counts=true
subshell_resets_loop_nesting_depth=true
break0_real_loop_rc1_skips_body_rest=true
break0_rc_masked_to_zero_by_tail=true
break_abc_subshell_abort_invariants=true
continue_abc_subshell_abort_invariants=true
break_numeric_syntax_02_plus2_neg1=true
```

`break3_three_level_trace_exact=true` 和 `continue3_three_level_trace_exact=true` 把 N 等于最外层数（三层里就是 3）时的两种方向讲透。先看 break 3 的循环结构：i、j、k 各取 1、2 两轮，内层 k 循环体一进来就拼接三位编号加空格，随后当 i 为 2、j 为 1、k 为 1 时执行 break 3；k 循环后拼 'endj '，j 循环后拼 'endi '（注意标记命名位置：第一个标记在每个 j 轮的内层循环后，第二个标记在每个 i 轮的 j 循环后）。实测完整字符串精确为 '111 112 endj 121 122 endj endi 211 '（末尾保留一个空格）。逐段解读：i 为 1 整轮完整跑完，先是 j 为 1 的 111、112 加 endj，再是 j 为 2 的 121、122 加 endj，最后外层这轮后段的 'endi ' 也执行了；进入 i 为 2 后，j 为 1、k 为 1 先拼出 '211 '，然后立刻触发 break 3——直接跳出 k、j、i 全部三层封闭循环，所以 '211 ' 后面的内层结束标记、中层后段 'endi ' 以及后续所有迭代全部没出现，直接落到三层循环之后执行最终输出。再看 continue 3：结构换成 i 取 1、2，每当 j 为 1 且 k 为 1 时执行 continue 3，实测精确轨迹为 '111 211 '（同样末尾一个空格）。为什么只有这两小段？因为 continue 3 的目标是第 3 层循环（最外层 i 循环）的下一次迭代：在 i 为 1 的第一次内层循环刚记录 '111 ' 时就触发它，直接放弃 i 为 1 剩下的所有 j 轮、k 轮和结束标记，跳到外层 i 的下一次迭代即 i 为 2 的起点；i 为 2 刚记录 '211 ' 又触发 continue 3，而外层 i 已经没有下一个值（i 只取 1 和 2），于是直接结束三层循环。两条轨迹把「break 终止第 N 层循环」与「continue 恢复第 N 层循环下一次迭代」的差别刻画得淋漓尽致。

`continue2_middle_level_three_exact=true` 和 `break2_vs_continue2_outer_iter_counts=true` 一个验证中间层 continue，一个用计数器做定量交叉验证。前者在三层循环（i 取 1、2、3，j 和 k 取 1、2）里当 i 为 1、j 为 1、k 为 2 时执行 continue 2，实测完整精确字符串（末尾带空格）为 '111 112 121 122 endk endj 211 212 endk 221 222 endk endj 311 312 endk 321 322 endk endj '。这条轨迹里藏着一个特别精妙的细节：按正常跑完 j 为 1 的 k 循环，'111 112' 后面应该紧跟一个 'endk ' 标记（每个 k 循环结束后都有 endk），但实际轨迹里 '112' 后面直接就是 '121'——那个属于 j 为 1 这一轮的 'endk' 不见了！原因是 continue 2 在 k 为 2 时跳到了第 2 层循环（j 循环）的下一次迭代开头：它跳过了当前 j 轮剩余的全部语句（包括 k 循环后紧跟的那个 endk 标记），直接开始 j 为 2 的新一轮（于是接着出现 '121 122'），而 j 为 2 这轮正常跑完后属于它的 'endk' 和整个 j 循环后的 'endj' 都照常执行，后续 i 为 2、3 更是完整正常跑完。所以看轨迹里少的是哪一层标记，就能反推出 continue 跳到哪一层循环的边界。第二个检查不再靠肉眼数标记，而是在外层循环体第一行累加计数器变量 cnt，循环结束后输出「cnt 冒号 trace」组合串：break 2 得到精确字符串 '1:11,DONE'（外层循环体只进入了 1 次就被 break 2 永久终结），continue 2 得到精确 '3:11,21,31,DONE'（外层循环体进入了 3 次，每轮都只留内层首个片段而跳过尾部 X 标记），两个输出捕获文件 stderr 都为空。计数器 1 与 3 的硬对照，彻底终结了任何关于 break 2 和 continue 2 谁更「狠」的模糊记忆。

`subshell_resets_loop_nesting_depth=true` 和 `break0_real_loop_rc1_skips_body_rest=true` 分别揭示进程边界对层数的影响与 break 0 的真实循环退出码。第一个测试在父循环（i 取 1、2）里拼接 'O{i}[' 标记后调用一个子 shell，子 shell 内部跑自己的 j 循环并在第一次迭代执行 break 2，子 shell 末尾拼接 'SUB_END' 再输出，父循环在子 shell 结束后拼上 ']' 和最终的 'OUT_END'。实测精确结果为 'O1[1,SUB_END]O2[1,SUB_END]OUT_END'，而且内层子 shell 的 stderr 文件与外层捕获 stderr 的文件大小全为 0！拆解一下这个神奇现象：父外层的 i 循环在父 shell 里，子 shell 是一个独立的 shell 进程环境，里面的 break 语句根本无法跨越进程边界去 break 父 shell 的循环——在子 shell 内部数封闭循环层数时，它眼里只有自己的 j 这一层循环（第 2 层循环在子 shell 里根本不存在）！于是子 shell 里的 break 2 落入了「N 大于当前实际层数」的规则：静默退出子 shell 里唯一的 j 循环，随后子 shell 内的 'SUB_END' 照常拼接执行、子 shell 以状态码 0 正常结束；回到父 shell 后父循环完全没受影响，继续跑完 i 为 2 的那一轮，最后输出 'OUT_END'。所以写多层跳转前先看循环之间有没有跨子 shell 边界，跨进程边界只能改用子 shell 退出码或返回值传递信号。第二个检查则把 break 0 时「循环自身的退出状态」和「整个代码块最后的退出状态」剥离开来：脚本在子 shell 里跑单层循环，每轮先把 i 拼进 trace，然后执行 break 0 并把它的 stderr 单独重定向到内层错误文件，随后再拼接字母 a；循环 done 结束后立刻用 r 变量保存循环的退出状态码，接着输出 trace 并用 exit 命令显式以保存的 r 退出子 shell。实测子 shell 捕获的标准输出精确为 '1'、子 shell 退出码精确为 1（在 5.3.20 和 5.2.26 上都是 1）、内层错误文件非空（里面正是 loop count out of range 报错文本），而外层错误文件大小为 0。这证明了两件事实：第一，break 0 虽然报错返回失败，但它的控制效果确实是中断了循环——字母 a 当轮没拼上，i 为 2、3 的后续迭代也完全没跑（如果它只报错而继续循环，trace 会是 123 之类）；第二，紧跟着循环后的 for 循环语句整体返回的退出码确实是 1，不是 0。那为什么平时写脚本经常看到最终退出码变成 0 呢？下一组检查就给出答案。

`break0_rc_masked_to_zero_by_tail=true` 与 `break_abc_subshell_abort_invariants=true`、`continue_abc_subshell_abort_invariants=true` 这组把两类「假成功」与「真崩溃」对比到了极致。先看第一组：循环结构跟上面一模一样（每轮先拼 i，再 break 0，再拼 a），唯一区别是不再用 exit 强制带回循环状态码，而是在循环结束后正常执行 'END' 拼接语句和最后的 printf 输出。结果子 shell 标准输出精确为 '1END'、最终返回码却是 0、内层 stderr 文件依然非空（外层 stderr 依然为空）！原因一目了然：break 0 报错中断了循环，循环返回了失败状态 1，但循环后面的 shell 赋值语句执行成功把当前命令退出状态改成了 0，最后的 printf 又成功返回 0——按 shell「脚本退出码取最后一条执行命令退出码」的规则，前面那次报错被后面的成功语句洗得干干净净。本机补充探针还确认 continue 0 呈现完全相同的 '1END' 轨迹与最终返回码 0、stderr 非空行为。因此在 shell 脚本里写循环时，绝对不要只凭整个多语句块最后的退出码判断循环内部控制语句有没有出错，关键场景要检查 stderr 或把循环状态显式保存后立刻判断。同组的 `break_abc_subshell_abort_invariants=true` 与 `continue_abc_subshell_abort_invariants=true` 这两组非数字参数测试则展示了完全相反的失败形态：脚本分别在独立圆括号子 shell 里循环执行 break abc 或 continue abc（stderr 定向到各自内层错误文件），循环结束后还有拼字符和最后的 printf 输出语句。实测两个测试同时满足四条铁律：第一，命令替换捕获到的标准输出为空字符串（测试用 -z 判断成立）——连循环后面拼接的收尾字符和 printf 都根本没机会执行；第二，子 shell 退出码非零（用 -ne 0 判断成立）；第三，接收 break 或 continue 命令 stderr 的内层错误文件非空（用 -s 判断成立，内容是 numeric argument required 错误）；第四，外层重定向 stderr 的文件大小为 0（证明错误全被内层重定向接住，没有漏到脚本自己的 stderr 里，而且外层父脚本没有被子 shell 的崩溃带死，继续跑完并打印了全部 10 行结果）。跨版本差异点在于子 shell 被中止时的具体退出码：本机实测 Bash 5.3.20 Cygwin 下为 2，Git Bash 5.2.26 MSYS 下为 128，这正是为什么我们的脚本统一断言「退出码非零」而不写死数字 2——既如实揭示了两端底层退出机制差异，又让测试在两端 100% 通过且输出完全一致。而把它们包在子 shell 里运行，正是为了不让这种「中止当前非交互 shell 进程」的致命参数错误把主测试脚本本身一锅端掉。

`break_numeric_syntax_02_plus2_neg1=true` 最后一组测的是数字参数词法解析的细节，全部在同一固定双层模板里实测并交叉比较：循环内层先拼两位编号加逗号，在 j 为 2 时执行目标 break 参数（stderr 进各自独立的内层错误文件），随后拼字母 b，内层后拼 X，最后循环外拼 END。测试对比四个参数：'02'、'2'、'+2' 和 '-1'。结果三个写法 '02'、'2'、'+2' 得到的轨迹精确相等，都是 '11,b12,END'，而且这三个参数对应的内层错误文件全部为空、返回码全部为 0！这说明两点：一是前导零不改变数值（02 就是十进制 2，不是八进制陷阱——本机补充探针测 '08' 同样没有报非法八进制数字错误、stderr 为空，证明前导零数字串按十进制解析）；二是数字参数允许前导正号 '+'，'+2' 被正常解析成正整数 2。而 '-1' 得到的轨迹虽然也是 '11,b12,END'、最终返回码也被尾部成功语句洗成了 0，但它的内层错误文件非空——负号加数字通过了「是不是数字格式」的初筛，随后因数值小于 1 落入和 0 一样的层数越界错误处理。本机补充探针还验证过：像 '1+1'、'0x2'、'2.0'、'1x' 这些带运算符、十六进制前缀、小数点或字母尾巴的字符串，全部不被内建做算术求值，而是统一按非数字参数触发致命的 numeric argument required 错误。所以给 break 和 continue 传变量前，最稳妥的做法是确保变量内容只是干净的十进制正整数字符串。本机补充探针还顺手验证了一个能解释校验先后顺序的有趣对照：把无参 break、无参 continue、break 2 乃至 break abc 放在任何循环之外直接调用时，它们都只是往 stderr 打印一条「仅在 for、while 或 until 循环内才有意义」的英文提示（其中含英文单引号与反引号排版所以正文不逐字引用），而且返回码全部是 0——连 break abc 在循环外都返回 0！这说明 Bash 内建先检查自己是否处于循环上下文里，不在循环里就直接走非致命警告分支，只有真正处于循环内时才会继续做后面的层数数字解析和层数合法性判断。

## 注意事项与适用边界

- 测试 break 0 或 break abc 这类非零行为时脚本开头务必 set +e 并套子 shell 隔离；循环里预期报错的 stderr 重定向到独立文件后，-s 检查要看那个文件。
- break 0 自身状态码为 1 且会中止循环，但循环后的赋值或 printf 会把最终退出码覆盖成 0；排查莫名提前结束的循环先看 stderr 而不是只看最终退出码。
- 非数字参数致命中止子 shell 的具体退出码在 Bash 5.3.20 为 2、在 Git Bash 5.2.26 为 128；跨版本断言用非零判断，别写死等于 2。
- break 与 continue 的参数不做算术表达式求值，也不跨子 shell 边界数父 shell 的循环层数；重构增减嵌套层级后必须重新核对每个硬编码 N。

