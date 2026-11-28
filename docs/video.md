# 视频编码与画质

WeHarbor 的桌面画面由 Selkies 2.0（pixelflux）编码后通过 WebSocket 推送到浏览器，
浏览器用 WebCodecs 解码。视频编码（H.264 等）比逐块 JPEG 省带宽得多、延迟更低，
所以 WeHarbor 默认始终使用视频编码，JPEG 只作为最后的兜底。

## 编码器怎么选

容器启动时 `init-weharbor-encoder` 会在 Selkies 启动前运行一次：

1. 如果设置了 `SELKIES_ENCODER`，原样使用，不做任何改动。
2. 否则按 `WEHARBOR_ENCODER`（默认 `auto`）选择：
   - 检查容器拿到的 GPU：`/dev/dri/renderD*`（AMD / Intel，VA-API）和 `/dev/nvidiactl`（NVIDIA，NVENC）。
   - 读取渲染节点的 PCI 厂商，自动设置 `LIBVA_DRIVER_NAME`：AMD → `radeonsi`（mesa），
     Intel → `iHD`，第 10 代及更早的 Intel → `i965`。已手动设置 `LIBVA_DRIVER_NAME` 时不覆盖。
   - 用 `vainfo` 检查是否有 `VAEntrypointEncSlice`（H.264 / HEVC / AV1 … 编码入口），
     再用 pixelflux 自己的探测（与 Selkies 运行时完全一致）确认哪些编码能走硬件。
   - GPU 能编 H.264 → 默认 `h264enc`（硬件）；GPU 只能编其他格式 → 用那个格式，H.264 排第二；
     没有 GPU 或硬件不可用 → `h264enc`（软件 x264）。
3. 结果写入 Selkies 的 `SELKIES_ENCODER` 列表：第一个是默认编码器，JPEG 永远排在最后。

Selkies 2.0 不再使用 GStreamer 的 `nvh264enc` / `vah264enc` / `x264enc` 元素，统一叫
`h264enc`，由 pixelflux 在 NVENC / VA-API / x264 之间自动选择；`WEHARBOR_ENCODER`
仍接受这些旧名字作为别名。

启动日志中可以看到选择结果：

~~~text
[weharbor-encoder] VA-API /dev/dri/renderD128: vendor AMD, driver radeonsi, encode h264,h265, abc access True
[weharbor-encoder] default h264enc (hardware); allowed h264enc,h265enc,...,jpeg; GPU encodes H.264 (vaapi)
~~~

详细信息保存在容器内 `/run/weharbor/encoder.json`。

| WEHARBOR_ENCODER | 含义 |
| --- | --- |
| `auto`（默认） | 有 GPU 用硬件编码，否则软件 H.264 |
| `h264` / `x264enc` / `vah264enc` / `nvh264enc` | 固定 H.264（有 GPU 时仍走硬件） |
| `h265` / `av1` / `vp9` / `vp8` | 固定为对应格式（浏览器不能解码时自动退到下一个） |
| `software` | 强制软件 H.264（排查 GPU 驱动问题时用） |
| `striped` / `jpeg` | 旧的条带 H.264 / JPEG，不推荐 |

## 开启 GPU 硬件编码

### AMD（例如 Ryzen 7 5800H/U 的 Radeon Vega 8 核显，VCN 2.x）/ Intel

~~~bash
docker compose -f compose.yaml -f compose.gpu.yaml up -d
~~~

或在 `compose.yaml` 的服务里加：

~~~yaml
    devices:
      - /dev/dri:/dev/dri
~~~

镜像已带 mesa `radeonsi_drv_video.so`、Intel `iHD` / `i965` 驱动和 `vainfo`。容器启动时
基础镜像会把用户 `abc` 加入 `/dev/dri/renderD*` 所属的宿主机组（render/video，按 GID 匹配），
无需在宿主机上手动 `chmod`。如果日志显示 `abc access False`，检查宿主机上该设备的组权限
（`ls -l /dev/dri`，需要组可读写）。Vega 8 支持 H.264 / HEVC 硬件编码，不支持 AV1 编码。

多 GPU 时可设置 `DRI_NODE=/dev/dri/renderD129` 指定用于编码的渲染节点。

### NVIDIA

宿主机安装 nvidia-container-toolkit 后：

~~~bash
docker compose -f compose.yaml -f compose.nvidia.yaml up -d
~~~

## 为什么以前会跳到 JPEG

Selkies 网页客户端在视频解码连续出错 3 次（包括“收到数据但解码器没有输出”的看门狗）后，
会把 `encoder=jpeg` 写进浏览器 localStorage，而服务器默认允许 JPEG，于是之后每次打开都停在 JPEG，
画面卡、延迟高。WeHarbor 现在会在 Selkies 读取设置前检查：

- 浏览器支持 WebCodecs 且是安全连接（HTTPS 或 localhost）时，残留的 JPEG 设置会被清掉，回到视频编码；
- 刚刚因为解码崩溃退到 JPEG 时，先用 JPEG 15 分钟（再次发生则 30 分钟、1 小时……最长 24 小时），
  到时自动重试视频编码；页面顶部提示原因，也可以点“重试视频”立即恢复；
- 只有浏览器真的不能解码视频（没有 WebCodecs，或 HTTP 非安全连接）时才会用 JPEG，并提示原因和解决办法。

在 Selkies 侧栏手动选 JPEG 只对当前页面有效，刷新后回到视频编码；需要固定 JPEG 时请设置
`WEHARBOR_ENCODER=jpeg`。

## 画质自动调节

「应用管理（Alt+0）→ 画面」或命令面板（Ctrl/⌘+K 搜“画质”）可以选择：

| 模式 | 行为 |
| --- | --- |
| 自动（默认） | 从“高清”开始，按网络情况在 超清 / 高清 / 均衡 / 流畅 / 省流 五档之间调整 |
| 高清 | 60 fps，CRF 20 / 12 Mbps |
| 均衡 | 30 fps，CRF 28 / 4 Mbps |
| 流畅 | 15 fps，CRF 38 / 1 Mbps，适合弱网 |

自动模式每秒读取 Selkies 报告的往返延迟（RTT）、服务器是否在丢帧限流（backpressure）和单帧编码耗时：

- RTT 比最近 1 分钟的最低值高出 150 ms 以上（且超过 250 ms），或服务器开始限流，或编码跟不上帧率，
  连续 3 秒 → 降一档（两次调整至少间隔 6 秒）；
- 连续 20 秒延迟平稳 → 升一档（至少间隔 30 秒）；升档后很快又降档，会把下次升档的等待时间加倍（最多 8 倍）。

每一档同时设置帧率、CRF（质量模式）和码率（CBR 模式），所以无论 Selkies 当前用哪种码率控制都会生效。
顶部状态栏的“画质”标签显示当前档位，JPEG 兜底时会变成黄色。
