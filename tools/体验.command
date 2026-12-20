#!/bin/zsh -f
# A real, disposable loopback team. No connection to the user's Git remotes.
set -euo pipefail
umask 077
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
here=${0:A:h}
app="$here/teamlink"
if [[ -x "$here/../bin/standalone/darwin-arm64/teamlink" ]]; then
  app="$here/../bin/standalone/darwin-arm64/teamlink"
elif [[ -x "$here/TeamLink/bin/standalone/darwin-arm64/teamlink" ]]; then
  app="$here/TeamLink/bin/standalone/darwin-arm64/teamlink"
fi
if [[ ! -f "$app" || ! -x "$app" ]]; then
  print -u2 "没有找到对应的 Mac 原生程序。请完整解压发行包，或在源码目录运行 ./tools/build-native。"
  exit 1
fi
temp=$(mktemp -d "${TMPDIR:-/tmp}/teamlink-demo.XXXXXXXX")
temp=${temp:A}
server_pid=""
cleanup() {
  if [[ -n "$server_pid" ]]; then
    kill -TERM "$server_pid" 2>/dev/null || :
    wait "$server_pid" 2>/dev/null || :
  fi
  if [[ -d "$temp" && "${temp:t}" == teamlink-demo.???????? ]]; then
    rm -rf -- "$temp"
  fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP
cd "$temp"
typeset -a isolated
isolated=(/usr/bin/env -i PATH="$PATH" HOME="$temp" TMPDIR="$temp"
  TEAMLINK_HOME="$temp/service-state" LANG=en_US.UTF-8 GIT_TERMINAL_PROMPT=0
  GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null AI_AGENT=1)
service() { "${isolated[@]}" "$app" server "$@" --data "$temp/data"; }
actor() (
  local user="$1"
  shift
  cd "$temp/$user"
  "${isolated[@]}" HOME="$temp/$user-home" TEAMLINK_HOME="$temp/$user-home/tl" "$app" "$@"
)
step() { print; print -r -- "$1"; }

print -r -- "TeamLink  ·  两个人，一个临时项目"
print -r -- "只使用本机回环地址。不会接入真实团队，也不会安装 hook。"
"${isolated[@]}" "$app" --self-check
service init --repo https://example.org/demo/team.git --json >init.json
service invite --json >invite.json
"${isolated[@]}" "$app" server start --port 0 --data "$temp/data" >listen.log 2>server.log &
server_pid=$!
for n in {1..150}; do
  [[ -s listen.log ]] && break
  kill -0 "$server_pid" 2>/dev/null || break
  sleep 0.05
done
url=$(awk '$3 ~ /^http:\/\/127[.]0[.]0[.]1:[0-9]+$/ {print $3; exit}' listen.log)
if [[ -z "$url" ]]; then
  cat server.log >&2
  print -u2 "临时服务没有启动。"
  exit 1
fi
for user in 小林 阿岚; do
  mkdir "$temp/$user-home"
  "${isolated[@]}" /usr/bin/git init -q "$temp/$user"
done
actor 小林 setup --server "$url" --name 小林 --invite "$(plutil -extract invite raw -o - init.json)" --no-hooks >/dev/null
actor 阿岚 setup --server "$url" --name 阿岚 --invite "$(plutil -extract 0 raw -o - invite.json)" --no-hooks >/dev/null

# Drive real events explicitly under the temporary identity. Nothing is
# registered with an editor or written to a live hooks configuration.
event() {
  print -r -- '{"session_id":"demo"}' | actor 阿岚 hook "$1" --tool codex
}
event session-start >session.json
step '01  小林要写退款提示，先请阿岚确认业务规则。'
actor 小林 ask 阿岚 '退款到账期限是几个工作日？' --track
actor 阿岚 pending --to-me --json >pending.json
qid=$(plutil -extract items.0.id raw -o - pending.json)
[[ "$qid" == n_* ]]
event post-tool >delivery.json
grep -q "$qid" delivery.json
event post-tool >ack.log
print -r -- '阿岚的 AI 已经收到了问题，但还没回答，所以它仍在待办里：'
actor 阿岚 pending --to-me

step '02  阿岚先给了估计。小林能看到答案，但不能把推测写成团队事实。'
actor 阿岚 reply "$qid" '可能是五个工作日' --basis 推测 >/dev/null
actor 小林 replies --needs-check
if actor 小林 fact 退款到账期限 --from "$qid" >denial.log 2>&1; then
  print -u2 "推测未被拒绝。"
  exit 1
fi
grep -q '推测不进' denial.log

step '03  阿岚查证后改答。小林确定需要长期保留，再把这版回答记到仓库。'
actor 阿岚 reply "$qid" '三个工作日' --basis 查证过 >/dev/null
actor 小林 thread "$qid"
actor 小林 fact 退款到账期限 --from "$qid"
actor 小林 facts 退款到账期限
cp "$temp/小林/docs/team-facts/退款到账期限.md" first.md

step '04  后来规则变了。复查能提醒小林有后续回答，但不会自动覆盖团队文件。'
actor 阿岚 reply "$qid" '两个工作日' --basis 本人确认 >/dev/null
actor 小林 facts --check
actor 小林 facts --check --json >sources.json
[[ "$(plutil -extract newer raw -o - sources.json)" == 1 ]]
cmp -s first.md "$temp/小林/docs/team-facts/退款到账期限.md"

step '05  小林查看更正，主动更新结论。原文留在“以前”，下次想问时先查到新答案。'
actor 小林 replies
actor 小林 fact 退款到账期限 --from "$qid" >/dev/null
cat "$temp/小林/docs/team-facts/退款到账期限.md"
grep -q '以前：三个工作日' "$temp/小林/docs/team-facts/退款到账期限.md"
actor 小林 ask 阿岚 '退款到账期限是几个工作日？' >repeat.log
grep -q '没有发出' repeat.log
cat repeat.log
actor 小林 facts --check --json >sources.json
[[ "$(plutil -extract current raw -o - sources.json)" == 1 ]]
event session-end >/dev/null
kill -TERM "$server_pid"
wait "$server_pid"
server_pid=""
cd "$here"
cleanup
trap - EXIT
step '演示通过。临时服务已关闭，演示身份、数据库和两个示例仓库已清理。'
