---
title: 'ConvertTo-Json 坑：默认深度只有 2，深层对象变成类型名字符串'
slug: ps-convert-json
summary: 'ConvertTo-Json 默认深度只有 2，深嵌套对象会变成类型名字符串。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / PowerShell 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
updatedAt: 2026-12-23
tags: ['powershell', 'json', 'troubleshooting']
---

在 PowerShell 里用 `ConvertTo-Json` 把配置对象转成 JSON 发给接口，结果后端收到嵌套字段变成了字符串 `"System.Collections.Hashtable"` 或 `"System.Management.Automation.PSCustomObject"`——大概率不是你数据写错了，而是撞上了 `ConvertTo-Json` **默认深度只有 2 层**的限制。

## 实测对比：同一脚本在 PS 5.1 与 7.7 下的截断差异

把完全相同的 `test-json.ps1` 脚本分别交给 Windows 自带的 PowerShell 5.1 和 PowerShell 7.7.1 运行。脚本里构造了一个 4 层嵌套的哈希表，分别测试默认参数和 `-Depth 5`。

```powershell
pwsh -File test-json.ps1   # PowerShell 7.7.1
```

```text
default:
警告: 生成的 JSON 已截断，因为序列化已超过设置的深度 2。
{"l1":{"l2":{"l3":"System.Collections.Hashtable"}}}
-Depth 5:
{"l1":{"l2":{"l3":{"l4":"deep"}}}}
```

补充一个编码细节：PowerShell 7 的这条中文警告走主机消息流输出，重定向到外部管道时若按系统 GBK 代码页编码/解码不匹配就会出现乱码方块；在脚本开头加 `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` 或按系统代码页正确解码后，就能看到上面这行干净的警告原文（本次已用 UTF-8 干净输出重新生成下方截图）。

```powershell
powershell -File test-json.ps1   # Windows PowerShell 5.1
```

```text
default:
{"l1":{"l2":{"l3":"System.Collections.Hashtable"}}}
-Depth 5:
{"l1":{"l2":{"l3":{"l4":"deep"}}}}
```

![ConvertTo-Json 坑：默认深度只有 2，深层对象变成类型名字符串 终端实测输出截图](/images/ps-convert-json-output.png)

这段同机对比揭示了一个对生产脚本极其重要的差异：

| 版本 | 默认深度截断时是否打印警告 | 第 3 层的哈希表变成什么 | 风险 |
|---|---|---|---|
| Windows PowerShell 5.1 | **不打印任何警告，静默截断** | 字符串 `"System.Collections.Hashtable"` | 高：生成的 JSON 格式合法，错误一路传到下游难发现 |
| PowerShell 7.7.1 | 打印警告「已超过设置的深度 2」 | 字符串 `"System.Collections.Hashtable"` | 中：有提示，但如果不看控制台日志照样漏掉 |

结论只有一条：**凡是用 `ConvertTo-Json` 序列化嵌套对象（接口请求体、配置导出、对象快照），永远显式写上 `-Depth` 参数**（业务配置一般 `-Depth 5` 到 `-Depth 10`），不要赌默认深度够用。在 CI 里还可以加一道兜底检查：如果生成的 JSON 里出现 `System.Collections.` 字样，直接 `throw` 报错中止任务。

## 为什么 Windows PowerShell 5.1 尤其危险

这组对比最值得警惕的地方在于：

- **PowerShell 7** 截断时会输出一条警告 `警告: 生成的 JSON 已截断...`，你在终端里还能看到蛛丝马迹；
- **Windows PowerShell 5.1** 默认连警告都不给，生成的 JSON 在语法上**完全合法**——只是把哈希表调成了 `.ToString()`，变成了类型名 `"System.Collections.Hashtable"`。如果你的脚本只检查 JSON 格式是否合法，这个 bug 能一路悄无声息地传到生产环境！

凡是遇到嵌套结构、命令行工具返回的对象、模块里的设置对象（比如 `Get-ChildItem` 某些深度属性、GitHub API 响应里的嵌套 labels/repos），建议显式写上 `-Depth`：

```powershell
# 经验法则：API payload 或配置文件直接显式给足深度（例如 10），不要赌默认深度够
$payload | ConvertTo-Json -Depth 10 -Compress
```

## 其他常见坑与处理

- **管道传大对象时的枚举行为**：`ConvertTo-Json` 默认会枚举输入管道里的数组（`@(...)` 作为多个独立对象依次传入管道时，会输出多个拼接在一起的 JSON 对象，而不是 JSON 数组 `[...]`！）。确保输出是单个 JSON 数组，用逗号运算符包一下再传：`, $array | ConvertTo-Json`（并加 `-AsArray` 兼容单元素场景）。
  - 在 PowerShell 7 里也可以直接用 `$array | ConvertTo-Json -AsArray -Depth 10`，它能保证**即使只有 1 个元素也输出 `[...]` 数组格式**；PS 5.1 没有 `-AsArray` 参数，用 `ConvertTo-Json @($array)` 无效（位置参数被当输入对象解析），稳妥写法是 `[string]::Concat(...)` 或直接 `ConvertTo-Json -InputObject (, $array)`。
- **日期格式差异**：PS 5.1 序列化 `[datetime]` 会输出 `\/Date(1700000000000)\/` 这种旧微软格式，PS 7 默认输出 ISO 8601（如 `2026-12-20T10:00:00+08:00`）。对接跨语言后端时如果需要标准时间字符串，先手动格式化为 `($_.ToString("o"))` 或转成字符串属性再转 JSON。
- **性能提醒**：`-Depth` 并不是设得越大越无脑好，盲目给 `-Depth 100` 遇到带自引用循环引用的复杂 .NET 对象可能报错或生成超大 JSON。一般 `-Depth 5` 到 `-Depth 10` 足够业务配置使用。

## 常见报错与排查对照

PowerShell 5.1 与 7.x 的 JSON 序列化/反序列化默认行为差异很大，写跨版本脚本时尤其容易在类型与编码上翻车：

| 现象 / 报错信息 | 常见原因 | 处理方法 |
|---|---|---|
| 接口收到单元素数组参数时报错，抓包发现 JSON 里写的是 "x" 而不是 ["x"] | 把单元素数组通过管道传给 ConvertTo-Json，管道把数组解包成单个元素后再序列化 | 管道输入加 -AsArray（PS 7+），跨 5.1 兼容写法用 ConvertTo-Json -InputObject (, $arr) |
| 判断 (ConvertFrom-Json -AsHashtable $json) -is [hashtable] 在 PS 7.5+ 上变成 False | PS 7.5 起为保留 JSON 原始键顺序，-AsHashtable 返回 OrderedHashtable 而非传统无序 Hashtable | 函数参数类型标注写 [System.Collections.IDictionary]，不要死卡 [hashtable] |
| 把 JSON 整数赋给要求 int 的 .NET 重载或强类型对象属性时报类型转换异常 | PS 7 的 ConvertFrom-Json 把所有不带小数点的整数统一反序列化为 Int64（实测 port 和 big 都是 Int64） | 接收变量声明 [long]，或让函数参数 [int] 自动窄化转换；超 int 范围字段务必保留 [long] |
| 5.1 序列化中文写入 .json 文件后，Linux/Node 工具读取报 Unexpected token 或开头多出 BOM | PS 5.1 的 Out-File 默认写 UTF-16 LE，Set-Content -Encoding utf8 又会写入 EF BB BF 的 BOM 头 | 跨平台统一用 [IO.File]::WriteAllText($path, $json, [Text.UTF8Encoding]::new($false)) 写 UTF-8 无 BOM |
| 给 API 提交 JSON 时，字符串里的 < > 被转义成 \u003c 导致签名校验失败 | 序列化时使用了 -EscapeHandling EscapeHtml，会把 HTML 敏感字符转成 \uXXXX 形式 | 确认对端要求后用默认 -EscapeHandling Default（保留原始字符），签名字符串务必对最终字节计算 |

## 进阶实战：PS 7.7 的数组保形、Unicode 转义与反序列化真实类型

这一段专门在 PowerShell 7.7 上验证几个官方文档一笔带过、但写接口脚本时天天碰到的细节：单元素数组如何不被拆成标量、`EscapeHandling` 对中文与尖括号分别做了什么、`-AsHashtable` 的真实返回类型，以及 JSON 整数落地后的 .NET 类型。

```powershell
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$solo = @('only-one')
$pipeDefault = $solo | ConvertTo-Json -Compress
$pipeAsArray = $solo | ConvertTo-Json -Compress -AsArray
$commaWrap = ,$solo | ConvertTo-Json -Compress
Write-Output "pipeline_default=$pipeDefault"
Write-Output "pipeline_as_array=$pipeAsArray"
Write-Output "comma_wrap=$commaWrap"
if ($pipeDefault -ne '"only-one"' -or $pipeAsArray -ne '["only-one"]') { throw '-AsArray check failed' }

$cn = [ordered]@{ msg = '中文 <tag>'; items = @('甲') }
$jsonDefault = ConvertTo-Json $cn -Compress
$jsonHtml = ConvertTo-Json $cn -Compress -EscapeHandling EscapeHtml
Write-Output "json_default=$jsonDefault"
Write-Output "json_escape_html=$jsonHtml"
$roundtrip = $jsonDefault | ConvertFrom-Json
Write-Output "roundtrip_msg=$($roundtrip.msg)"
if ($roundtrip.msg -ne '中文 <tag>') { throw 'unicode roundtrip failed' }

$payload = '{"port": 0, "enabled": false, "big": 2147483648, "name": "api", "tags": ["a"]}'
$obj = $payload | ConvertFrom-Json
$ht = $payload | ConvertFrom-Json -AsHashtable
Write-Output ("psc_type={0} port_type={1} big_type={2}" -f $obj.GetType().Name, $obj.port.GetType().Name, $obj.big.GetType().Name)
Write-Output ("hashtable_type={0} enabled_is_false={1} port_is_zero={2}" -f $ht.GetType().Name, ($ht['enabled'] -eq $false), ($ht['port'] -eq 0))
if ($obj.port.GetType().Name -ne 'Int64' -or $obj.big.GetType().Name -ne 'Int64' -or $ht.GetType().Name -ne 'OrderedHashtable') { throw 'ConvertFrom-Json type expectation failed' }

$maxDepthObj = [ordered]@{ a = [ordered]@{ b = [ordered]@{ c = 'deep-value' } } }
$depth3 = ConvertTo-Json $maxDepthObj -Depth 3 -Compress
Write-Output "depth3=$depth3"
Write-Output 'ALL_ASSERTIONS_PASSED'
```

这段输出由脚本在 PowerShell 7.7.1 环境中真实运行产生，执行退出码为 0，各段数字均可与脚本中的断言对应：

```text
pipeline_default="only-one"
pipeline_as_array=["only-one"]
comma_wrap=["only-one"]
json_default={"msg":"中文 <tag>","items":["甲"]}
json_escape_html={"msg":"中文 \u003ctag\u003e","items":["甲"]}
roundtrip_msg=中文 <tag>
psc_type=PSCustomObject port_type=Int64 big_type=Int64
hashtable_type=OrderedHashtable enabled_is_false=True port_is_zero=True
depth3={"a":{"b":{"c":"deep-value"}}}
ALL_ASSERTIONS_PASSED
```

有几个结果和很多人印象中的「PS 7 行为」不一样，全部来自上面 7.7.1 的真实输出：第一，`json_default` 原样保留了中文和 `<tag>`，只有显式加 `-EscapeHandling EscapeHtml` 才把 `<` 和 `>` 变成了 `\u003c` 和 `\u003e`，而两种写法经 `ConvertFrom-Json` 读回后都能还原出 `中文 <tag>`；第二，`port: 0` 这种小整数在 PS 7.7 里也是 `Int64`（`port_type=Int64`），不是 `Int32`；第三，`-AsHashtable` 返回的是 `OrderedHashtable`，但它实现了 `IDictionary` 接口，所以函数形参写 `[System.Collections.IDictionary]` 就能同时兼容 5.1 的普通 Hashtable 和 7.5+ 的 OrderedHashtable。注意 `-AsArray` 和 `-EscapeHandling` 都是 PowerShell 7 专属参数，5.1 的 `ConvertTo-Json` 不认识它们。

## 实战取舍：什么时候用这个方法，什么时候换

`ConvertTo-Json` 的问题几乎都出在「默认参数不够明确」上：显式给足深度、明确数组形态和文件编码就能避开 90% 的坑。

- 序列化嵌套配置或 API payload 发接口：固定显式写 `-Depth 10 -Compress`，PS 7 下遇到单元素数组要保数组形态时再加 `-AsArray` 或用 `, $arr` 包裹输入。
- 在 Windows PowerShell 5.1 上跑不想漏掉深层对象：5.1 的 `ConvertTo-Json` 连深度截断警告都不打印（7.x 会警告），静默把嵌套表变成类型名字符串更隐蔽，跨版本测试时一定要看最终 JSON 结构。
- 反序列化外部 JSON 后按键名灵活读取：PS 7 用 `ConvertFrom-Json -AsHashtable`（返回实现 `IDictionary` 的 OrderedHashtable，参数标注用 `[System.Collections.IDictionary]`），PS 5.1 不支持 `-AsHashtable` 则按 PSCustomObject 属性访问。
- 把 JSON 写文件给 Linux/Node/Python 程序读：写 UTF-8 无 BOM（PS 7 用 `Set-Content -Encoding utf8NoBom`，通用写法用 `[IO.File]::WriteAllText` 配 UTF8Encoding(false)），避开 5.1 默认 UTF-16 和 BOM 坑。
