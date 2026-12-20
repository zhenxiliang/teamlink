# TeamLink · Apple Silicon Mac 快速开始

想先看看它能帮什么忙？双击发行包里的 **体验.command**。两名示例成员会真的互相提问、回答和更正。演示只在本机启动一个临时服务，结束时清理临时仓库、数据和身份；不会替你接入团队或安装事件。源码目录里的入口是 `./tools/体验.command`。

## 先确认程序能运行

在解压出的 `TeamLink-Mac` 目录打开终端。直接用成品不需要编译器、Node.js、npm 或 Docker。需要 Apple Silicon、可用的 Git 和对应的 macOS 系统库；本次验证环境是 macOS 26.6 ARM64。这是本地预览构建，不是 Apple 公证的安装包。

```sh
./teamlink --self-check
./teamlink --help
TL="$PWD/teamlink"
```

`TL` 只在这个终端有效，不改变系统设置。用带源码的完整包时，先进入 `TeamLink`，改用 `TL="$PWD/bin/standalone/darwin-arm64/teamlink"`，再运行 `"$TL" --self-check`。准备长期使用前先把程序放在稳定位置，事件启动脚本会记录绝对路径。

## 加入已有团队

在**你要协作的 Git 仓库**运行下面的命令。把三个示例值换成管理员给的地址、你自己的名字和一次性邀请码。先不装自动事件，确认接入的是对的项目。

```sh
"$TL" setup --server 'https://team.example.org' --name '小林' --invite '替换为邀请码' --no-hooks
"$TL" status
"$TL" pending --to-me
"$TL" replies --needs-check
```

- 身份和私钥保存在本机的 `$TEAMLINK_HOME/identities.json`（默认 `~/.teamlink/`）；不要上传、共享或提交。仓库根的 `.teamlink.json` 只应包含可与团队分享的关联信息，提交前检查地址和仓库号。
- 若已加入，重跑 `setup` 不会替换有效身份。新设备向管理员申请 `server invite --for 已有成员名`。项目无法自动匹配时，用 `link --repo-id 仓库号` 明确指定。不要把一个成员的工作区交给另一个身份复用。
- 希望自动接收消息，再运行 `"$TL" install codex` 或 `"$TL" install claude`。它会合并当前仓库的事件配置和协作说明，创建本机启动脚本；先看改动，再在工具中检查并信任需要的事件。Codex 使用 `/hooks`。不装也可以手动使用。已有其他启动脚本时不会强行覆盖。
- 备用命令：`"$TL" inbox` 只看未投递的收件，`"$TL" inbox --all` 看最近七天。`"$TL" retry` 手动补发本工作区的排队消息；退回原件在 `.team/outbox/failed/`，不要提交 `.team/`。

## 遇到只有同事才知道的问题

1. 查已有结论：`"$TL" facts 退款`。对关键期限或口径，再用 `"$TL" facts --check` 看原回答是否有后续版本。后者需要联系服务器，只发送已标注的回答号和仓库号，不上传事实文件。
2. 没查到，再问：`"$TL" ask 阿岚 "退款到账期限是几个工作日？" --track`。用 `pending --waiting` 看还在等谁。需要当场等的，加 `--wait=90`。
3. 阿岚用自己的客户端运行 `"$TL" pending --to-me`，再执行 `"$TL" reply 提问号 "三个工作日" --basis 查证过`。依据有“本人确认、查证过、推测”。答错时对同一个提问再答一次。
4. 小林用 `"$TL" replies` 看各人最新回答，`"$TL" thread 提问号` 看完整原话和最近 20 条回答。送达确认不是本人已读，更不是同意。
5. 确认是长期约定再运行 `"$TL" fact "退款到账期限" --from 回答号`。**回答号锁定所选版本，提问号取最新回答**；断网时若退回本机存档会显示警告。推测不能作出处。检查 `docs/team-facts/` 里的 Markdown，和代码一起评审、合并。更正同一主题会保留前三条旧结论。

## 自己当管理员时

下面启动的是**限本机访问**的服务。把 Git 地址替换成团队仓库的实际地址。数据目录选在项目之外；在同一终端运行，记下 `init` 给出的一次性邀请码，不要贴进群聊或提交。

```sh
DATA="$HOME/Library/Application Support/TeamLink/Server"
"$TL" server init --data "$DATA" --repo 'https://example.org/team/demo.git'
"$TL" server start --data "$DATA"
```

启动后保持该终端开启，按 Control-C 停止。另一终端重新设置 `TL` 和 `DATA`，在仓库里用 `http://127.0.0.1:7420` 接入。其他人不能用你的 `127.0.0.1` 访问你的电脑。跨机器接入要配置受信任的证书、匹配的域名和访问控制，原生服务非回环监听强制同时提供 `--cert` 和 `--key`。证书更新后重启。不要把私钥放进项目。

```sh
"$TL" server invite --data "$DATA" --count 2
"$TL" server members --data "$DATA"
"$TL" server stats --data "$DATA" --days 7
"$TL" server backup --data "$DATA"
"$TL" server check --data "$DATA"
```

旧数据先备份，在副本上核对成员、待答和待发。不要让两台服务同时写同一个数据目录。原生版没有网页下载和安装脚本接口，分发成品请使用可信渠道。旧服务器可以正常收发，但看不到待答、更正或出处复查时，需要先升级服务端。
