---
title: 'WSL：导出与迁移 Linux 发行版到新电脑'
slug: wsl-distro-export-import
summary: 'wsl --export 打包备份整个 Linux 环境，wsl --import 在新机器原样还原。'
category: terminal-shell
tools: ['wsl']
toolVersion: 'WSL 2.5.9.0'
verifiedAt: 2026-12-20
publishedAt: 2026-12-20
tags: ['wsl', '备份', '迁移', '开发环境']
draft: true
---

配好一整套编译工具链、内网证书和 dotfiles 的 WSL 环境，重装电脑或换工作机时不想从头再装一遍，可以把整个发行版打成一个 tar 包搬走。

## 操作

在 **PowerShell**（管理员或普通窗口均可）里操作：

```powershell
# 1. 先确认要导出的发行版确切名称
wsl --list --verbose

# 2. 导出前先关闭该发行版，保证文件系统一致（重要！）
wsl -t Ubuntu

# 3. 导出为 tar 包（路径建议在 NTFS 盘、剩余空间充足的目录）
wsl --export Ubuntu D:\backup\ubuntu-backup.tar

# 4. 在新机器导入：名称、安装目录（vhdx 存放位置）、tar 包路径
wsl --import Ubuntu-New D:\WSL\UbuntuNew D:\backup\ubuntu-backup.tar

# 5. 进入新导入的实例
wsl -d Ubuntu-New
```

## 导入后必做的两件事

### 1. 恢复默认登录用户

`wsl --import` 导入的实例，**默认登录用户会变成 `root`**（因为 tar 备份本身不记录原始发行版的默认用户配置）。

先以 root 进入新实例，编辑 `/etc/wsl.conf`：

```ini
[user]
default=你的原用户名
```

保存退出后，在 PowerShell 执行 `wsl -t Ubuntu-New` 重启该实例，再 `wsl -d Ubuntu-New` 就会以原用户登录。

### 2. 检查文件系统位置

`wsl --import` 导入的目标目录（上面例子里的 `D:\WSL\UbuntuNew`）会存放该实例的虚拟磁盘 `ext4.vhdx`。放在非系统盘（如 D 盘）可以有效避免系统盘 C 盘被虚拟机磁盘撑满。

## 只想克隆本机环境做测试

不想真迁移，只想给现有环境做一个「沙盒副本」随便折腾（例如测 `apt upgrade` 或重装 CUDA），完全可以用同样两条命令在本机换个名字导入：

```powershell
wsl --export Ubuntu $env:TEMP\ubuntu-clone.tar
wsl --import Ubuntu-Sandbox D:\WSL\Sandbox $env:TEMP\ubuntu-clone.tar
wsl -d Ubuntu-Sandbox
```

测完不想要了，注销掉副本即可（**会连它的虚拟磁盘一起删掉，别删错名字**）：

```powershell
wsl --unregister Ubuntu-Sandbox
```

## 注意事项

- **导出前一定先 `wsl -t <名称>` 或 `wsl --shutdown`**：运行中的实例直接 export 可能把未落盘的写入或锁文件打进去，导致还原后数据库等状态异常。
- **磁盘空间预留约 2 倍**：导出的 tar 包和导入后生成的 `ext4.vhdx` 会同时占用磁盘。Ubuntu 基础环境几个 GB，装了 CUDA / node_modules 后可能膨胀到几十 GB，迁移前先进系统跑 `df -h` 看看已用空间（本机 `MSYS_NO_PATHCONV=1 wsl.exe -d Ubuntu df -h /` 实测可用空间充足；PowerShell 里直接 `wsl -d Ubuntu df -h /` 即可）。
- **默认 tar 格式与 `.vhdx` 选项**：新版 WSL 也支持 `--export Ubuntu out.vhdx --vhd` 直接导出虚拟磁盘格式（速度更快、文件更大），导入时对应加 `--vhd`。本文按最通用的 tar 方式说明；命令格式核对自 `wsl --help` 与微软官方 WSL 文档（本机 `wsl --export` 不带参数实测会打印用法帮助而不执行导出；为避免在本机生成数十 GB 备份文件，未执行完整导出落盘）。
- **`wsl --unregister` 不可逆**：删除的是整个虚拟磁盘，执行前确认 `--export` 的 tar 文件已完整生成且大小正常。
