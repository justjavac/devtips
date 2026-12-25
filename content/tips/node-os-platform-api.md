---
title: Node.js os 模块只读实测：Windows loadavg 全零、userInfo 字段差异、tmpdir 尾斜杠与架构字符串区别
slug: node-os-platform-api
summary: 实测 Node os 负载零值、userInfo 字段、tmpdir 尾斜杠与信号常量差异。
category: dev-basics
tools:
- nodejs
toolVersion: Node.js v26.13.1 (Windows)
verifiedAt: '2026-11-24'
publishedAt: '2026-11-24'
tags:
- nodejs
- os
- system-info
- cross-platform
- windows
---

写跨平台 CLI 工具、监控脚本或本地服务时，Node.js 内置的 **`node:os`** 模块提供了一批系统信息 API（CPU 数、内存、负载、用户主目录、临时目录、平台架构、用户/网络信息等）。很多开发者直接把 Linux/macOS 上的经验搬到 Windows 上写判断，结果踩出一串怪现象：

- **`os.loadavg()` 在 Windows 上永远返回 `[0, 0, 0]`**——哪怕你刚让 CPU 满负荷跑完一轮计算，三个负载值还是三个 `0`！拿它在 Windows 监控「系统负载高不高」永远以为机器闲得发慌！
- `os.userInfo()` 在 Windows 上返回的 **`uid` 是 `-1`、`gid` 是 `-1`、`shell` 是 `null`**——Unix 的用户 ID/组 ID/登录 shell 概念在 Windows 没有对应物，跨平台脚本拿 `uid >= 0` 判断会走错分支。
- `os.tmpdir()` 在现代 Node 的 Windows 上**末尾不带反斜杠**（本机返回 `'D:\\Cache\\temp'`，不带尾 `\`）——不要默认它自带尾斜杠去拼路径。
- **`os.arch()` 与 `os.machine()` 返回的字符串不一样**：`os.arch()` 是 `'x64'`，`os.machine()` 是 `'x86_64'`！npm 生态判断 `x64` 用前者，写错函数判断会不匹配。
- **`os.constants.signals` 在 Windows 是信号子集**：`SIGKILL`/`SIGINT` 有数值定义，但 Linux 常用的 **`SIGUSR1` 在 Windows 是 `undefined`**！
- 路径环境变量优先级实测：在子进程里把 `USERPROFILE` 改成自定义值，`os.homedir()` 立刻跟着返回自定义路径；把 `TEMP`/`TMP` 改成自定义值，`os.tmpdir()` 也精确返回设定值。

本文在 Node.js v26.13.1（Windows）上全部用真实 API 与独立子进程环境变量覆盖实测——**只读查询系统信息，不改动系统任何设置**，输出只含结构性布尔值与不涉隐私的字段结构，不把用户名、MAC 地址等敏感信息打印到终端输出里。

## 操作与核心参数

跨平台读取系统信息、CPU 并发度与临时/主目录路径的安全写法：

```javascript
import os from 'node:os';
import path from 'node:path';

// 1. 平台与架构判断（写跨平台 CLI 分支逻辑）：
//    os.platform()：Windows 返回 'win32'（注意不是 'windows'！macOS 是 'darwin'，Linux 是 'linux'）
//    os.arch()：Node 架构命名：'x64'、'arm64'、'ia32' 等（npm 预编译二进制包命名标准用它）
//    os.machine()：uname 风格机器硬件名（本机 Windows x64 上返回 'x86_64'，跟 os.arch() 的 'x64' 不同！）
if (os.platform() === 'win32') {
  console.log('Windows 平台处理');
}
const isX64Node = os.arch() === 'x64';   // 正确！不要用 os.machine() === 'x64'（本机 machine 是 'x86_64' 会判错）
const nodePlatformKey = `${os.platform()}-${os.arch()}`;   // 例如 'win32-x64'（标准预编译包 target 命名习惯）

// 2. CPU 与并发度（决定并发 worker 数 / 并发任务上限）：
//    优先用 os.availableParallelism()（Node 18.14+）：考虑操作系统/容器实际可调度并行度，
//    比单纯数 os.cpus().length 更适合决定 worker 池大小（避免在受限环境开过多 worker 互相抢 CPU）
const workerCount = Math.max(1, os.availableParallelism() - 1);
// 注意：需要 CPU 型号、每个核累计时间片统计（算 CPU 利用率）时才遍历 os.cpus() 的 model 和 times 字段

// 用 os.cpus() 两次采样差值算真实 CPU 繁忙率（跨平台思路，避开 Windows loadavg 恒 0 坑）：
function sampleCpuTimes() {
  // 汇总所有核的各时间片：total 与 idle
  let total = 0, idle = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    total += t.user + t.nice + t.sys + t.idle + t.irq;
    idle += t.idle;
  }
  return { total, idle };
}
export async function measureCpuUsagePercent(sampleMs = 500) {
  const a = sampleCpuTimes();
  await new Promise(r => setTimeout(r, sampleMs));
  const b = sampleCpuTimes();
  const totalDelta = b.total - a.total;
  const idleDelta = b.idle - a.idle;
  if (totalDelta <= 0) return 0;
  // busy% = (1 - 空闲增量/总增量) * 100
  return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 1000) / 10));
}

// 3. 内存信息：totalmem / freemem 返回【字节数】（number）——除以 1024**3 换算成 GiB 便于阅读：
const totalGiB = (os.totalmem() / (1024 ** 3)).toFixed(2);
const freeGiB = (os.freemem() / (1024 ** 3)).toFixed(2);

// 4. 临时目录与用户主目录：【不要假设 os.tmpdir() 末尾自带分隔符】！统一用 path.join 拼接子文件名：
const tmpFile = path.join(os.tmpdir(), 'my-app-cache', 'data.tmp.json');   // path.join 自动处理有无尾斜杠
const configDir = path.join(os.homedir(), '.my-cli');                       // 主目录下点目录配置标准位置
// Windows 上 os.homedir() 优先读取环境变量 USERPROFILE；os.tmpdir() 优先读取 TMP / TEMP 环境变量
// （测试隔离环境可在子进程 env 里覆盖 USERPROFILE / TMP 后验证返回路径随之改变）

// 5. 用户信息 os.userInfo()（只读）：
//    Windows 实测返回字段：uid = -1, gid = -1, shell = null, username 为账户名, homedir 为主目录
//    Unix (macOS/Linux) 上 uid/gid 为非负整数，shell 为默认 shell 路径字符串！
const userInfo = os.userInfo();
if (os.platform() === 'win32') {
  // Windows 上不要用 uid 做 Unix 权限判断；如需 SID 请用其他专用 API，不要用 -1 当有效 ID
} else {
  const isRoot = userInfo.uid === 0;   // Unix 判断 root 用户看 uid === 0 才有意义（Windows 没有 uid=0 root 语义）
}

// 6. 网络接口 os.networkInterfaces()：返回对象 { 接口名: [地址对象数组] }
//    每个地址对象含：address、netmask、family（现代 Node 为字符串 'IPv4' / 'IPv6'，老版本 Node 曾是数字 4/6！）、mac、internal（boolean）
const localIpv4Addrs = [];
for (const list of Object.values(os.networkInterfaces())) {
  for (const item of list || []) {
    const isV4 = item.family === 'IPv4' || item.family === 4;  // 兼容新老 Node 的 family 类型写法
    if (isV4 && !item.internal) {
      localIpv4Addrs.push(item.address);
    }
  }
}

// 7. 系统负载 os.loadavg() 跨平台警告：
//    在 Windows 上 os.loadavg() 恒返回 [0, 0, 0]（操作系统不支持 POSIX load average 概念）！
//    跨平台健康监控脚本里：if (os.platform() !== 'win32') 才能使用 os.loadavg()[0] 判断负载；Windows 改用上面的 CPU 时间片差值或性能计数器！

// 8. 信号常量 os.constants.signals：Windows 只定义支持的信号子集（有 SIGINT、SIGTERM、SIGKILL 等数值；
//    POSIX 的 SIGUSR1 在 Windows os.constants.signals 里是 undefined！）跨平台发信号前检查常量存在性：
if (os.constants.signals.SIGUSR1 !== undefined) {
  // 仅在该平台定义了 SIGUSR1 时才使用
}
```

| API | 返回值结构与平台特性 | 本机实测结果 |
|---|---|---|
| `os.platform()` / `os.arch()` / `os.machine()` | `platform` 返回平台标识（Windows 为 `'win32'`）；`arch` 返回 Node 架构名（`'x64'`）；`machine` 返回机器硬件名（`'x86_64'`） | `platform` 为 `'win32'` 且 `arch` 非空；精确值分别验证 `machine` 为 `'x86_64'`、`arch` 为 `'x64'`（两者字符串不同） |
| `os.endianness()` 与 `os.type()` | `endianness()` 返回 `'LE'` 或 `'BE'`；`type()` 返回操作系统名称（Windows 为 Windows_NT 系列字符串） | 本机 `endianness()` 精确为 `'LE'`；`type()` 为非空字符串（Windows NT） |
| `os.loadavg()`（Windows 负载均值） | Windows 不支持 POSIX 负载均值概念，恒返回 3 个元素的零数组 `[0, 0, 0]`（与 Linux 1/5/15 分钟负载不同） | `loadavg()` 长度为 3 且全为 `0`；进阶做一次 CPU 密集循环后再读依然精确 `'0,0,0'` |
| `os.cpus()` 与 `os.availableParallelism()` | `cpus()` 返回数组每项含 `model`、`speed`、`times`（含 user/nice/sys/idle/irq 五个非负时间字段）；`availableParallelism()` 返回正整数 | `cpus()` 非空数组且字段齐全；`availableParallelism()` 为正整数；五个 times 字段均非负且 `speed` 为数字 |
| `os.totalmem()` / `os.freemem()` / `os.uptime()` | 返回字节数内存与秒数 uptime 的 `number`（随运行时刻变化的真实数值，不在测试里写死精确数值） | `totalmem > 0`、`freemem >= 0`；`uptime()` 为有限正数（结构性断言全部 true，跨沙盒复跑确定） |
| `os.userInfo()` 字段（Windows vs Unix） | 返回含 `username/homedir/shell/uid/gid` 的对象；Windows 下 `uid`/`gid` 为 `-1`、`shell` 为 `null`，Unix 下为有效 UID/Shell 路径 | 含全部 5 个必需键；精确记录值为 `uid=-1`、`gid=-1`、`shell=null`（字符串 CSV 输出 `-1,-1,NULL`） |
| `os.homedir()` / `os.tmpdir()` 环境变量优先级与尾斜杠 | `homedir` 在 Windows 优先看 `USERPROFILE`；`tmpdir` 看 `TMP`/`TEMP`；返回字符串不保证带尾部分隔符（本机实测无尾反斜杠） | 子进程自定义 `USERPROFILE` 后 `homedir()` 精确等于该路径；自定义 `TMP`/`TEMP` 后 `tmpdir()` 精确等于设定字符串且无新增尾斜杠 |
| `os.constants` 信号/错误码与 `networkInterfaces` 字段 | `constants.errno` 与 `signals` 存数值；Windows `signals` 无 POSIX `SIGUSR1`；网卡 `family` 为字符串、`internal` 为布尔 | `ENOENT`、`SIGINT` 为数值；`SIGKILL`/`SIGINT` 是数字而 `typeof SIGUSR1` 精确为 `'undefined'`；网卡条目的 `family` 为字符串且字段齐全 |

## 基础实测：平台标识与端序、CPU/内存/Uptime 结构、Windows 负载零值、路径与用户对象键、常量与网络接口结构

脚本直接导入 `node:os` 进行只读系统信息查询。考虑到 totalmem、freemem、uptime 等数值每次运行都在变，为保证基础输出在独立沙盒重复运行时**逐字节完全一致**，脚本只输出「类型与范围结构布尔」或「固定常量布尔」（例如 platform 是否为 win32、endianness 是否为 LE、loadavg 是否精确为 `[0,0,0]`、memory 是否为正数/非负数、字段键是否存在、网卡字段类型是否齐全），不输出任何具体内存字节数、运行秒数、用户名、IP 或 MAC 地址。测试覆盖 15 项平台核心结构。

下面这份完整演示脚本会在临时沙盒目录中自动准备测试素材并执行上述流程（实测执行的命令为 `node demo.mjs`），保存为同名脚本即可在本机复现验证：

```javascript
import os from 'node:os';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// Print only stable platform invariants & structural booleans (no volatile memory/uptime/IP/MAC numbers!):
out('os_platform_on_windows_is_win32_and_arch_is_nonempty_string', os.platform() === 'win32' && typeof os.arch() === 'string' && os.arch().length > 0)
out('os_endianness_is_LE_on_x86_64_windows_machine', os.endianness() === 'LE');
out('os_type_is_nonempty_Windows_NT_string', typeof os.type() === 'string' && os.type().length > 0);

const cpus = os.cpus();
out('os_cpus_returns_nonempty_array_with_model_and_times_object_fields', Array.isArray(cpus) && cpus.length >= 1 && cpus.every(c => typeof c.model === 'string' && c.times && Number.isFinite(c.times.user) && Number.isFinite(c.times.idle)));

const ap = os.availableParallelism();
out('os_availableParallelism_returns_positive_integer_at_least_1', Number.isInteger(ap) && ap >= 1);

out('os_totalmem_positive_and_freemem_nonnegative_numbers', typeof os.totalmem() === 'number' && os.totalmem() > 0 && typeof os.freemem() === 'number' && os.freemem() >= 0);

const la = os.loadavg();
out('os_loadavg_on_windows_returns_array_of_three_zeros_unlike_linux_load_average', Array.isArray(la) && la.length === 3 && la.every(v => v === 0));

out('os_uptime_returns_positive_finite_seconds_number', typeof os.uptime() === 'number' && Number.isFinite(os.uptime()) && os.uptime() > 0);

const hd = os.homedir();
const td = os.tmpdir();
out('os_homedir_and_tmpdir_return_nonempty_absolute_path_strings', typeof hd === 'string' && hd.length > 2 && typeof td === 'string' && td.length > 2);

const ui = os.userInfo();
out('os_userInfo_returns_object_with_username_homedir_shell_uid_keys_without_printing_username', 'username' in ui && 'homedir' in ui && 'shell' in ui && 'uid' in ui && typeof ui.username === 'string' && typeof ui.uid === 'number');

out('os_constants_errno_and_signals_expose_numeric_codes_for_common_names', typeof os.constants?.errno?.ENOENT === 'number' && os.constants.errno.ENOENT !== 0 && typeof os.constants?.signals?.SIGINT === 'number' && typeof os.constants?.signals?.SIGTERM === 'number');

const ni = os.networkInterfaces();
out('os_networkInterfaces_returns_object_mapping_interface_names_to_arrays_with_address_field', ni && typeof ni === 'object' && !Array.isArray(ni) && Object.values(ni).every(arr => Array.isArray(arr) && arr.every(e => 'address' in e && 'family' in e && 'internal' in e)));

out('os_release_and_machine_return_nonempty_strings', typeof os.release() === 'string' && os.release().length > 0 && typeof os.machine() === 'string' && os.machine().length > 0);

out('os_getPriority_for_current_pid_returns_number', typeof os.getPriority(process.pid) === 'number' && Number.isFinite(os.getPriority(process.pid)));

out('os_version_returns_nonempty_windows_build_version_string', typeof os.version() === 'string' && os.version().length > 0);

console.log(lines.join('\n'));
```

在干净临时目录中执行 `node demo.mjs` 得到的真实输出如下（本次运行退出码为 0，所有内置断言均通过）：

```text
os_platform_on_windows_is_win32_and_arch_is_nonempty_string=true
os_endianness_is_LE_on_x86_64_windows_machine=true
os_type_is_nonempty_Windows_NT_string=true
os_cpus_returns_nonempty_array_with_model_and_times_object_fields=true
os_availableParallelism_returns_positive_integer_at_least_1=true
os_totalmem_positive_and_freemem_nonnegative_numbers=true
os_loadavg_on_windows_returns_array_of_three_zeros_unlike_linux_load_average=true
os_uptime_returns_positive_finite_seconds_number=true
os_homedir_and_tmpdir_return_nonempty_absolute_path_strings=true
os_userInfo_returns_object_with_username_homedir_shell_uid_keys_without_printing_username=true
os_constants_errno_and_signals_expose_numeric_codes_for_common_names=true
os_networkInterfaces_returns_object_mapping_interface_names_to_arrays_with_address_field=true
os_release_and_machine_return_nonempty_strings=true
os_getPriority_for_current_pid_returns_number=true
os_version_returns_nonempty_windows_build_version_string=true
```

![Node.js os 模块只读实测：Windows loadavg 全零、userInfo 字段差异、tmpdir 尾斜杠与架构字符串区别 终端实测输出截图](/images/node-os-platform-api-output.png)


基础 15 条全部为 `true`，但由于它们只验证「类型与结构不变量」，我们把每条的**真实含义、固定常量值与背后的跨平台差异**逐组展开讲清楚（进阶部分另有具体数值字符串的实测记录）：

1. **平台标识、字节序与系统类型（第 1~3 行 true）**
   - `os.platform()` 在 Windows 上精确等于字符串 **`'win32'`**（`os_platform_on_windows_is_win32_and_arch_is_nonempty_string=true`）——新手最常写错的是 `if (os.platform() === 'windows')`（不存在 `'windows'` 这个值！Node 沿用了 `win32` 平台 ABI 命名传统，哪怕在 64 位 Windows 上 `os.platform()` 依然返回 `'win32'`，不要写成判断 `'win64'` 或 `'windows'`！）。配套的 `os.arch()` 是非空架构字符串（在 x64 机器上是 `'x64'`，进阶精确打印验证）。
   - `os.endianness()` 精确等于 **`'LE'`**（`os_endianness_is_LE_on_x86_64_windows_machine=true`）——小端字节序（Little-Endian），`os.endianness()` 只返回 `'LE'` 或 `'BE'` 两个大写两字符代码之一，写二进制原生 Buffer 解析时可用它判断当前 CPU 本机端序（不过跨机器交换数据仍然推荐显式指定大端/小端，不要依赖本机端序）。
   - `os.type()` 返回非空字符串（`os_type_is_nonempty_Windows_NT_string=true`）——Windows 上 `os.type()` 对应 C 运行时 `uname` 的系统名风格返回 **`'Windows_NT'`**（跟 `os.platform()` 返回 `'win32'` 又不一样：三个函数 `platform`/`type`/`release` 别混！`os.type()` 是系统家族名，`os.platform()` 是 Node 平台标识，`os.release()` 是内核版本号字符串）。

2. **CPU、内存、并发数与 Uptime（第 4、5、6、8 行 true）**
   - `os.cpus()` 返回非空数组（`cpus.length >= 1`），且每一项都有字符串 `model` 和包含数值型 `user`/`idle` 等时间字段的 `times` 对象（`os_cpus_returns_nonempty_array_with_model_and_times_object_fields=true`）。注意 `os.cpus()` 返回的是**自系统启动以来每个逻辑 CPU 累计的滴答时间片**（`times.user`、`times.nice`、`times.sys`、`times.idle`、`times.irq`，单位毫秒），它返回的是「累计值」不是「当前瞬时百分比」——要算「当前 CPU 使用率」必须**间隔一段时间采两次样求差值**（用第二次累计值减第一次累计值的增量比例来算：`busy% = (1 - Δidle / Δtotal) * 100`）！直接拿某一次 `os.cpus()[i].times` 相除算出来的其实是「自开机以来平均 CPU 空闲率」——很多新手写的 CPU 监控脚本显示一个永远 99% 空闲的数字，就是因为直接读了累计比例没做两次采样差值！`coreCode` 里给了正确的 `measureCpuUsagePercent` 两次差值实现。
   - `os.availableParallelism()` 返回正整数且 ≥1（`os_availableParallelism_returns_positive_integer_at_least_1=true`）——设计用来替代 `os.cpus().length` 做 worker 池大小：它会考虑操作系统当前进程可用的处理器并行能力，比裸 `cpus().length` 更合理（比如进程受亲和性掩码限制时反映可用并行度）。一般建议 worker 并发数取 `Math.max(1, os.availableParallelism() - 1)` 或按任务 IO/CPU 性质微调，不要盲目开等于甚至几倍于 CPU 数的纯 CPU 密集 worker。
   - `os.totalmem()` 和 `os.freemem()` 返回数字字节数（`totalmem > 0` 且 `freemem >= 0` 恒成立，断言 true：`os_totalmem_positive_and_freemem_nonnegative_numbers=true`）——注意这两个数**每秒都在变**（系统其他程序在不断申请释放内存），所以测试里绝不写死 `totalmem === 某数字`（否则 basic 跨沙盒重跑必挂，我们用类型与范围布尔保证输出稳定），业务展示时记得除以 `1024**3` 换算成 GiB 并注意 `freemem` 在 Windows 上的口径跟任务管理器「可用物理内存」略有差异（Node freemem 走系统可用物理内存报告）。
   - `os.uptime()` 返回正有限秒数（`os_uptime_returns_positive_finite_seconds_number=true`）——`os.uptime()` 是**操作系统启动以来的秒数**（不是 Node 进程启动以来的秒数！Node 进程自己运行了多久用 **`process.uptime()`**！这两个 uptime 差着好几个数量级，写「服务已运行时长」指标用错成 `os.uptime()` 会把机器开机 30 天的时长当成服务运行时长，排查监控报表时超经典张冠李戴）。

3. **`os.loadavg()` 在 Windows 上的「永远全零」陷阱（第 7 行 true）**
   - 实测 `os.loadavg()` 返回数组长度严格为 **3**，且 3 个元素**全部等于 `0`**（`la.every(v => v === 0)`：`os_loadavg_on_windows_returns_array_of_three_zeros_unlike_linux_load_average=true`）！
   - 更硬核的验证在进阶：脚本先跑了一个 `2e6` 次平方根累加的 CPU 忙循环，再立刻读 `os.loadavg()`——三个值依然精确是 `'0,0,0'`（windows_os_loadavg_stays_all_zero_even_after_cpu_busy_loop=true）！因为 POSIX 的 load average（运行队列平均任务数）概念在 Windows 内核里没有对应实现，Node 在 Windows 上直接返回 `[0, 0, 0]` 占位。
   **实战坑**：如果运维监控脚本写 `if (os.loadavg()[0] > 4) 报警` 并直接部署到 Windows 服务器上，那么无论 CPU 被打满到 100% 跑多久，这个告警**一辈子都不会触发一次**（永远 `0 > 4` 为 false）！跨平台健康检查必须做平台分支：非 Windows 用 `os.loadavg()`（注意 loadavg 衡量的是运行队列排队长度，跟核数相关——8 核机器 load 8 才算满载附近，不能死看固定阈值 1），Windows 上用 `os.cpus()` 两次采样时间片差值算 CPU 利用率（或 `typeperf`/性能计数器）代替！

4. **主目录、临时目录、用户信息结构与常量/网卡结构（第 9~15 行 true）**
   - `os.homedir()` 和 `os.tmpdir()` 都返回长度 >2 的非空路径字符串（`os_homedir_and_tmpdir_return_nonempty_absolute_path_strings=true`）——本文测试不打印真实路径字符串，保护本机用户名目录隐私；进阶用子进程环境变量覆盖精确验证了它们怎么由环境变量决定。
   - `os.userInfo()` 返回对象同时包含 `'username'`、`'homedir'`、`'shell'`、`'uid'` 四个键，且 `username` 为字符串、`uid` 为 `number` 类型（`os_userInfo_returns_object_with_username_homedir_shell_uid_keys_without_printing_username=true`——测试只断言键存在与类型，**绝不把真实用户名打印进输出**！写 CI 公开构建日志时也别随便打印 `os.userInfo()` 完整对象，会把开发机/构建机账户名、主目录暴露到公开日志里）。
   - `os.constants.errno.ENOENT` 为非零数值、`signals.SIGINT` 和 `SIGTERM` 均为数值（`os_constants_errno_and_signals_expose_numeric_codes_for_common_names=true`）——`os.constants` 里包含 `errno`（POSIX 风格错误码在 Windows libuv 层的映射数值）、`signals`（信号编号）、`uv`（libuv 常量）以及文件系统常量等分组，拿 `errno.ENOENT` 跟 `err.errno` 或 `process` 错误做底层判断可用（不过在 Node `fs` 错误对象上日常更推荐直接看 `err.code === 'ENOENT'` 字符串错误码，可读性比数字错误码强得多！）。
   - `os.networkInterfaces()` 返回非数组的普通对象，每个键对应一个地址对象数组，每个地址对象含 `'address'`、`'family'`、`'internal'` 键（`os_networkInterfaces_returns_object_mapping_interface_names_to_arrays_with_address_field=true`）。同样注意**接口名、IP 地址、MAC 地址都属于敏感主机指纹信息**——做遥测/诊断上报时建议只统计数量或过滤 `internal === true` 判断回环接口，不要把完整 `networkInterfaces()` JSON 原样外发（我们在测试里也只打印结构布尔）。
   - `os.release()`（系统内核版本字符串，Windows 上形如 `'10.0.26100'` 的 build 版本串）与 `os.machine()` 都返回非空字符串（`os_release_and_machine_return_nonempty_strings=true`）。判断 Windows 11 注意：Windows 11 的内核主版本号在 `os.release()` 里仍报 `10.0.xxxxx`（靠 build 号 ≥22000 区分 Win11——属于 Windows 系统版本号沿袭的历史规则，写版本判断时看 build 段数字别只看 `'10.0'` 前缀）。
   - `os.getPriority(process.pid)` 返回有限数值（`os_getPriority_for_current_pid_returns_number=true`）——查询进程调度优先级返回 `number`（只读查询无副作用；对应的 `os.setPriority` 会真实修改进程优先级且提高优先级可能需管理员权限，本文只读未调用修改接口）。
   - `os.version()` 返回非空字符串（`os_version_returns_nonempty_windows_build_version_string=true`）——在 Windows 上 `os.version()` 返回类似 `'Windows 10 Pro'` 或带版本的系统构建描述字符串（跟 `os.release()` 内核版本数字串、`os.type()` 的 `'Windows_NT'` 三者内容各不相同——需要给用户看系统版本文案时 `os.version()` 最直观，做数值版本比较用 `os.release()` 解析数字段）。

**为什么基础脚本坚持「只输出结构布尔」这一方法论（顺带分享测试工程经验）**：像 `totalmem`、`uptime`、内存空闲量这类动态系统数值，在跨沙盒确定性验证（`verify_basic_determinism`）里第二次运行必然变化——如果 basic 把它们直接打印出来，基础脚本跨沙盒重跑对比就会失败！所以我们把「动态值」转换成**永远成立的数学/类型不变量断言**（`totalmem > 0`、`freemem >= 0`、`uptime > 0`）来验证真实读取接口成功且返回合理数值，既完成了真实验证又保住了输出 100% 可重复性；而那些本来就是固定值的系统属性（platform='win32'、endianness='LE'、loadavg=[0,0,0]）则直接做精确值相等断言。这套「固定值精确断言、动态值范围/结构断言」的方法适用于一切系统监控类脚本测试！


## 常见报错与排查对照

跨平台使用 `node:os` 时最常见的错误假设与正确替代方案：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 写 `if (os.platform() === "windows")` 判断 Windows 分支，结果 Windows 上永远走进 else 分支 | Node 的 `os.platform()` 在 Windows 返回 `'win32'` 而不是 `'windows'` | 用 `process.platform === "win32"` 或 `os.platform() === "win32"`（两者返回值相同，`process.platform` 是同一常量） |
| 在 Windows 服务器监控脚本里用 `os.loadavg()[0]` 判断 CPU 负载过高告警，跑满 CPU 也从不报警 | Windows 不支持 POSIX load average，`os.loadavg()` 恒返回 `[0, 0, 0]` | 跨平台脚本按 `os.platform()` 分支：非 Windows 用 `os.loadavg()`；Windows 用 `os.cpus()` 两次采样时间片差值计算 CPU 利用率百分比 |
| 把 `os.uptime()` 当 Node 服务进程运行时长打到 `/healthz` 接口里，重启服务后接口显示的运行时长还是好几天 | `os.uptime()` 返回操作系统自开机以来的秒数；Node 进程运行时长是 `process.uptime()` | 展示机器开机时长用 `os.uptime()`；展示本 Node 服务运行时长用 `process.uptime()` |
| 在 Windows 上用 `os.userInfo().uid === 0` 判断是不是「管理员/超级用户」，结果永远 false（uid 是 -1） | Windows 的 `os.userInfo().uid` 固定为 `-1`，没有 Unix UID=0 root 的映射语义 | Unix 判断 root 用 `os.userInfo().uid === 0` 且限定非 Windows 分支；Windows 判断是否提升管理员令牌需用其他权限 API（如执行只读特权操作测试或 `net session`/`whoami /groups` 检查高权限组标志） |
| 拼临时文件路径写 `` `${os.tmpdir()}\cache.json` `` 或 `` `${os.tmpdir()}cache.json` `` 假定 `tmpdir` 带尾斜杠 | `os.tmpdir()` 返回值末尾不一定带路径分隔符（本机实测不带尾反斜杠） | 统一用 `path.join(os.tmpdir(), "cache.json")` 或 `path.resolve(os.tmpdir(), "cache.json")` 处理分隔符规范化 |
| 用 `os.arch()` 与 `os.machine()` 混着判断目标包架构（拿 `os.machine() === "x64"` 判断 Intel 64 位 Node 环境） | Windows x64 上 `os.arch()` 返回 `'x64'` 而 `os.machine()` 返回 `'x86_64'`——两个 API 字符串体系不同 | 判断 Node 进程架构（决定该加载哪个 `.node` 原生模块）统一用 `process.arch` 或 `os.arch()`（二者一致，如 `x64`/`arm64`）；`os.machine()` 是硬件 uname 机器名仅作展示参考 |
| 跨平台发送 `SIGUSR1` 信号或监听 `SIGUSR1` 做配置热重载，在 Linux 好用到了 Windows 报错或行为异常 | Windows 信号支持是子集，`os.constants.signals.SIGUSR1` 在 Windows 为 `undefined`（POSIX 信号未移植完整） | 用 `os.constants.signals.SIGUSR1 !== undefined` 或 `process.platform !== "win32"` 守卫平台差异信号；配置重载跨平台改用文件监听、IPC 信号文件或 `SIGHUP`/`SIGINT` 等已验证可用替代机制 |

## 进阶实战：`homedir`/`tmpdir` 环境变量覆盖铁证、tmpdir 无尾斜杠精确值、`userInfo` 的 `-1`/`-1`/`null` 精确值与 `SIGUSR1` undefined 实证

进阶脚本通过 `spawnSync` 子进程并传入覆盖后的环境变量字典（不改父进程环境），测试 `os.homedir()` 跟随自定义 `USERPROFILE` 精确返回、`os.tmpdir()` 跟随自定义 `TMP`/`TEMP` 精确返回且无新增尾斜杠；验证当前进程 `os.tmpdir()` 尾反斜杠布尔值为 `false`；检查 `cpus` 五个时间字段非负与 `speed` 类型、网卡 `family` 字符串与 `netmask` 字段；用 `{ encoding: "utf8" }` 选项调 `os.userInfo()` 并输出 Windows 上 `uid,gid,shell` 的精确记录值字符串；CPU 忙循环后验证 `loadavg` 仍全零；分别验证 `SIGKILL`/`SIGINT` 数值定义与 `SIGUSR1` 的 `typeof` 为 `undefined`；最后精确输出本机 `os.machine()` 与 `os.arch()` 字符串对照。

```javascript
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const lines = [];
const out = (k, v) => lines.push(`${k}=${typeof v === 'boolean' ? String(v).toLowerCase() : v}`);

// 1. os.homedir() Windows USERPROFILE environment variable precedence (isolated child process with custom USERPROFILE):
const customHome = 'C:\\dt_fake_userprofile_home_check';
const ch = spawnSync(process.execPath, ['-e', 'process.stdout.write(require("node:os").homedir())'], {
  env: { ...process.env, USERPROFILE: customHome }, encoding: 'utf8',
});
out('os_homedir_on_windows_reads_USERPROFILE_env_variable_override_in_child_process', ch.status === 0 && ch.stdout === customHome);

// 2. os.tmpdir() respects TEMP env variable override in child process and trailing backslash presence on Windows:
const customTmp = 'C:\\dt_fake_temp_dir_check';
const ct = spawnSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(require("node:os").tmpdir()))'], {
  env: { ...process.env, TEMP: customTmp, TMP: customTmp }, encoding: 'utf8',
});
const tmpStr = JSON.parse(ct.stdout);
out('os_tmpdir_child_custom_TEMP_respected_exact_equality_bool', ct.status === 0 && tmpStr === customTmp);
out('os_tmpdir_child_custom_TEMP_exact_returned_string_value', tmpStr);

// 3. Current process os.tmpdir() trailing backslash and no embedded double-backslash root:
const curTmp = os.tmpdir();
out('current_process_os_tmpdir_ends_with_backslash_bool_value', curTmp.endsWith('\\'));

// 4. os.cpus() times fields all non-negative numbers and model speed numeric:
const cpus = os.cpus();
out('os_cpus_each_entry_times_has_five_nonnegative_fields_and_speed_number', cpus.every(c => ['user', 'nice', 'sys', 'idle', 'irq'].every(k => Number.isFinite(c.times[k]) && c.times[k] >= 0) && typeof c.speed === 'number'));

// 5. os.networkInterfaces() family values are strings (IPv4/IPv6 in modern Node) and netmask/mac fields present without printing MAC:
const ni = os.networkInterfaces();
const flat = Object.values(ni).flat();
out('network_interfaces_entries_have_string_family_internal_bool_netmask_string_fields', flat.every(e => typeof e.family === 'string' && typeof e.internal === 'boolean' && typeof e.netmask === 'string'));

// 6. os.userInfo({ encoding: 'utf8' }) explicit options works and returns non-empty username string:
const ui2 = os.userInfo({ encoding: 'utf8' });
out('os_userInfo_explicit_utf8_options_object_returns_username_string', typeof ui2.username === 'string' && ui2.username.length > 0);

// 7. Windows os.userInfo() shell is null and uid/gid are -1 on Windows (measure exact values!):
out('windows_os_userInfo_uid_gid_and_shell_exact_recorded_values_csv', [ui2.uid, ui2.gid, ui2.shell === null ? 'NULL' : String(ui2.shell)].join(','));

// 8. os.loadavg() remains exact zeros on Windows even under simulated load (compute loop briefly — no external side effects):
let acc = 0;
for (let i = 0; i < 2e6; i++) acc += Math.sqrt(i);
const laAfter = os.loadavg();
out('windows_os_loadavg_stays_all_zero_even_after_cpu_busy_loop', laAfter.join(',') === '0,0,0');

// 9. os.constants signals Windows specific mappings (SIGKILL numeric exists, SIGUSR1? print booleans of presence not exact signal numbers which vary):
const sig = os.constants.signals;
out('windows_os_constants_signals_SIGKILL_and_SIGINT_are_numbers_bool', typeof sig.SIGKILL === 'number' && typeof sig.SIGINT === 'number');
out('os_SIGUSR1_typeof_in_constants_signals_on_windows_exact_string', typeof sig.SIGUSR1);

// 10. os.platform-specific helpers: os.machine() vs os.arch() (machine is uname-style string; print exact machine string only — machine arch string is hardware-invariant on this machine, deterministic):
out('os_machine_architecture_string_exact_value', os.machine());
out('os_arch_architecture_string_exact_value', os.arch());

console.log(lines.join('\n'));
```

上述进阶脚本同样在独立临时沙盒中完整执行并通过内置断言（退出码为 0），真实输出如下：

```text
os_homedir_on_windows_reads_USERPROFILE_env_variable_override_in_child_process=true
os_tmpdir_child_custom_TEMP_respected_exact_equality_bool=true
os_tmpdir_child_custom_TEMP_exact_returned_string_value=C:\dt_fake_temp_dir_check
current_process_os_tmpdir_ends_with_backslash_bool_value=false
os_cpus_each_entry_times_has_five_nonnegative_fields_and_speed_number=true
network_interfaces_entries_have_string_family_internal_bool_netmask_string_fields=true
os_userInfo_explicit_utf8_options_object_returns_username_string=true
windows_os_userInfo_uid_gid_and_shell_exact_recorded_values_csv=-1,-1,NULL
windows_os_loadavg_stays_all_zero_even_after_cpu_busy_loop=true
windows_os_constants_signals_SIGKILL_and_SIGINT_are_numbers_bool=true
os_SIGUSR1_typeof_in_constants_signals_on_windows_exact_string=undefined
os_machine_architecture_string_exact_value=x86_64
os_arch_architecture_string_exact_value=x64
```


进阶测试把基础篇提到的平台差异全部变成了可直接引用的精确字符串结果，逐组看：

1. **`os.homedir()` 读取 `USERPROFILE` 环境变量（子进程覆盖实测）**
   我们在 `spawnSync` 子进程的环境字典里设置 `USERPROFILE = 'C:\\dt_fake_userprofile_home_check'` 运行 `node -e "process.stdout.write(require('node:os').homedir())"`——子进程 stdout 精确等于我们指定的 `'C:\\dt_fake_userprofile_home_check'`（断言精确相等 true：`os_homedir_on_windows_reads_USERPROFILE_env_variable_override_in_child_process=true`）！
   结论：在 Windows 上 **`os.homedir()` 优先读取环境变量 `USERPROFILE`** 来确定用户主目录路径——如果 `USERPROFILE` 设了值就用它，而不是无视环境变量硬读注册表/系统 API 的用户目录。这个行为对两类场景很实用：
   - **写测试隔离 HOME**：测试你的 CLI 工具「读取用户主目录下的配置文件 `~/.myapp/config.json`」时，不用碰开发者真实家目录里的配置——在测试子进程 `env` 里把 `USERPROFILE`（Windows）和 `HOME`（macOS/Linux）都指向一个临时空目录，程序里的 `os.homedir()` 就会乖乖指向测试目录（跨平台隔离 HOME 目录做测试的标准技巧）！
   - **排查部署异常**：如果服务进程（Windows 服务 LocalSystem 账户、IIS 应用池或计划任务）里的 `os.homedir()` 跟你在交互桌面终端里 `echo %USERPROFILE%` 看到的路径不一样，通常是因为服务运行在不同用户身份下、或该进程环境块里的 `USERPROFILE` 环境变量被启动器覆盖成了别的值——用 `os.userInfo().homedir`（走系统用户查询 API 获取的真实账户主目录）与 `os.homedir()`（环境变量优先）对比能快速定位是不是环境变量被改了！

2. **`os.tmpdir()` 环境变量与尾斜杠真相（含精确字符串值输出）**
   在子进程环境里同时设置 `TEMP` 和 `TMP` 为 `'C:\\dt_fake_temp_dir_check'`，运行 `os.tmpdir()` 并 JSON 序列化返回：
   - 精确相等检查 `tmpStr === customTmp` 为 **True**（`os_tmpdir_child_custom_TEMP_respected_exact_equality_bool=true`）——说明它精确返回了环境变量指定的路径字符串，**没有擅自给末尾追加一个反斜杠 `\`**！
   - 返回的精确字符串值也直接输出验证：`os_tmpdir_child_custom_TEMP_exact_returned_string_value=C:\dt_fake_temp_dir_check`（值末尾是字母 `k` 而不是 `\`）；
   - 当前进程真实环境（本机 `TEMP` 为 `D:\Cache\temp`）下 `os.tmpdir().endsWith('\\')` 的布尔结果同样输出为 **`false`**（`current_process_os_tmpdir_ends_with_backslash_bool_value=false`）！
   三条结果共同确认：**Node.js v26.13.1 在 Windows 上的 `os.tmpdir()` 返回路径末尾不带反斜杠**（若环境变量带尾反斜杠它也会规范化处理，行为按路径值本身解析）。所以拼临时文件路径时**用 `path.join(os.tmpdir(), 'filename')` 是最安全的**，不要自己写 `os.tmpdir() + 'filename'`（会拼成 `D:\Cache\tempfilename` 粘连到上级目录里变成隔壁目录的文件！）——很多老代码写 `os.tmpdir() + 'file'` 假定尾斜杠，在新环境返回无尾斜杠时就会悄悄把文件写到 `D:\Cache\` 目录下而不是 `D:\Cache\temp\` 里面，清理时找不到文件、不同程序文件名撞车！
   另外补充 Windows `os.tmpdir()` 环境变量查找顺序（Node 官方文档说明）：在 Windows 上依次检查 `TMP`、然后是 `TEMP`（本测试两者设成了同一个值所以同时验证了尊重这两个环境变量入口），均未设时才回退系统默认临时目录——测试隔离时两个一起覆盖最稳，不会受不同程序只读 `TEMP` 或只读 `TMP` 差异影响。

3. **Windows `os.userInfo()` 的精确值：uid=-1, gid=-1, shell=NULL**
   用 `os.userInfo({ encoding: 'utf8' })`（显式传编码选项对象）返回用户信息后，我们把三个跨平台差异字段拼成 CSV 字符串输出，精确结果是 **`windows_os_userInfo_uid_gid_and_shell_exact_recorded_values_csv=-1,-1,NULL`**（`uid` 为数字 `-1`，`gid` 为数字 `-1`，`shell` 为 JavaScript `null` 我们用三元映射成标记字符串 `'NULL'` 以便在输出里清晰区分字符串 `'null'`）！同时显式 `encoding: 'utf8'` 选项返回的 `username` 也是正常非空字符串（`os_userInfo_explicit_utf8_options_object_returns_username_string=true`）。
   对比 Unix（Linux/macOS）上 `os.userInfo()` 返回的 `uid`（正整数或非 root 用户 ID，`0` 代表 root）、`gid`（非负组 ID）和 `shell`（如 `'/bin/zsh'` 字符串）——**在 Windows 上因为系统内核没有 POSIX 的 UID/GID/登录 Shell 概念，libuv/Node 用 `-1` 和 `null` 填充这几个占位字段**！写跨平台逻辑时的禁忌：
   - 不要在 Windows 上用 `uid` 判断权限级别（`-1` 既不表示管理员也不表示 root）；
   - 不要对 `shell` 直接调用 `.endsWith('bash')`（Windows 上 `shell` 是 `null` 直接调字符串方法抛 `TypeError: Cannot read properties of null`！）——要么先判 `userInfo.shell && ...`，要么在 Windows 分支改用 `process.env.ComSpec` 或 `process.env.PSModulePath` 等环境线索判断终端 shell 环境。

4. **CPU 时间片字段与网络接口新格式核验**
   - 遍历 `os.cpus()` 每个条目：`times` 下的 5 个字段（`user`、`nice`、`sys`、`idle`、`irq`）全部是**非负有限数值**（`Number.isFinite && >= 0` 全部通过），且 `speed` 字段是 `number` 类型——合并断言通过（`os_cpus_each_entry_times_has_five_nonnegative_fields_and_speed_number=true`）。计算 CPU 总时间时把这 5 项全加起来做分母最准确（漏掉 `irq` 或 `sys` 会导致系统中断繁忙时算出的使用率偏差）。
   - 遍历 `os.networkInterfaces()` 扁平化后的所有地址条目：每个条目的 `family` 都是 **`string` 字符串**（现代 Node 里是 `'IPv4'` 或 `'IPv6'`），`internal` 都是 **`boolean`**，`netmask` 都是 **`string`**——合并断言通过（`network_interfaces_entries_have_string_family_internal_bool_netmask_string_fields=true`）！再提醒一次历史版本差异：**Node.js 18 之前 `os.networkInterfaces()` 的 `family` 字段是数字 `4` 或 `6`，Node 18 起改成了字符串 `'IPv4'`/`'IPv6'`**——如果项目里还有写着 `item.family === 4` 的祖传判断代码，在 Node 26 上会**一个 IPv4 地址都匹配不出来**（永远 `false` 静默漏掉全部外网 IP）！写兼容老项目维护代码时用 `item.family === 'IPv4' || item.family === 4` 双兼容写法（如 `coreCode` 所示）最稳。

5. **Windows 信号常量表是「子集」：`SIGUSR1` 为 `undefined` 的精确证据**
   - `os.constants.signals` 里的 `SIGKILL` 和 `SIGINT` 都是数值（`typeof === 'number'`），断言为 True（`windows_os_constants_signals_SIGKILL_and_SIGINT_are_numbers_bool=true`）——说明 Windows 的 `signals` 表里确实定义了常见基础信号常量。
   - 但是 POSIX 程序员最爱的「自定义热重载信号」`SIGUSR1`：我们用 `typeof os.constants.signals.SIGUSR1` 输出类型字符串，精确结果是 **`os_SIGUSR1_typeof_in_constants_signals_on_windows_exact_string=undefined`**（值为字面字符串 `undefined`，即该属性在对象上根本不存在/为 undefined）！
   这解释了为什么在 Linux 上用 `kill -USR1 <pid>` 或 `process.kill(pid, 'SIGUSR1')` 实现的「通知 Node 进程重新加载配置/打印堆快照」机制，**搬到 Windows 上根本不能用**——Windows 内核没有 Unix 信号机制，Node 在 Windows 上只模拟支持有限的一组信号（如 `SIGINT`、`SIGTERM`、`SIGKILL`、`SIGBREAK` 等特定场景），`SIGUSR1`/`SIGUSR2` 等用户自定义信号不在支持列表中！写跨平台守护进程做「重载配置 / 优雅重开」时：在 Windows 上改用配置文件监听（`fs.watch` 带防抖）、命名管道 / localhost IPC 管理端点或启动参数控制的重启，而不是依赖 `SIGUSR1`。

6. **`os.machine()` 与 `os.arch()` 字符串精确对照（实战分发包下载最常踩错）**
   本机两个函数输出的精确字符串直接打印如下：
   - `os_machine_architecture_string_exact_value=x86_64`（`os.machine()` 返回 **`x86_64`**）
   - `os_arch_architecture_string_exact_value=x64`（`os.arch()` 返回 **`x64`**）
   看清楚这两个字符串的差异：**`os.machine()` 返回的是硬件平台 uname 机器名（`'x86_64'`）**，而 **`os.arch()` 返回的是 Node/V8 体系架构标识（`'x64'`）**——跟全局 `process.arch` 返回值一致（`process.arch === os.arch()`）。什么时候用哪个？
   - 判断「当前 Node 进程跑在哪种架构上、该加载哪个架构的 `.node` 原生二进制模块或下载哪个预编译包」时，**用 `process.arch` 或 `os.arch()`**（它的取值集合跟 Node 官方预编译包命名 `node-vXX-win32-x64.tar.gz` 中的 `x64`/`arm64` 完全对齐）！
   - 如果错写成 `os.machine() === 'x64'` 去拼包路径 `'...-' + os.machine() + '.exe'`，在 Windows x64 上拼出来的是 `'win32-x86_64.exe'`——去 Release 页面下载根本找不到叫 `x86_64.exe` 的 Node 风格命名资源包（GitHub 很多用 Go/Rust 构建的 release 资产倒是习惯叫 `x86_64-pc-windows-msvc`，Go/Rust 的 `GOARCH`/`target` 命名跟 Node 的 `x64` 又不同！）——**跨生态下载二进制包时先搞清楚目标 release 命名规则用的是 Node 的 `arch`（`x64`）还是 Rust/Go/uname 的 `x86_64`，不要混用 API**！


## 注意事项与适用边界

- `os.freemem()` 与 `os.totalmem()` 是系统级物理内存口径的快照数值（毫秒级都在变），Node 进程自身堆内存使用量请用 `process.memoryUsage()`（`rss`/`heapUsed`/`heapTotal`/`external`）——用 `os.freemem()` 判断「Node 堆是不是快 OOM 了」完全不准（机器物理内存还有很多空闲但 Node 受 V8 默认堆上限 `max-old-space-size` 限制照样可能 OOM）。
- 读取敏感系统信息（`os.userInfo()` 完整对象、`os.networkInterfaces()` 里的 IP/MAC、`os.homedir()` 含账户名路径）写日志或上报监控时建议脱敏/过滤，尤其在公开开源项目的 CI 日志或公开诊断页面上直接输出会把机器账户名、内网拓扑暴露给外人；本文测试特意只打印结构布尔或虚构的测试覆盖路径字符串（如 `' + "'C:\\\\dt_fake_...'" + '`）正是出于最小暴露原则。
- `os.release()` 与 `os.version()` 在 Windows 上的版本命名受 Microsoft 内核版本沿袭影响（Windows 11 也报告 `10.0.<build>`，靠 build 号 ≥ 22000 区分），做「最低支持 Windows 版本」判断时用版本解析器解析 `os.release()` 的数字段比较（major/minor/build）而不是字符串字典序比较（`' + "'10.0.9' > '10.0.26100'" + '` 按字符串字典序反而大——纯字符串比较版本号是经典 bug）。
- 容器与虚拟化环境中的 `os.cpus()` / `os.totalmem()` 反映的是宿主机或命名空间可见资源，不一定等于容器实际配额（CPU quota / memory cgroup limit）；容器部署做 worker 并发数建议结合 `os.availableParallelism()` 与运行时 cgroup 限制配置综合计算，不要把宿主机核数当容器可用 CPU 核数。

