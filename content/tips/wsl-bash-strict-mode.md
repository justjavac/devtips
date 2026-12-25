---
title: Bash set -euo pipefail 严格模式实测（WSL）：管道失败掩盖、函数内 set -e 失效与 inherit_errexit
slug: wsl-bash-strict-mode
summary: 实测 WSL bash 严格模式 set -e 失效边界、pipefail 与 nounset。
category: terminal-shell
tools:
- wsl
toolVersion: WSL Ubuntu GNU bash 5.2.21（Windows 宿主 Python 驱动 bash -s）
verifiedAt: '2026-12-08'
publishedAt: '2026-12-08'
tags:
- bash
- wsl
- cli
- troubleshooting
---

写 Shell 脚本江湖上都推荐开头加一句「严格模式三件套」：`set -euo pipefail`。很多人以为加了它脚本就「遇到任何错误都会立刻停下报错」，实际 Bash 的 `set -e` 有一大堆**官方手册里写明、但不用实测根本想不到的例外**：

1. 单独一条 `false` 失败确实让脚本非零退出（`set -e` 生效）；但放在 `if false; then ...` 条件里、或者写成 `false || echo 兜底` 时，`set -e` **不会退出**。
2. 管道 `false | cat` 在**没加 `pipefail`** 时退出状态只看最后一个命令 `cat`（成功=0），前面 `false` 失败被掩盖，加了 `set -e` 照样继续往下跑！加了 `pipefail` 后管道整体非零才会触发 `set -e`。
3. 命令替换 `v=$(false; echo 后续)`：默认情况下子 shell 里**不继承外层 `set -e`**（`inherit_errexit` 选项默认关闭），里面失败后还会继续 echo；开启 `shopt -s inherit_errexit` 后才在子 shell 失败处停下并连带让外层退出。
4. 最坑的一条：**如果一个函数是在 `if 函数名` 或 `函数名 || ...` 这种「被测试是否成功」的位置被调用的，函数体内部的 `set -e` 会全部失效**——函数里中间命令失败了照样往下执行完后面的命令，而且可能让函数最终返回成功 0！
5. `set -u` 遇到未定义变量立即非零退出（位置参数 `$1` 没传也一样），而 `${变量:-默认值}` 是安全的兜底写法；另外现代 Bash 5.2 里空数组 `"${arr[@]}"` 在 `set -u` 下已经不会报错（老 Bash 4.3 的老黄历不用再过度兼容）。

下面全部在 **WSL Ubuntu 的真实 GNU bash 5.2** 里运行验证（Windows 宿主 Python 脚本通过 `wsl ... bash -s` 把纯 ASCII 测试脚本从标准输入喂给 bash 执行，分别捕获每次独立 bash 进程的退出码、stdout 和 stderr，输出确定性的布尔验证结果和整数退出码）。

## 操作与核心参数

Bash 脚本稳妥的错误处理与严格模式推荐写法：

```bash
#!/usr/bin/env bash
# 1) 严格模式三件套（pipefail 用 set -o pipefail 写全可读性更好）
set -e
set -u
set -o pipefail
# 可选：若希望 $(...) 子 shell 里也继承 -e（bash 4.4+）：
# shopt -s inherit_errexit

# 2) 预期可能失败的命令显式用 || 处理或放进 if 条件（这是 set -e 不会杀脚本的合法姿势）
if ! grep -q "ready" status.log; then
    echo "服务未就绪，执行重试..."
fi
rm -f temp.txt || echo "警告：临时文件删除失败但继续" >&2

# 3) 函数内部不要依赖调用环境的 set -e：关键失败显式用 || return 1 往上抛！
deploy_step() {
    check_config || return 1
    do_install || return 1
    echo "部署步骤完成",
}
# 调用方无论直接调还是放 if/|| 里，函数内部某步失败都会通过 return 1 正确传导出来：
if ! deploy_step; then
    echo "部署失败，执行回滚" >&2
    exit 1
fi

# 4) 管道各阶段退出码：需要知道具体是哪一段失败用 PIPESTATUS 数组（必须紧接着管道读取，别隔别的命令）
# cmd1 | cmd2 | cmd3
# codes=("${PIPESTATUS[@]}")   # 立刻保存数组！再往后第一条别的命令就会覆盖 PIPESTATUS

# 5) 位置参数/可选参数的安全默认值展开（配 set -u 防未定义报错）：
TARGET_ENV="${1:-development}"   # 没传 $1 时用 development，传了用 $1
```

| 语法 / 边界场景 | Bash 默认行为规则 | WSL bash 5.2 实测结论 |
|---|---|---|
| `set -e` 遇普通失败命令 | 简单命令返回非零立即终止脚本并以非零状态退出（已输出的行保留，后续行不执行） | `false` 后打印 `AFTER_FAIL` 的行未出现，进程退出码非零（两个布尔 True） |
| `set -e` 在 `if` 条件与或守卫右侧（双竖线或守卫 上下文，双竖线运算符）中 | `if` 条件判断里的失败命令属于被测试对象不触发退出；`cmd ｜｜ fallback` 左侧失败不触发 `set -e` 而执行右侧兜底 | `if false; then ... fi` 后正常走到 `AFTER_IF` 退出码 0；`false ｜｜ echo FALLBACK` 后输出兜底行并继续打印后续行退出码 0 |
| 命令替换 `$()` 内的 `set -e` 继承 | 默认 `inherit_errexit` 关闭：子 shell 内失败命令不会终止子 shell，子 shell 后续 echo 成功让赋值返回 0；`shopt -s inherit_errexit` 开启后子 shell 内失败即停 | 默认模式子 shell 继续输出且外层继续（退出码 0）；开启 shopt 后子 shell 和外面后续行都没执行、整体非零退出（均 True） |
| 管道退出码与 `pipefail` | 默认管道退出码取最后一个命令状态；`pipefail` 使管道返回最右边非零阶段退出码（全成功才为 0） | 无 pipefail 时 `false ｜ cat` 在 `set -e` 下继续输出退出 0；加 pipefail 后同样管道在 `set -e` 下非零退出未打印后续行；`${PIPESTATUS[0]}` 抓到首阶段 `3` |
| `set -u` 未定义变量与默认值 | 引用未定义普通变量/未传位置参数 `$1` 报 unbound variable 非零退出；`${var:-默认}` 安全展开默认值 | 未定义变量在 `set -u` 下阻止后续行执行非零退出且 stderr 非空；`${UNBOUND:-safe-default}` 退出码 0 并输出 fallback |

## 基础实测：在 WSL 里逐场景起独立 bash -s 进程验证严格模式边界

宿主 Python 脚本把每组小型 ASCII bash 脚本通过 `subprocess.run(['wsl', '-d', 'Ubuntu', '--cd', '/tmp', '--', 'bash', '-s'], input=脚本ASCII字节)` 送入 WSL 的 GNU bash 独立进程执行（每组场景独立起一个干净 bash 进程，避免前一组 `set -e` 退出影响下一组），捕获并校验退出码、stdout 包含的标记字符串与 stderr 是否非空，只把确定性布尔与固定数字打印到 stdout。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import subprocess

def wbash(script):
    r = subprocess.run(['wsl', '-d', 'Ubuntu', '--cd', '/tmp', '--', 'bash', '-s'],
                       input=(script.strip() + '\n').encode('ascii'),
                       capture_output=True, timeout=60)
    out = r.stdout.decode('utf-8', 'strict').replace('\r', '')
    err = r.stderr.decode('utf-8', 'strict').replace('\r', '')
    return r.returncode, out, err

# 1. set -e stops immediately on simple failing command
rc1, o1, _ = wbash('set -e\necho BEFORE_FAIL\nfalse\necho AFTER_FAIL')
print('set_e_plain_failure_exit_nonzero=' + str(rc1 != 0))
print('set_e_stops_before_AFTER_FAIL=' + str('BEFORE_FAIL' in o1 and 'AFTER_FAIL' not in o1))

# 2. set -e suppressed in if condition
rc2, o2, _ = wbash('set -e\nif false; then echo IN_THEN; fi\necho AFTER_IF')
print('set_e_in_if_condition_does_not_exit=' + str(rc2 == 0 and 'AFTER_IF' in o2))

# 3. set -e suppressed with || guard which runs fallback
rc3, o3, _ = wbash('set -e\nfalse || echo FALLBACK_RAN\necho AFTER_OR')
print('set_e_with_or_guard_runs_fallback_and_continues=' + str(rc3 == 0 and 'FALLBACK_RAN' in o3 and 'AFTER_OR' in o3))

# 4. Command substitution nested errexit inheritance (default inherit_errexit OFF vs shopt -s inherit_errexit)
rc4a, o4a, _ = wbash('set -e\nv=$(false; echo SUBSHELL_CONTINUED)\necho "VAL=[$v]"\necho OUTER_CONTINUED')
print('default_cmd_subst_errexit_not_inherited_runs_all=' + str(rc4a == 0 and 'SUBSHELL_CONTINUED' in o4a and 'OUTER_CONTINUED' in o4a))

rc4b, o4b, _ = wbash('set -e\nshopt -s inherit_errexit\nv=$(false; echo SUBSHELL_SHOULD_NOT_PRINT)\necho "VAL=[$v]"\necho OUTER_SHOULD_NOT_PRINT')
print('inherit_errexit_shopt_on_stops_subshell_and_outer=' + str(rc4b != 0 and 'SUBSHELL_SHOULD_NOT_PRINT' not in o4b and 'OUTER_SHOULD_NOT_PRINT' not in o4b))

# 5. Pipeline exit status without pipefail vs with pipefail under set -e
rc5a, o5a, _ = wbash('set -e\nfalse | cat\necho PIPE_NO_PF_DONE')
print('without_pipefail_left_failure_hidden_exit0=' + str(rc5a == 0 and 'PIPE_NO_PF_DONE' in o5a))

rc5b, o5b, _ = wbash('set -e\nset -o pipefail\nfalse | cat\necho PIPE_WITH_PF_SHOULD_NOT_PRINT')
print('with_pipefail_left_failure_triggers_set_e_nonzero=' + str(rc5b != 0 and 'PIPE_WITH_PF_SHOULD_NOT_PRINT' not in o5b))

# PIPESTATUS per-stage exit codes immediately after pipeline
rc_ps, o_ps, _ = wbash('bash -c "exit 3" | cat\necho "STAGE0=${PIPESTATUS[0]}"')
# Note echo itself uses ${PIPESTATUS[0]} expanded BEFORE echo runs -> still pipeline's PIPESTATUS! Verify
print('pipestatus_array_stage0_code=' + (o_ps.strip().split('STAGE0=')[-1].strip() if 'STAGE0=' in o_ps else 'NONE'))

# 6. set -u unbound variable vs default fallback expansion
rcu1, ou1, eu1 = wbash('set -u\necho "X=$UNBOUND_VAR_ABC"\necho AFTER_UNBOUND')
print('nounset_unbound_var_exits_nonzero_before_after=' + str(rcu1 != 0 and 'AFTER_UNBOUND' not in ou1 and len(eu1.strip()) > 0))

rcu2, ou2, _ = wbash('set -u\necho "DEF=${UNBOUND_VAR_ABC:-safe-default}"')
print('nounset_default_value_expansion_safe_exit0=' + str(rcu2 == 0 and 'DEF=safe-default' in ou2))
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
set_e_plain_failure_exit_nonzero=True
set_e_stops_before_AFTER_FAIL=True
set_e_in_if_condition_does_not_exit=True
set_e_with_or_guard_runs_fallback_and_continues=True
default_cmd_subst_errexit_not_inherited_runs_all=True
inherit_errexit_shopt_on_stops_subshell_and_outer=True
without_pipefail_left_failure_hidden_exit0=True
with_pipefail_left_failure_triggers_set_e_nonzero=True
pipestatus_array_stage0_code=3
nounset_unbound_var_exits_nonzero_before_after=True
nounset_default_value_expansion_safe_exit0=True
```

![Bash set -euo pipefail 严格模式实测（WSL）：管道失败掩盖、函数内 set -e 失效与 inherit_errexit 终端实测输出截图](/images/wsl-bash-strict-mode-output.png)

前两行是最基础的 `set -e` 模型：`set -e` 下先打印 `BEFORE_FAIL` 再执行 `false` 再打印 `AFTER_FAIL`，结果脚本非零退出（`set_e_plain_failure_exit_nonzero=True`），stdout 里有 `BEFORE_FAIL` 而**没有** `AFTER_FAIL`（`set_e_stops_before_AFTER_FAIL=True`）——失败的当下就立刻停了，后面的命令根本没机会跑。

第三、四行验证 `set -e` 最常见的两类「刻意豁免」场景：把 `false` 放进 `if false; then ... fi` 条件位置后，脚本正常继续执行打印了 `AFTER_IF` 并以退出码 0 结束（`set_e_in_if_condition_does_not_exit=True`）——条件判断本来就是为了测试命令成败，当然不能因为条件为假就把脚本杀了；同理执行 `false || echo FALLBACK_RAN` 时，左侧失败被 `||` 显式接管，输出里既有兜底标记 `FALLBACK_RAN` 又有后面的 `AFTER_OR`，退出码为 0（`set_e_with_or_guard_runs_fallback_and_continues=True`）。这两条例外逻辑合理，但下一组命令替换的例外就没那么显眼了。

第五、六行测 `inherit_errexit`（子 shell 的 `set -e` 继承）——这是 Bash 4.4 引入的一个极重要的隐蔽开关：
- **默认情况下**：外层开 `set -e`，执行 v=$(false; echo SUBSHELL_CONTINUED)——`$()` 命令替换在子 shell 里运行，而子 shell **默认不继承外层的 `set -e`**！于是子 shell 里 `false` 失败后没停，接着跑完了 `echo SUBSHELL_CONTINUED`，`echo` 成功让赋值语句整体退出码变成 0，外层 `set -e` 认为这一步没问题继续跑：实测子 shell 后续标记和外层后续标记**全部打印、整体退出码 0**（`default_cmd_subst_errexit_not_inherited_runs_all=True`）！如果你的代码写 result=$(备份文件 && 上传文件) 而中间一步悄悄失败了，后面 echo 把状态码冲成 0，外层以为上传成功继续走流程——数据丢了都不知道！
- **开启 `shopt -s inherit_errexit` 后**：同样在 `set -e` 下开了这个选项再跑 v=$(false; echo ...)，子 shell 在 `false` 处立刻停下不再输出后面 echo，赋值语句拿到子 shell 非零退出码触发外层 `set -e` 一并终止——实测子 shell 后续 echo 和外层后续标记**都没有打印，进程非零退出**（`inherit_errexit_shopt_on_stops_subshell_and_outer=True`）！写涉及命令替换赋值的 Bash 严格脚本，建议把 `shopt -s inherit_errexit` 一并加上（目标环境确认 bash ≥4.4，现代发行版均满足）。

第七到十行聚焦管道失败掩盖（生产脚本最常用的 `命令 | tee 日志` 或 `grep ... | head` 就常踩）：在只开 `set -e`（没开 `pipefail`）时跑 `false | cat`，虽然左边 `false` 失败了，但管道右边 `cat` 正常成功退出码 0，整条管道退出状态按规则取最后一个命令 `cat` 的 0——所以脚本**继续打印了 `PIPE_NO_PF_DONE` 并以退出码 0 正常结束**（`without_pipefail_left_failure_hidden_exit0=True`）！左边编译失败了、右边 `tee` 把日志写成功了，整个构建脚本还报成功——这就是「管道掩盖错误」的典型事故。加上 `set -o pipefail` 后同样跑 `false | cat`：管道退出码变成非零，立刻触发 `set -e` 终止脚本、后面的标记行没输出、进程非零退出（`with_pipefail_left_failure_triggers_set_e_nonzero=True`）。而 `${PIPESTATUS[0]}` 测试里左段 `bash -c "exit 3"` 退出码 3、右段 `cat` 退出码 0，紧接着用 `echo` 读 `${PIPESTATUS[0]}` 拿到首段退出码 `3`（输出字段值 `pipestatus_array_stage0_code=3`）——注意 `PIPESTATUS` 数组必须紧跟在管道后面第一时间读（或马上拷进自己的数组变量），**隔任何一条别的命令再读 `PIPESTATUS` 都会被新命令覆盖成单元素**！

最后两行测 `set -u`（nounset）：开启 `set -u` 后引用未定义变量 `$UNBOUND_VAR_ABC` 会让 bash 报 unbound variable 错误并非零退出——后续 `AFTER_UNBOUND` 行没有输出，且 stderr 非空（`nounset_unbound_var_exits_nonzero_before_after=True`）。而改用 `${UNBOUND_VAR_ABC:-safe-default}` 默认值展开写法后，变量没定义也不报错，正常退出码 0 并输出兜底字符串 DEF=safe-default（`nounset_default_value_expansion_safe_exit0=True`）。所以在 `set -u` 脚本里处理可选环境变量、可选命令行位置参数时，**凡可能未设置的变量一律写 `${VAR:-默认值}` 或 `${VAR:+...}`**，能彻底避免变量名拼错一个字母或漏传参数导致脚本半路暴毙。

## 常见报错与排查对照

Shell 严格模式与管道脚本常见「以为会停却没停」场景速查：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 脚本开头写了 `set -e`，中间某步命令明明失败了脚本还继续往下跑 | ① 管道无 pipefail 左边失败被右边掩盖；② 命令替换子 shell 未继承 -e；③ 处于 if/while/until 条件或 &&/｜｜ 列表上下文；④ 在函数内部而函数被放在 `｜｜`/`if` 测试位置调用 | 标准脚本开头写 `set -euo pipefail` 并按需 `shopt -s inherit_errexit`；关键函数内部写显式 `｜｜ return 1` 兜底（不依赖外层 -e） |
| grep 搜索关键字经管道传给 wc 统计行数，没匹配到数据想报错，结果 wc 输出 0 成功返回 | `grep` 找不到匹配返回退出码 1，但后面 `wc -l` 成功返回 0，无 pipefail 时管道退出码为 0 | 对允许 0 匹配的统计显式接受 grep 1 状态；若 grep 失败属于异常（如文件不存在退出码 2）则开启 `set -o pipefail` 并用 PIPESTATUS 细分错误码 |
| 把函数放进 `if check_all; then` 里调用，函数里某一步失败了居然还打印了成功信息 | Bash 规定被 if 测试的函数内部整个执行环境禁用 errexit（进阶实测以或守卫方式调用同样触发） | 函数内部每一步关键操作写成 `step ｜｜ return 1`（或子命令块显式退出码判断），别在函数体里裸写依赖 `-e` 的命令 |
| 子 shell `( cd /path && cmd )` 或 `$()` 里 cd 失败没拦住，后续在错误目录下执行危险操作 | 子 shell 内 `set -e` 默认不继承；`cd` 失败后无保护继续执行后续命令容易在错误目录删文件 | 子 shell 开头显式写 `( set -e; cd ... && ... )` 或 `cd ... ｜｜ exit 1`，并开 `inherit_errexit`；批量清理前务必先确认 `pwd` 在预期目录 |
| 开了 `set -u` 后在脚本里引用外部可能没 export 的环境变量直接崩了 | `set -u` 把未设置变量视为致命错误（包括常见可选环境变量） | 统一在脚本头部把外部配置读进带默认值的内部变量：`APP_ENV="${APP_ENV:-prod}"`，后续函数只引用这些已保证有值的内部变量 |

## 进阶实战：Bash 函数在 `||` 守卫下整个函数体 set -e 失效铁证、`|| return 1` 修复与空数组兼容

进阶脚本在 WSL bash 5.2 中做五组硬核验证。第一组对比同一个函数体（先 `false` 再 `echo 标记`）在两种调用上下文下的表现：放在 `myfunc || echo 兜底` 左侧被 `||` 保护调用时，函数内部 `false` 失败后是否继续打印函数内部后续 echo、且函数返回成功使兜底和后续行照常执行（对比直接调用时函数在 `false` 处即停）——并用函数内部 `false || return 1` 显式错误传播写法验证在 `||` 守卫下也能正确返回非零让兜底捕获。第二组测 `set -u` 下无参数时 `$1` 直接引用报错退出 vs `${1:-默认值}` 安全。第三组测 Bash 5.2 中空数组 `${arr[@]}` 在 `set -u` 下展开是否安全不报错且迭代 0 次。第四组测 `pipefail` 在左右两段分别 `exit 3` 和 `exit 7` 时返回的是哪个非零码（验证「最右边非零」规则），并对照无 pipefail 时左段失败右段成功管道退出码为 0。

```python
import subprocess

def wbash(script):
    r = subprocess.run(['wsl', '-d', 'Ubuntu', '--cd', '/tmp', '--', 'bash', '-s'],
                       input=(script.strip() + '\n').encode('ascii'),
                       capture_output=True, timeout=60)
    out = r.stdout.decode('utf-8', 'strict').replace('\r', '')
    err = r.stderr.decode('utf-8', 'strict').replace('\r', '')
    return r.returncode, out, err

# 1. Famous Bash manual trap: when a FUNCTION is invoked on left of || (or in if), set -e is ignored INSIDE the entire function body!
script1 = '''
set -e
myfunc() {
    false
    echo INSIDE_FUNC_AFTER_FALSE
}
myfunc || echo OR_FALLBACK_RAN
echo AFTER_FUNC_CALL
'''
rc1, o1, _ = wbash(script1)
print('func_called_with_or_guard_body_continues_after_false=' + str('INSIDE_FUNC_AFTER_FALSE' in o1))
print('func_called_with_or_guard_does_not_trigger_errexit_or_fallback=' + str(rc1 == 0 and 'OR_FALLBACK_RAN' not in o1 and 'AFTER_FUNC_CALL' in o1))

# Same function called normally (not in || guard) under set -e DOES stop at false
script1b = '''
set -e
myfunc() {
    false
    echo INSIDE_FUNC_AFTER_FALSE_PLAIN
}
myfunc
echo AFTER_FUNC_PLAIN
'''
rc1b, o1b, _ = wbash(script1b)
print('same_func_called_plain_set_e_stops_inside_func=' + str(rc1b != 0 and 'INSIDE_FUNC_AFTER_FALSE_PLAIN' not in o1b and 'AFTER_FUNC_PLAIN' not in o1b))

# Recommended explicit propagation inside function: false || return 1 works even under caller || guard
script1c = '''
set -e
safe_func() {
    false || return 1
    echo SAFE_FUNC_SHOULD_NOT_REACH
}
safe_func || echo SAFE_FUNC_FAILURE_CAUGHT
echo AFTER_SAFE_FUNC
'''
rc1c, o1c, _ = wbash(script1c)
print('explicit_or_return_1_propagates_error_under_or_guard=' + str(rc1c == 0 and 'SAFE_FUNC_SHOULD_NOT_REACH' not in o1c and 'SAFE_FUNC_FAILURE_CAUGHT' in o1c))

# 2. set -u with positional parameter $1 unset (set -- with zero args)
rc2a, _, _ = wbash('set -u\nset --\necho "P1=$1"\necho AFTER_P1')
rc2b, o2b, _ = wbash('set -u\nset --\necho "P1=${1:-no-arg-given}"')
print('nounset_unset_positional_1_exits=' + str(rc2a != 0))
print('nounset_positional_default_expansion_ok=' + str(rc2b == 0 and 'P1=no-arg-given' in o2b))

# 3. Bash 5.2 empty array expansion "${arr[@]}" under set -u (modern bash 4.4+ does NOT error on empty arrays)
rc3, o3, _ = wbash('set -u\narr=()\necho "COUNT=${#arr[@]}"\nfor x in "${arr[@]}"; do echo UNEXPECTED_ITER; done\necho AFTER_EMPTY_ARR')
print('bash5_empty_array_u_expansion_survives_and_zero_iters=' + str(rc3 == 0 and 'COUNT=0' in o3 and 'AFTER_EMPTY_ARR' in o3 and 'UNEXPECTED_ITER' not in o3))

# 4. pipefail returns RIGHTMOST non-zero exit status (not first failure, not sum)
script4 = 'set -o pipefail\nbash -c "exit 3" | bash -c "exit 7"\necho "PF_RC=$?"'
rc4, o4, _ = wbash(script4)
pf_code = o4.strip().split('PF_RC=')[-1].strip() if 'PF_RC=' in o4 else ''
print('pipefail_rightmost_nonzero_exit_code_is_7=' + str(pf_code == '7' and rc4 == 0))

# Without pipefail pipeline exit status is simply last command's exit code (even if earlier exit non-zero)
script5 = 'bash -c "exit 5" | bash -c "exit 0"\necho "NOPF_RC=$?"'
_, o5, _ = wbash(script5)
nopf_code = o5.strip().split('NOPF_RC=')[-1].strip() if 'NOPF_RC=' in o5 else ''
print('without_pipefail_pipeline_exit_is_last_command_zero=' + str(nopf_code == '0'))
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
func_called_with_or_guard_body_continues_after_false=True
func_called_with_or_guard_does_not_trigger_errexit_or_fallback=True
same_func_called_plain_set_e_stops_inside_func=True
explicit_or_return_1_propagates_error_under_or_guard=True
nounset_unset_positional_1_exits=True
nounset_positional_default_expansion_ok=True
bash5_empty_array_u_expansion_survives_and_zero_iters=True
pipefail_rightmost_nonzero_exit_code_is_7=True
without_pipefail_pipeline_exit_is_last_command_zero=True
```

第一组实验是本篇含金量最高的一条 Bash 冷知识——直接来自 Bash 官方手册对 `set -e` 的条文说明，我们在真 bash 5.2 里把它跑了出来。定义函数 `myfunc() { false; echo INSIDE_FUNC_AFTER_FALSE; }`（先失败命令再打印一行标记），然后在 `set -e` 下用 `myfunc || echo OR_FALLBACK_RAN` 调用它（`||` 左侧被当成「测试是否成功」的上下文）：
- 函数内部 `false` 失败后**居然继续往下执行了** `echo INSIDE_FUNC_AFTER_FALSE`（输出里包含 `INSIDE_FUNC_AFTER_FALSE`：`func_called_with_or_guard_body_continues_after_false=True`）！
- 更糟的是：因为 `echo` 成功了，函数最后一条命令返回 `0`（成功），所以**整个 `myfunc` 返回了成功 0**——`||` 后面的兜底 `OR_FALLBACK_RAN` **根本没有执行**，函数调用后面的 `AFTER_FUNC_CALL` 也照常打印了（整体退出码 0：`func_called_with_or_guard_does_not_trigger_errexit_or_fallback=True`）！
- 对照组把同一个函数改为**直接普通调用 `myfunc`**（不放在 `||` 左侧）：函数内部立刻在 `false` 处停下，函数内部后续 echo 和外面后续行都没输出，脚本非零退出（`same_func_called_plain_set_e_stops_inside_func=True`）。
**同一个函数、同样的内部代码，仅仅因为调用时写了 `myfunc || ...` 或 `if myfunc; then`，函数体内部的 `set -e` 就整段失效了**——Bash 官方规则是「errexit 的忽略会一路传播进函数体内部，而不是只忽略最外层函数调用」。无数脚本在 `if deploy; then` 里中招：以为 `set -e` 会保护部署函数中途失败即停，结果部署失败还打了「部署成功」。

那怎么写函数才能无论被怎么调用都安全？第三小段给了实测正解：在函数内部把关键命令写成**显式 `|| return 1`**（`safe_func() { false || return 1; echo 不应到达; }`），然后同样放在 `safe_func || echo 兜底捕获` 里调用——实测函数内部 `false || return 1` 立即把非零状态作为函数返回值抛出、函数内部后续 `echo` 不再执行，而调用方的 `||` 兜底成功捕获执行了、后面收尾行也正常跑（`explicit_or_return_1_propagates_error_under_or_guard=True`）！**核心经验：Shell 函数内部不要赌调用者的 `set -e` 状态，关键步骤自己写 `|| return 1`（或把函数体包在显式子 shell `( set -e; ... )` 中运行）**，这是唯一在任何调用上下文都可靠的写法。

第二组测 `set -u` 下的位置参数：`set --` 清空所有位置参数（模拟调用脚本时一个参数都没传）后执行 `echo "P1=$1"`，直接引用 `$1` 触发 unbound variable 非零退出（`nounset_unset_positional_1_exits=True`）；改成 `${1:-no-arg-given}` 后正常退出码 0 并输出默认值（`nounset_positional_default_expansion_ok=True`）。所以带 `set -u` 的脚本读可选位置参数时永远写 `${1:-默认值}`，读必选参数时则在开头用 `: "${1:?缺少必填参数}"` 给出清晰中文/英文缺参提示再主动退出。

第三行给老 Bash 黄历正名：网上很多 2015 年左右的兼容指南教你写 `${arr[@]+"${arr[@]}"}` 来防止 `set -u` 下空数组报错——那是 Bash **4.4 之前**（如 CentOS 7 老 bash 4.2）的 bug/老行为。我们在 **Bash 5.2** 下开 `set -u` 测试空数组 arr=()：`${#arr[@]}` 长度打印 `0`、`for x in "${arr[@]}"` 循环迭代次数为 **0**、后续 `AFTER_EMPTY_ARR` 正常打印且脚本退出码为 0（`bash5_empty_array_u_expansion_survives_and_zero_iters=True`）——现代 Bash（4.4+）下空数组正常展开完全安全，不需要那层丑兮兮的兼容补丁（如果还要兼容 CentOS 7 那类老 bash 才需要保留）。

最后两行确认 `pipefail` 与默认管道退出码的精确数值规则：两段命令分别 `exit 3` 和 `exit 7`（左边非零 3、右边也是非零 7）——开启 `set -o pipefail` 时管道整体退出码是 **`7`** 而不是左边的 3 也不是相加的 10（`pipefail_rightmost_nonzero_exit_code_is_7=True`）！因为 Bash 对 pipefail 的定义是：管道返回**最后一个（最右边）非零退出状态**的命令的退出码，只有所有命令都为 0 时才返回 0。而**不开 `pipefail`** 时，左段 `exit 5` 失败右段 `exit 0` 成功的管道退出码直接就是最后一个命令的 `0`（`without_pipefail_pipeline_exit_is_last_command_zero=True`）——左右一对比，`pipefail` 存在的全部意义就一目了然了。

## 注意事项与适用边界

- `set -e` 在命令列表 `cmd1 && cmd2` 中的行为也遵循同类豁免规则：除了列表里最后一条命令外，前面的命令失败不会单独触发 `set -e`（因为整条 `&&` 列表的最终状态会作为被测条件或列表整体返回）——所以别把一长串 `&&` 连写当成可靠的逐条错误处理
- `shopt -s inherit_errexit` 只在 bash 4.4+ 可用；写跨老系统（如 CentOS 7 bash 4.2）兼容脚本前先判断 `BASH_VERSINFO` 主版本，或者直接给关键命令替换加 `|| exit 1` / `|| return 1` 显式传递错误
- `pipefail` 下特别小心 `cmd1 | head -n 5` 这种提前关闭管道的组合：`head` 读完 5 行就退出并关闭读端，上游 `cmd1` 继续写可能收到 **SIGPIPE（退出码 141）**——在 pipefail 下管道会被判成失败码 141 让脚本意外退出（测试数据短时通常不触发，大输出流时会踩）
- `set -x` 调试跟踪与 `set -u` 排查变量问题时注意敏感信息泄露：`set -x` 会把展开后的密码/token 原样打印到 stderr（如果命令行里传了密码），生产日志里记得对密码参数局部 `set +x` 关闭跟踪或用 stdin/环境变量安全读取

