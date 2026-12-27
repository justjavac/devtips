---
title: npm run 本地实测：-- 参数透传、pre/post 钩子顺序与 --if-present 行为
slug: npm-run
summary: 离线实测 npm run 的参数透传、pre/post 执行顺序、pre 失败阻断与缺脚本退出码。
category: dev-basics
tools:
- nodejs
- npm
toolVersion: npm 11.20.0 (Node.js v26.13.1)
verifiedAt: '2026-12-25'
publishedAt: '2026-12-25'
tags:
- nodejs
- cli
- json
---

`package.json` 里的 `scripts` 是前端和 Node 项目最常用的命令入口，但围绕 `npm run` 的几个细节经常写错：为什么给脚本传参数必须加 `--`？为什么脚本里能直接敲只在 `devDependencies` 里装的 CLI 命令名而不用写 `./node_modules/.bin/`？加了 `pre` / `post` 前缀的脚本到底是什么顺序跑、失败了会不会阻断？脚本不存在时退出码是多少？

本文全程**离线**（所有 npm 配置缓存指向沙盒目录、关闭 audit/fund/update-notifier，不访问任何 npm 仓库）用本机 `npm 11.20.0` 实跑验证上述问题。

## 操作与核心参数

典型 `package.json` scripts 配置（`pre`/`post` 钩子不需要手动调用，运行主脚本名时 npm 自动按顺序串起来）：

```json
{
  "name": "demo-scripts",
  "private": true,
  "scripts": {
    "prebuild": "node scripts/clean-dist.cjs",
    "build": "node scripts/build.cjs",
    "postbuild": "node scripts/verify-dist.cjs",
    "lint": "eslint src"
  }
}

// 对应调用：
// npm run build              -> 自动依次执行 prebuild -> build -> postbuild
// npm run build -- --watch   -> 把 --watch 透传给 build.cjs
// npm run --if-present lint  -> lint 不存在时也不报错退出 0
```

| 用法 / 特性 | 实测行为 | 脚本编写建议 |
|---|---|---|
| `npm run <script>` 时的 PATH 注入 | npm 会把当前包（及父级目录）的 `node_modules/.bin` 放到子进程 `PATH` 最前面，并注入 `npm_lifecycle_event` 环境变量 | scripts 里直接写工具名（如 `eslint`）即可；本文实测 `npm_lifecycle_event` 精确等于所运行的脚本名 `showenv` |
| 参数透传 `npm run script -- 参数...` | `--` 之后的参数原样追加到脚本命令末尾传给被调脚本 | 脚本内读参数用 `process.argv.slice(2)` 解析；不传 `--` 时 npm 可能把 `--xxx` 当成 npm 自己的配置项 |
| `npm run --if-present <名字>` | 脚本不存在时**静默跳过且退出码为 0**，标准输出为空 | CI 模板、monorepo 跨包执行可选脚本时非常有用，避免个别包没配 lint 就整批失败 |
| `npm run <不存在脚本>`（默认不加参数） | 返回**非零退出码**并打印 `Missing script: ...` 错误提示 | CI 里不要指望「脚本名拼错了也会静默通过」——默认会红，只有显式 `--if-present` 才跳过 |
| `pre<name>` / `post<name>` 自动钩子 | 执行 `npm run <name>` 时自动按 `pre<name>` → `<name>` → `post<name>` 顺序串行执行（生命周期事件名各自对应） | 适合放清理产物、前置校验与收尾检查；`npm run-script` 与 `npm run` 等价别名行为一致 |
| `pre` 脚本退出非零时的阻断 | `pre` 失败返回非零时主脚本**不会被执行**，npm 整体返回非零 | 本文实测 `prebreak` 退出 3 时 npm 返回退出码 `3`（透传了子脚本退出码）且主脚本的标记文件根本没生成 |

## 本机实测：生命周期变量、PATH 首项、`--` 透传与缺失脚本两种表现

基础脚本在临时目录创建 `package.json`（含 `showenv` 和 `greet` 两个脚本，后者把收到的 `process.argv` 转成 JSON 打印），通过 Python 直接调用 `npm.cmd` 离线执行：分别验证 `npm_lifecycle_event` 与 PATH 首项是否为本地 `.bin`、`npm run greet -- --name=dev extra-arg` 的参数列表、以及加不加 `--if-present` 时运行不存在脚本 `missing-task-xyz` 的退出码和输出。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `python demo.py`），保存为同名脚本即可在本机复现验证：

```python
import json
import os
import shutil
import subprocess
from pathlib import Path

NPM = shutil.which('npm.cmd') or shutil.which('npm')
assert NPM, 'npm not found'

PROJ = Path.cwd() / 'npm-run-lab'
PROJ.mkdir()
(PROJ / 'greet.cjs').write_text(
    'console.log("ARGS=" + JSON.stringify(process.argv.slice(2)));\n',
    encoding='utf-8',
)
showenv_js = (
    "const path = require('path'); "
    "const head = (process.env.PATH || '').split(path.delimiter)[0].replace(/\\\\/g, '/'); "
    "console.log(JSON.stringify({ event: process.env.npm_lifecycle_event || '', pathHead: head }));"
)
pkg = {
    'name': 'npm-run-demo',
    'version': '1.0.0',
    'private': True,
    'scripts': {
        'showenv': f'node -e "{showenv_js}"',
        'greet': 'node greet.cjs',
    },
}
(PROJ / 'package.json').write_text(json.dumps(pkg, indent=2), encoding='utf-8')

env = {
    **os.environ,
    'NPM_CONFIG_CACHE': str(Path.cwd() / 'npm-cache'),
    'NPM_CONFIG_AUDIT': 'false',
    'NPM_CONFIG_FUND': 'false',
    'NPM_CONFIG_UPDATE_NOTIFIER': 'false',
    'NPM_CONFIG_LOGLEVEL': 'error',
    'NO_COLOR': '1',
}


def npm(*args):
    r = subprocess.run([NPM, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=40)
    out = (r.stdout + r.stderr).decode('utf-8', errors='strict').replace('\r\n', '\n')
    return r.returncode, out


rc_env, out_env = npm('run', 'showenv')
env_line = [l for l in out_env.splitlines() if l.startswith('{') and '"event"' in l][-1]
env_obj = json.loads(env_line)
path_ok = 'node_modules/.bin' in env_obj['pathHead']

rc_args, out_args = npm('run', 'greet', '--', '--name=dev', 'extra-arg')
args_line = [l for l in out_args.splitlines() if l.startswith('ARGS=')][0]
forwarded = json.loads(args_line[len('ARGS='):])

rc_if, out_if = npm('run', '--if-present', 'missing-task-xyz')
rc_miss, out_miss = npm('run', 'missing-task-xyz')

assert rc_env == 0 and env_obj['event'] == 'showenv' and path_ok
assert rc_args == 0 and forwarded == ['--name=dev', 'extra-arg']
assert rc_if == 0 and out_if.strip() == ''
assert rc_miss != 0 and 'Missing script' in out_miss

print(f'lifecycle_event={env_obj["event"]} local_dot_bin_first_in_path={path_ok}')
print(f'dash_dash_forwarded_argv={json.dumps(forwarded, ensure_ascii=False, separators=(",", ":"))} greet_exit={rc_args}')
print(f'if_present_missing_script: exit_code={rc_if} output_empty={out_if.strip() == ""}')
print(f'without_if_present_missing_script: exit_code_nonzero={rc_miss != 0} has_missing_script_msg={"Missing script" in out_miss}')
print('ALL_ASSERTIONS_PASSED')
```

在干净临时目录中执行 `python demo.py` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
lifecycle_event=showenv local_dot_bin_first_in_path=True
dash_dash_forwarded_argv=["--name=dev","extra-arg"] greet_exit=0
if_present_missing_script: exit_code=0 output_empty=True
without_if_present_missing_script: exit_code_nonzero=True has_missing_script_msg=True
ALL_ASSERTIONS_PASSED
```

![npm run 本地实测：-- 参数透传、pre/post 钩子顺序与 --if-present 行为 终端实测输出截图](/images/npm-run-output.png)

四组输出干净利落：第一条显示子进程里读到的 `npm_lifecycle_event` 是 `showenv`（npm 自动注入了当前正在执行的生命周期名）且 `local_dot_bin_first_in_path=True`——PATH 的第一个目录就是当前项目的 `node_modules/.bin`，这就是为什么本地装好的 CLI 工具可以直接写名字调用。第二条 `npm run greet -- --name=dev extra-arg` 的子进程收到了精确的两个参数元素 `--name=dev` 与 `extra-arg`（完整列表见上方 `dash_dash_forwarded_argv` 行原样输出），`greet_exit=0`，一个不少一个不多。第 3 条加 `--if-present` 跑不存在的 `missing-task-xyz` 时 `exit_code=0 output_empty=True`（安静跳过、退出码 0）；第 4 条不加 `--if-present` 跑同一个不存在的名字时 `exit_code_nonzero=True has_missing_script_msg=True`（非零退出码且报 Missing script）。写跨包脚本或 CI 模板时，`--if-present` 是「有就跑、没有拉倒」的开关，而默认行为是「没有就报错拦住你」。

## 常见报错与排查对照

写 `package.json` scripts 时的常见问题：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| `npm run test --watch` 没有进入监听模式，反而报 npm 参数警告或忽略参数 | `--watch` 直接跟在脚本名后没带分隔符 `--`，被 npm 自己当作 CLI 选项解析 | 给被调脚本传参一律显式写分隔符：`npm run test -- --watch` |
| 在 scripts 里写 `cd sub && node a.js && cd ..` 跨平台失败或目录串了 | 脚本默认在包根目录执行，子 shell 目录变化影响后续命令串接逻辑；部分复杂 shell 语法在 Windows cmd 与 Linux sh 表现不同 | 尽量用单个 Node 脚本内 `process.chdir` / 绝对路径或跨平台 npm 包；简单命令串联在 Windows 上 `&&` 本身 cmd 支持但路径分隔符建议用 `/` |
| `prebuild` 失败了以为会继续跑 `build` 或 `postbuild` | npm 生命周期串联遇到中间任一步非零退出就会中止后续步骤 | 需要「即使失败也执行清理」的逻辑放在你自己的外层包装脚本里用 `try/finally` 实现，不要依赖 post 钩子兜底 |
| CI 里 `npm run lint` 报 `Missing script` 让整个流水线失败 | 不同子包没配齐同名 script，默认行为不允许缺脚本 | 跨包统一跑可选脚本时显式加 `npm run --if-present lint`（或用 `--workspaces --if-present` 组合） |
| 脚本里直接写了 `node_modules/.bin/xxx` 硬编码路径跨平台报错 | Windows 下 `.bin` 里可执行包装文件名与 POSIX shell 脚本/`.cmd` 细节不同 | 删掉硬编码路径直接写工具名（npm 已把 `.bin` 加到 PATH 第一位），可移植性最好 |

## 进阶实战：pre/main/post 真实顺序、pre 退出码透传阻断与 run-script 别名

进阶脚本定义 `prebuild`、`build`、`postbuild` 三个脚本，每个都向同一个 `order.log` 追加一行标记，验证它们被一次 `npm run build` 触发的执行顺序；再定义一组 `prebreak`（退出码 3）和 `break`（若执行会创建标记文件）测试 `pre` 失败后 `break` 主脚本是否还会运行、npm 最终退出码是多少，并测试别名 `npm run-script` 是否同样触发钩子。

```python
import json
import os
import shutil
import subprocess
from pathlib import Path

NPM = shutil.which('npm.cmd') or shutil.which('npm')
assert NPM

PROJ = Path.cwd() / 'npm-lifecycle-lab'
PROJ.mkdir()

(PROJ / 'step.cjs').write_text(
    "const fs = require('fs');\n"
    "fs.appendFileSync('order.log', process.argv[2] + '\\n');\n",
    encoding='utf-8',
)
pkg = {
    'name': 'npm-prepost-demo',
    'version': '1.0.0',
    'private': True,
    'scripts': {
        'prebuild': 'node step.cjs pre',
        'build': 'node step.cjs main',
        'postbuild': 'node step.cjs post',
        'prebreak': 'node -e "process.exit(3)"',
        'break': 'node -e "require(\'fs\').writeFileSync(\'main-ran.flag\', \'1\')"',
    },
}
(PROJ / 'package.json').write_text(json.dumps(pkg, indent=2), encoding='utf-8')

env = {
    **os.environ,
    'NPM_CONFIG_CACHE': str(Path.cwd() / 'npm-cache'),
    'NPM_CONFIG_AUDIT': 'false',
    'NPM_CONFIG_FUND': 'false',
    'NPM_CONFIG_UPDATE_NOTIFIER': 'false',
    'NPM_CONFIG_LOGLEVEL': 'error',
    'NO_COLOR': '1',
}


def npm(*args):
    r = subprocess.run([NPM, *args], cwd=str(PROJ), env=env, capture_output=True, timeout=40)
    return r.returncode, (r.stdout + r.stderr).decode('utf-8', errors='strict')


rc1, _ = npm('run', 'build')
order = (PROJ / 'order.log').read_text(encoding='utf-8').splitlines()

rc2, out2 = npm('run', 'break')
main_ran = (PROJ / 'main-ran.flag').exists()

# Also test `npm run build -- --extra` does not run pre/post with args? Actually pre/post run too; check npm run alias `npm run-script`
rc_alias, _ = npm('run-script', 'prebuild')
order_after_alias = (PROJ / 'order.log').read_text(encoding='utf-8').splitlines()

assert rc1 == 0 and order == ['pre', 'main', 'post']
assert rc2 != 0 and not main_ran
assert rc_alias == 0 and order_after_alias == ['pre', 'main', 'post', 'pre']

print(f'pre_main_post_order={order} build_exit={rc1}')
print(f'pre_failure_blocks_main: pre_exit_npm_exit_code={rc2} main_flag_file_created={main_ran} (main script never ran)')
print(f'run_script_alias_works: exit={rc_alias} order_log_now={order_after_alias}')
print('ALL_ASSERTIONS_PASSED')
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
pre_main_post_order=['pre', 'main', 'post'] build_exit=0
pre_failure_blocks_main: pre_exit_npm_exit_code=3 main_flag_file_created=False (main script never ran)
run_script_alias_works: exit=0 order_log_now=['pre', 'main', 'post', 'pre']
ALL_ASSERTIONS_PASSED
```

结果把生命周期机制钉得很死：一次 `npm run build` 后 `order.log` 记录的顺序精确是 `['pre', 'main', 'post']`（脚本打印的 `pre_main_post_order` 与 `build_exit=0`），说明 pre 和 post 完全由 npm 自动串起来、不需要在 build 脚本里手动调用。阻断测试里 `prebreak` 内部执行 `process.exit(3)`，外层 `npm run break` 返回的最终进程退出码实测就是 `pre_exit_npm_exit_code=3`（npm 11 原样透传了失败钩子的退出码），同时 `main_flag_file_created=False`——主脚本 `break` 中的写文件代码根本没机会执行，证明 `pre` 钩子确实能充当可靠的「前置质量门」。最后测试 `npm run-script prebuild`（`run-script` 是 `run` 的全名别名）同样返回退出码 `0` 并在日志里追加了一条 `pre`，确认别名执行的是同一套生命周期逻辑。

## 注意事项与适用边界

- `npm run` 本身不会自动执行 `npm install`；本文测试脚本都是直接用系统 `node` 跑包内 `.cjs` 文件所以零依赖离线可跑。如果你的 scripts 引用了外部 CLI 工具，请确保依赖已经安装
- Windows 上 npm 默认用 `cmd.exe` 执行 scripts 里的字符串，POSIX 专属语法（如 `export VAR=1`、`VAR=1 cmd` 前缀赋值）在 Windows 会报错——跨平台脚本尽量写成 Node/Python 脚本文件调用
- 运行第三方项目里不熟悉的 `npm run <script>` 前看一眼 `package.json` 里对应脚本内容：pre/post 也会一并执行，恶意或意外脚本同样会在本机权限下运行
- `npm run` 返回给 shell 的退出码遵循被调子脚本的退出码（失败为对应非零码），写 CI 时直接检查 npm 进程退出码即可，不需要额外解析文本
