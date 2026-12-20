# TeamLink：一套业务规则，两种运行方式

团队的需求是问到可靠的答案，而不只是转发消息。设计上把三件事分开：**谁还需要回答、哪个版本可以做依据、消息有没有交给工具**。三个问题读同一份数据，但不能拿其中一个状态冒充另一个。

## 运行边界

```text
                    Rattle 命令与业务规则
            参数、来源、待答、查重、送达、重试、确认
                  /                     \
      Apple Silicon 主程序             兼容宿主
      进程内 Port 接口                  本地管道 Port 接口
      Rattle 客户端及服务               TypeScript 客户端及服务
      Swift → macOS SDK                Node.js 系统库
                  \                     /
           签名 HTTP v2 · 共用契约和 SQLite 查询
```

- [domain.rt](../rattle/src/domain.rt) 规定可请求的操作，命令拿到的是本次调用的接口，不持有全局身份、工作区或数据库。Mac 经 [app.rt](../native/app.rt) 直接调用，兼容宿主经 [main.rt](../rattle/src/main.rt) 和 [bridge.ts](../src/runtime/bridge.ts) 交换请求。Mac 运行成品时没有 Node 进程，也不启动另一个业务内核。
- 共享源文件采用 Rattle 的 `#![dialect(Rust)]` 方言。Mac 主程序不读取或解释 TypeScript。构建工具把[路由、用法和内容规则](../src/shared/contracts/)与 [SQL](../src/server/sql/) 嵌入程序，兼容端读取同一份文件，减少两端分别维护的规则。
- [platform.rt](../native/platform.rt) 是唯一的 Mac 外部函数边界。这里仍有 [Swift 适配层](../native/macos/)：文件、Git、Unicode、系统网络、CryptoKit、Security 和 SQLite。没有自制签名算法或新的 npm 生产依赖。保留 TypeScript 是为了 Linux 和历史部署，不是 Mac 程序的运行要求。

## 一次提问怎么走

1. **发出前。** [command.rt](../rattle/src/command.rt) 处理提问、回答、等候与事实归档。[knowledge.rt](../rattle/src/knowledge.rt) 先找已有事实。发送时在本机校验参数，队列保存独立的 `clientId` 与本地路由信息。
2. **断网和回执丢失。** [queue.rt](../native/queue.rt) 在当前工作区顺序落盘，使用同一编号重试。补发前核对服务器、仓库和成员；只在有完整回执时移除已发原件。历史无身份标签的文件只能按已有仓库字段核对，切换成员前应清理或迁出旧队列。未授权、不可用和消息本身不合规是三种处置，不应全当作掉线。
3. **服务端。** [api.rt](../native/api.rt) 从已验证的设备推导成员；签名覆盖方法、完整路径、时间和请求体摘要。使用进程内有界防重放窗口，服务重启会清空，不能替代持久化幂等。HTTP/1.1 一条连接处理一条定长请求，限制并发连接、请求头和正文；外部监听要求 TLS。网络回调不直接访问数据库。
4. **写入。** [dispatch.rt](../native/dispatch.rt) 和 [db.rt](../native/db.rt) 以单写事务核对重复编号、问题归属、收件人及限额。消息、收件关系一起提交。SQLite 预编译语句复用，动态值只通过绑定传递。事务内不等网络。注册设备与消耗邀请码也在同一个事务里。
5. **交付。** [pickup.rt](../native/pickup.rt) 先读轻量引用再按需读正文。[delivery.rt](../rattle/src/delivery.rt) 决定回答归属、排序和输出预算。[events.rt](../native/events.rt) 只有标准输出成功后才交接确认编号、设置 Stop 标记。未确认的消息可以重投；不能承诺人只看到一次。
6. **复用。** [facts.rt](../rattle/src/facts.rt) 把依据、具体回答号、引用的提问和记录者写进 Markdown。回答号锁定原文，提问号在线时查最新；明确拒绝或无权限不使用离线替代。只有主动 `fact` 才会改内容，不会由收件或复查自动写仓库。

## 只读视图

- [pending.sql](../src/server/sql/pending.sql)：按提问与收件人成对判断。只有该收件人答了才结清，按方向和时间稳定翻页。移除的成员不占待答列表。
- [replies.sql](../src/server/sql/replies.sql)：从当前成员、本项目的提问开始，按提问和回答者分组。只把分页后的正文送回。最新版本按实际写入顺序选，不靠随机编号，也不依赖同毫秒内的时钟顺序。最新一版是推测时仍需核实。
- [thread.sql](../src/server/sql/thread.sql)：既检查起始消息，也检查所属原问题的可见性。原问题下展示总条数和最近 20 条回答，发起人看到各收件人状态，其他人不看到彼此的收件关系。
- [provenance.rt](../rattle/src/provenance.rt) 和 [sources.sql](../src/server/sql/sources.sql)：本机每页最多 50 项，合并重复回答号，一次请求查相同回答者在同一问题上的后续版本。不传事实标题、文件路径或正文。无权查看与不存在返回相同的空结果。`current` 只表示未发现后续回答，不保证事实仍然正确。

接口都是签名后的 GET：`/api/v2/pending`、`/api/v2/replies`、`/api/v2/thread`、`/api/v2/sources`。读取没有送达副作用。历史服务器缺少接口、断网或响应不完整时，不把失败解释为零待办。多次翻页不锁定整个数据库；期间有新消息时请重新加载第一页。

## 验证与性能

下表为真实 CLI 子进程的墙钟耗时，单位毫秒。每格是**中位数 / p95**。同一台 Apple Silicon Mac，macOS 26.6，Node 24.21.0，同一台本机原生测试服务器，分别用 [0.3.0 原版](https://github.com/zhenxiliang/teamlink/commit/4f208b27ab86e45cc29a307de2d32a406b543de8)、当前兼容版和当前原生客户端。每轮轮换先后顺序，每个场景每个客户端预热 3 次、计时 21 次，报告 3 轮对应统计量的中位数。[实测数据](native-benchmarks.json) · [测量程序](../native/test/latency.py)

| 场景 | 原版 TS | 兼容宿主 | Mac 原生 |
|---|---:|---:|---:|
| 本地查事实 | 42.697 / 44.728 | 93.393 / 97.831 | 16.905 / 18.959 |
| 空收件箱 | 58.155 / 64.220 | 67.897 / 73.372 | 23.151 / 25.111 |
| 已有会话，空事件 | 72.739 / 89.604 | 81.334 / 101.601 | 29.982 / 39.880 |
| 退避中的空事件 | 44.971 / 47.973 | 52.057 / 56.549 | 19.451 / 22.176 |
| 断网通知入队 | 80.628 / 83.888 | 58.837 / 63.024 | 20.758 / 21.558 |

加速不是“换个语言就快”。初版原生适配在每次查 Git 时等待进程轮询，反而慢过原版。改为进程结束通知后，再用同一机器做交替测量。表里包含启动、Git、读写和本机网络开销，**不是公网延迟、正式负载吞吐或所有平台的结论**。兼容宿主在部分短调用上仍慢过原版。两个 Node 客户端的入口文件相同，区别在入口加载的实现与源码版本。

另有 [SQL 对照](../native/test/views.py)：用固定随机种子构造 30 人、4 个仓库、48,000 个问题、合计 107,743 条通知，逐项对照独立计算的待答、回答版本、来源和分页。只增设提问的局部覆盖索引，限制连接顺序，不为每条正文建额外索引。SQLite 结构版本仍是 3。

## 构建与分发

1. Mac 日常：按 [README](../README.md#开发) 用 `tools/rattle-mac --prepare`、`tools/build-native`。编译器固定在[社区 ARM64 发布](https://github.com/punnerud/rattle/releases/tag/rattle-native-aarch64-macos-2026-12-20)及源码提交 `07a12b43d647f6d9bffb1625e9fc3f532fa7367e`。工具链只留在构建端，构建模式为 `--unproved`，未做形式化验证。
2. 小包：`tools/package-mac ../teamlink-macos-arm64.tar.gz`。只含可执行程序、校验清单、许可和声明、快速开始、示例。不带服务器数据、编译器、Node 和用户身份。
3. 兼容端：Node ≥ 23.6。Mac 仍用社区原生工具链；Linux x86-64 先在对应环境运行 `tools/prepare-linux.sh --prepare`。执行 `npm run build`、`node bin/check-core.js`。类型检查使用已有锁文件 `npm ci --ignore-scripts && npm run typecheck`。旧的内核性能和分发方式另见[兼容宿主记录](portable-architecture.md)。
4. 完整包：从同一份源码分别构建 `bin/native/darwin-arm64` 和 `bin/native/linux-x64` 后，在 Mac 上运行 `node tools/release.mjs ../teamlink-full.tar.gz --with-mac`。它按 Git HEAD 打包并在暂存目录核验三套产物。原生程序使用本地签名，不等同 Apple 公证。

## 复测

```sh
./tools/build-native --check
./tools/体验.command
python3 -B native/test/standalone.py
python3 -B native/test/invariants.py
python3 -B native/test/views.py --questions 48000
# 以下仅为兼容与互操作验证，需要 Node 和对应平台的 Rattle 内核
npm test
node native/test/interop.mjs
node native/test/interop.mjs --native-server
node tools/compatibility.mjs --mac
python3 -B native/test/latency.py --compat --original /path/to/0.3.0
```

交叉测试需要完整 Git 历史。在临时目录用真实 0.1.0、0.2.0、0.3.0 版本验证两端收发及数据库升级；另与 0.3.0 对照 64 个确定性送达样本。互操作测试会故意中断一次收件人写入，检查事务回滚，出现 `fixture: write interrupted` 是该场景预期的服务端诊断。独立测试只建本机临时身份和仓库，不会安装真实客户端。
