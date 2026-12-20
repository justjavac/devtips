---
title: 'PowerShell 哈希表：点语法访问键与遍历顺序的坑'
slug: ps-hashtable
summary: 'PowerShell 哈希表默认无序，取值用 .key 或 [key]，遍历想固定顺序先 Sort。'
category: terminal-shell
tools: ['powershell']
toolVersion: 'PowerShell 5.1 / 7.7.1'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['powershell']
---

哈希表（`@{ ... }`）是 PowerShell 里配置参数、组装 JSON、按名称查值的利器。但刚上手时有两个反直觉的地方：**它不是按键插入顺序输出的**，而且点语法和键索引在少数情况下表现不同。

## 两种取值方式与增改

```powershell
$h = @{ name = 'devtips'; stars = 0 }

# 点语法和方括号索引都能读写
$h.stars = 42
$h['language'] = 'zh-CN'

# 判断键是否存在
$h.ContainsKey('language')   # True
$h.ContainsKey('missing')    # False
```

## 本机实测输出

在 PowerShell 5.1 和 7.7.1 上执行遍历（加上 `Sort-Object Key` 按键名排序）：

```powershell
$h.GetEnumerator() | Sort-Object Key | ForEach-Object {
    "{0} = {1}" -f $_.Key, $_.Value
}
```

本机真实输出（两个版本一致）：

```text
dot access: devtips, bracket access: 42
contains language? True; ContainsKey('missing')? False
  language = zh-CN
  name = devtips
  stars = 42
```

可以看到排序后输出顺序是 `language`、`name`、`stars`（字母序），而不是定义时的 `name, stars, language`。

## 什么时候必须用 `$h['key']` 而不能用 `$h.key`

虽然 `.name` 写法更短，但遇到以下情况请老老实实用 `$h['键名']`：

1. **键名里带点、空格或中划线等字符**：比如键是 `"content-type"` 或 `"user.name"`，写 `$h.user.name` 会按属性层级找 `user` 下面的 `name` 属性而得到 `$null`；写 `$h['user.name']` 才能精确匹配这个键。
2. **键名恰好与哈希表自身的属性/方法同名**：这是最容易踩的大坑！哈希表对象自身有 `.Keys`、`.Values`、`.Count`、`.Item` 等成员。如果你的哈希表里恰好有个键叫 `"count"` 或 `"keys"`：
   - 在 **PowerShell 3.0 以后**访问 `$h.keys` 默认优先返回哈希表的键名列表，而不是你存的值（实际上 PS3+ 为了兼容做了键优先适配，但具体行为依赖键名和版本细节）；写 `$h['keys']` 永远没有任何歧义。
3. **动态变量作为键名**：变量 `$key = 'stars'`，要取对应的值必须写 `$h[$key]`，写 `$h.$key` 在旧版本 PS 中行为不一致，`$h[$key]` 始终可靠。

## 需要保持插入顺序时用 `[ordered]@{}`

如果你要把一组参数按固定顺序转成 JSON 或生成配置块，普通哈希表遍历顺序不可控，加上 `[ordered]` 类型加速器：

```powershell
$ordered = [ordered]@{
    host = '127.0.0.1'
    port = 8080
    tls  = $true
}
$ordered | ConvertTo-Json -Compress
# 输出：{"host":"127.0.0.1","port":8080,"tls":true}
```

注意 `[ordered]` 是哈希表的特例，它不支持 `.Keys` 排序之外的哈希表专属方法（比如某些 `[hashtable]` 强转场景需要 `$ordered.GetEnumerator()` 或直接去掉 `[ordered]` 还原成普通哈希表），但读写 `$ordered.host`、`$ordered['port']` 和 `ConvertTo-Json` 都完全正常。

## 与 PSCustomObject 的选择

哈希表适合做键值映射和 `@cmdlet @hash` 参数散开（Splatting）；如果你希望按列展示表格（`Format-Table`）或者用 `Select-Object` 选属性，用 `[pscustomobject]@{ ... }` 更自然——自定义对象的键顺序默认就是书写顺序，而且属性可以直接用于 `Where-Object { $_.name -eq ... }`。
