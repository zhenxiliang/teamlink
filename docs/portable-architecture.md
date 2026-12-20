# TeamLink · Node 兼容宿主与早期测量

本文记录共用内核的第一阶段设计和当时的测量结果。新 Mac 主程序不走这里的子进程通道，见[当前架构](architecture.md)。

这版把“应该怎么处理消息”移到 Rattle，把“怎么跟操作系统打交道”留给 Node.js。一台机器只要有 Node.js 和对应平台的内核就能运行；不用启动另一台服务，也不用启动 Docker。公开命令、HTTP v2 和 SQLite 结构版本 3 保持不变。

## 日常使用

- **只想运行**：在解压出的 `TeamLink` 里运行 `node bin/check-core.js`，然后 `node bin/teamlink-server.js start`。默认只监听本机；首次使用见[快速开始](portable.md#快速开始)。
- **在 Apple Silicon Mac 上开发**：第一次用 `tools/rattle-mac --prepare` 准备[社区版](https://github.com/punnerud/rattle/releases/tag/rattle-native-aarch64-macos-2026-12-20)。以后改了 `.rt` 就 `npm run build`，然后 `npm test`。只改 Node 代码不用重编。已缓存时，编译无需下载或连接 Docker。
- **用同一套工具写其他程序**：在本目录执行 `tools/rattle-mac /path/to/main.rt -o /path/to/app`。支持同目录的模块，也可传入 `.crates` 清单。编译器不自动改登录脚本或替换系统命令。

## 一条消息从哪里走

```text
发送端 CLI / hook
  ├─ Rattle：校验参数、查重、决定发出还是排队、处理重试和等待
  └─ Node：读本地状态、用设备密钥签名、发送原有 HTTP v2 请求
           ↓
服务器 HTTP / TLS → 验签与防重放 → Rattle 检查协议和业务规则
           ↓
SQLite 事务：读取当前状态 → 生成发送或送达计划 → 校验计划 → 写入
           ↓
接收端 hook → 输出成功 → 保存待确认编号 → 下次请求确认
```

Rattle 在本地以子进程运行，不开放网络端口。服务端复用进程，连接器需要跨网络等待时使用独立的短生命周期通道。没有在后台另装一个常驻服务。程序无法启动或握手失败时会明确报错，不会偷偷退回另一套业务实现。

| 职责 | 代码入口 |
| --- | --- |
| 命令、等待回答、重试和 hook 状态转换 | [command.rt](../rattle/src/command.rt)、[outgoing.rt](../rattle/src/outgoing.rt)、[hook.rt](../rattle/src/hook.rt) |
| 消息规则、成员决定、送达顺序、显示和字节预算 | [message.rt](../rattle/src/message.rt)、[service.rt](../rattle/src/service.rt)、[delivery.rt](../rattle/src/delivery.rt)、[render.rt](../rattle/src/render.rt) |
| 事实来源、查重、重复问题分组 | [facts.rt](../rattle/src/facts.rt)、[knowledge.rt](../rattle/src/knowledge.rt) |
| 内部消息入口和编解码 | [main.rt](../rattle/src/main.rt)、[value.rt](../rattle/src/value.rt) |
| 子进程、管道和发行校验 | [src/runtime](../src/runtime/) |
| SQLite、路由、备份、管理与打包 | [src/server](../src/server/) |
| Git、安装、文件、终端、网络和本地状态 | [src/connector](../src/connector/) |

这不是全 Rattle 单文件程序。Node 还承担签名、内容审核中的 Unicode 正则、兼容旧命令的参数处理、系统管理和本地存储策略。保留现有 Node 标准库和锁文件，没有引入新的 npm 生产依赖。`#![dialect(Rust)]` 是这里使用的 Rattle 源码方言；构建入口调用 Rattle 工具链。

## 需要保持的约束

1. **写入只有一次提交机会。** 服务器用 `BEGIN IMMEDIATE` 固定读写范围。内核可以按操作名请求有限的读写，由适配器检查成员、仓库、编号和页大小，不接收任意 SQL。事务中不等网络；管道中断时回滚，不自动重放写操作。重发用原 `clientId` 去重。
2. **交出去不等于已确认。** 一次最多渲染 8,000 个 UTF-8 字节；只有实际进入正文的编号才记成交出。终端失败不记确认，退回提示可下次再交。单次最多带 200 个回执。对没有确认功能的旧连接器保留旧语义。服务端没收到确认可能重发，所以不是“严格只显示一次”。
3. **离线数据有归属。** 新入队记录带服务器、仓库和成员标识，换团队不替它签名；回到原环境还能按原号补发。用有序编号和原子写入避免并发覆盖。旧队列、换机和降级的处理见[升级说明](upgrade.md)。
4. **内核不用设备私钥。** 进程只接收本次任务字段，默认不继承父进程环境。Mac 用系统沙箱限制网络、写入和对用户文件的访问；Linux 进程没有相同的系统级沙箱。内部 ABI 为 1，单帧上限 64 MiB，输入嵌套有界，超出限制返回错误；不能把它当作无限大的队列服务。
5. **发布与数据分离。** 同一份服务进程合并并发的连接器打包请求，失败不缓存。只打包运行所需的文件，不提供编译器、构建缓存、数据库或工作区。编译时使用相对源码位置，归档去除本机账户和扩展属性；Mac 用系统 bsdtar，Linux 用 GNU tar。安装器先在暂存目录核验，在切换失败时恢复旧应用目录。升级前仍需备份数据。

## 为什么积压时更快

- 等一个回答时，按问题编号查回答索引，不再把整箱无关消息拿出来。
- 普通队列先取数量和前缀；有重发、指定会话、纠正等特例时先传短引用、再按需取正文，每次最多 16 条。收件箱的普通行套用内核给出的格式；控制字符、回答、声明等交回完整渲染路径。
- 统计相似问题时用低频特征筛出候选，再按原相似度判断和合并；用朴素实现对照，不用近似检索替换判定。
- 相应代价是跨进程通信，队列很小时，原来极短的查询反而会慢一点。

## 验证与性能

基准是 [0.3.0 的 4f208b2](https://github.com/zhenxiliang/teamlink/commit/4f208b27ab86e45cc29a307de2d32a406b543de8)。同一台 Apple Silicon Mac，Node 24.21.0、SQLite 3.53.4。每轮交替先后顺序，各场景先跑 3 次预热，再做 11～25 次带结果断言的测量。下表为 3 轮中位数的中位数，单位毫秒，越小越好。[各轮结果及 p95](benchmarks.json)

| 场景 | 原版 | Rattle 版 |
| --- | ---: | ---: |
| 空队列，等回答 | 0.0127 | 0.1235 |
| 空队列，活动检查 | 0.0115 | 0.1800 |
| 5,000 条积压，回答未到 | 21.6578 | 0.1061 |
| 5,000 条积压，回答已到 | 22.4032 | 0.2201 |
| 5,000 条积压，首批送达 | 23.8544 | 6.3980 |
| 5,000 条积压，混合队列 | 22.6162 | 12.6874 |
| 5,000 条积压，等待前批回执 | 24.9471 | 8.5894 |
| 5,000 条消息加 1 条回答，读收件箱 | 41.0273 | 17.3715 |
| 2,500 个问题，稀疏分组 | 277.6394 | 32.2265 |
| 2,500 个问题，密集分组 | 363.1869 | 35.7345 |
| 离线 hook，冷启动 | 49.504 | 47.671 |
| 离线通知，冷启动并写盘 | 67.288 | 68.550 |

前十项用内存 SQLite，不计建库和还原状态的时间；最后两项在临时 Git 工作区启动真实 CLI，处于断网退避状态。不是公网端到端延迟或生产吞吐量。不能据此认为所有任务都加速，也不能把差异只归因于语言。

在带完整历史的工作区复现（`../original` 应是上述原版源码）：

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run test:compat
node bench/compare.mjs ../original 3
```

- macOS ARM64 原生及 Linux x86-64 隔离容器各 148 项通过、0 失败、1 跳过。缺少更早的 `92ad48a` 对应历史提交，未把该跨代测试算作通过。
- 另用 0.1.0、0.2.0、0.3.0 的真实代码分别互换新旧客户端和服务器，对照 6 组收发。3 份旧库升级后各保留 2 个成员、3 条已送达、1 条待送达；0.3.0 可重新打开升级后的库。64 组固定种子的混合队列逐项对比顺序、内容、结构化字段及回执。
- Linux 测试环境是 Apple Silicon 上的 amd64 容器，不是独立的 x86 服务器压测。没有运行生产部署、远端 GitHub Actions 或真人团队验收。

## 构建与分发

- **Mac**：[社区原生版](https://github.com/punnerud/rattle/releases/tag/rattle-native-aarch64-macos-2026-12-20)，固定提交 `07a12b43d647f6d9bffb1625e9fc3f532fa7367e`。`tools/rattle-mac --check` 验证缓存；`RATTLE_MAC_HOME` 可指定已有工具链。构建需要 Apple Silicon、Python 3、Git、curl 和 Xcode 命令行工具。
- **Linux**：仅在 Linux x86-64 构建机上准备 `tools/prepare-linux.sh --prepare`，再 `npm run build`。需要 Git、curl、tar、zstd 和 sha256sum。使用[上游源码](https://github.com/anthropics/rattle/tree/3237c1496bb7566637d2bacf51c67d8c984d4e56/rattle) 与[对应的社区预编译工具](https://github.com/Abreto/rattle-prebuilt/releases/tag/build-3237c1496)。脚本固定提交、压缩包及编译器摘要。不要把 Mac 产物改名冒充 Linux 版。
- **合包**：在两个平台从同一份源码构建，将各自的 `bin/native/darwin-arm64` 和 `bin/native/linux-x64` 目录放入同一 Git 工作区，各含 `teamlink-core`、`manifest.json` 和 `NOTICES.txt`。运行 `node tools/release.mjs ../teamlink-rattle.tar.gz`，生成新文件，不覆盖同名文件。只打包 Git HEAD 的源码和与之匹配的内核，不包括未提交修改。只跑一个平台时不需要合包。
- **信任边界**：编译器来自社区，开发工具只留在构建机；不随成品分发。摘要用于核对下载内容和防止误配，并非发行者签名。两端采用 `--unproved`，清单标明 `proved: false`；没有形式化证明。部署时仍应使用可信分发渠道并先在隔离环境验证。
