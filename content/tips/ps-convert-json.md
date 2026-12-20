---
title: 'ConvertTo-Json 坑：默认深度只有 2，深层对象变成类型名字符串'
slug: ps-convert-json
summary: 'ConvertTo-Json 默认深度只有 2，深嵌套对象会变成类型名字符串。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1.26100 / PowerShell 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell', 'json', 'troubleshooting']
---

在 PowerShell 里用 `ConvertTo-Json` 把配置对象转成 JSON 发给接口，结果后端收到嵌套字段变成了字符串 `"System.Collections.Hashtable"` 或 `"System.Management.Automation.PSCustomObject"`——大概率不是你数据写错了，而是撞上了 `ConvertTo-Json` **默认深度只有 2 层**的限制。

## 本机实测：PS 5.1 与 PS 7.7 的对比

构造一个 5 层嵌套哈希表，分别不加参数和加 `-Depth 6` 输出（加 `-Compress` 压缩为单行方便观察）：

```powershell
$obj = @{ l1 = @{ l2 = @{ l3 = @{ l4 = @{ l5 = 'deep-value' } } } } }

# 默认参数
$obj | ConvertTo-Json -Compress

# 显式指定深度
$obj | ConvertTo-Json -Compress -Depth 6
```

本机 Windows PowerShell **5.1** 的实际输出（没有任何提示，直接静默截断！）：

```text
{"l1":{"l2":{"l3":"System.Collections.Hashtable"}}}
```

本机 PowerShell **7.7.1** 默认参数的实际输出（会先打印一行黄色警告，但 JSON 正文同样被截断了）：

```text
警告: 生成的 JSON 已截断，因为序列化已超过设置的深度 2。
{"l1":{"l2":{"l3":"System.Collections.Hashtable"}}}
```

加上 `-Depth 6` 后，两个版本都得到完整的正确结果：

```text
{"l1":{"l2":{"l3":{"l4":{"l5":"deep-value"}}}}}
```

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
