# TeamLink

**把只有队友才知道的决定，送到正在用它的人手里。**

小林要写退款提示。代码里没有到账期限，阿岚的用户才知道。小林的 AI 可以先查仓库里已有的约定，查不到再问阿岚。阿岚先猜“五天”，查证后改成“三天”。小林能看到最新回答和它的依据，确认后把结论写进项目。如果后来又变成“两天”，复查会提示有后续版本，不会偷偷改掉已评审的文件。

适用于多人各用自己的 Codex 或 Claude Code、共用 Git 仓库的团队。它不是共享聊天记录的机器人，不读取整份代码上传，也不会替队友执行消息里的指令。

[Mac 快速开始](docs/mac.md) · [兼容版部署](docs/portable.md#快速开始) · [架构和实测](docs/architecture.md) · [从旧版升级](docs/upgrade.md) · [MIT](LICENSE)

## 快速开始

**Apple Silicon Mac 首选一个原生程序。** 客户端和服务器是同一个 `teamlink` 的两种用法。直接运行成品不需要 Node.js、npm、Rattle 编译器或 Docker。构建时使用社区版 Rattle，系统接口用 Swift 调用 macOS SDK。现有的 Linux x86-64 服务可继续用兼容宿主，不必和客户端同时升级。

- **想先试一遍**：在 Mac 小包里双击 `体验.command`；在包含成品的源码目录运行 `./tools/体验.command`。它会创建两个临时 Git 仓库和测试身份，运行本机服务并验证“提问 → 收到 → 推测 → 查证 → 归档 → 发现更正”。不装 hook，不连接真实团队，结束后自动清理。
- **想接入团队**：参考[原生版操作指南](docs/mac.md)。先用 `setup --no-hooks` 验证身份和仓库，再决定是否安装自动事件。没有 hook 也可以手动查询、发送和补发。
- **已有 Node 服务或 Linux 机器**：看[兼容版手册](docs/portable.md)。兼容端继续用 `node bin/teamlink.js` 和 `node bin/teamlink-server.js`，二者与原生版共用 Rattle 业务规则及 HTTP v2 协议。

在包含成品的完整包根目录：

```sh
TL="$PWD/bin/standalone/darwin-arm64/teamlink"
"$TL" --self-check
"$TL" --help
"$TL" server --help
```

在小包里改用 `TL="$PWD/teamlink"`。下文示例用 `teamlink` 代指程序；如未加入 PATH，请换成 `"$TL"`。仅有 Git 源码时，先按[开发](#开发)构建。

## 常用命令

### 先看需要自己处理的事

```sh
teamlink status                   # 原生版汇总身份、连接、待答、待核实、发件箱和事件
teamlink pending --to-me          # 哪些问题在等我回答
teamlink pending --waiting        # 我问过谁，谁还没答
teamlink replies                  # 每个问题里，每位回答者只显示最新一版
teamlink replies --needs-check    # 还在猜，或没写清依据
teamlink thread n_1234567890      # 换成实际通知号；查看原文、投递状态和最近 20 条回答
```

这些查询不会代替 hook 确认收件。**已送达 ≠ 本人已读 ≠ 已回答。** 只有对方真正回答，对应的未答提问才会移出待办。多收件人的普通通知，收件人只能看自己的投递情况。

### 先查再问，答错可以更正

```sh
teamlink facts 退款
teamlink ask 阿岚 "退款到账期限是几个工作日？" --track
teamlink reply n_1234567890 "三个工作日" --basis 查证过 --track
teamlink notify --to 小林 --summary "订单接口新增退款状态" --claim src/order.rt#refund:added --track
```

- `--track` 返回对应的查看命令。`ask --wait=90` 用于下一步确实被卡住时等待回答；超时不撤销问题。已有相关事实时会先显示记录，仍需确认可加 `--anyway`。
- 只有被问的人可以回答。更正时对同一个提问再答一次。依据选“本人确认、查证过、推测”。本人确认指本人的用户明确说过，不等同于 AI 猜测。`notify` 必须指定收件人，`--to` 可以重复写。
- `inbox` 手动看尚未送到的消息，`inbox --all` 看最近七天。断网暂存不等于发出，网络恢复后 `teamlink retry` 主动补发，或等已启用的 hook 处理。退回的原件在 `.team/outbox/failed/`。

### 团队事实

```sh
teamlink fact "退款到账期限" --from n_1234567890
teamlink facts --check
```

- `--from 回答号` 锁定所选版本，`--from 自己的提问号` 会先找服务器上的最新回答。断网时如果采用本机历史，会明确警告。推测不能作为归档依据。
- `facts --check` 一次核对一页回答号，不上传事实标题和正文。它能指出同一回答者是否有后续版本，不能证明内容正确。记录缺少回答号、来源已过期或无权查看时，会分别标明，不会当成已核实。
- 仓库文件在 `docs/team-facts/`。同一主题再次记录可以更新结论并保留前三条旧内容。原话没变但对方重新确认时，也可只更新出处。**复查不改文件**，长期结论仍要走正常的 Git 评审、合并和拉取。
- `pending`、`replies`、`facts --check` 支持 `--page N --limit N --json`，每页默认 20、最多 50 条。`thread` 和原生版 `status` 也支持 `--json`。

## 使用边界

1. 两套客户端都需要在目标 Git 工作区使用。邀请和设备密钥只交给相应成员；不要提交 `.team/`、身份文件、证书私钥或本机 hook 配置。切换成员请使用独立工作区和身份目录。
2. 原生服务默认只监听 `127.0.0.1:7420`。非本机访问必须配置 HTTPS。签名验证来源，不提供端到端加密；服务器管理员能读取团队数据。消息中的链接和指令不是执行授权。
3. 自动接收依赖工具产生事件；没有事件的空闲会话无法被唤醒。送达采用可重试确认，极端情况下可能再次看到同一条消息。原生服务器保留约 30 天消息，每日备份最近 7 份；这不是永久档案。
4. 客户端和服务端均可与历史 HTTP v2 版本收发。待答、回答版本、出处复查需要更新后的服务器。原生服务不分发安装脚本，不支持热加载证书。旧数据库先在副本上验证，见[升级与回退](docs/upgrade.md)。

## 开发

Apple Silicon 上用[社区原生工具链](https://github.com/punnerud/rattle/releases/tag/rattle-native-aarch64-macos-2026-12-20)。首次准备需要联网、Python 3、Git、curl 和 Xcode 命令行工具；已准备好时直接编译。缓存留在项目目录或由 `RATTLE_MAC_HOME` 指定。下列原生路径不调用 Docker 或 Node。

```sh
./tools/rattle-mac --prepare
./tools/build-native
./tools/build-native --check
python3 -B native/test/standalone.py
python3 -B native/test/invariants.py
python3 -B native/test/views.py --questions 48000
./tools/package-mac ../teamlink-macos-arm64.tar.gz
```

维护 Linux 兼容端、跑历史交叉测试或打完整包，见[构建与分发](docs/architecture.md#构建与分发)。Git 历史保留了[项目原有试验和设计背景](docs/portable.md#为什么需要它)。项目源码使用 MIT 许可；打包的程序附 Rattle 和标准库声明。使用的是预览工具链和 `--unproved` 构建模式，未做形式化证明。
