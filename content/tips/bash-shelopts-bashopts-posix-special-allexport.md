---
title: Bash SHELLOPTS 与 POSIX 模式实测：赋值持久化与导出
slug: bash-shelopts-bashopts-posix-special-allexport
summary: 特殊内建前缀赋值在 posix 模式才持久，SHELLOPTS 与 BASHOPTS 导出后被子 bash 继承。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-13'
publishedAt: '2026-09-13'
tags:
- bash
- shell
- posix
- environment
- shellopts
---

在 Bash 脚本与嵌套子 shell 协作的场景里，POSIX 模式下的特殊内建命令前缀赋值、SHELLOPTS 与 BASHOPTS 两个只读但可导出选项变量、以及 allexport 自动导出开关各自控制不同层面的环境传播规则，把它们混为一谈很容易写出外层看似正常、子进程行为却完全变样的脚本。

Shell 脚本常见的直觉是「命令前缀赋值只对这一条命令有效」和「传子进程必须 export」，碰普通外部命令通常没错，遇到 POSIX 特殊内建和 Bash 选项镜像变量就会失效。本文围绕四组机制展开：posix 下特殊与普通内建前缀赋值的分叉、POSIXLY_CORRECT 对 posix 的影响、SHELLOPTS 对应 set -o 而 BASHOPTS 对应 shopt 的对称继承，以及 allexport 只挂钩赋值且导出属性不被关闭收回的特性。

所有结论都在本机 Bash 5.3.20 实测，并在 Git Bash 5.2.26 用同一脚本复核到输出逐字节一致。几个反差结论：非 posix 下冒号和 printf 前缀赋值都不留，开启 posix 后冒号保留而 printf 仍不留，用 command 包装冒号后持久化又取消；两个选项变量默认都不导出，字符串值本身只读不能改，却可用 export 与 export -n 自由开关导出属性。

另外两个排查细节很实用：POSIXLY_CORRECT 运行期被设置就会让当前 shell 进入 posix，空字符串也算已设置；子 shell 里手动 set +o posix 关掉选项后冒号赋值又恢复临时，证明起作用的是当前选项状态。导出属性也有粘性：set -a 期间被赋过值的变量退出后改值仍导出，期间没被碰过的旧变量却不会自动导出。把变更关进子 shell 并在外层捕获子进程 stderr，就能同时避免状态污染与错误外漏。

## 操作与核心参数

下面脚本在非 posix、posix、command 包装三种上下文执行冒号与 printf 的前缀赋值，观察变量保留还是回到未设置；再演示导出 SHELLOPTS 让子 bash 继承 noclobber 阻止覆盖已有文件、取消导出后恢复覆盖，以及导出 BASHOPTS 配合 nullglob 改变子进程空通配展开个数与 allexport 三类变量的导出差异。

```bash
set +e
set +u
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

v1=$( ( unset PV; PV=one :; printf '%s' "${PV-unset}" ) )
v2=$( ( set -o posix; unset PV; PV=three :; printf '%s' "${PV-unset}" ) )
v3=$( ( set -o posix; unset PV; PV=four printf ''; printf '%s' "${PV-unset}" ) )
v4=$( ( set -o posix; unset PV; PV=five command :; printf '%s' "${PV-unset}" ) )
echo "colon_nonposix=$v1 posix_colon=$v2 posix_printf=$v3 posix_command_colon=$v4"

c_def=$(export -p | grep -c 'SHELLOPTS=')
(
  export -n SHELLOPTS
  echo orig > "$tmp/nc1.txt"
  set -o noclobber
  export SHELLOPTS
  ( cd "$tmp" && "$BASH" -c 'echo new > nc1.txt' ) 2>"$tmp/e1.txt"
  echo $? > "$tmp/rc1.txt"
)
echo "shelopts_default_exported=$c_def child_block_rc=$(cat "$tmp/rc1.txt") file=$(cat "$tmp/nc1.txt")"

(
  export -n SHELLOPTS
  set -o noclobber
  echo orig > "$tmp/nc2.txt"
  export -n SHELLOPTS
  ( cd "$tmp" && "$BASH" -c 'echo fresh > nc2.txt' ) 2>"$tmp/e2.txt"
  echo $? > "$tmp/rc2.txt"
)
echo "shelopts_unexport_child_rc=$(cat "$tmp/rc2.txt") file_after=$(cat "$tmp/nc2.txt")"

g_on=$( ( export -n BASHOPTS; shopt -s nullglob; export BASHOPTS; cd "$tmp" && "$BASH" -c 'set -- *.none_xyz_0913; printf %s $#' ) 2>"$tmp/g1.err" )
g_off=$( ( export -n BASHOPTS; shopt -u nullglob; cd "$tmp" && "$BASH" -c 'set -- *.none_xyz_0913; printf %s $#' ) 2>"$tmp/g2.err" )
echo "bashopts_nullglob_child_glob_count_on=$g_on off=$g_off"

al=$( (
  V_OLD=old
  set -a
  V_OLD=old2
  V_NEW=new
  set +a
  V_AFTER=after
  "$BASH" -c 'printf "%s,%s,%s" "$V_OLD" "$V_NEW" "${V_AFTER-unset}"'
) )
echo "allexport_old_new_after=$al"
exit 0
```

| 实测行为与边界 | 作用与默认值 | 实测行为与边界 |
|---|---|---|
| `set -o posix` 与 `set +o posix` | 开启或关闭 POSIX 兼容模式选项，默认交互脚本通常未开启 | 开启后冒号等特殊内建前缀赋值留在当前 shell，普通内建 printf 仍临时；用 shopt 带 q 与 o 参数可无声查询状态 |
| `POSIXLY_CORRECT` 环境变量 | 存在即触发 POSIX 模式的环境标记，默认不设置 | 子 bash 启动读到非空或空字符串都进 posix；运行期在 shell 内设置也立即生效，但后续手动关 posix 选项可覆盖 |
| `SHELLOPTS` 变量内容与导出属性 | 冒号分隔保存当前已开启的 set -o 选项名，值只读且默认不导出 | 开启 noclobber 后值里含该名字；值本身赋值报只读错误，但 export 与 export -n 可自由切换导出属性让子 bash 继承选项 |
| `BASHOPTS` 变量内容与导出属性 | 冒号分隔保存当前已开启的 shopt 选项名，值只读且默认不导出 | shopt 开关 nullglob 会同步增删值内对应项；导出后子 bash 继承 shopt 状态，取消导出只切断传递不改变父 shell 当前选项 |
| 命令前缀包装内建 `command` 的作用 | 按 POSIX 语义绕过特殊内建的特殊命令查找与持久化规则 | 实测 posix 模式下用 command 包装冒号或 export 后，前缀变量赋值都恢复为命令结束后消失，与普通命令行为一致 |
| `set -a` 与 `set +a` 自动导出开关 | 开启期间所有被赋值或新建的变量自动加上导出属性 | 开启前已存在但未在开启期赋值的变量不会自动导出；开启期间赋值过的变量在 set +a 后保留导出属性且改值仍传给子进程 |
| `noclobber` 与重定向捕获顺序 | 禁止大于号覆盖已存在文件；重定向按从左到右顺序生效 | 子 bash 覆盖失败由子进程往 stderr 报错；大于号先于错误重定向时错误仍漏外层，最稳是把 stderr 重定向写在子进程调用外层 |

## 嵌套子脚本里统一 shell 选项而不泄漏环境

假设你在维护一套同时跑在 Linux CI 容器和 Windows Git Bash 上的发布脚本：外层主脚本希望保持宽松习惯不开严格选项，内部几个构建子脚本却必须开启 noclobber 防止覆盖打包产物、开启 nullglob 避免无匹配通配符变成字面字符串混进参数列表，而某个依赖 POSIX 语法的第三方脚本又要求它处于 posix 模式。如果直接在主脚本顶层全局 export 选项变量再 set -o，跑完一个子任务忘了恢复，后面所有子进程都会继承这些隐藏开关，导致打包压缩步骤因为 nullglob 或 noclobber 出现莫名其妙的文件名和写入失败。预期目标应当是：每个功能块只在自己的子 shell 里改选项和导出属性，子 bash 只继承明确允许传递的那组选项，主脚本退出前选项状态与导出表和刚启动时完全一致，且同一段脚本在 Bash 5.2 与 5.3 上跑出相同结果。

第一步建立干净的局部作用域：每个功能块写成圆括号包住的子 shell，开头先取消 SHELLOPTS 和 BASHOPTS 的导出属性以消除调用者环境污染，再按需开启 posix、noclobber 或 nullglob。给严格 POSIX 子脚本传模式时，优先用环境变量前缀形式给子 bash 传 POSIXLY_CORRECT，只影响该子进程而不改当前 shell；若同一子脚本里部分命令需要临时回到非 posix 行为，在内部执行 set +o posix 关闭即可，实测冒号赋值立即恢复临时。第二步验证子 bash 的 noclobber 继承：让子 bash 往已存在文件做大于号重定向，把 stderr 到日志文件的重定向写在外层子 shell 调用之后，这样子 bash 整个生命周期的标准错误都指向日志文件。内层若把大于号放在错误重定向前，打开文件先失败，错误仍会走原 stderr。

第三步核对状态与利用 allexport 的边界：继承成功组检查子进程返回码非零、错误文件非空、原文件仍是旧内容；export -n SHELLOPTS 后的对照组检查返回码为 0、文件被新内容覆盖且父作用域 noclobber 仍开启。两组测试的错误文件必须各自用独立的新文件名，否则在开启 noclobber 的作用域里重复往已存在的错误日志写重定向，会先被父 shell 自己的 noclobber 规则拦截。使用 allexport 批量导出配置时记住它只挂钩赋值：set -a 前定义好但期间没碰过的旧变量不会自动导出，期间重新赋过值的才会获得导出属性。需要稳定传递的配置显式 export 最稳妥；已经获得导出属性的临时变量用完要显式 export -n 收回，而不是只关掉 allexport，因为关闭开关不会撤销已贴上的导出标记，子进程下次启动仍会从环境里读到它们。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
set +e
set +u

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

check_1() {
  (
    unset PV
    PV=one :
    [ "${PV-unset}" = "unset" ] || exit 1
    ! shopt -qo posix
  )
}

check_2() {
  (
    unset PV
    PV=two printf ''
    [ "${PV-unset}" = "unset" ]
  )
}

check_3() {
  (
    set -o posix
    shopt -qo posix || exit 1
    unset PV
    PV=three :
    [ "${PV-unset}" = "three" ]
  )
}

check_4() {
  (
    set -o posix
    shopt -qo posix || exit 1
    unset PV
    PV=four printf ''
    [ "${PV-unset}" = "unset" ]
  )
}

check_5() {
  (
    unset POSIXLY_CORRECT
    v=$(POSIXLY_CORRECT=1 "$BASH" -c 'unset PV; PV=p_env :; printf %s "${PV-unset}"' 2>"$tmp/inner5.err")
    [ "$v" = "p_env" ] && [ ! -s "$tmp/inner5.err" ]
  )
}

check_6() {
  (
    v=$(POSIXLY_CORRECT=1 "$BASH" -c 'set +o posix; unset PV; PV=x :; printf %s "${PV-unset}"' 2>"$tmp/inner6.err")
    [ "$v" = "unset" ] && [ ! -s "$tmp/inner6.err" ]
  )
}

check_7() {
  (
    c1=$(export -p | grep -c 'SHELLOPTS=')
    c2=$(export -p | grep -c 'BASHOPTS=')
    [ "$c1" = "0" ] && [ "$c2" = "0" ]
  )
}

check_8() {
  (
    export -n SHELLOPTS
    echo orig > "$tmp/nc1.txt"
    set -o noclobber
    export SHELLOPTS
    ( cd "$tmp" && "$BASH" -c 'echo new > nc1.txt' ) 2>"$tmp/inner8.err"
    rc=$?
    [ "$rc" -ne 0 ] && [ -s "$tmp/inner8.err" ] && [ "$(cat "$tmp/nc1.txt")" = "orig" ]
  )
}

check_9() {
  (
    export -n SHELLOPTS
    echo orig > "$tmp/nc9.txt"
    set -o noclobber
    export -n SHELLOPTS
    ( cd "$tmp" && "$BASH" -c 'echo new > nc9.txt' ) 2>"$tmp/inner9.err"
    rc=$?
    shopt -qo noclobber || exit 1
    [ "$rc" -eq 0 ] && [ ! -s "$tmp/inner9.err" ] && [ "$(cat "$tmp/nc9.txt")" = "new" ]
  )
}

check_10() {
  (
    V_OLD_AL=old
    set -a
    V_OLD_AL=old2
    V_NEW_AL=new
    set +a
    V_AFTER_AL=after
    v=$( "$BASH" -c 'printf "%s %s %s" "${V_OLD_AL-unset}" "${V_NEW_AL-unset}" "${V_AFTER_AL-unset}"' 2>"$tmp/inner10.err" )
    shopt -qo allexport && exit 1
    [ "$v" = "old2 new unset" ] && [ ! -s "$tmp/inner10.err" ]
  )
}

keys=(
  nonposix_colon_assignment_temporary
  nonposix_printf_assignment_temporary
  posix_special_colon_assignment_persists
  posix_regular_printf_still_temporary
  posixly_correct_env_enables_child_posix
  posixly_correct_disabled_by_set_plus_o
  shelopts_and_bashopts_default_unexported
  exported_shelopts_inherits_noclobber_blocked
  unexported_shelopts_allows_child_overwrite
  allexport_exports_old_new_and_stops_after
)

oks=()
i=1
for k in "${keys[@]}"; do
  if check_$i >"$tmp/out$i.txt" 2>"$tmp/cap$i.err"; then rc=0; else rc=$?; fi
  if [ "$rc" -eq 0 ] && [ ! -s "$tmp/out$i.txt" ] && [ ! -s "$tmp/cap$i.err" ]; then
    oks+=("true")
  else
    oks+=("false")
  fi
  i=$((i + 1))
done

fail=0
for v in "${oks[@]}"; do
  [ "$v" = "true" ] || fail=1
done
if [ "$fail" -ne 0 ]; then
  i=0
  for v in "${oks[@]}"; do
    if [ "$v" != "true" ]; then
      echo "failed index $i key ${keys[$i]}" >&2
    fi
    i=$((i + 1))
  done
  exit 1
fi

for k in "${keys[@]}"; do
  echo "$k=true"
done
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
nonposix_colon_assignment_temporary=true
nonposix_printf_assignment_temporary=true
posix_special_colon_assignment_persists=true
posix_regular_printf_still_temporary=true
posixly_correct_env_enables_child_posix=true
posixly_correct_disabled_by_set_plus_o=true
shelopts_and_bashopts_default_unexported=true
exported_shelopts_inherits_noclobber_blocked=true
unexported_shelopts_allows_child_overwrite=true
allexport_exports_old_new_and_stops_after=true
```

![Bash SHELLOPTS 与 POSIX 模式实测：赋值持久化与导出 终端实测输出截图](/images/bash-shelopts-bashopts-posix-special-allexport-output.png)

第一组对比 POSIX 模式下两类内建的分叉。`nonposix_colon_assignment_temporary=true` 与 `nonposix_printf_assignment_temporary=true` 分别在默认未开 posix 的干净子 shell 里执行冒号与 printf 的前缀赋值，两条命令结束后检查变量都得到字符串 unset，确认非 posix 模式下这两类命令的前缀赋值都是临时的。开启 posix 后局面只改变一半：`posix_special_colon_assignment_persists=true` 验证冒号后的变量值保留为 three，因为冒号属于 POSIX 特殊内建集合；`posix_regular_printf_still_temporary=true` 确认即便 shopt 查询 posix 已开启，普通内建 printf 的前缀赋值在执行完 printf 后变量仍为 unset，说明「posix 模式下前缀赋值都持久」是过度概括的错误结论。两条分支在 Bash 5.3.20 与 Git Bash 5.2.26 上结果完全一致。测试里查询 posix 与 allexport 选项状态时统一用 `shopt` 加 `-q` 和 `-o` 参数做静默返回码查询，而不把 `set -o` 加选项名当查询命令用，因为后者在 Bash 里实际是修改该选项，静默查询既避免把状态打印到标准输出也避免误改正在测试的开关。

第二组看 POSIXLY_CORRECT 与选项状态的关系。`posixly_correct_env_enables_child_posix=true` 在子 shell 先取消该变量再以前缀环境方式传给子 bash 值 1，子 bash 里执行冒号前缀赋值后输出 p_env，同时子进程错误输出重定向文件字节数为 0，证明变量通过环境进入子进程后让子进程启动了 posix 模式。`posixly_correct_disabled_by_set_plus_o=true` 紧接着在同一个带 POSIXLY_CORRECT 启动的子 bash 内部先执行 set +o posix，再执行同样的冒号前缀赋值，结果又变回 unset。这组对照精确说明：POSIXLY_CORRECT 的作用只是触发或建立 posix 模式，真正决定赋值是否持久的是执行那一刻 posix 选项的开关状态，环境变量存在本身并不会阻止用户在运行期改回非 posix；因此在 CI 环境里排查莫名的 POSIX 行为时，既要看 env 里有没有这个变量，也要看脚本中途有没有执行过选项切换命令。

第三组检查 SHELLOPTS 的导出默认与 noclobber 传递。`shelopts_and_bashopts_default_unexported=true` 统计 export 打印列表里两个变量名的出现次数均为 0，确认干净环境下两者都没有导出属性。`exported_shelopts_inherits_noclobber_blocked=true` 在子 shell 里取消导出、预建内容为 orig 的文件、开启 noclobber 再导出 SHELLOPTS，随后调用子 bash 往该文件写新内容：结果子进程返回码非零、错误输出捕获文件非空且原文件内容仍是 orig。注意脚本把子 bash 的 stderr 重定向写在子 shell 外层，因此即便开启 noclobber 的父作用域也不会影响这个一次性新建的错误日志文件。`unexported_shelopts_allows_child_overwrite=true` 在保持当前作用域 noclobber 开启的同时执行 export -n SHELLOPTS，同样断言父作用域 shopt 查询 noclobber 仍为真，但子 bash 这次返回码为 0、错误文件为空且文件内容被覆盖成 new，说明切断的只是选项传递通道而不是父进程选项本身；脚本对两组子进程分别使用全新的错误日志文件名，避免了父作用域 noclobber 打开时对同名日志重定向产生二次干扰。

最后一条验证 allexport 的基础三态。`allexport_exports_old_new_and_stops_after=true` 在 set -a 之前先建未导出的旧变量，进入 set -a 后分别重新给旧变量赋值并新建另一个变量，离开 set -a 后再建第三个变量，随后查询 allexport 选项确实已回到关闭状态，子 bash 依次读三个变量得到的字符串严格等于 old2、new、unset。这证明 set -a 自动导出机制作用于赋值动作：旧变量因为期间被重新赋值而补上了导出属性，开启期间新建的变量自然带上导出属性，关闭后新建的变量则不带。主脚本外层所有选项和变量变更都被限制在子 shell 函数体内，每个检查函数的标准输出和捕获错误文件都额外断言为空后才计入通过，因此十行布尔结果在任何干净临时目录下都保持逐字节一致。脚本结尾用 EXIT 陷阱统一清理 mktemp 创建的临时目录，临时目录名从不参与打印，所以即使本机与 CI 的临时根路径不同也不会影响输出稳定性；在同一脚本内连续跑十轮也能得到完全相同的十行 true 文本。

## 常见报错与排查对照

选项与导出属性问题排查时常常跨了两层 shell，只看当前窗口的 set 结果容易误判，忽略子 bash 启动环境导入与变量导出标志。下面这张对照表按本篇四组机制的实测行为整理八种典型现象、背后的规范或实现原因以及可直接复用的改法。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 开启 posix 后前缀赋值有时留有时不留 | 把特殊内建与普通内建当成同一规则，printf 不受特殊持久规则约束 | 需要持久赋值就单独写一行普通赋值，不要依赖命令前缀位置 |
| 用 command 包装特殊内建后赋值丢了 | command 包装会抑制特殊内建的前缀赋值持久化语义 | 去掉外层 command 调用或在命令前先单独给变量赋值 |
| 子 bash 没按预期继承父 shell 的 set 选项 | SHELLOPTS 变量值只读且默认不导出，光开选项不传子进程 | 在子 shell 内显式 export SHELLOPTS，用完用 export -n 收回导出 |
| 子脚本 glob 没匹配文件变成字符串参数 | 子 bash 默认 nullglob 关闭且未继承父 shell 的 shopt 设置 | 在子脚本内显式开启 nullglob 或导出 BASHOPTS 让子进程继承 |
| 给 SHELLOPTS 或 BASHOPTS 赋值报只读错误 | 两个选项镜像变量的变量值被 Bash 标记为只读 | 不要改它的字符串值，改用 set 或 shopt 改选项，export 只改导出属性 |
| 子 bash noclobber 报错漏到主脚本终端 | 内层大于号重定向在错误重定向之前执行，子进程先用原 stderr | 把 stderr 文件重定向放在子 shell 或子 bash 命令的最外层 |
| 开了 set -a 仍有旧变量传不到子进程 | allexport 只在变量被赋值时加导出标志，不扫描存量未动变量 | 在开启期重新给旧变量赋值或直接对关键变量显式执行 export |
| 关掉 set +a 后变量仍然出现在子进程环境 | 导出属性一旦设置不会因关闭 allexport 或再次赋值而自动取消 | 对不再需要导出的变量显式执行 export -n 取消导出属性 |

## command 抑制持久化与只读选项镜像传递

进阶脚本验证十条更细的协同规则：command 包装抑制持久化、点号 source 特殊内建持久化、POSIXLY_CORRECT 运行期与空串触发、两个选项变量值只读但导出可开关、BASHOPTS 随 shopt 增删、导出 BASHOPTS 改变子进程空通配展开、SHELLOPTS 继承 nounset、allexport 跳过未触碰存量变量及长选项等价与导出粘性。预期失败 stderr 均落临时文件断言，主输出只有十行布尔值。

```bash
set +e
set +u

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

check_1() {
  (
    set -o posix
    unset PV
    PV=x command :
    [ "${PV-unset}" = "unset" ] || exit 1
    unset PV
    PV=y command export >/dev/null
    [ "${PV-unset}" = "unset" ]
  )
}

check_2() {
  (
    set -o posix
    shopt -qo posix || exit 1
    unset PV
    PV=fromdot . /dev/null
    [ "${PV-unset}" = "fromdot" ]
  )
}

check_3() {
  (
    unset POSIXLY_CORRECT
    shopt -qo posix && exit 1
    POSIXLY_CORRECT=1
    shopt -qo posix || exit 1
    set +o posix
    v2=$(POSIXLY_CORRECT='' "$BASH" -c 'unset PV; PV=empty :; printf %s "${PV-unset}"' 2>"$tmp/innerA3.err")
    [ "$v2" = "empty" ] && [ ! -s "$tmp/innerA3.err" ]
  )
}

check_4() {
  (
    export -n SHELLOPTS
    before="$SHELLOPTS"
    ( SHELLOPTS=changed ) 2>"$tmp/ro_s_err"
    rc=$?
    after="$SHELLOPTS"
    [ "$rc" -ne 0 ] || exit 1
    [ "$before" = "$after" ] || exit 1
    grep -qi 'readonly' "$tmp/ro_s_err" || exit 1
    export SHELLOPTS
    c1=$(export -p | grep -c 'SHELLOPTS=')
    export -n SHELLOPTS
    c2=$(export -p | grep -c 'SHELLOPTS=')
    [ "$c1" = "1" ] && [ "$c2" = "0" ]
  )
}

check_5() {
  (
    export -n BASHOPTS
    before="$BASHOPTS"
    ( BASHOPTS=changed ) 2>"$tmp/ro_b_err"
    rc=$?
    after="$BASHOPTS"
    [ "$rc" -ne 0 ] || exit 1
    [ "$before" = "$after" ] || exit 1
    grep -qi 'readonly' "$tmp/ro_b_err" || exit 1
    export BASHOPTS
    c1=$(export -p | grep -c 'BASHOPTS=')
    export -n BASHOPTS
    c2=$(export -p | grep -c 'BASHOPTS=')
    [ "$c1" = "1" ] && [ "$c2" = "0" ]
  )
}

check_6() {
  (
    shopt -u nullglob
    case ":$BASHOPTS:" in *:nullglob:*) exit 1 ;; esac
    shopt -s nullglob
    case ":$BASHOPTS:" in *:nullglob:*) : ;; *) exit 1 ;; esac
    shopt -u nullglob
    case ":$BASHOPTS:" in *:nullglob:*) exit 1 ;; *) exit 0 ;; esac
  )
}

check_7() {
  (
    export -n BASHOPTS
    shopt -u nullglob
    shopt -s nullglob
    export BASHOPTS
    n_on=$( ( cd "$tmp" && "$BASH" -c 'set -- *.dt_absent_xyz_0913; if shopt -q nullglob; then s=on; else s=off; fi; printf "%s:%s" "$s" "$#"' ) 2>"$tmp/g_on.err" )
    export -n BASHOPTS
    n_off=$( ( cd "$tmp" && "$BASH" -c 'set -- *.dt_absent_xyz_0913; if shopt -q nullglob; then s=on; else s=off; fi; printf "%s:%s" "$s" "$#"' ) 2>"$tmp/g_off.err" )
    shopt -q nullglob || exit 1
    [ "$n_on" = "on:0" ] && [ "$n_off" = "off:1" ] && [ ! -s "$tmp/g_on.err" ] && [ ! -s "$tmp/g_off.err" ]
  )
}

check_8() {
  (
    export -n SHELLOPTS
    set -o nounset
    export SHELLOPTS
    ( cd "$tmp" && "$BASH" -c 'printf %s "$DT_UNSET_VAR_0913"' ) 2>"$tmp/nu_on.err"
    rc_on=$?
    export -n SHELLOPTS
    v_off=$( ( cd "$tmp" && "$BASH" -c 'printf %s "${DT_UNSET_VAR_0913-fallback}"' ) 2>"$tmp/nu_off.err" )
    rc_off=$?
    shopt -qo nounset || exit 1
    [ "$rc_on" -ne 0 ] && [ -s "$tmp/nu_on.err" ] && [ "$rc_off" -eq 0 ] && [ "$v_off" = "fallback" ] && [ ! -s "$tmp/nu_off.err" ]
  )
}

check_9() {
  (
    V_UNTOUCHED=keep
    export -n V_UNTOUCHED
    set -a
    V_OTHER=x
    set +a
    v_un=$( "$BASH" -c 'printf %s "${V_UNTOUCHED-unset}"' 2>"$tmp/u9.err" )
    v_ot=$( "$BASH" -c 'printf %s "${V_OTHER-unset}"' 2>"$tmp/o9.err" )
    [ "$v_un" = "unset" ] && [ "$v_ot" = "x" ] && [ ! -s "$tmp/u9.err" ] && [ ! -s "$tmp/o9.err" ]
  )
}

check_10() {
  (
    set -o allexport
    shopt -qo allexport || exit 1
    V_LONG=newlong
    set +o allexport
    shopt -qo allexport && exit 1
    V_LONG=changed_after
    V_BRAND_NEW=brand
    r1=$( "$BASH" -c 'printf %s "${V_LONG-unset}"' 2>"$tmp/l1.err" )
    r2=$( "$BASH" -c 'printf %s "${V_BRAND_NEW-unset}"' 2>"$tmp/l2.err" )
    [ "$r1" = "changed_after" ] && [ "$r2" = "unset" ] && [ ! -s "$tmp/l1.err" ] && [ ! -s "$tmp/l2.err" ]
  )
}

keys=(
  posix_command_wrapper_suppresses_persistence
  posix_dot_source_special_builtin_persists
  posixly_correct_runtime_and_empty_value
  shelopts_readonly_value_exportable_attr
  bashopts_readonly_value_exportable_attr
  bashopts_value_tracks_nullglob_shopt
  exported_bashopts_changes_child_glob_expansion
  exported_shelopts_inherits_nounset_to_child
  allexport_ignores_untouched_preexisting_var
  allexport_long_form_and_sticky_export_attribute
)

oks=()
i=1
for k in "${keys[@]}"; do
  if check_$i >"$tmp/out$i.txt" 2>"$tmp/cap$i.err"; then rc=0; else rc=$?; fi
  if [ "$rc" -eq 0 ] && [ ! -s "$tmp/out$i.txt" ] && [ ! -s "$tmp/cap$i.err" ]; then
    oks+=("true")
  else
    oks+=("false")
  fi
  i=$((i + 1))
done

fail=0
for v in "${oks[@]}"; do
  [ "$v" = "true" ] || fail=1
done
if [ "$fail" -ne 0 ]; then
  i=0
  for v in "${oks[@]}"; do
    if [ "$v" != "true" ]; then
      echo "failed index $i key ${keys[$i]}" >&2
    fi
    i=$((i + 1))
  done
  exit 1
fi

for k in "${keys[@]}"; do
  echo "$k=true"
done
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
posix_command_wrapper_suppresses_persistence=true
posix_dot_source_special_builtin_persists=true
posixly_correct_runtime_and_empty_value=true
shelopts_readonly_value_exportable_attr=true
bashopts_readonly_value_exportable_attr=true
bashopts_value_tracks_nullglob_shopt=true
exported_bashopts_changes_child_glob_expansion=true
exported_shelopts_inherits_nounset_to_child=true
allexport_ignores_untouched_preexisting_var=true
allexport_long_form_and_sticky_export_attribute=true
```

第一组补全特殊内建判定的三个细节。`posix_command_wrapper_suppresses_persistence=true` 在 posix 模式下分别测试冒号与 export 前面加 command 包装，两个变量赋值在命令结束后都回到 unset：POSIX 规范规定 command 内建执行的命令不再按特殊内建特殊规则处理，因此前缀赋值的环境持久性随之消失。`posix_dot_source_special_builtin_persists=true` 验证点号 source 命令加载空设备文件后，前缀变量值保留为 fromdot，说明点号同样属于享受持久化待遇的特殊内建，而不只是冒号这一个特例。`posixly_correct_runtime_and_empty_value=true` 还纠正了「环境变量必须重启 shell 才生效」和「空值等于没设」两个直觉：运行中的子 shell 执行赋值给 POSIXLY_CORRECT 后立刻用 shopt 查询到 posix 已开启，随后手动关闭再启动带空字符串 POSIXLY_CORRECT 的子 bash，子 bash 里冒号赋值结果依然是持久生效值，证明 Bash 判断的是该变量是否被设置而非内容是否为 1。

第二组对照两个选项镜像变量的只读与导出双重属性。`shelopts_readonly_value_exportable_attr=true` 与 `bashopts_readonly_value_exportable_attr=true` 分别做了同样三步实验：直接对变量赋新字符串时子 shell 返回非零退出码（探针中实测为 1）、错误文件非空且能匹配到 readonly 字样、赋值前后变量字符串值完全相等；紧接着用 export 打开导出后 export 列表计数从 0 变 1，再用 export -n 取消后计数回到 0。这说明只读属性锁死的是字符串内容，而导出属性是独立的变量属性位。`bashopts_value_tracks_nullglob_shopt=true` 进一步验证 BASHOPTS 字符串内容确实随 shopt 状态实时联动：先关闭 nullglob 时值里不含该选项名，开启后冒号分隔列表里出现 nullglob，再关闭后又移除；也正因为值里本来就有其他默认开启的 shopt 项，检查成员时要用冒号分隔精确匹配而不能判断变量是否为空。同理在测试里取消导出两个变量用的是 export 加 `-n` 参数而不是 unset 或给变量赋空串：unset 一个只读变量本身就会失败报错，赋空串同样触发只读保护，只有操作导出属性这条路径既能成功执行又不会破坏变量原有的选项镜像值。

第三组验证导出 BASHOPTS 与 SHELLOPTS 对子进程的真实行为影响，而不只停留在开关查询。`exported_bashopts_changes_child_glob_expansion=true` 在子 shell 里开启 nullglob 并导出 BASHOPTS 后，子 bash 对一个保证不存在匹配文件的通配模式做 set 展开得到的参数个数是 0 且子进程 shopt 查询 nullglob 为真（组合字符串 on:0）；随后执行 export -n BASHOPTS，先断言当前子 shell 自己的 nullglob 仍处于开启状态，再跑同样的子 bash 得到 off:1——子进程里 nullglob 回到默认关闭，未匹配的通配符原样保留成一个字面字符串参数。`exported_shelopts_inherits_nounset_to_child=true` 用 nounset 证明 SHELLOPTS 机制通用：开启 nounset 并导出 SHELLOPTS 时子 bash 直接引用一个未定义变量返回非零退出码并写出错误信息，取消导出后同一个子 bash 用带默认值形式展开该变量则返回 0 并打印 fallback、错误文件为空，而当前父作用域的 nounset 依然保持开启。

最后两条把 allexport 的触发条件与粘性讲透。`allexport_ignores_untouched_preexisting_var=true` 先创建未导出的存量变量并确保无导出属性，进入 set -a 后只给另一个新变量赋值而不碰存量变量，退出 set -a 后子 bash 读存量变量得到 unset 而读期间新建变量得到设定值 x。这与基础组里「旧变量在 set -a 期间被重新赋值后成功导出」互为正反对照，精确锁定触发点是变量赋值而非开关切换时的全表扫描。`allexport_long_form_and_sticky_export_attribute=true` 使用长写法 set -o allexport 与 set +o allexport 验证 shopt 带 qo 查询到的选项状态同步开关，并证明导出属性粘性：开启期间赋值的变量在关闭长选项后再次改成另一个新值，子 bash 读到的依然是关闭后改的最新字符串，而关闭后才新建的变量在子 bash 里读到 unset。理解这一点才能解释为什么脚本里一段 set -a 结束后，后面几行看似普通的变量修改仍然会悄悄改变子进程环境。

## 注意事项与适用边界

- 脚本开头应显式关闭 errexit 与 nounset 以容纳预期失败的测试命令，但真实业务脚本若开启严格模式，预期失败的子 bash 调用必须放进 if 条件或追加状态判断，避免整段脚本因非零返回码提前退出。
- SHELLOPTS 与 BASHOPTS 从环境继承会让子 bash 静默开启额外选项，若环境被上层程序预先导出，子脚本的通配展开和覆盖保护行为都可能偏离脚本内显式设置，排查时可先 unset 或 export -n 这两个变量。
- POSIX 特殊内建含冒号、点号、export、eval、exec、readonly、set、unset 等，本篇实测覆盖冒号、点号与 command 抑制路径；写兼容脚本时最稳妥仍是独立一行赋值而非依赖前缀规则。
- Bash 5.2 与 5.3 在本篇所有断言上输出一致，但不同操作系统路径分隔符与设备文件路径不同；跨平台脚本内调用子 bash 统一用当前 BASH 变量指向的解释器并尽量在子 shell 里切到临时目录后用相对文件名。

