---
title: Bash 算术展开实战：进制前缀、base# 进制与 set -e 退出码陷阱
slug: bash-arithmetic-base-hash-cstyle-let
summary: 搞清 Bash 整数算术的进制前缀、进制字符映射、递归求值边界与算术退出码规则。
category: terminal-shell
tools:
- git
toolVersion: Bash 5.3.20（另在 Git Bash 5.2.26 复核）
verifiedAt: '2026-09-22'
publishedAt: '2026-09-22'
tags:
- bash
- shell
- arithmetic
- base-hash
- scripting
---

本篇聚焦 Bash 整数算术展开 `$(( ))`、`let` 与 C 风格算术命令的全部核心规则，并在本机 Bash 5.3.20（runner 环境）与 Git Bash 5.2.26 两套解释器上交叉复核结论，帮你处理月份时间戳、进制转换、循环计数与 `set -e` 脚本时的典型翻车现场。

Bash 算术只做 64 位有符号整数运算，没有浮点数，也不会因为整数太大自动变成任意精度大整数。除法向零截断而不是向下取整（负七除以二得负三而不是负四），取余结果的符号跟随被除数；最大的 64 位有符号整数再加一会直接按二进制补码回绕成最小负数，不抛溢出异常。字面量前导零会被当成八进制：十位进制写法 `010` 算出来是 8，而月份日期里常见的 `08`、`09` 一放进算术展开就报进制数字超界错误，必须显式用十进制基数前缀强转，且要清楚这个前缀本身也有自己的解析脾气。

进制写法 `base#number` 的基数范围是 2 到 64，字符映射在基数超过 36 后会发生质变：不超过 36 时字母大小写等价，超过 36 后小写字母保持 10 到 35，大写字母从 36 起算一直到 61，再加 `@` 为 62、下划线为 63。因此某些字母在一个进制下合法、换一个进制就变成超界数字。算术表达式还支持变量名递归求值：变量里存着另一个变量名或算术表达式字符串时会继续往内层解析，但字符串里字面写出的美元符号括号命令替换在普通标量递归路径下并不会被执行而是报语法错误；不过在数组下标括号文本里情况又不一样，本篇用真实文件创建实验把这条边界精确划清。

最容易在生产脚本里酿成静默事故的是算术退出码和错误传播。`let` 与 `(( ))` 命令的退出状态跟算术数值相反：数值为 0 时返回退出码 1，非 0 时返回 0，这让后置自增计数在 `set -e` 下第一次执行就直接中止脚本。而不开 `set -e` 时，运行时算术展开报错虽然让当前那条简单命令作废，却不会终止整个脚本，最后脚本退出码甚至可能是 0——只看退出码的调度系统会误判任务成功。进阶部分还会给出 5.3.20 与 5.2.26 之间算术语法错误消息文本前缀的真实差异。

## 操作与核心参数

下面这段代码可直接用 Git Bash 运行（已避开仅 5.3 才有的特性），演示整数除法向零截断与前导零八进制陷阱、十进制强转的正确姿势和负号位置、64 进制字符值与 37 进制大小写分歧、变量递归求值和命令替换字符串报错边界、`let` 退出码反转与 `set -e` 下后置自增中止对照，以及 C 风格循环变量残留。所有预期错误都重定向进临时目录文件并自动清理。

```bash
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT

echo "div_mod: 7/2=$((7/2)) -7/2=$((-7/2)) -7%3=$((-7%3)) 010=$((010)) max+1=$((9223372036854775807 + 1))"

v=09
o=$( ( echo $((v)) ) 2>"$D/oct.err"); r=$?
t=$(<"$D/oct.err")
echo "octal_trap: v=$v naive_rc=$r dec_10hash=$((10#$v)) err_has_base=$([[ "$t" == *'value too great for base'* ]] && echo yes || echo no)"

o=$( ( echo $((10#-5)) ) 2>"$D/neg.err"); r=$?
echo "ten_hash_negative: rc=$r use_minus_outside=$((-10#5))"

echo "base64: 16#ff=$((16#ff)) 36#a=$((36#a)) 36#A=$((36#A)) 37#A=$((37#A)) 64#a=$((64#a)) 64#A=$((64#A)) 64#@=$((64#@)) 64#_=$((64#_))"
o=$( ( echo $((37#B)) ) 2>"$D/b37.err"); r=$?
echo "base37_upperB: rc=$r (uppercase B value is 37, must be < base)"

a=b; b=c; c=42
echo "recursive_var: a->b->c -> $((a))"
o=$( ( s='$(echo 99)'; echo $((s)) ) 2>"$D/s.err"); r=$?
t=$(<"$D/s.err")
echo "cmdsubst_in_scalar_string: rc=$r out_empty=$([[ -z "$o" ]] && echo yes || echo no) has_syntax=$([[ "$t" == *'syntax error'* ]] && echo yes || echo no)"

let 'x = 0'; rl0=$?
let 'x = 5'; rl5=$?
echo "let_status: x=0 rc=$rl0, x=5 rc=$rl5 (numeric result 0 gives exit status 1)"

o1=$( ( set -e; count=0; ((count++)); echo NOPE ) 2>"$D/se1"); r1=$?
o2=$( ( set -e; count=0; ((++count)); echo "alive:$count" ) 2>"$D/se2"); r2=$?
echo "set_e_inc: post count++ -> rc=$r1 out=[$o1] | pre ++count -> rc=$r2 out=[$o2]"

c=0
for ((i=0, j=10; i<3; i++, j--)); do c=$((c + i + j)); done
echo "cstyle_for: sum=$c i_after=$i j_after=$j (loop vars stay in current shell)"

exit 0
```

| 双版本实测行为与坑点边界 | 语义规则与默认值 | 双版本实测行为与坑点边界 |
|---|---|---|
| `$(( expr ))` 整数算术展开 | 只做 64 位有符号整数运算；在执行简单命令前先展开所有算式 | 除法向零截断、余数随被除数符号；溢出按补码回绕不报错；展开失败会让整条简单命令作废 |
| `10#` 十进制基数前缀与前导零八进制字面量 | 无前缀数字以 0 开头按八进制解析；`base#` 强制指定数字进制 | `08` 报 value too great for base；`10#` 只对纯十进制数字字符有效，紧跟负号或正号会报非法整数常量 |
| `base#number` 进制数字映射 | 基数有效范围 2 到 64，数字字符值必须严格小于基数 | 0-9 为 0-9，小写字母 a-z 为 10-35；基数大于 36 时大写 A-Z 是 36-61，随后 `@` 是 62、下划线是 63 |
| `base#` 非法进制基数的报错分类文本 | 基数合法范围 2 到 64，不同错误类型分类不同 | 基数 1 和 65 报 invalid arithmetic base；基数 0 报 invalid number，文案不同 |
| `$(( var ))` 变量名递归求值规则 | 变量值若是变量名或算术表达式字符串会继续递归解析 | 链式引用与表达式都支持，首尾空格忽略；循环自引用报递归层数超限；普通变量值里的美元括号不执行命令 |
| `let` 与 `(( expr ))` 退出状态码 | 算术结果为 0 返回退出码 1，非 0 返回退出码 0；`let` 多参数看末项 | 表达式为 0 时赋值副作用已发生但命令状态是失败；在 `set -e` 下直接执行会中止脚本 |
| `set -u` 严格未设置变量选项与算术 | 默认未开 nounset 时未定义变量按 0 计算；`set -u` 下拒绝未定义变量 | 未设置变量报 unbound variable；已定义为空串的变量仍合法按 0 算；可用参数默认值语法给兜底值 |
| C 风格 `for (( init; cond; step ))` | 三段式 C 循环语法，支持逗号表达式；`continue` 会执行步进段 | 循环变量留在当前 shell 作用域不自动清理；`for (( ;; ))` 为空条件死循环，需配 `break` 退出 |

## 从日期时间戳与外部输入安全计算数值

假设你维护按小时分片处理日志的 Bash 脚本：用 `date` 拿到两位月份、小时字符串（如 08、09），转成数字做偏移计算，同时读入外部批次序号和十六进制掩码做运算。脚本开头写了 `set -euo pipefail`，结果到八月报八进制越界退出，计数从 0 后置自增第一次就中断，函数内循环还把外层同名索引变量改乱了。

对保证非负的日期数字先确认后加 `10#` 强转；对可能带负号的外部参数先用锚定正则校验整数格式，拆出负号对绝对值用 `10#` 再乘回符号。循环计数在 `set -e` 下优先用普通算术赋值语句或前置自增；函数内循环变量一律声明 `local` 避免 Bash 动态作用域污染外层。

同时不可信输入别直接拼进算术源码或含下标的表达式字符串，本机实验已证实部分下标文本路径会执行命令替换，先用纯数字白名单校验最安全；发布前在 5.3 与 5.2 两套 Bash 上各跑一遍核心用例。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `bash demo.sh`），保存为同名脚本即可在本机复现验证：

```bash
#!/usr/bin/env bash
set +e
set +u
BASH52='C:/Program Files/Git/bin/bash.exe'
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

has_sub() {
  [[ "$1" == *"$2"* ]]
}

err_file_has() {
  local t
  t=$(<"$1")
  [[ "$t" == *"$2"* ]]
}

err_file_lacks() {
  local t
  t=$(<"$1")
  [[ "$t" != *"$2"* ]]
}

run_bash_file() {
  local which="$1" file="$2"
  local out="$TMPD/last_run.out" err="$TMPD/last_run.err"
  if [[ "$which" == '52' ]]; then
    local wf
    wf=$(cygpath -m "$file")
    "$BASH52" "$wf" >"$out" 2>"$err" </dev/null
  else
    "$BASH" "$file" >"$out" 2>"$err" </dev/null
  fi
  RUN_RC=$?
  RUN_OUT=$(<"$out")
  RUN_ERR=$(<"$err")
}

run_both_expect_token() {
  local file="$1" token="$2"
  run_bash_file cur "$file"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == "$token" && -z "$RUN_ERR" ]] || return 1
  run_bash_file 52 "$file"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == "$token" && -z "$RUN_ERR" ]] || return 1
  return 0
}

run_both_expect_rc_err() {
  local file="$1" pat="$2"
  run_bash_file cur "$file"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" "$pat" || return 1
  run_bash_file 52 "$file"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" "$pat" || return 1
  return 0
}

results=()
run_check() {
  local name="$1" fn="$2"
  local out_f="$TMPD/chk_${name}.out" err_f="$TMPD/chk_${name}.err"
  "$fn" >"$out_f" 2>"$err_f"
  local rc=$?
  if [[ "$rc" == '0' ]]; then
    results+=("$name=true")
  else
    results+=("$name=false")
    if [[ "${SANDBOX_DEBUG:-0}" == '1' ]]; then
      printf 'DEBUG_FAIL_KEY=%s\n' "$name" >&2
      local et
      et=$(<"$err_f")
      printf '%s\n' "$et" >&2
    fi
  fi
}

emit_results() {
  [[ "${#results[@]}" == '10' ]] || exit 1
  local line
  for line in "${results[@]}"; do
    [[ "$line" == *=true ]] || exit 1
  done
  printf '%s\n' "${results[@]}"
}

check_01_int_math_wrap() {
  [[ $((7/2)) == 3 ]] || return 1
  [[ $((-7/2)) == -3 ]] || return 1
  [[ $((7/-2)) == -3 ]] || return 1
  [[ $((-7%3)) == -1 ]] || return 1
  [[ $((7%-3)) == 1 ]] || return 1
  [[ $((-7%-3)) == -1 ]] || return 1
  [[ $((0xFF)) == 255 ]] || return 1
  [[ $((0X10)) == 16 ]] || return 1
  [[ $((010)) == 8 ]] || return 1
  [[ $((1 << 4)) == 16 ]] || return 1
  [[ $((16 >> 2)) == 4 ]] || return 1
  [[ $((9223372036854775807 + 1)) == -9223372036854775808 ]] || return 1
  [[ $((-9223372036854775808 - 1)) == 9223372036854775807 ]] || return 1
  local a b r
  r=$(( a=1, b=2, a+b ))
  [[ "$r" == 3 && "$a" == 1 && "$b" == 2 ]] || return 1

  local f="$TMPD/cross_int.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
out="$((7/2)),$((-7/2)),$((7/-2)),$((-7%3)),$((7%-3)),$((0xFF)),$((010)),$((9223372036854775807 + 1)),$((-9223372036854775808 - 1))"
a=1; b=2; r=$(( a, b, a+b ))
if [[ "$out" == '3,-3,-3,-1,1,255,8,-9223372036854775808,9223372036854775807' && "$r" == '3' && "$a" == '1' && "$b" == '2' ]]; then
  echo CROSS_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_02_octal_ten_hash() {
  [[ $((010)) == 8 ]] || return 1
  local v m
  v=09
  [[ $((10#$v)) == 9 ]] || return 1
  v=08
  [[ $((10#$v)) == 8 ]] || return 1
  v=0
  [[ $((10#$v)) == 0 ]] || return 1
  v=5
  [[ $((-10#$v)) == -5 ]] || return 1
  m=08
  [[ $((10#$m + 1)) == 9 ]] || return 1

  local f="$TMPD/cross_oct.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
o1=$( ( echo $((08)) ) 2>"$D/e1"); r1=$?
o2=$( ( echo $((09)) ) 2>"$D/e2"); r2=$?
[[ "$r1" == '1' && "$r2" == '1' && -z "$o1" && -z "$o2" ]] || exit 1
t1=$(<"$D/e1"); t2=$(<"$D/e2")
[[ "$t1" == *'value too great for base'* && "$t2" == *'value too great for base'* ]] || exit 1

v=-5
o=$( ( echo $((10#$v)) ) 2>"$D/e3"); r=$?
[[ "$r" == '1' && -z "$o" ]] || exit 1
t3=$(<"$D/e3")
[[ "$t3" == *'invalid integer constant'* ]] || exit 1

for bad in '+5' ' 5' '' '-09'; do
  v="$bad"
  o=$( ( echo $((10#$v)) ) 2>"$D/e4"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || exit 1
  t4=$(<"$D/e4")
  [[ "$t4" == *'invalid integer constant'* ]] || exit 1
done
v='0x10'
o=$( ( echo $((10#$v)) ) 2>"$D/e5"); r=$?
t5=$(<"$D/e5")
[[ "$r" == '1' && -z "$o" && "$t5" == *'value too great for base'* ]] || exit 1
echo CROSS_OK
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_03_whole_cmd_redir_abort() {
  local o1 r1 o2 r2
  o1=$( ( echo BEFORE $((2#102)) AFTER ) 2>"$TMPD/e1.err" )
  r1=$?
  [[ "$r1" == '1' && -z "$o1" ]] || return 1
  err_file_has "$TMPD/e1.err" 'value too great for base' || return 1
  err_file_has "$TMPD/e1.err" '2#102' || return 1

  local target="$TMPD/never_created_out.txt"
  o2=$( ( echo BEFORE $((2#102)) AFTER > "$target" ) 2>"$TMPD/e2.err" )
  r2=$?
  [[ "$r2" == '1' && -z "$o2" ]] || return 1
  [[ ! -e "$target" ]] || return 1

  local ok_line
  ok_line=$(echo BEFORE $((2#1010)) AFTER)
  [[ "$ok_line" == 'BEFORE 10 AFTER' ]] || return 1

  local f="$TMPD/cross_cmdabort.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
o=$( ( echo BEFORE $((2#102)) AFTER ) 2>"$D/e1" )
r=$?
[[ "$r" == '1' && -z "$o" ]] || exit 1
t="$D/should_not_exist.txt"
( echo hi $((2#102)) there > "$t" ) 2>"$D/e2"
r2=$?
[[ "$r2" == '1' && ! -e "$t" ]] || exit 1
echo CROSS_OK
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_04_base_hash_digits_range() {
  [[ $((16#ff)) == 255 && $((16#FF)) == 255 && $((2#1010)) == 10 ]] || return 1
  [[ $((36#a)) == 10 && $((36#A)) == 10 && $((36#z)) == 35 && $((36#Z)) == 35 ]] || return 1
  [[ $((37#A)) == 36 && $((37#a)) == 10 && $((37#b)) == 11 ]] || return 1
  [[ $((62#Z)) == 61 && $((63#@)) == 62 && $((64#@)) == 62 && $((64#_)) == 63 ]] || return 1
  [[ $((64#0)) == 0 && $((64#9)) == 9 && $((64#a)) == 10 && $((64#z)) == 35 ]] || return 1
  [[ $((64#A)) == 36 && $((64#Z)) == 61 ]] || return 1

  local o r
  o=$( ( echo $((62#@)) ) 2>"$TMPD/e_at.err"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  err_file_has "$TMPD/e_at.err" 'value too great for base' || return 1

  o=$( ( echo $((63#_)) ) 2>"$TMPD/e_us.err"); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/e_us.err" 'value too great for base' || return 1

  o=$( ( echo $((37#B)) ) 2>"$TMPD/e_b.err"); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/e_b.err" 'value too great for base' || return 1

  o=$( ( echo $((1#1)) ) 2>"$TMPD/e_b1.err"); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/e_b1.err" 'invalid arithmetic base' || return 1

  o=$( ( echo $((65#1)) ) 2>"$TMPD/e_b65.err"); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/e_b65.err" 'invalid arithmetic base' || return 1

  o=$( ( echo $((0#1)) ) 2>"$TMPD/e_b0.err"); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/e_b0.err" 'invalid number' || return 1
  err_file_lacks "$TMPD/e_b0.err" 'invalid arithmetic base' || return 1

  local f="$TMPD/cross_digits.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
s="$((16#ff)),$((16#FF)),$((36#a)),$((36#A)),$((37#A)),$((37#a)),$((37#b)),$((62#Z)),$((63#@)),$((64#@)),$((64#_))"
if [[ "$s" == '255,255,10,10,36,10,11,61,62,62,63' ]]; then
  echo CROSS_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_05_error_wording_cross_versions() {
  local f="$TMPD/bad_expr.sh"
  cat > "$f" <<'EOF'
s='1 + $((2*3))'; echo $((s))
EOF
  run_bash_file cur "$f"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" 'arithmetic syntax error: operand expected' || return 1

  run_bash_file 52 "$f"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" 'syntax error: operand expected' || return 1
  if has_sub "$RUN_ERR" 'arithmetic syntax error'; then
    return 1
  fi

  local fd="$TMPD/div_zero.sh"
  printf '%s\n' 'echo $((1/0))' > "$fd"
  run_both_expect_rc_err "$fd" 'division by 0' || return 1

  local fb="$TMPD/bad_digit16.sh"
  printf '%s\n' 'echo $((16#1g))' > "$fb"
  run_both_expect_rc_err "$fb" 'value too great for base' || return 1
  return 0
}

check_06_recursive_chain_cycle() {
  local a b c x s arr i w v
  a=b; b=c; c=42
  [[ $((a)) == 42 ]] || return 1
  x=10; s='x + 1'
  [[ $((s)) == 11 ]] || return 1
  b=3; a='b+1'
  [[ $((a)) == 4 ]] || return 1
  arr=(111 222 333); i=1; w='arr[i]'
  [[ $((w)) == 222 ]] || return 1
  v='1 + 2 * 3'
  [[ $((v)) == 7 ]] || return 1
  v=' 42 '
  [[ $((v)) == 42 ]] || return 1

  local o r
  o=$( ( a=a; echo $((a)) ) 2>"$TMPD/cyc.err" ); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  err_file_has "$TMPD/cyc.err" 'expression recursion level exceeded' || return 1

  local f="$TMPD/cross_rec.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
a=b; b=c; c=42
s='x + 1'; x=10
v1=$((a)); v2=$((s))
o1=$( ( b='a'; a='b'; echo $((a)) ) 2>"$D/ec" ); r1=$?
t=$(<"$D/ec")
if [[ "$v1" == '42' && "$v2" == '11' && "$r1" == '1' && -z "$o1" && "$t" == *'expression recursion level exceeded'* ]]; then
  echo CROSS_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_07_let_arith_status_codes() {
  local x r0 r5 a b rm
  let 'x = 0'; r0=$?
  [[ "$r0" == '1' && "$x" == '0' ]] || return 1
  let 'x = 5'; r5=$?
  [[ "$r5" == '0' && "$x" == '5' ]] || return 1
  let 'a=1' 'b=0'; rm=$?
  [[ "$rm" == '1' && "$a" == '1' && "$b" == '0' ]] || return 1
  let 'a=1' 'b=2'; rm=$?
  [[ "$rm" == '0' ]] || return 1

  (( x = 0 )); local ra0=$?
  (( x = 5 )); local ra5=$?
  [[ "$ra0" == '1' && "$ra5" == '0' ]] || return 1
  x=7; (( x > 3 )); local rgt1=$?
  x=2; (( x > 3 )); local rgt2=$?
  [[ "$rgt1" == '0' && "$rgt2" == '1' ]] || return 1
  x=7
  if (( x > 3 )); then :; else return 1; fi
  x=2
  if (( x > 3 )); then return 1; fi

  local f="$TMPD/let_unquoted.sh"
  printf '%s\n' 'let x = 1 + 2' > "$f"
  run_both_expect_rc_err "$f" 'operand expected' || return 1

  local fc="$TMPD/cross_let.sh"
  cat > "$fc" <<'EOF'
let 'y=0'; r0=$?
let 'y=5'; r5=$?
if [[ "$r0" == '1' && "$r5" == '0' && "$y" == '5' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$fc" CROSS_OK || return 1
  return 0
}

check_08_set_e_traps_safe_forms() {
  local o r
  o=$( ( set -e; let 'y = 0'; echo NOPE ) 2>"$TMPD/se1.e"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  o=$( ( set -e; (( y = 0 )); echo NOPE ) 2>"$TMPD/se2.e"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  o=$( ( set -e; count=0; ((count++)); echo "alive $count" ) 2>"$TMPD/se3.e"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  o=$( ( set -e; x=-1; (( x += 1 )); echo NOPE ) 2>"$TMPD/se4.e"); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1

  o=$( ( set -e; count=0; ((++count)); echo "alive $count" ) 2>"$TMPD/se5.e"); r=$?
  [[ "$r" == '0' && "$o" == 'alive 1' ]] || return 1
  o=$( ( set -e; count=0; count=$((count + 1)); echo "alive $count" ) 2>"$TMPD/se6.e"); r=$?
  [[ "$r" == '0' && "$o" == 'alive 1' ]] || return 1
  o=$( ( set -e; count=0; (( count++ )) || true; echo "alive $count" ) 2>"$TMPD/se7.e"); r=$?
  [[ "$r" == '0' && "$o" == 'alive 1' ]] || return 1

  local f="$TMPD/cross_sete.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
o1=$( ( set -e; count=0; ((count++)); echo NOPE ) 2>/dev/null ); r1=$?
o2=$( ( set -e; count=0; ((++count)); echo "ok:$count" ) 2>/dev/null ); r2=$?
o3=$( ( set -e; let 'y = 0'; echo NOPE ) 2>/dev/null ); r3=$?
if [[ "$r1" == '1' && -z "$o1" && "$r2" == '0' && "$o2" == 'ok:1' && "$r3" == '1' && -z "$o3" ]]; then
  echo CROSS_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_09_unset_nounset_assign_inc() {
  local uu_out
  uu_out=$(( uu_never_set_0922 + 5 ))
  [[ "$uu_out" == '5' ]] || return 1
  local e=''
  [[ $(( e + 1 )) == 1 ]] || return 1

  local o r
  o=$( ( set -u; echo $(( uu_unset_0922 + 1 )) ) 2>"$TMPD/nu.err" ); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/nu.err" 'unbound variable' || return 1

  o=$( ( set -u; e=''; echo $(( e + 1 )) ) 2>"$TMPD/empty.err" ); r=$?
  [[ "$r" == '0' && "$o" == '1' ]] || return 1
  o=$( ( set -u; unset uu2; echo $(( ${uu2:-0} + 5 )) ) 2>"$TMPD/def.err" ); r=$?
  [[ "$r" == '0' && "$o" == '5' ]] || return 1

  unset zz
  local rzz
  rzz=$(( zz = 7 ))
  [[ "$rzz" == '7' && "$zz" == '7' && -v zz ]] || return 1
  local n=10 rn
  (( n += 5 )); rn=$?
  [[ "$rn" == '0' && "$n" == '15' ]] || return 1
  local k=5 p1 p2
  p1=$((k++)); p2=$((++k))
  [[ "$p1" == '5' && "$p2" == '7' && "$k" == '7' ]] || return 1

  local f="$TMPD/cross_unset.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
o=$( ( set -u; echo $(( zz_uu + 5 )) ) 2>"$D/no_err"); r=$?
k=5; p1=$((k++)); p2=$((++k))
if [[ "$r" == '1' && "$p1" == '5' && "$p2" == '7' && "$k" == '7' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_10_cstyle_loop_scope_leak() {
  local c=0 i j
  for ((i=0, j=10; i<3; i++, j--)); do
    c=$((c + i + j))
  done
  [[ "$c" == '30' && "$i" == '3' && "$j" == '7' ]] || return 1

  local cnt=0
  for (( ;; )); do
    cnt=$((cnt + 1))
    if (( cnt >= 3 )); then
      break
    fi
  done
  [[ "$cnt" == '3' ]] || return 1

  local g=0 i=99
  f_leak() { for ((i=0; i<2; i++)); do g=$((g + 1)); done; }
  f_local() { local i; for ((i=0; i<2; i++)); do g=$((g + 1)); done; }
  f_leak
  local leak_i="$i"
  i=99
  f_local
  local local_i="$i"
  [[ "$leak_i" == '2' && "$local_i" == '99' && "$g" == '4' ]] || return 1

  local f="$TMPD/cross_for.sh"
  cat > "$f" <<'EOF'
c=0
for ((i=0, j=10; i<3; i++, j--)); do c=$((c + i + j)); done
if [[ "$c" == '30' && "$i" == '3' && "$j" == '7' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

run_check int_math_wrap_cross_ok check_01_int_math_wrap
run_check octal_ten_hash_cross_ok check_02_octal_ten_hash
run_check whole_cmd_redir_abort_ok check_03_whole_cmd_redir_abort
run_check base_hash_digits_range_ok check_04_base_hash_digits_range
run_check syntax_wording_53_vs_52_ok check_05_error_wording_cross_versions
run_check recursive_chain_cycle_ok check_06_recursive_chain_cycle
run_check let_arith_status_cross_ok check_07_let_arith_status_codes
run_check set_e_traps_safe_forms_ok check_08_set_e_traps_safe_forms
run_check unset_nounset_assign_inc_ok check_09_unset_nounset_assign_inc
run_check cstyle_loop_scope_leak_ok check_10_cstyle_loop_scope_leak
emit_results
```

在干净临时目录中执行 `bash demo.sh` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
int_math_wrap_cross_ok=true
octal_ten_hash_cross_ok=true
whole_cmd_redir_abort_ok=true
base_hash_digits_range_ok=true
syntax_wording_53_vs_52_ok=true
recursive_chain_cycle_ok=true
let_arith_status_cross_ok=true
set_e_traps_safe_forms_ok=true
unset_nounset_assign_inc_ok=true
cstyle_loop_scope_leak_ok=true
```

![Bash 算术展开实战：进制前缀、base# 进制与 set -e 退出码陷阱 终端实测输出截图](/images/bash-arithmetic-base-hash-cstyle-let-output.png)

前两项核对整数运算语义与前导零陷阱。`int_math_wrap_cross_ok=true` 验证 64 位整数规则：正七除二得 3，负七除二得 -3（向零截断，与 Python 双斜线地板除得 -4 不同），正七除以负二也是 -3；负七模三得 -1、正七模负三得 1、负七模负三得 -1（余数符号永远跟被除数一致）；`0xFF` 与 `0X10` 大小写前缀十六进制分别是 255 和 16，`010` 是 8，左移右移按 64 位整数工作；`9223372036854775807` 加 1 回绕成 `-9223372036854775808`、最小负数再减 1 回绕成最大正数，无异常也无大整数；逗号运算符依次求值并返回末项值（本例得 3）且对 `a`、`b` 的赋值保留下来。脚本把同一组值在 Git Bash 5.2.26 子进程里也跑了一遍，得到完全一致的摘要串。`octal_ten_hash_cross_ok=true` 确认 `$((08))` 和 `$((09))` 都返回状态 1 且报 `value too great for base`，而加 `10#` 后 `09` 得 9、`08` 得 8，`10#` 前放负号（`-10#$v` 配正数幅值 5）能得 -5。但直接把 `10#` 和变量拼在一起时，若 `v` 是 `-5`、`+5`、带前导空格、`''` 空串或 `-09` 都会报 `invalid integer constant`——因为 `10#` 后面必须紧跟合法数字字符，负号正号空格都不算；若 `v` 是 `0x10` 则报 `value too great for base`（因为 `x` 不是十进制数字）。所以处理负数必须先拆符号或用先验整数格式，不能盲目套 `10#`。

第三到第五项测整命令作废效应、进制字符表和跨版本报错文本差异。`whole_cmd_redir_abort_ok=true` 验证了极具迷惑性的现象：子 shell 里执行一句同时含 `BEFORE` 文本和坏算式 `$((2#102))` 的 `echo`，结果返回码为 1，但捕获到的 stdout 是**空字符串**——`BEFORE` 根本没打印！原因是 Bash 在执行该简单命令之前先完成所有词展开，算术展开失败整条命令直接作废；把这句加上 `>` 输出重定向时目标文件也**根本不会被创建**（重定向建立发生在展开成功之后），而换成合法的 `2#1010` 则正常输出前后两段文本。`base_hash_digits_range_ok=true` 核对进制细节：基数下限 1 和上限 65 都报 `invalid arithmetic base`，但基数写 0 时报的是 **`invalid number`**（消息不同且不含 invalid arithmetic base）；`16#ff` 与 `16#FF` 都是 255，`36#a` 与 `36#A` 都是 10；超过 36 后 `37#A` 是 36 而 `37#a` 是 10、`37#b` 是 11，唯独 `37#B` 报错（大写 B 值是 37 不小于基数 37）；`@` 值 62 在 62 进制超界、到 63 进制得 62，`_` 值 63 在 63 进制超界、到 64 进制得 63。`syntax_wording_53_vs_52_ok=true` 实测了两个版本的错误文本差异：同一句含字面嵌套算术表达式的变量字符串触发语法错误时，**Bash 5.3.20** 报 `arithmetic syntax error: operand expected`，而 **Git Bash 5.2.26** 报 `syntax error: operand expected`（没有 arithmetic 前缀）——跨版本断言只写两边共有的 `syntax error` 或 `operand expected` 子串才不会误判。除零 `$((1/0))` 两版都报 `division by 0` 退出码 1；`16#1g` 里小写 `g` 值是 16 超过十六进制，两版都报 `value too great for base`。

第六到第八项聚焦变量递归、退出码反转与 `set -e` 联动。`recursive_chain_cycle_ok=true` 显示 `a` 值是变量名 `b`、`b` 值是 `c`、c=42 时 `$((a))` 沿链算出 42；变量 `s` 值为字符串 `'x + 1'`（x=10）时算出 11；值为 `'1 + 2 * 3'` 时按运算符优先级算得 7（乘法优先于加法），值为带空格的 `' 42 '` 时忽略空白得 42；字符串形式的数组引用 w='arr[i]' 也能算出对应元素值 222；自引用 a=a 在子 shell 中报 `expression recursion level exceeded` 退出码 1。`let_arith_status_cross_ok=true` 钉死退出码反转：`let` 算式 `x` 赋 0 时返回退出码 1（但变量 `x` 已被改成 0），算式 `x` 赋 5 时返回 0；`let` 传多个参数时退出码取最后一个表达式，所以 a=1 在前 b=0 在后时整体状态是 1 但 `a` 照样被赋成了 1。`(( ))` 同理（赋 0 状态 1、赋 5 状态 0），而关系判断 `x > 3` 为真时返回 shell 成功状态 0、为假返回 1，因此在 `if (( ... ))` 条件里语义自然顺。不加引号的 let x = 1 + 2 会把每个词当独立表达式，在 `=` 记号处报语法错误，含空格表达式务必整体加引号或写 `(( ))`。`set_e_traps_safe_forms_ok=true` 在 `set -e` 子 shell 中证明：`let` 赋 0、(( y = 0 ))、count=0 时执行 `((count++))`、甚至 x=-1 执行 (( x += 1 )) 让结果恰好变成 0，四种情况全部以状态 1 中止且后续输出完全没机会执行！对照之下，用前置自增（第一次值就是 1，状态 0）、普通算术赋值语句（count=$((count + 1)) 赋值简单命令恒返回成功 0）或在后置自增后用双竖线接 `true` 三种写法都能活过 `set -e` 并把 `count` 正确加到 1，Git Bash 5.2.26 复核结果一致。

最后两项处理未定义变量、自增顺序与 C 风格循环。`unset_nounset_assign_inc_ok=true` 显示未设置变量在普通模式下算术里按 0 参与运算（加 5 得 5），开启 `set -u` 后未设置变量报 `unbound variable` 退出 1，但已赋值为空字符串的变量在 `set -u` 下依然合法且算术按 0 处理（加 1 得 1）——`set -u` 查的是变量是否已设置而不是值非空；用参数默认值语法给未设置变量提供数字默认文本可在 `set -u` 下正常工作。在算术内部给未定义变量赋值会真正创建变量（`-v` 检查为真）并返回值 7；复合加法赋值让 `n` 从 10 变 15 且语句状态为 0（结果 15 非零）；后置与前置自增对照得到旧值 5 与新值 7，变量最终停在 7。`cstyle_loop_scope_leak_ok=true` 验证 `i` 从 0、`j` 从 10 同步增减的三步循环体累加和为 30（三对组合各自相加都是 10），循环结束后 `i` 停在 3、`j` 停在 7 不会自动清理；三段全空的 `for` 配显式计数 `break` 准确执行 3 次退出；函数内不写 `local` 的循环变量因 Bash 动态作用域会改动调用方同名变量（调用方 `i` 被改成 2），加 `local i` 后调用方变量保持原值 99 不变；以上关键数值也在 5.2.26 子进程复核一致。

## 常见报错与排查对照

下表整理 Bash 整数算术展开与 `let` 在常见运维脚本里的报错现象、触发原因和稳妥处理方式，便于对照 stderr 文本快速排障。

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| value too great for base (error token is "08") | 把带前导零的月份小时等字符串直接放进算术，前导零触发八进制解析而 8、9 不是八进制数字 | 非负纯数字确认后用 `10#` 前缀转十进制；外部输入先过整数正则再转换 |
| invalid integer constant (error token is "10#") | 把 `10#` 与负数、`+` 号、空格或空变量直接拼接，前缀后没有紧跟十进制数字 | 先用正则验证整数格式并分离正负号，对绝对值数字部分用 `10#` 计算 |
| invalid arithmetic base | `base#` 的基数写成 1 或 65 等超出 2 到 64 范围的值 | 检查进制基数是否在 2 到 64 之间；注意基数 0 报错文案是 invalid number 而非本条 |
| value too great for base (error token is "37#B") | 基数大于 36 时误把大写字母当小写等价处理，大写 B 的数值是 37 超过基数 | 超过 36 进制后按大小写敏感字符表选数字，确保每个字符映射值小于基数 |
| value too great for base (error token is "2#102") 且 echo 无输出 | 简单命令中任一 `$(( ))` 展开失败导致整条命令在执行前作废，输出文件也不会创建 | 把算术计算拆成独立的赋值语句先算好并检查成败，再执行输出或重定向命令 |
| set -e 脚本在 `((count++))` 或 `let` 处退出码 1 | 算术结果恰好为 0（如从 0 后置自增、赋值为 0）导致命令返回失败状态 1 触发 set -e | 计数递增改用 `count=$((count + 1))` 赋值语句或前置自增 `((++count))` |
| unbound variable | 开启 `set -u` 后算术表达式引用了从未赋值的变量名 | 给变量先初始化默认值，或在表达式里用参数默认值展开语法提供数值兜底 |
| arithmetic syntax error 在 5.3 与 5.2 文本不一致 | 5.3 消息带 arithmetic syntax error 前缀，而 5.2 只写 syntax error | 跨版本脚本与测试断言匹配公共子串 syntax error 或 operand expected，不死写全串 |

## 命令替换精确边界与进制字母全扫描

进阶脚本对 2 到 64 进制做全 26 字母系统扫描，用真实临时标记文件验证变量递归求值与数组下标中的命令替换执行边界（纠正「存进变量就绝不执行」或「带变量就必执行」两种一刀切误传），测量下标命令替换的实际执行次数与逻辑短路副作用，并区分关联数组下标、运算符优先级、`set -e` 条件豁免以及运行期错误与解析期错误的退出码层级。

```bash
#!/usr/bin/env bash
set +e
set +u
BASH52='C:/Program Files/Git/bin/bash.exe'
TMPD=$(mktemp -d)
trap 'rm -rf "$TMPD"' EXIT

has_sub() {
  [[ "$1" == *"$2"* ]]
}

err_file_has() {
  local t
  t=$(<"$1")
  [[ "$t" == *"$2"* ]]
}

err_file_lacks() {
  local t
  t=$(<"$1")
  [[ "$t" != *"$2"* ]]
}

run_bash_file() {
  local which="$1" file="$2"
  local out="$TMPD/last_run.out" err="$TMPD/last_run.err"
  if [[ "$which" == '52' ]]; then
    local wf
    wf=$(cygpath -m "$file")
    "$BASH52" "$wf" >"$out" 2>"$err" </dev/null
  else
    "$BASH" "$file" >"$out" 2>"$err" </dev/null
  fi
  RUN_RC=$?
  RUN_OUT=$(<"$out")
  RUN_ERR=$(<"$err")
}

run_both_expect_token() {
  local file="$1" token="$2"
  run_bash_file cur "$file"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == "$token" && -z "$RUN_ERR" ]] || return 1
  run_bash_file 52 "$file"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == "$token" && -z "$RUN_ERR" ]] || return 1
  return 0
}

run_both_expect_rc_err() {
  local file="$1" pat="$2"
  run_bash_file cur "$file"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" "$pat" || return 1
  run_bash_file 52 "$file"
  [[ "$RUN_RC" == '1' && -z "$RUN_OUT" ]] || return 1
  has_sub "$RUN_ERR" "$pat" || return 1
  return 0
}

results=()
run_check() {
  local name="$1" fn="$2"
  local out_f="$TMPD/chk_${name}.out" err_f="$TMPD/chk_${name}.err"
  "$fn" >"$out_f" 2>"$err_f"
  local rc=$?
  if [[ "$rc" == '0' ]]; then
    results+=("$name=true")
  else
    results+=("$name=false")
    if [[ "${SANDBOX_DEBUG:-0}" == '1' ]]; then
      printf 'DEBUG_FAIL_KEY=%s\n' "$name" >&2
      local et
      et=$(<"$err_f")
      printf '%s\n' "$et" >&2
    fi
  fi
}

emit_results() {
  [[ "${#results[@]}" == '10' ]] || exit 1
  local line
  for line in "${results[@]}"; do
    [[ "$line" == *=true ]] || exit 1
  done
  printf '%s\n' "${results[@]}"
}

to_dec_strict() {
  local s="$1" sign=1 mag
  [[ "$s" =~ ^-?[0-9]+$ ]] || return 2
  if [[ "$s" == -* ]]; then
    sign=-1
    mag="${s#-}"
  else
    mag="$s"
  fi
  printf '%s\n' "$(( sign * 10#$mag ))"
}

check_01_ten_hash_strict_guard() {
  local o e1="$TMPD/td.err" r
  o=$(to_dec_strict 09 2>"$e1"); r=$?
  [[ "$r" == '0' && "$o" == '9' && ! -s "$e1" ]] || return 1
  o=$(to_dec_strict 08 2>"$e1"); r=$?
  [[ "$r" == '0' && "$o" == '8' ]] || return 1
  o=$(to_dec_strict -09 2>"$e1"); r=$?
  [[ "$r" == '0' && "$o" == '-9' ]] || return 1
  o=$(to_dec_strict 007 2>"$e1"); r=$?
  [[ "$r" == '0' && "$o" == '7' ]] || return 1
  o=$(to_dec_strict -0 2>"$e1"); r=$?
  [[ "$r" == '0' && "$o" == '0' ]] || return 1

  local bad
  for bad in '0x10' ' 5' '5 ' '' '08a' '--5' '1_0' '+5'; do
    o=$(to_dec_strict "$bad" 2>"$e1"); r=$?
    [[ "$r" == '2' && -z "$o" && ! -s "$e1" ]] || return 1
  done

  local f="$TMPD/adv_tenhash.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
v=-5
o=$( ( echo $((10#$v)) ) 2>"$D/th_err"); r=$?
t=$(<"$D/th_err")
v=5
n=$(( -10#$v ))
if [[ "$r" == '1' && -z "$o" && "$n" == '-5' && "$t" == *'invalid integer constant'* ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_02_base64_full_letter_sweep() {
  local alpha='abcdefghijklmnopqrstuvwxyz'
  local upper_alpha='ABCDEFGHIJKLMNOPQRSTUVWXYZ'
  local i ch up i10 i36
  for (( i = 0; i < 26; i++ )); do
    ch="${alpha:i:1}"
    up="${upper_alpha:i:1}"
    i10=$((i + 10))
    i36=$((i + 36))
    [[ $((64#$ch)) == $i10 ]] || return 1
    [[ $((64#$up)) == $i36 ]] || return 1
    [[ $((36#$ch)) == $i10 ]] || return 1
    [[ $((36#$up)) == $i10 ]] || return 1
    [[ $((37#$ch)) == $i10 ]] || return 1
    if [[ "$i" == '0' ]]; then
      [[ $((37#$up)) == 36 ]] || return 1
    else
      local o r
      o=$( ( echo $((37#${upper_alpha:i:1})) ) 2>"$TMPD/b37.err" )
      r=$?
      [[ "$r" == '1' && -z "$o" ]] || return 1
      err_file_has "$TMPD/b37.err" 'value too great for base' || return 1
    fi
  done

  [[ $((62#Z)) == 61 && $((61#z)) == 35 ]] || return 1
  local o r
  o=$( ( echo $((61#Z)) ) 2>"$TMPD/b61.err" ); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$TMPD/b61.err" 'value too great for base' || return 1

  local f="$TMPD/adv_b64.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
alpha='abcdefghijklmnopqrstuvwxyz'
for (( i = 0; i < 26; i++ )); do
  ch="${alpha:i:1}"
  v=$((64#$ch))
  [[ "$v" -lt 36 ]] || exit 1
done
[[ $((37#A)) == 36 && $((64#A)) == 36 && $((64#z)) == 35 ]] || exit 1
echo CROSS_OK
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_03_recursion_cycles_depth_space() {
  local o r
  o=$( ( a=a; echo $((a)) ) 2>"$TMPD/cyc1.err" ); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  err_file_has "$TMPD/cyc1.err" 'expression recursion level exceeded' || return 1

  o=$( ( a=b; b=a; echo $((a)) ) 2>"$TMPD/cyc2.err" ); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1
  err_file_has "$TMPD/cyc2.err" 'expression recursion level exceeded' || return 1

  local a b c v
  a='b + 1'; b='c + 2'; c=10
  [[ $((a)) == 13 ]] || return 1
  v='0x10 + 010'
  [[ $((v)) == 24 ]] || return 1
  v='0xFF'
  [[ $((v)) == 255 ]] || return 1

  local chain_src='n0=n1; n1=n2; n2=n3; n3=n4; n4=n5; n5=n6; n6=n7; n7=n8; n8=n9; n9=n10; n10=77; echo $((n0))'
  local co cr
  co=$( ( eval "$chain_src" ) 2>"$TMPD/chain.err" ); cr=$?
  [[ "$cr" == '0' && "$co" == '77' ]] || return 1

  local f="$TMPD/adv_cycle.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
o=$( ( x=y; y=x; echo $((x)) ) 2>"$D/e"); r=$?
t=$(<"$D/e")
[[ "$t" == *'expression recursion level exceeded'* && "$r" == '1' && -z "$o" ]] || exit 1
echo CROSS_OK
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_04_cmd_substitution_boundary_matrix() {
  local f="$TMPD/cmdsub_matrix.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
export MD="$D"
arr=(111 222 333)

v=$(( $(touch "$MD/m1") + 3 ))
[[ "$v" == '3' && -e "$D/m1" ]] || exit 11

v=$(( arr[$(touch "$MD/m2") + 1] ))
[[ "$v" == '222' && -e "$D/m2" ]] || exit 12

v=$(( $(echo 40) + 2 ))
[[ "$v" == '42' ]] || exit 13

o=$( ( s='$(touch "$MD/m3") + 2'; echo $((s)) ) 2>"$D/e3" ); r=$?
[[ "$r" == '1' && ! -e "$D/m3" && -z "$o" ]] || exit 14
t3=$(<"$D/e3")
[[ "$t3" == *'operand expected'* ]] || exit 15

o=$( ( arr2=('$(touch "$MD/m4") + 1'); echo $((arr2[0])) ) 2>"$D/e4" ); r=$?
[[ "$r" == '1' && ! -e "$D/m4" ]] || exit 16
t4=$(<"$D/e4")
[[ "$t4" == *'operand expected'* ]] || exit 17

o=$( ( i='$(touch "$MD/m5a")'; echo $(( arr[i] )) ) 2>"$D/e5a" ); r=$?
[[ "$r" == '1' && ! -e "$D/m5a" ]] || exit 18

o=$( ( i='$(touch "$MD/m5b")'; echo $(( arr[$i] )) ) 2>"$D/e5b" ); r=$?
[[ "$r" == '1' && ! -e "$D/m5b" ]] || exit 19

w='arr[$(touch "$MD/m6") + 1]'
o=$(echo $((w)))
[[ "$o" == '222' && -e "$D/m6" ]] || exit 20

o=$( ( w='arr[i]'; i='$(touch "$MD/m7")'; echo $((w)) ) 2>"$D/e8" ); r=$?
[[ "$r" == '1' && ! -e "$D/m7" ]] || exit 21
t8=$(<"$D/e8")
[[ "$t8" == *'operand expected'* ]] || exit 22

echo CMDSUB_MATRIX_OK
EOF
  run_both_expect_token "$f" CMDSUB_MATRIX_OK || return 1
  return 0
}

check_05_eval_once_and_short_circuit() {
  local f="$TMPD/eval_once.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
D=$(mktemp -d)
trap 'rm -rf "$D"' EXIT
arr=(111 222 333)
v=$(( arr[$(echo x >> "$D/count1") + 1] ))
c1=$(wc -l < "$D/count1")
[[ "$c1" == '1' && "$v" == '222' ]] || exit 1

w='arr[$(echo y >> "$D/count2") + 1]'
v2=$((w))
c2=$(wc -l < "$D/count2")
[[ "$c2" == '1' && "$v2" == '222' ]] || exit 1

k=10
r=$(( k++ + 100 ))
[[ "$r" == '110' && "$k" == '11' ]] || exit 1

n=5
r2=$(( (n += 3) * 2 ))
[[ "$r2" == '16' && "$n" == '8' ]] || exit 1

n3=$(( $((1 + 1)) * 3 ))
[[ "$n3" == '6' ]] || exit 1

x=0
r_or=$(( 1 || (x=99) ))
y=0
r_and=$(( 0 && (y=99) ))
c=0
r_ter=$(( 1 ? (c=7) : (c=99) ))
if [[ "$r_or" == '1' && "$x" == '0' && "$r_and" == '0' && "$y" == '0' && "$r_ter" == '7' && "$c" == '7' ]]; then
  echo EVAL_ONCE_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" EVAL_ONCE_OK || return 1
  return 0
}

check_06_indexed_vs_assoc_subscript() {
  local arr=(111 222 333) i=1
  [[ $(( arr[i] )) == 222 ]] || return 1
  [[ $(( arr[i+1] )) == 333 ]] || return 1
  [[ $(( arr[$i] )) == 222 ]] || return 1

  local f="$TMPD/assoc_check.sh"
  cat > "$f" <<'EOF'
#!/usr/bin/env bash
declare -A aa=( [k]=7 [key]=9 [42]=5 )
key=k
v1=$((aa[k]))
v2=$((aa[$key]))
v3=$((aa[key]))
v4=$((aa["$key"]))
v5=$((aa[42]))
v6=$((aa[missing_key_xyz]))
out="$v1,$v2,$v3,$v4,$v5,$v6"
if [[ "$out" == '7,7,9,7,5,0' ]]; then
  echo ASSOC_OK
else
  exit 1
fi
EOF
  run_both_expect_token "$f" ASSOC_OK || return 1
  return 0
}

check_07_cstyle_continue_break_multivar() {
  local c=0 i j
  for ((i=0, j=10; i<4 && j>5; i++, j-=2)); do
    c=$((c + i + j))
  done
  [[ "$c" == '27' && "$i" == '3' && "$j" == '4' ]] || return 1

  local wc=0 wi=0 wj=10
  while (( wi < 4 && wj > 5 )); do
    wc=$((wc + wi + wj))
    wi=$((wi + 1))
    wj=$((wj - 2))
  done
  [[ "$wc" == "$c" && "$wi" == "$i" && "$wj" == "$j" ]] || return 1

  local cs=0 k
  for ((k=0; k<5; k++)); do
    if (( k == 2 )); then continue; fi
    cs=$((cs + k))
  done
  [[ "$cs" == '8' && "$k" == '5' ]] || return 1

  local steps=0 wi2=0 wsum=0
  while (( wi2 < 5 && steps < 20 )); do
    steps=$((steps + 1))
    if (( wi2 == 2 )); then continue; fi
    wsum=$((wsum + wi2))
    wi2=$((wi2 + 1))
  done
  [[ "$steps" == '20' && "$wi2" == '2' && "$wsum" == '1' ]] || return 1

  local b
  for ((b=0; b<100; b++)); do
    if (( b == 4 )); then break; fi
  done
  [[ "$b" == '4' ]] || return 1

  local e=0
  for (( ; ; e++)); do
    if (( e >= 4 )); then break; fi
  done
  [[ "$e" == '4' ]] || return 1

  local f="$TMPD/adv_forc.sh"
  cat > "$f" <<'EOF'
c=0
for ((i=0, j=10; i<4 && j>5; i++, j-=2)); do c=$((c + i + j)); done
k=0; cs=0
for ((k=0; k<5; k++)); do if (( k == 2 )); then continue; fi; cs=$((cs + k)); done
if [[ "$c" == '27' && "$i" == '3' && "$j" == '4' && "$cs" == '8' && "$k" == '5' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_08_bitwise_shift_logic_values() {
  [[ $((6 & 3)) == 2 && $((6 | 3)) == 7 && $((6 ^ 3)) == 5 ]] || return 1
  [[ $((~0)) == -1 && $((~5)) == -6 ]] || return 1
  [[ $((1024 >> 3)) == 128 && $((-8 >> 1)) == -4 && $((-8 << 1)) == -16 ]] || return 1
  [[ $((1 + 2 * 3)) == 7 && $(((1 + 2) * 3)) == 9 ]] || return 1
  [[ $((2**10)) == 1024 ]] || return 1
  [[ $((0x10 + 010 + 2#10)) == 26 ]] || return 1
  [[ $((2 && 3)) == 1 && $((0 || 5)) == 1 && $((!5)) == 0 && $((!0)) == 1 ]] || return 1
  local x=5
  [[ $(( x > 3 ? 10 : 20 )) == 10 ]] || return 1
  x=1
  [[ $(( x > 3 ? 10 : 20 )) == 20 ]] || return 1

  local f="$TMPD/adv_bits.sh"
  cat > "$f" <<'EOF'
s="$((6 & 3)),$((6 | 3)),$((6 ^ 3)),$((~0)),$((-8 >> 1)),$((0x10 + 010 + 2#10)),$((2 && 3)),$((0 || 5)),$((!5)),$((2**10))"
if [[ "$s" == '2,7,5,-1,-4,26,1,1,0,1024' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_09_sete_setu_conditions_exempt() {
  local o r e1="$TMPD/c1.err"
  o=$( ( set -u; echo $(( uu_nounset_0922 + 1 )) ) 2>"$e1" ); r=$?
  [[ "$r" == '1' ]] || return 1
  err_file_has "$e1" 'unbound variable' || return 1

  o=$( ( set -u; unset uu_nounset_0922; echo $(( ${uu_nounset_0922:-10} + 1 )) ) 2>"$TMPD/c2.err" ); r=$?
  [[ "$r" == '0' && "$o" == '11' ]] || return 1

  o=$( ( set -e; n=0; while (( n < 3 )); do n=$((n + 1)); done; echo "done n=$n" ) 2>"$TMPD/c3.err" ); r=$?
  [[ "$r" == '0' && "$o" == 'done n=3' ]] || return 1

  o=$( ( set -e; if (( 1 > 2 )); then echo yes; else echo no; fi ) 2>"$TMPD/c4.err" ); r=$?
  [[ "$r" == '0' && "$o" == 'no' ]] || return 1

  o=$( ( set -e; n=5; (( n < 3 )); echo NOPE ) 2>"$TMPD/c5.err" ); r=$?
  [[ "$r" == '1' && -z "$o" ]] || return 1

  o=$( ( set -e; (( 1 == 0 )) && echo yes; echo after_list ) 2>"$TMPD/c6.err" ); r=$?
  [[ "$r" == '0' && "$o" == 'after_list' ]] || return 1

  local f="$TMPD/adv_se.sh"
  cat > "$f" <<'EOF'
o1=$( ( set -e; (( 1 == 0 )) && echo yes; echo survived ) 2>/dev/null ); r1=$?
o2=$( ( set -e; n=0; while (( n < 3 )); do n=$((n + 1)); done; echo "w:$n" ) 2>/dev/null ); r2=$?
if [[ "$r1" == '0' && "$o1" == 'survived' && "$r2" == '0' && "$o2" == 'w:3' ]]; then echo CROSS_OK; else exit 1; fi
EOF
  run_both_expect_token "$f" CROSS_OK || return 1
  return 0
}

check_10_runtime_vs_parse_error_exit_codes() {
  local f="$TMPD/runtime_err.sh"
  cat > "$f" <<'EOF'
echo BEFORE_LINE
echo $((1/0))
echo AFTER_LINE
EOF
  run_bash_file cur "$f"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == $'BEFORE_LINE\nAFTER_LINE' ]] || return 1
  has_sub "$RUN_ERR" 'division by 0' || return 1

  run_bash_file 52 "$f"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == $'BEFORE_LINE\nAFTER_LINE' ]] || return 1
  has_sub "$RUN_ERR" 'division by 0' || return 1

  local fb="$TMPD/runtime_base_err.sh"
  cat > "$fb" <<'EOF'
echo BEFORE_LINE
echo $((2#102))
echo AFTER_LINE
EOF
  run_bash_file cur "$fb"
  [[ "$RUN_RC" == '0' && "$RUN_OUT" == $'BEFORE_LINE\nAFTER_LINE' ]] || return 1
  has_sub "$RUN_ERR" 'value too great for base' || return 1

  local o r
  o=$( ( set -e; echo FIRST; echo $((2#102)); echo THIRD ) 2>"$TMPD/se_fatal.err" ); r=$?
  [[ "$r" == '1' && "$o" == 'FIRST' ]] || return 1

  local guarded_out grc
  guarded_out=$( ( echo $((2#102)) ) 2>"$TMPD/g.err" )
  grc=$?
  [[ "$grc" == '1' && -z "$guarded_out" ]] || return 1
  err_file_has "$TMPD/g.err" 'value too great for base' || return 1

  local fp="$TMPD/parse_paren.sh"
  cat > "$fp" <<'EOF'
echo BEFORE
echo $(( (1 + 2 ))
echo AFTER
EOF
  run_bash_file cur "$fp"
  [[ "$RUN_RC" == '2' && "$RUN_OUT" == 'BEFORE' ]] || return 1
  has_sub "$RUN_ERR" 'unexpected EOF' || return 1

  run_bash_file 52 "$fp"
  [[ "$RUN_RC" == '2' && "$RUN_OUT" == 'BEFORE' ]] || return 1
  has_sub "$RUN_ERR" 'unexpected EOF' || return 1
  return 0
}

run_check ten_hash_strict_guard_ok check_01_ten_hash_strict_guard
run_check base64_full_letter_sweep_ok check_02_base64_full_letter_sweep
run_check recursion_cycles_depth_ok check_03_recursion_cycles_depth_space
run_check cmd_sub_matrix_cross_ok check_04_cmd_substitution_boundary_matrix
run_check eval_once_short_circuit_ok check_05_eval_once_and_short_circuit
run_check indexed_vs_assoc_subscript_ok check_06_indexed_vs_assoc_subscript
run_check cstyle_continue_step_ok check_07_cstyle_continue_break_multivar
run_check bitwise_logic_values_ok check_08_bitwise_shift_logic_values
run_check sete_setu_exempt_ok check_09_sete_setu_conditions_exempt
run_check runtime_vs_parse_rc_ok check_10_runtime_vs_parse_error_exit_codes
emit_results
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
ten_hash_strict_guard_ok=true
base64_full_letter_sweep_ok=true
recursion_cycles_depth_ok=true
cmd_sub_matrix_cross_ok=true
eval_once_short_circuit_ok=true
indexed_vs_assoc_subscript_ok=true
cstyle_continue_step_ok=true
bitwise_logic_values_ok=true
sete_setu_exempt_ok=true
runtime_vs_parse_rc_ok=true
```

前两项把十进制前缀的严格边界和 64 进制字符表用扫描证明。`ten_hash_strict_guard_ok=true` 演示了一个安全的整数解析辅助函数：先用锚定正则只允许可选单个负号后跟一串数字，把负号拆成符号因子、对纯数字绝对值部分用 `10#` 前缀再乘回符号，结果 `09`、`08` 分别得 9 和 8，`-09` 得 -9，前导零串 `007` 得 7，`-0` 也得标准 `0`。而对 `0x10`、前后空格、空串、夹字母、双负号和下划线分隔写法共 8 种非法输入，函数都在进入算术求值之前拦截并统一返回退出码 2，stderr 文件保持完全为空——对比裸拼 `10#` 遇到负号抛算术错误并写 stderr 的行为，先校验再算既无报错噪音又能区分「格式不合法」和「算式结果」。Git Bash 5.2.26 下对照用例同样通过。`base64_full_letter_sweep_ok=true` 不是抽几个字母举例，而是遍历全部 26 个字母位置逐一断言数学关系：在 64 进制下小写 a 到 z 的值严格等于 10 到 35、大写 A 到 Z 的值严格等于 36 到 61；在 36 进制下同一位置的大小写 26 对字母值两两相等；在 37 进制下全部 26 个小写字母因为值在 10 到 35 之间全部合法，而大写 `A`（值 36 小于 37）合法，剩下 **25 个大写字母 B 到 Z 全部逐一在子 shell 里确认报 `value too great for base` 且退出码为 1**。脚本还核对了 `62#Z` 得 61 而 `61#Z` 越界报错（小写 z 值为 35 在 61 进制当然合法），5.2.26 子脚本同步验证通过。

第三到第五项深入变量递归和命令替换的精确边界，这部分结论完全来自本机双版本实测，纠正了很多网络文章的笼统描述。`recursion_cycles_depth_ok=true` 验证了自引用和两变量互相引用都报 `expression recursion level exceeded`（状态 1，不执行无限死循环）；表达式字符串里还能嵌套引用其他含表达式的变量（如三层相加链算出 13），并且支持在字符串值里混写十六进制和前导零八进制字面量（算得 24，纯 `0xFF` 字符串也算得 255，和 `10#` 前缀把 `0x` 当十进制非法字符报错截然不同）；一条十跳深的变量赋值链在递归限额内也能正确解出终值。`cmd_sub_matrix_cross_ok=true` 用临时目录里的标记文件把「什么情况下真的执行命令替换」画成精确矩阵，并在 5.3.20 与 5.2.26 上跑出完全一致的结果：
- 源码里**直接字面写出**的 `$(( ... ))` 表达式本来就允许命令替换：算术展开里直接写命令替换去创建 `m1` 标记文件，文件被创建且因为命令无输出结果按 0 加 3 得 3；在字面数组下标里写命令替换创建 `m2` 同样执行且取到第二个元素值 222；用 `echo` 输出数字的命令替换参与加法能得到正确的 42。
- 但把字面命令替换文本**存进普通标量变量**再经 `$((s))` 间接引用时（单引号保证赋值时不展开），结果是状态 1、报 `operand expected` 语法错误，且标记文件 `m3` **没有被创建**！把这类字符串存成数组某个元素的值再经 `$((arr2[0]))` 递归求值也是状态 1 且标记 `m4` 未创建。甚至把含命令替换的字符串赋给下标变量 `i`，分别用裸变量下标或带美元符下标写进算术，也全都报 `operand expected` 而不创建 `m5a`、`m5b`。
- **真正意外但必须知道的分支**：当一个变量的值是**含数组方括号下标的完整表达式字符串**（例如把 `arr[ ... ]` 连字面命令替换写进 `w` 字符串）并经 `$((w))` 求值时，本机实测返回状态 0、结果 222，而且标记 `m6` **真的被创建了**！原因是 `w` 作为一整段表达式文本进入算术解析器时，方括号内的原始下标文本会再走一次下标词展开（其中包含命令替换）；对照之下如果 `w` 写的是 `arr[i]` 而 `i` 的值含命令替换，求值仍走变量名递归路径报语法错误且标记 `m7` 不创建。也就是说「变量内容绝不会触发命令替换」这句流行说法在下标表达式字符串路径下不成立——生产代码绝不能把不可信字符串拼进算术表达式源码或表达式字符串，唯一稳妥防线是计算前用纯数字正则做白名单校验。

`eval_once_short_circuit_ok=true` 又量化了三个执行细节：无论是在源码字面下标里还是在 `w` 变量字符串下标里执行向文件追加一行的命令替换，实测文件最终行数都是 **1**（在本机 5.3.20 和 5.2.26 上都只执行一次，不是部分老资料说的两次）；单个变量参与的一次后置自增加法和括号复合赋值乘法副作用都只发生一次、最终变量值可精确预期；嵌套内外两层 `$(( ))` 内层先展开成文本数字再算外层乘法得 6。逻辑运算的短路行为也被验证为真：当左侧已决定逻辑或结果时，右侧嵌套的赋值表达式**不会被执行**（变量保持 0 不变），逻辑与左侧为假时右侧同样不执行；三目条件运算符只计算选中的分支，未选中的分支里的赋值不产生效果（真分支让变量变成目标值）。 顺着逻辑短路的主题看完整位运算与逻辑运算表，`bitwise_logic_values_ok=true` 实测按位与或异或分别得 2、7、5，按位取反 `~0` 是 -1、`~5` 是 -6（64 位补码特性），负数右移 `-8 >> 1` 得 **-4**（算术右移保留符号位，不会补零变成大正数）；优先级上先乘除后加减、括号可改变顺序、幂运算 `2**10` 得 1024，三种进制字面量可混在同一个加法里（十六进制 16 加八进制 8 加二进制 2 得 26）。最要注意的是**逻辑与或运算符返回的是整数 1 或 0，不是操作数原值**：`2 && 3` 结果是 1 而不是 3，左侧为 0 的逻辑或表达式结果是 1 而不是 5（这与 JavaScript 或 Python 的逻辑运算符返回值习惯完全不同），逻辑非 `!5` 是 0、`!0` 是 1，三目运算符按条件返回对应分支数值；5.2.26 子进程输出的摘要串完全相同。

接下来两项核对数组下标规则与 C 风格循环步进。`indexed_vs_assoc_subscript_ok=true` 揭示普通索引数组与关联数组在算术里的下标规则不同：索引数组下标是算术表达式，`arr[i]` 把 `i` 当变量名解析取值（`i` 为 1 得第二个元素 222，`i+1` 得第三个元素）；而关联数组 `aa` 里裸写 `aa[k]` 是把 `k` 当**字面键名**查找（得键 `k` 的值 7 而不是变量 `k` 的值），`aa[key]` 找的是字面键 `key`（得 9）哪怕变量 `key` 的值是 `k`，只有写 `aa[$key]` 先参数展开变量后才查到 `k` 对应的值 7，数字键 `aa[42]` 正常取 5，查不存在的键在算术里按未设置元素给 0 不报错。5.2.26 子脚本结果一致。`cstyle_continue_step_ok=true` 验证 `continue` 在 C 风格三段循环里会跳过本次循环体剩余部分但**照样执行第三段步进表达式**：循环变量 `k` 在 2 时跳过累加后，最终累加和是 0 加 1 加 3 加 4 得 8，且结束后 `k` 正常走到 5。作为对比脚本用带 20 次步数安全上限的手写 `while` 演示把 `continue` 放在自增语句之前的后果：循环卡死在 i=2 处反复空转直到保护计数耗尽 20 次才被迫停下（累加和停在前两项之和 1）。双变量带复合条件的循环算出 27 并与同逻辑 `while` 模拟逐项核对一致，`break` 把变量留在断点值，空条件段配 `break` 也在预期值退出。最后两项结合循环与条件语义，把 `set -e`、`set -u` 豁免边界和退出码层级收尾。`sete_setu_exempt_ok=true` 验证 `set -u` 下未设置变量报错而 `${uu:-10}` 参数默认值先展开成数字文本后正常算出结果；`set -e` 并不是看到非零命令状态就一律退出，它豁免条件判断上下文：`while (( n < 3 ))` 在 `n` 涨到 3 时条件算式值为 0 返回退出状态 1，但作为循环条件不会触发中止，循环正常结束后接着打印结束提示（整体状态 0）；`if (( 1 > 2 ))` 走 `else` 分支正常输出；裸写一句算式结果 0 的状态检查语句不加 `if` 包起来则会立刻中止。同理把返回状态 1 的算术命令放在 `&&` 列表的左侧非末尾位置也不会触发 `set -e`，后面的命令照常执行（5.2.26 复核一致）。`runtime_vs_parse_rc_ok=true` 是生产可观测性最重要的一课：在不开 `set -e` 的普通脚本文件里依次执行「输出前一行、算一个会除零的式子并输出、再输出后一行」，结果中间那条 `echo` 因算术展开失败被整条作废（标准输出里只有前一行和后一行两行，没有中间行），但脚本**继续往下跑**，如果最后一行命令成功，**整个脚本的退出码竟然是 0**——尽管 stderr 里明明白白写了 `division by 0`（换成八进制非法数字报错也是同样模式：脚本退出码 0、stderr 含报错）。这意味着只检查退出码的定时任务调度会把已经出错的步骤判为成功！开启 `set -e` 后同类错误会在失败处立即中止（状态 1，前面的行输出了而后面的行没执行）；用子 shell 捕获算术输出也能拿到明确的状态 1 和空结果供显式判断。与之对比，源码里字面写出括号不闭合的算式属于 shell 解析期语法错误：子脚本退出码是 **2**（区别于算术运行期错误的 1），stderr 含 `unexpected EOF`；但因为 Bash 从脚本文件**按一条完整命令为单位边读边解析边执行**，文件第 1 行的输出命令已经被执行打印出来了，只有出错行之后的命令不再执行（5.3.20 与 5.2.26 实测均为退出码 2、标准输出只有首行文本）。这与 PowerShell 整文件预解析第 1 行都不执行的行为形成鲜明对照，也提醒脚本要显式校验关键算术语句成败或合理使用错误处理策略。

## 注意事项与适用边界

- `10#` 只是进制前缀不是清洗器：负号、正号、空格或空串紧跟其后都会报错；处理外部输入先用锚定正则校验格式并分离正负号。
- `(( expr ))` 和 `let` 在结果数值为 0 时返回退出码 1，在 `set -e` 下用后置自增或归零赋值极易误中止；优先用普通赋值自增写法。
- 不可信字符串绝不直接拼进算术源码或含数组下标的表达式字符串：部分下标文本路径会执行其中的命令替换，必须先做纯数字白名单校验。
- 不开 `set -e` 时算术展开错误只作废当前简单命令而不终止脚本，后续成功命令会让最终退出码变成 0；关键步骤须显式检查错误或捕获 stderr。

