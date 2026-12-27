---
title: FFmpeg 提取音轨：-vn -c:a copy 流拷贝与重编码转 MP3/WAV 实测对比
slug: ffmpeg-extract-audio-copy-vs-reencode
summary: 流拷贝不重编码、提取极快但编码必须与容器兼容；改采样率或码率需重编码并承担代际损失。
category: dev-basics
tools:
- ffmpeg
toolVersion: FFmpeg 2024-12-19-git-494c961379-full_build (Windows)
verifiedAt: '2026-12-27'
publishedAt: '2026-12-27'
tags:
- ffmpeg
- audio
- cli
- bash
- python
---

从一段录屏或下载的 MP4 里把声音单独拿出来，是最常见的媒体处理需求。最省事的做法是 `ffmpeg -i in.mp4 -vn -c:a copy audio.m4a`：命令一闪就结束，音质听起来和原片一模一样。于是有人把这条命令套用到所有场景——想要 `.mp3` 就改个后缀名，想要 `.wav` 也改个后缀名，或者明明只需要重新采样成 16 kHz 单声道喂给语音识别模型，还在纠结能不能用 `copy`。

流拷贝与重编码的分界线只有一句话：**你是否要求输出音频编码格式或编码参数发生变化**。一旦改变编码格式（例如 AAC 转 MP3）、改变采样率（`-ar`）、改变声道数（`-ac`）或者要求 WAV 里是无压缩 PCM（`pcm_s16le`），就必须经过解码再编码，`-c:a copy` 帮不上忙。下面用本机 `FFmpeg 2024-12-19-git-494c961379-full_build` 在 Windows 上的真实输出，把编码器名、采样率、声道数、码率、时长、文件字节数、耗时、容器兼容性和重编码失真逐项摆出来。

## 流拷贝与重编码到底差在哪一层

一个 MP4 文件可以粗略理解成三层：最外层是**封装容器**（MP4、Matroska、WAV、MP3 文件头都是容器格式），负责装时间戳、索引、数据包边界和各种描述信息；中间是**编码后的压缩码流**（比如 H.264 视频流、AAC 音频帧序列）；最里层是解码之后得到的**原始 PCM 波形样本**。

`-c:a copy` 工作在容器这一层。它把输入里的 AAC 压缩包原封不动地从 MP4 里掏出来，装进目标容器，中间**不进入解码器、也不进入编码器**。因此：

- 音质没有任何新增损失。不会多经历一次有损压缩的量化误差，也不会把编码器延迟或声道布局悄悄改掉。
- 速度极快，耗时基本就是磁盘读取包和写出包的时间加上进程启动开销。
- 音频编码参数原样保留：源 AAC 是 44100 Hz、双声道、约 128 kbps，拷出来就还是这组参数，`-ar`、`-ac`、`-b:a` 这类编码参数在 `copy` 模式下不会按你想要的方式生效（FFmpeg 对 `copy` 与编码参数混用要么忽略并给出提示，要么行为不符合预期，不要指望 `-c:a copy` 顺便帮你降采样）。
- 它完全受「目标容器能不能装这种编码」的约束。AAC 压缩帧不能只要改个文件名就变成 MP3 帧；WAV 容器的标准语义和 MP4/M4A 也完全不同。

重编码（例如 `-vn -c:a pcm_s16le` 或 `-vn -c:a libmp3lame`）走的是另一条链路：解封装读出 AAC 包 -> AAC 解码器还原成浮点或整型 PCM ->（可选）重采样 `-ar`、声道混合 `-ac` -> 编码器压缩成目标格式 -> 写入目标封装。多出的几步带来两个必然结果：一是耗时上升（解码、DSP 重采样、心理声学编码都要算），二是只要目标编码器本身是有损的（MP3、AAC、Opus 等），就会在前一次有损编码的基础上再叠加一次有损量化。

## 测试素材与提取命令：容器、编码、流选择三件事

先在空目录里合成一个 `5` 秒测试 MP4，视频用 `testsrc2`，音轨按要求用 `sine=frequency=440:duration=5`，编码为 AAC `128k`、显式指定 `44100` Hz 双声道；另外合成一份音轨编码为 `libmp3lame` 的 `in_mp3.mp4` 作为对照：
```bash
ffmpeg -hide_banner -nostdin -y -f lavfi -i testsrc2=duration=5:size=320x180:rate=25 -f lavfi -i sine=frequency=440:duration=5 -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a aac -b:a 128k -ar 44100 -ac 2 in.mp4
ffmpeg -hide_banner -nostdin -y -f lavfi -i testsrc2=duration=5:size=320x180:rate=25 -f lavfi -i sine=frequency=440:duration=5 -c:v libx264 -preset veryfast -crf 23 -pix_fmt yuv420p -c:a libmp3lame -b:a 128k in_mp3.mp4
```

用 `ffprobe` 查看 `in.mp4` 的音频流和容器信息（命令里 `nw=1` 表示不打印段落的包裹括号，只输出干净的 `key=value`）：
```bash
ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels,channel_layout,bit_rate,duration -of default=nw=1 in.mp4
ffprobe -v error -show_entries format=format_name,duration,size,bit_rate -of default=nw=1 in.mp4
```
```text
codec_name=aac
sample_rate=44100
channels=2
channel_layout=stereo
duration=5.000000
bit_rate=127932
format_name=mov,mp4,m4a,3gp,3g2,mj2
duration=5.000000
size=233482
bit_rate=373571
```

源音轨信息一目了然：`codec_name=aac`，`sample_rate=44100`，`channels=2`（`stereo`），音频流自身 `bit_rate=127932`、`duration=5.000000`，整个 MP4 文件 `233482` 字节。注意 `in_mp3.mp4` 那条合成命令我没有加 `-ac`，而 `sine` 发生器默认输出单声道，所以 `in_mp3.mp4` 的音轨实测是 `44100` Hz、`channels=1` 的 MP3——这个细节恰好可以用来展示「流拷贝保留源编码与声道数」。

这里解释三个高频参数分别管什么：

- `-vn` 表示禁用视频流（不选择任何视频流）。它跟音频编码无关，只负责把视频排除在输出之外。
- `-c:a`（等价于 `-codec:a`）指定**音频流**的编码器，后缀 `:a` 限定只作用于音频流。`-c:a copy` 特指音频流拷贝。写 `-c copy` 则是音视频全部流拷贝（不过有 `-vn` 时也一样只剩音频）。
- `-ar` 是音频采样率（Hz），`-ac` 是声道数，`-b:a` 是音频编码目标码率。这些参数只有走到编码器时才真正决定输出格式；比如 `-vn -c:a pcm_s16le -ar 22050 -ac 1` 会同时触发解码、重采样到 22050 Hz、双声道下混到单声道，再写成 16 位小端 PCM。

还有一个容易忽略的点：`-c:a` 不等于 `-vn`。如果你输出到 `.mp3` 或 `.m4a`，封装器本身只接受音频流，FFmpeg 默认流选择自然不会塞视频进去；但如果你图省事输出到 `.mkv` 或 `.mp4` 这类支持视频的容器又没写 `-vn`，视频流也会被一起选中。下面「常见排错」部分有本机实测对比。

## 实测参数、体积与耗时对照

用 `in.mp4`（AAC 源）分别做流拷贝到 `.m4a`、流拷贝到裸 `.aac`、转 44.1 kHz 立体声 PCM WAV、转 22.05 kHz 单声道 PCM WAV、转 128k MP3 和 64k/22.05 kHz 单声道 MP3；再用 `in_mp3.mp4`（MP3 源）做流拷贝到 `.mp3`。每条提取命令连续跑 `5` 次，所有产物分别用 `ffprobe -show_streams -show_format` 读取（下表字节数同时用磁盘文件大小核对一致）：

| 输出文件与参数 | codec_name | 采样率 Hz | 声道数 | 音频流码率 bps | 流时长 秒 | 文件字节数 |
| --- | --- | --- | --- | --- | --- | --- |
| `copy.m4a`：`-vn -c:a copy` | aac | 44100 | 2 | 127932 | 5.000000 | 82003 |
| `copy.aac`：`-vn -c:a copy`（ADTS） | aac | 44100 | 2 | 130009 | 5.036451 | 81848 |
| `pcm_44k.wav`：`-c:a pcm_s16le` | pcm_s16le | 44100 | 2 | 1411200 | 5.015510 | 884814 |
| `pcm_22k_mono.wav`：PCM 加 `-ar 22050 -ac 1` | pcm_s16le | 22050 | 1 | 352800 | 5.015510 | 221262 |
| `re_128k.mp3`：MP3 `128k` 双声道 | mp3 | 44100 | 2 | 128000 | 5.041633 | 81230 |
| `re_64k_22k.mp3`：MP3 `64k` 加 `-ar 22050 -ac 1` | mp3 | 22050 | 1 | 64000 | 5.067755 | 40897 |
| `from_mp3.mp3`：MP3 源 `-vn -c:a copy` | mp3 | 44100 | 1 | 128000 | 5.041633 | 81230 |

各任务的五次实测耗时区间如下（只作本机参考区间，不断言精确毫秒）：

| 任务 | 五次实测耗时最小值 ms | 五次实测耗时最大值 ms |
| --- | --- | --- |
| `copy.m4a`：`-vn -c:a copy` | 32.1 | 43.2 |
| `copy.aac`：`-vn -c:a copy`（ADTS） | 33.6 | 38.5 |
| `pcm_44k.wav`：`-c:a pcm_s16le` | 39.7 | 45.1 |
| `pcm_22k_mono.wav`：PCM 加 `-ar 22050 -ac 1` | 36.3 | 40.6 |
| `re_128k.mp3`：MP3 `128k` 双声道 | 81.4 | 86.8 |
| `re_64k_22k.mp3`：MP3 `64k` 加 `-ar 22050 -ac 1` | 48.6 | 55.8 |
| `from_mp3.mp3`：MP3 源 `-vn -c:a copy` | 31.2 | 39.3 |

为了看清一条命令下完整的流与封装字段，下面贴出 `copy.m4a` 的两条 `ffprobe` 输出：
```text
codec_name=aac
sample_rate=44100
channels=2
channel_layout=stereo
duration=5.000000
bit_rate=127932
format_name=mov,mp4,m4a,3gp,3g2,mj2
duration=5.000000
size=82003
bit_rate=131204
```

（对应探测命令：`ffprobe -v error -select_streams a:0 -show_entries stream=codec_name,sample_rate,channels,channel_layout,bit_rate,duration -of default=nw=1 copy.m4a` 与 `ffprobe -v error -show_entries format=format_name,duration,size,bit_rate -of default=nw=1 copy.m4a`。）

把表里的数字放在一起，能读出好几个重要结论：

1. `-vn -c:a copy` 提取 AAC 到 `copy.m4a` 得到 `82003` 字节，音频流编码仍是 `aac`、采样率 `44100`、双声道、码率 `127932` 与源完全一致，容器 `duration` 也是 `5.000000`。五次耗时在 `32.1` 到 `43.2` 毫秒之间（其中大头是 Windows 进程启动和库加载）。同样源转成 `copy.aac`（ADTS 裸 AAC 流）是 `81848` 字节，`format_name=aac`，容器时长显示为 `5.036451` 秒而不是 `5.000000`。为什么裸流多出来几十毫秒？MP4/M4A 容器会记录编辑列表把编码器前导填充的样本裁掉，裸 ADTS 流只是逐帧拼接 AAC 帧，没有 MP4 那样的精确裁剪表，所以按帧估算的时长会带上末尾那一点点填充。
2. `pcm_44k.wav` 是 `884814` 字节，约为 `copy.m4a`（`82003` 字节）的 **10.8 倍**，码率从约 128 kbps 变成精确的 `1411200` bps（等于 `44100 × 2 声道 × 16 bit`）。它的 `duration` 和 `pcm_22k_mono.wav` 一样显示 `5.015510` 秒。这个看似奇怪的小数来自 AAC 帧粒度：AAC 一帧解码固定是 `1024` 个样本，`5` 秒需要 `220500` 个样本，向上取整到整帧是 `216` 帧即 `216 × 1024 = 221184` 个样本，除以 `44100` 正好等于 `5.0155102` 秒。实测把源 AAC 解码成 `f32le` 浮点样本，每声道样本数也正是 `221184` 个；`pcm_44k.wav` 数据区大小为 `221184 × 4 = 884736` 字节，加上 WAV 头与扩展字段共 `78` 字节，正好是 `884814` 字节。降采样到 `22050` Hz 单声道后样本数变为 `110592`，数据区 `110592 × 2 = 221184` 字节，加头正好 `221262` 字节——体积恰好约为原来四分之一，完全对应「采样率减半 + 声道减半」。
3. 转 `128k` MP3 的 `re_128k.mp3` 是 `81230` 字节，跟流拷贝出来的 `copy.m4a`（`82003` 字节）几乎一样大（只小了 `773` 字节），耗时却大约翻倍（五次区间 `81.4` 到 `86.8` 毫秒，对比流拷贝 `32.1` 到 `43.2` 毫秒）。也就是说，**仅仅为了「拿到一个 `.mp3` 后缀」而把 128k AAC 转成 128k MP3，体积几乎没省、耗时变长、音质还多损失一次**，除非下游系统硬性只收 MP3，否则完全不值得。真正让 MP3 变小的是降码率（或同时降采样率与声道数）：`64k`、`22050` Hz、单声道的 `re_64k_22k.mp3` 只有 `40897` 字节，约为 m4a 流拷贝的一半。它的 `duration=5.067755` 也有精确的帧粒度解释：22.05 kHz 属于 MPEG-2 Layer III，每帧是 `576` 样本（不再是 44.1 kHz 的 `1152` 样本），`194` 帧共 `194 × 576 = 111744` 样本，除以 `22050` 等于 `5.067755` 秒；44.1 kHz 下 `193` 帧 MP3 则是 `193 × 1152 = 222336` 样本，除以 `44100` 正好是 `5.041633` 秒。
4. 源本身就是 MP3 时，`in_mp3.mp4` 用 `-vn -c:a copy` 提取到 `from_mp3.mp3` 完全正常，得到 `81230` 字节、`codec_name=mp3`、单声道，解码也成功。源编码与目标容器匹配，流拷贝就是最佳方案。

流拷贝「零改动」可以用解码后的 PCM 哈希直接证明。对源 MP4 音频流和 `copy.m4a` 分别解码算 MD5（命令全程只读不写音频重编码，`-f md5 -` 输出封装无关的裸 PCM 校验值）：
```bash
ffmpeg -hide_banner -nostdin -i in.mp4 -map 0:a:0 -f md5 -
ffmpeg -hide_banner -nostdin -i copy.m4a -f md5 -
```
```text
MD5=6d2e10ad91bc68f1a563d1d032304045
MD5=6d2e10ad91bc68f1a563d1d032304045
```

两条输出完全相同（`MD5=6d2e10ad91bc68f1a563d1d032304045`），说明 `copy.m4a` 里解码出来的每一个音频样本都和源 MP4 解码结果一模一样。这也是为什么流拷贝不存在「代际损失」：根本没碰编码器。

## 容器兼容性陷阱：copy 进 mp3 报错，copy 进 wav 假成功

「copy 受容器编码格式限制」这句话，很多人以为最坏情况就是 FFmpeg 报错退出。本机实测表明，情况分三档：直接报错留空文件、**返回退出码 `0` 但生成解不开的坏文件**、以及恰好能解码但兼容性很差的非标准封装。后两种比直接报错危险得多，因为它们会骗过只检查退出码或文件是否存在的脚本。

第一档：把 AAC 源用 `-c:a copy` 直接写成 `.mp3`：
```bash
ffmpeg -hide_banner -nostdin -y -i in.mp4 -vn -c:a copy bad.mp3
```

MP3 文件封装器只接受 MP3 编码音频帧，写文件头时就拒绝了。本机 stderr 关键错误行如下（每次运行变化的模块指针地址用 `<addr>` 代替）：
```text
[mp3 @ <addr>] Invalid audio stream. Exactly one MP3 audio stream is required.
[out#0/mp3 @ <addr>] Could not write header (incorrect codec parameters ?): Invalid argument
```

退出是非零（Python `subprocess` 在 Windows 上读到 `returncode=4294967274`，即 `-EINVAL` 的无符号 32 位表示），磁盘上留下一个 **0 字节** 的 `bad.mp3`。如果你的批处理脚本写的是「跑完命令看 `os.path.exists('bad.mp3')` 存在就算成功」，这个空壳文件就会被当成有效产物送去下一步。

第二档更阴险：把同一份 AAC 源用 `-c:a copy` 写成 `.wav`：
```bash
ffmpeg -hide_banner -nostdin -y -i in.mp4 -vn -c:a copy copy_aac.wav
```

这条命令的**退出码居然是 `0`**，成功写出了 `80428` 字节文件。但用 `ffprobe` 看里面的流，编码器名根本不是 PCM：

（文件字节数 `80428`。）
```text
codec_name=aac
codec_tag=0x00ff
sample_rate=44100
channels=2
duration=5.023220
bit_rate=127928
```

`codec_name` 依然是 `aac`，`codec_tag` 被写成了非 PCM 的标签值。再试着把它当 WAV 解码播放（输出到空设备）：
```bash
ffmpeg -hide_banner -v error -nostdin -i copy_aac.wav -map 0:a:0 -f null -
```

解码直接失败，返回码为 `69`，关键报错为：
```text
[aist#0:0/aac @ <addr>] [dec:aac @ <addr>] Decode error rate 1 exceeds maximum 0.666667
```

也就是说，`-c:a copy` 到 `.wav` 在 ffmpeg 里有时能写完文件头退出 `0`，但产出的 WAV 容器里装的还是 AAC 压缩包，普通音频编辑软件、语音识别库或系统播放器很可能直接打不开或读取出错。想要标准可播放的 WAV，永远写明确编码器 `-vn -c:a pcm_s16le`（需要单声道或特定采样率再补 `-ac`、`-ar`），让 PCM 编码器真实生成波形数据。反过来，如果你的源是 16 bit PCM WAV 想无损抽出来，`-vn -c:a copy` 到 `.wav` 自然是没问题的——限制永远看「源音频编码」与「目标容器规范」的组合，而不是看源文件是不是视频。

第三件事是不写 `-vn` 的坑。只写 `-c:a copy` 输出到支持视频的容器时，FFmpeg 默认流选择会把视频也选上。本机在 `.mkv` 上实测（`-show_entries stream=codec_type,codec_name -of csv=p=0` 输出流类型和编码名）：

不加 `-vn` 执行 `ffmpeg -hide_banner -nostdin -y -i in.mp4 -c:a copy no_vn.mkv`：
```text
h264,video
aac,audio
```

加上 `-vn` 执行 `ffmpeg -hide_banner -nostdin -y -i in.mp4 -vn -c:a copy with_vn.mkv`：
```text
aac,audio
```

不加 `-vn` 的 `no_vn.mkv` 里同时有 `h264` 视频和 `aac` 音频两条流，体积 `216930` 字节；而且因为只写了 `-c:a copy` 没指定视频编码器，FFmpeg 把视频交给默认编码器重编码了一遍，五次实测耗时 `178.3–202.4` 毫秒。加了 `-vn` 后 `with_vn.mkv` 只有一条 `aac` 音频流，体积降到 `82555` 字节，耗时也降到 `46.2–68.0` 毫秒。这就是为什么提取音轨时 `-vn` 应该成为肌肉记忆的一部分，不能看「目标后缀是音频后缀」就省掉。

## 代际损失与音质变化：把重编码前后的波形对齐算 SNR

提到有损转有损，网上常说「会损失音质」，但具体损失了多少、转 PCM WAV 会不会也有损失，最好用可复核的数字说话。我另造了一段比纯 `440` Hz 正弦更考验编码器的测试源 `in_mix.mp4`：把 `440` Hz 正弦、`1800` Hz 正弦和粉红噪声（`anoisesrc` 的 `amplitude=0.25`）三路用 `amix=inputs=3` 混合，编码成 `128k`、44.1 kHz 立体声 AAC。然后从这份源分别生成：

- `-vn -c:a pcm_s16le` 的 WAV（44.1 kHz 立体声）；
- `-vn -c:a libmp3lame -b:a 128k` 的 MP3（同样 44.1 kHz 立体声）；
- `-vn -c:a libmp3lame -b:a 64k -ar 44100 -ac 2` 的 MP3（同样 44.1 kHz 立体声，方便同口径比码率）。

再把源 AAC 和这三个产物都解码成单精度浮点波形（`f32le`），在整数样本滞后上做互相关对齐（三者的最佳滞后 `lag_samples` 实测都为 `0`），并拟合一个整体增益系数 `alpha` 后计算残差信噪比 SNR（单位 dB，越大表示解码波形越接近源 AAC 解码波形，公式为信号功率与残差功率之比取 `10 × log10`）。其中 MP3 产物算出来的 `alpha` 约为 `0.94` 到 `0.95`，反映的是解码输出相对源 AAC 的整体幅度缩放；先拟合掉整体增益再算残差，量出来的才是波形失真而不是音量差别。

实测结果：

- 转 `pcm_s16le` WAV：`snr_db` 为 `71.07`，`gain_alpha` 为 `1.0`，`lag_samples` 为 `0`。几乎就是源 AAC 解码波形的原样量化副本，没有引入新的有损编码代际损失（残差主要来自 16 位整型量化与抖动）。同一段源转成 22.05 kHz 单声道 PCM WAV 后，在同样降到 22.05 kHz 单声道的参考下测得 SNR 为 `71.02` dB。
- 重编码为 `128k` MP3（44.1 kHz 立体声）：SNR 降到 `25.2` dB。
- 重编码为 `64k` MP3（同样 44.1 kHz 立体声）：SNR 进一步降到 `17.6` dB。

这组数字怎么解读才不会走偏？第一，绝对 dB 值取决于测试素材：我们这里人为混入了较多平坦频谱的粉红噪声，心理声学编码器很难像纯音乐那样把量化噪声藏在响亮乐音后面，所以 MP3 的波形 SNR 数值偏低；这组数字用来在**同一素材、同一参考**下横向对比编码方式与码率变化趋势，不应直接当成音乐听感的打分。第二，对比关系本身非常清晰：源音轨已经经过一次 AAC 有损压缩，重编码 MP3 无法把已经被 AAC 扔掉的细节变回来，只能在既有失真之上再叠加 MP3 自己的量化失真，而且同采样率下 64k 比 128k 失真更大（`17.6` dB 对 `25.2` dB）。这就是「代际损失」（generation loss）。第三，如果你的目的是把素材转成无损中间格式供剪辑软件反复处理，转 WAV `pcm_s16le` 虽然体积涨到十倍左右，但至少后续剪辑、加效果、导出过程中 PCM 部分不再叠加编码器损失；如果只是为了少占空间存档，保留原编码流拷贝到兼容容器比转成 MP3 划算得多。

实际工作流里还可以按用途组合：做语音识别前处理要 `16 kHz` 单声道 PCM，常见命令是 `ffmpeg -i in.mp4 -vn -ac 1 -ar 16000 -c:a pcm_s16le out.wav`（把 `-ar 16000` 放在 `-c:a pcm_s16le` 前后都可以，都是输出音频流选项，关键是必须显式写出 `pcm_s16le` 而不能写 `copy`）；做播客转码分发且源是 AAC 时，直接 `-vn -c:a copy ep.m4a` 最划算；只有在目标平台明确只认 MP3 时，才用 `libmp3lame` 按目标码率重编码一次到位，避免「先转一遍 AAC 再转 MP3」这种多跳有损链。

## 边界条件与常见误区

- 流拷贝 `-vn -c:a copy` 只搬移压缩音频包：编码格式、采样率、声道数和码率都由源音轨决定，不能靠加 `-ar`、`-ac`、`-b:a` 期待它顺带完成重采样或声道转换。改这些参数就必须走解码加重编码链路，并省略 `copy`。
- 扩展名不等于音频编码格式。AAC 用 `copy` 到 `.mp3` 会报头错误退出非零并残留 `0` 字节文件；到 `.wav` 本机实测甚至返回 `0` 但生成的文件解码报错（返回码 `69`）。批处理脚本务必检查退出码，并用 `ffprobe` 核对 `codec_name`、抽样验证可解码性。
- `ffprobe` 报告的 `duration` 和码率会因封装格式与整帧打包粒度而不同：AAC 一帧 `1024` 样本、44.1 kHz MP3 一帧 `1152` 样本、22.05 kHz MP3 一帧 `576` 样本，加上裸流与 MP4 编辑列表对首尾填充样本的裁剪方式不同，5 秒素材出现 `5.000000`、`5.015510`、`5.041633` 或 `5.067755` 都是帧网格的真实反映，判断内容长短时应结合解码样本数与实际听感，别只盯容器里那一个浮点数。
- 提取音轨固定写 `-vn`；转 WAV 固定写 `-vn -c:a pcm_s16le`；追求音质保留选流拷贝到匹配容器（如 AAC 到 `.m4a`、MP3 到 `.mp3`），追求统一参数才重编码。不同 FFmpeg 构建可用的 MP3 编码器可能不同（本机 `libmp3lame` 可用，可用 `ffmpeg -encoders` 确认），极简构建若缺该编码器需换用构建内提供的编码器或安装完整构建。
