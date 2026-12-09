# 运维、探针与部署

改探针、磁盘逻辑、部署链路前先读这份。

## 目标机零安装（硬约束）

允许命令：`sh` `awk` `sed` `grep` `ps` `df` `hostname` `uname` `date` `nvidia-smi` `/proc`。

- 探针**只读**：不落盘、不联网、不需要 root。
- `nvidia-smi` 挂掉时仍返回合法 JSON 并上报错误，不整机失联。
- SSH 一律 `BatchMode=yes`（密码提示会卡住采集）；连接用 ControlMaster 复用。

## 磁盘与网络挂载

- 每台机器可配 `disks: [路径]`；路径解析到所在文件系统；缺失与 `[]` 语义不同。
- 全局排除 `disk_exclude`（默认 `/`, `/boot/efi`），**在探针过滤**。
- 自动过滤：只读挂载不统计、同一设备只报一次、内核/伪文件系统与 snap 镜像。
- 自动发现挂载点时**先读 `/proc/mounts` 再 `df`**，绝不 `df` 枚举全部（NFS 挂死会阻塞探针）。
- `net_mounts`：只判断**是否真的挂上**，不统计容量（NFS 容量属于文件服务器）。
  - 状态：已挂载（绿）/ 只读（黄）/ 异常（红）。
  - `autofs` / `missing` / `stale` **都算异常**（诊断进 tooltip）；配置了 `net_mounts` 缺失才可见。
  - 从未采集过的机器不显示该行；机器没配的挂载项不显示。

## 显示名与标识

- 显示名优先级：`label` > hostname 解析 > `id`。解析只改名字部分大小写，不动域名。
- **改 `id` = 换机器**，历史断开。要改叫法改 `label`。
- `site` 是部署级名称（顶栏一次）；`group` 仅当与 `site` 不同才显示。

## 公告

- 全站公告默认不开启；不可被访客关闭；链接用 React 元素渲染，**不用** `dangerouslySetInnerHTML`。
- 机器 `note` 显示在健康告警**之下**。

## 配置热重载

- 监听 `config/hosts.json` / `config/prices.json`，约 0.4s 生效，无需重启。
- 解析失败：记日志、**继续用旧配置**。写坏配置不能把服务打挂。
- 管理页保存前写临时文件校验；首次保存自动留 `hosts.json.bak`（标准注释重生成会替换手写注释）。
- 密码只在文件里改：不设密码 = 管理页不可用；不要默认口令。
- `access` 是全站入口口令：设了才要先登录再看板；不设 = 校园网内公开。与 `admin` 相互独立，管理页保存不会覆盖它。

## 逐节点采集

全局 `poll` 提供默认值。需要单独调节时，在该节点的 `hosts[]` 配置内加入 `poll`，未填写的字段继续继承全局值。设定节点专属间隔或超时且省略 `stale_after_ms` 时，服务取全局新鲜度窗口、两倍节点间隔、节点间隔加超时三者中的最大值。

以下是 GPU07 的试运行配置，字段单位为毫秒。

```jsonc
"poll": {
  "interval_ms": 60000,
  "timeout_ms": 45000,
  "stale_after_ms": 150000,
  "down_after_failures": 5
}
```

每台节点按自己的上次发起时间安排下一次探针，单节点同时最多运行一次 SSH。上次探针跨过发起时间时，服务等待该探针结束或超时并回收本地 SSH 进程，再发起一次。其他节点照常采集。修改间隔会更新下一次发起时间，已发出的探针使用原超时。更换 SSH 目标或删除节点会取消旧探针及其结果。

单次失败会写入日志并保留最近快照。快照超过新鲜度窗口后节点变黄，连续失败达到门槛后变红。从未成功的节点第一次失败即变黄。实时集群汇总使用仍然有效的节点快照。

计费随各节点成功采集写入本机数据库。以 GPU07 的试运行配置为例，若下次探针在时限内成功，发起间隔加探针耗时的预算为 105 秒。连续超时会延后可用数据。飞书看板的账单可见时间还取决于同步与页面刷新频率。

## 部署（systemd）

```bash
sudo cp deploy/gpustatus.service /etc/systemd/system/
# ExecStart 必须是 node 绝对路径（nvm 用户不能依赖 PATH）
sed "s#^ExecStart=.*#ExecStart=$(command -v node) server/index.js#" \
  deploy/gpustatus.service | sudo tee /etc/systemd/system/gpustatus.service >/dev/null
sudo systemctl daemon-reload && sudo systemctl enable --now gpustatus
```

生产机：`mgmt2`（`/home/mguser/GPUStatus`，`gpustatus.service`）。

## 更新（GitHub 受限时）

mgmt2 上 GitHub HTTPS 可能被 SNI 阻断。优先 SSH：

```bash
git remote set-url origin git@github.com:GavinSun0921/GPUStatus.git
# ~/.ssh/config → Host github.com / HostName ssh.github.com / Port 443 / User git
```

完全连不上时从开发机中转：

```bash
tools/offline-update.sh mgmt2 --build   # git bundle 增量，保留完整历史
sudo systemctl restart gpustatus        # 按需
```

## 环境备忘

- mgmt2：Rocky Linux，SSH **端口 1938**，`80/443` 被 FreeIPA 占用，勿抢。
- `sudo` 仅对 `gpustatus` 的 systemctl 动作免密。
- SELinux：网关用**用户级** systemd（`lab-gateway`，8081），不写系统 unit。
- 校园域名只解析到内网 IP；禁止 frp / ngrok / 公网反代。
- 本地截图 QA：`node tools/seed-visual-db.mjs` + `--config tools/visual-hosts.json --no-poll`，勿直接开大库截图。

## mgmt2：妙搭监控看板同步

`mguser` 的 `gpustatus-miaoda.timer` 从本机 GPUStatus HTTP API 读取实时、事件和价目数据，向妙搭写入看板快照。实时占用、节点与单卡详情、用户汇总每 30 秒同步，用量和事件每 5 分钟同步。跨周账期时，首次同步立即生成新账期报表。显卡表的进程列显示 `username@pid`。节点下方的「GPU 进程明细」列出卡号、用户、PID、命令名称、运行时长、显存和 SM 利用率，命令名称取 GPUStatus 的 `process_name`。事件取最近 200 条。GPU03（Server03）在导出前排除。

用量页默认显示「本周额度」，每人 2500 元，账期从北京时间周三 12:00 到下周三 12:00。只读查询截至快照时间的本期汇总，并保留上周有用量、当前用卡或已关联飞书的用户。列表默认按计费金额降序，点击表头选择排序列和方向。账户本期无记录时显示 0 计费和 100% 剩余额度。超额时剩余额度显示为 0，并列出超出金额。近 24 小时视图按最近整点截止，只显示用量和金额。`root` 从用户汇总和用量列表中过滤，节点详情仍显示采集到的进程。

飞书成员关联维护在妙搭后端 `server/modules/dashboard/member-accounts.ts`。添加成员时，先在飞书通讯录核对姓名，再将 `open_id` 转为妙搭用户 ID，与 GPU 用户名配对。看板在服务器端用当前登录身份查找匹配项，登录后的「只看我」按这一关联筛选用量。应用可见范围在妙搭独立配置。

用量同步使用只读 SQLite 连接。`usage_rollup` 有历史费用字段时，金额取写入时锁定的费用。旧库只有卡时时，页面显示「预估计费」和「预估剩余」，金额按当前价目计算。有未定价卡时时单列卡时，并省略剩余额度与比例。

节点详情单独显示本地磁盘和网络挂载。本地磁盘的进度条使用 `use_pct`，容量取 `used_mib` 和 `total_mib`。网络挂载的 `rw` 显示绿灯，其余状态显示红灯，悬停可查看具体原因。

同步脚本和用户单元维护在妙搭应用 `app_17kjzkfzqnr` 的 `sprint/default` 分支下 `scripts/dashboard/`。在 `mgmt2` 上，脚本位于 `~/.local/lib/gpustatus-miaoda/`，用户单元位于 `~/.config/systemd/user/`。发布地址和 systemd 加密凭据位于 `~/.config/gpustatus-miaoda/`。源站口令用于本机 API 登录，妙搭 API Key 仅授权写入 `POST /openapi/dashboard/snapshot`。用户通过飞书登录访问看板。

```bash
systemctl --user list-timers gpustatus-miaoda.timer --all --no-pager
journalctl --user-unit=gpustatus-miaoda.service -n 30 --no-pager
systemctl --user start gpustatus-miaoda.service
```

日志中的 `accepted: true` 表示新快照已写入。`reports: false` 表示本轮只更新实时占用和用户汇总。暂停同步用 `systemctl --user disable --now gpustatus-miaoda.timer`。

## mgmt2：FreeIPA 节点登录权限核验

GPUStatus 负责用量采集和计费。飞书记录期望的节点权限和核验结果，FreeIPA/HBAC 决定账号是否有权通过 SSH 登录，计算节点的 SSSD/PAM 执行该规则。以下是 `mgmt2` 上的系统运维任务，独立于 `gpustatus.service` 和采集探针。

### 服务凭据

以 `mguser` 登录 `mgmt2`。FreeIPA 管理员在首次签发时运行以下命令，keytab 仅保存在管理机的私有目录中。该服务主体凭 FreeIPA 的默认读取权限即可执行 `hbactest`，无需加入管理角色。

```bash
(
  set -eu
  umask 077
  principal='gpustatus-hbac/mgmt2.ipa.npu-cvr.cn@IPA.NPU-CVR.CN'
  credential_dir="$HOME/.local/state/gpustatus-hbac"

  kinit admin
  ipa service-add "$principal"
  install -d -m 0700 "$credential_dir"
  ipa-getkeytab -s mgmt2.ipa.npu-cvr.cn -p "$principal" -k "$credential_dir/service.keytab"
  chmod 0600 "$credential_dir/service.keytab"
  klist -k "$credential_dir/service.keytab"
)
```

keytab 是长期密钥，票据是短期凭据。定时任务用 `kinit -k` 每次重新取票。keytab 不进 Git；若丢失或需轮换，先暂停定时任务，用管理员身份将新密钥签到私有临时文件，验证后原子替换，并复测服务。普通 `ipa-getkeytab` 签发会更新服务密钥，旧 keytab 将失效。

### 部署与排障

在 `mgmt2` 的仓库根目录用 `mguser` 安装以下用户单元。已启用 `Linger=yes`，用户退出 SSH 后定时任务也会运行。

```bash
mkdir -p ~/.config/systemd/user
install -m 0644 deploy/gpustatus-hbac-check.service deploy/gpustatus-hbac-check.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now gpustatus-hbac-check.timer
systemctl --user list-timers --all gpustatus-hbac-check.timer
journalctl --user-unit=gpustatus-hbac-check.service -n 40 --no-pager
```

定时器启动后约 15 秒做首次检查，之后每小时检查一次。服务用独立的运行时票据缓存，运行结束由 systemd 清理。取票失败会中止本轮，HBAC 拒绝或查询失败会使服务返回失败，具体原因见 journal。可用 `systemctl --user start gpustatus-hbac-check.service` 立即复测，用 `systemctl --user disable --now gpustatus-hbac-check.timer` 停止定时检查。

2026-12-08 14:12（北京时间），定时器首次自行触发，两台节点的检查均通过。另用缺失的 keytab 验证了取票失败时会跳过权限查询，运行时目录也会清理。

2026-12-08，`mgmt2` 的 systemd 257 在运行 `systemd-analyze --user verify` 后出现用户管理器连接拒绝。用 `systemctl --user -M "$(id -un)@.host" daemon-reexec` 恢复了连接，已有 `lab-gateway.service` 的 PID 保持一致。在该版本上用实际加载和单次运行验证用户单元。[systemd 上游问题](https://github.com/systemd/systemd/issues/36540)

### 节点权限测试记录

2026-12-08，用 `gpustatus-hbac` 服务票据对 `sunguodong` 的 `sshd` 权限做了以下模拟：

| 模拟的规则 | GPU05（`server05.ipa.npu-cvr.cn`） | GPU06（`server06.ipa.npu-cvr.cn`） |
|---|---|---|
| 现行生产规则 | 允许，命中 `allow_all` | 允许，命中 `allow_all` |
| 禁用的候选规则，只加入 GPU05 | 允许 | 拒绝 |
| 向候选规则加入 GPU06 | 允许 | 允许 |
| 从候选规则移除 GPU06 | 允许 | 拒绝 |

管理员先新建空规则并禁用，再配置测试用户、`sshd` 和候选主机。用 `ipa hbactest --user=sunguodong --host=server06.ipa.npu-cvr.cn --service=sshd --rules=<候选规则名>` 显式模拟该候选，返回 `Access granted: False` 和退出码 1 表示拒绝。直接使用退出码无法区分拒绝与查询失败，应同时检查输出。测试完成后删除临时候选，重新用现行规则验证两台节点均允许。

生产的 `allow_all` 覆盖所有用户、主机和 PAM 服务。上线节点级控制前，需盘点现有用户和服务的访问，准备替代放行规则并验证管理员恢复入口。生效验收用专用测试账号分别发起全新的 SSH 连接，检查一个节点放行、一个节点由 SSSD/PAM 拒绝，再恢复被撤销的权限并复测。此次已完成规则模拟，真实 SSH 拒绝仍待维护窗口验证。[Red Hat HBAC 运维文档](https://docs.redhat.com/en/documentation/red_hat_enterprise_linux/9/html/managing_idm_users_groups_hosts_and_access_control_rules/configuring-host-based-access-control-rules_managing-users-groups-hosts)

## mgmt2：tmux 中的 root shell 丢失

`mgmt2` 上的 `tmux-3.3a-13.20250207gitb202a2f.el10.x86_64`（`tmux -V` 显示 `next-3.4`）处理 `tmux capture-pane` 时曾多次崩溃。2026-12-02 13:17（北京时间）执行 `tmux capture-pane -p -t %1` 时，日志记录 tmux 服务进程在 `cmd_capture_pane_exec` → `free` 中触发 `SIGABRT`；随后同一服务进程下的两个 root shell 都退出了。11 月 6 日、11 月 21 日和 12 月 1 日也有相同崩溃栈。多个会话如果共用一个 tmux 服务进程，就会一起受影响。

- 在受影响版本上，**不要用 `tmux capture-pane` 检查 root 窗格或读取命令输出**，也不要在现有运维会话上复现。用 `tmux list-panes` 查看窗格，用 `ps` 核对进程树和前台终端组；`pane_current_command` 显示 `sudo` 也可能只是密码提示，不能据此认定已有 root shell。
- 优先用已授权的 `sudo` 执行单次命令；需要管理员输入密码时，让管理员在 SSH 终端中执行。通过现有 root 窗格执行时，先核对目标和空闲状态，再用 `tmux send-keys -l -t <pane> '<命令>'` 输入、单独发 `Enter`。命令先验证 `id -u`，输出写入权限受限的临时文件，由独立 SSH 连接读取并清理。NFS 短时采样已验证此流程，采样结束后 root shell 仍在。
- 若普通 SSH 仍正常，但 tmux 返回 `server exited unexpectedly` 或 `no server running`，先查崩溃日志。确认服务进程已退出后，再由管理员重建并验证 root shell。长期修复是跟进修复版软件包，并在不承载运维任务的独立 tmux 服务上验证后再切换。

```bash
rpm -q tmux
tmux list-panes -a -F '#{session_name} #{pane_id} #{pane_pid} #{pane_tty} #{pane_current_command}'
ps -eo user,pid,ppid,tty,pgid,tpgid,stat,comm
journalctl -t systemd-coredump --since today --no-pager -g 'tmux|cmd_capture_pane_exec'
```

## 排障速查

| 现象 | 处理 |
|---|---|
| `Permission denied (publickey)` | 免密未配好；`ssh -o BatchMode=yes <host> true` 验证 |
| `NVML` 初始化失败 | 目标机 `nvidia-smi` 不可用；CPU/内存仍显示，错误单独标出 |
| 显卡 7/8 | 掉卡/驱动异常；查 `dmesg` / `nvidia-smi -q` |
| 老驱动进程利用率全空 | pmon 列数不同，按表头解析（见 docs/data.md） |
| mgmt2 的 tmux / root shell 丢失 | 见上「mgmt2：tmux 中的 root shell 丢失」；不要调用 `capture-pane` |
| `git pull` 卡住 | 见上「更新」 |

更多口径见 [docs/data.md](data.md)，界面语义见 [docs/ui.md](ui.md)。
