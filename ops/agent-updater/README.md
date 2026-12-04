# AI 工具自动升级

时区：Asia/Shanghai（北京时间）。所有升级命令与手动触发默认隐藏运行。

| 时间 | 执行位置 | 范围 |
| --- | --- | --- |
| 每天 08:30 | 本机计划任务 `Agent Tools Daily Update` | Codex CLI、OMP CLI、OMP 桌面端（`omp-desktop`）、独立 `bili`（npm `billion-context`）、`agy` CLI、`magpie`、AGY 插件（`agy-fast`、`agy-powertools`、全部已安装 Marketplace 插件）及配套工具（`android-cli`、`chrome-devtools-mcp`、`coderabbit-cli`） |
| 每天 08:30 | vpsjp 的 `agent-updater.timer` | Codex CLI、OMP、`agy` CLI（AstrBot 与 NapCat 已移出每日更新） |
| 每天 09:00 | Codex 当前聊天 `AI工具每日升级检查`（ID：ai） | 只读核对升级结果、版本、任务和 ntfy 送达记录 |

云端 Claude Code 不纳入任务和报告。本机任务使用当前用户的 Interactive 登录方式，需要用户已登录；错过时间后由 Windows 的 StartWhenAvailable 补跑。云端独立执行，不依赖本机或 Codex 打开。AstrBot 使用官方 GitHub release 版本对应的 `soulter/astrbot` Docker tag，NapCat 使用官方 GitHub `NapCat.Shell.zip`；不使用腾讯镜像。09:00 检查依赖 Codex 桌面自动化可运行。

2026-11-23 起，DSH 不再纳入每日更新或统一通知；本机原 `Agent Tools DSH Update` 任务已禁用，注册脚本不会重新启用它。以下 DSH 章节保留此前实现与运行记录，不能视为当前每日计划。

## 历史：DSH 的退出与重启

原来正在运行时，使用 Windows Restart Manager 请求 DSH 正常退出；仍未退出时，终止该 DSH 主进程及子进程。确认主进程退出后才更新插件。无论更新成功或失败，都尝试恢复原来运行的 DSH。

重启使用隐藏窗口，并在启动期间隐藏 DSH 窗口；核验主进程、渲染进程和后台监听端口。该检查证明后台已启动，不等同于逐个插件的交互功能验收。原来已退出时保持退出，更新记录会注明待下次启动。当天成功后不重复升级，不再每 30 分钟关闭 DSH。

插件采用“dsh-m 判定 + 官方 Desktop 管理器执行”：`dsh-market.cjs` 调用当前 Desktop profile 已安装的 dsh-m `listInstalledWithMeta`，统一读取插件清单、上游精确版本或 GitHub commit 和查询错误；`dsh-updater.cjs` 再通过 DSH 官方 CLI 逐个安装。独立 `dshm` CLI 是 Web profile 入口，不能用它变更 Desktop profile。所有已被 dsh-m 识别的已装 DSH 插件均纳入检查，包括未列入启用 bundles 的插件；dsh-m 自身最后处理。

2026-11-16 已修复 Desktop 解包目录识别，并改为调用活动宿主的官方兼容性 API；待恢复标记未消除时禁止后续更新。当前已安装的 dsh-m 0.12.16 尚不能解析官方清单新增的 `screenshots` 字段，故自动安装仍会安全中止；官方 0.12.19 的包完整性和清单解析已在隔离环境验证，但尚未实际安装。外置只读 provider 及引导恢复原型均未接入生产任务。

workspace/file/link 本地插件在联网版本探测前排除；未知来源保持原声明并记为未验证。网络错误、清单不完整、缺少 latest 证据不能记为“已是最新”。npm 只使用 dsh-m 已选定的稳定精确版本，另读取该版本的 peer 契约做兼容性检查；GitHub 锁定 dsh-m 返回的完整 commit，版本号相同但 commit 改变也会检查更新，安装后同时核对清单声明、实际安装版本与 pnpm 锁文件的 importer、package commit。禁止自动降级。

DSH 的 npm 查询与官方 Desktop 安装子进程固定使用 `https://registry.npmjs.org/`，Desktop profile 的 `.npmrc` 同样使用官方源，不修改全局 npm 配置。dsh-m 插件清单固定读取其 GitHub 仓库的 `registry.json`，关闭镜像同步和可选的 CDN 社区目录；已安装插件仍逐项查询上游。保留现有 GitHub commit 来源，源不可用时报告未验证，不回退腾讯或其他镜像。历史镜像 tarball 声明须先与官方版本及 integrity 核对，再备份并迁移清单和锁文件；迁移配置本身不代表安装修复成功，必须再由官方管理器安装并回读实际版本。

不在清单内的 GitHub 插件由已安装 dsh-m 的稳定标签解析器补充探测；GitHub API 限流时，改从同一仓库的官方 Git 端点只读读取稳定版本标签和完整 commit（annotated tag 使用解引用 commit），不转镜像、不跟随 main。该证据来源在 `latestProvider` 中区分。官方插件操作顺带修复其他已声明依赖时，必须同时核对其清单、锁文件和实际版本，才能记为已修复。应用保持关闭时，后续复核沿用尚未完成的启动验收状态。

发现阶段不启动镜像同步写入，dsh-m 缓存仅写入当前运行目录的 `dshm-cache`。`dsh-result.json` 的 `discovery` 保存判定来源、dsh-m 版本和逐项证据。检查模式只写检查结果和独立缓存，不关闭、启动或更新 DSH，也不发送 ntfy。升级不自动放宽构建脚本权限；更新前的清单、锁文件和版本快照保存在相应运行目录的 `dsh-backup`。需要恢复时结合快照使用官方插件命令，不能只覆盖锁文件冒充恢复完成。

Windows 上更新 `dsh-ops` 时，在目标与兼容性验证完成并确认 DSH 已退出后，先把完整旧安装目录移动到 Desktop profile 的 `.agent-updater-dsh-ops-backups` 中本次专属的同盘备份目录，再调用官方插件管理器；备份记录包含原目录和目标版本。备份失败或安装需要构建审批时停止后续插件更新；安装失败或进程中断后保留备份和 `.agent-updater-dsh-ops-pending.json`，后续运行在检查到标记时停止并报告，需核对实际安装状态及备份后再处理。整轮结束时再次核对声明、锁文件、实际版本和本地插件声明；原来运行的 DSH 也须恢复就绪后才清除标记，不自动删除备份。

单项网络查询失败保留未验证状态；安装超时、清单与安装状态不一致或本地插件声明意外变化时，停止后续安装并逐项记为延后，仍按原运行状态尝试隐藏恢复 DSH。

## 历史：云端 Web DSH 更新

2026-11-12 已部署 `dsh-web-plugins`、恢复单元和启动门禁，接入云端 08:30 批次，位于 Codex、OMP 之后。组件复用现有批次和 `run.lock`，按 dsh-m 官方清单筛选并固定 npm 官方版本或 GitHub commit，未知来源单项标记未验证，dsh-m 排在最后。对已知 `kingcharleslzy-ai/dsh-purge` 官方 release 资产，先核对版本、官方摘要、归档与宿主兼容性；安装后再核对精确 URL、pnpm 锁文件 SHA-512 和实际版本。摘要不可验证时延后，其他未知 release 来源不安装。预留至少 240 秒用于恢复，预算不足的项目延后。批次总预算仍为 1680 秒，前面组件耗时过长时，后面的组件可能延后。

一批候选共用一次服务停启和一份同盘快照；快照包含 Web profile 的 `node_modules`、`package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`，保留符号链接并核对内容。磁盘预算分别包含快照估算、更新空间和剩余空间；失败时隔离故障目录并从快照恢复，已更新后又回滚的项目必须报 rolled-back。实际尝试的项目全部完成版本与锁回读、服务及监听就绪后，仅清理本轮自动创建的快照并写清理回执；失败或恢复证据不足则保留。未尝试的未知来源仍单独报告未验证。

pnpm 可以在 `minimumReleaseAgeExclude` 中为正在安装的目标包加入经核验的精确版本；其他 workspace 变更仍须回滚。`dsh-purge-community` 如果由自身更新机制写成 `file:` 来源，须先核对固定路径、归档摘要与已安装版本的官方 GitHub release，再检查后续 release；验证失败保持原文件并报告未验证。

2026-11-12 手动更新已完成 15 项插件的安装、版本和锁文件回读；其中 `dsh-ops` 为 0.5.4，`dsh-m` 为 0.12.16。服务与监听已恢复，插件交互及部分 peer 上下文仍未验证。独立手动记录保留在云端 `state/agent-updater/runs/`，未覆盖 08:30 计划运行记录。

2026-11-16 另以官方 npm 归档引导 dsh-m 0.12.19，并通过单独手动批次更新 15 项插件，其中 `dsh-ops` 为 0.5.5；`dsh-better-sidebar` 因官方宿主兼容要求未满足而保留原版。服务和监听已恢复，插件交互与 peer 提示仍未验证。当天 08:30 原始结果因磁盘写入失败而缺少结束记录，未被补运行覆盖。

服务就绪包括 systemd 状态、进程和本地监听连通性；它们不证明插件已加载或交互健康，结果明确记录 `pluginHealth: unverified`。真实恢复 unit、DSH 的 `ExecStartPre` 和 updater 的 `ExecStopPost` 必须经过隔离故障测试并部署后，生命周期租约才会放行。安装保留官方 CLI 的构建审批行为，不自动批准脚本。

云端交付前只读预检示例，不会触发升级：

```powershell
ssh -o BatchMode=yes vpshk 'systemctl show agent-updater.timer -p LastTriggerUSec -p NextElapseUSecRealtime; systemctl show deepseek-harness.service -p ActiveState -p SubState -p MainPID -p ControlGroup; df -PB1 /home/ubuntu; du -s -B1 /home/ubuntu/.dsh/profiles/web'
```

必须另行核验实际恢复 unit、启动门禁、目标版本、磁盘预算和已有 pending 日志；快照完成和 listener 可达都不代表逐个插件的交互功能验收。

本次部署顺序：

1. 在 updater 和插件安装均未运行、没有待处理日志时，只读确认 Web profile、磁盘预算、当前服务状态和备份空间。
2. 将 `dsh-web-updater.cjs`、`dsh-web-market.cjs`、`dsh-web-protected-install.cjs`、`dsh-web-snapshot.cjs`、`dsh-web-systemd-adapter.cjs`、`dsh-web-health.cjs`、`dsh-web-recovery-gate.cjs`、`dsh-web-start-guard.cjs`、`dsh-web-github-release.cjs`、`dsh-web-release-preflight.cjs` 安装到 `/home/ubuntu/.local/share/agent-updater/`，逐文件核对内容和语法；保留原配置，不部署 mock 或测试文件。
3. 将 `agent-updater-web-dsh-recovery.service` 和 `agent-updater-web-dsh-boot-recovery.service` 放到 `/etc/systemd/system/`；将 `deepseek-harness-web-update-guard.conf` 放到 `/etc/systemd/system/deepseek-harness.service.d/`，将 `agent-updater-web-dsh-recovery.conf` 放到 `/etc/systemd/system/agent-updater.service.d/`。重载 systemd，启用 boot-recovery，并只读核对两个服务的启动、结束钩子。
4. 确认真实 DSH 状态/PID未因接线改变、恢复门禁已完成隔离故障测试后，最后原子替换云端 `/home/ubuntu/.local/share/agent-updater/config.cloud.json` 为已核对的候选配置。不得借部署触发测试性更新或补跑。

上述步骤已执行，原有 timer 和通知配置保持不变。恢复流程已通过隔离测试，手动实际更新已完成；真实主机重启恢复及下一次定时插件更新仍未实测。

## 通知与日志

本机工具和云服务器共用一个汇报批次，由云端统一发送到 `https://ntfy.hawkie.cloud/agent-update`。ntfy 只使用三个状态：

- 开始：本轮首个任务启动时发一条，同时列出本机与云服务器状态。
- 异常：首次发现失败、未验证或待处理状态时发一条。后续异常合并到结束汇总，不逐机或逐工具连续推送。
- 结束：本机和云服务器均有结束记录后发一条，统一列出两端结果。

正常一轮共两条通知（开始、结束）；有异常时最多三条（开始、异常、结束）。版本变化和详细过程保留在日志中。相同运行重复上报不会重复通知。

云端 `agent-updater-notify.timer` 每分钟核对一次。首个任务启动 30 分钟后仍缺少某组结果时，统一标明“未收到结果”，发送异常与结束汇总，不把缺失记录当作成功。稍后补跑会形成新的统一批次，并沿用当日已确认结束的其他组结果。通知失败保存在云端待发记录中，后续检查重试。

云端专用账号 `agent_updater` 仅可写该频道；现有账号 hawkie 可读。发送凭据只保存在云端 `/home/hawkie/.config/agent-updater/ntfy.token`，权限 0600。本机通过现有 SSH（`vpsjp`）上报状态，不保存 ntfy 凭据。统一批次和各状态发送回执位于云端 `/home/hawkie/.local/state/agent-updater/notification-rounds`；本机接收上报回执不等同于 ntfy 已送达。

本机日志位于本目录 `state/local`；云端位于 `/home/hawkie/.local/state/agent-updater`。历史 DSH 日志保留在 `state/dsh`。`latest-apply.json` 是最近正式升级结果，`latest-check.json` 仅是检查模式。每次运行的 `runs/<runId>` 保存完整结果和日志，保留 30 天。

## 手动操作

使用当前 PowerShell 执行以下命令，任务本身保持隐藏：

```powershell
Start-ScheduledTask -TaskName 'Agent Tools Daily Update'
ssh -o BatchMode=yes vpsjp 'sudo -n systemctl start --no-block agent-updater.service'
```

只读检查命令：

```powershell
& 'C:\Users\cy\AppData\Local\Microsoft\WindowsApps\pwsh.exe' -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File 'E:\LLM-Sandbox\Codex\ops\agent-updater\inspect.ps1'
```

成功的当日运行不会重复升级。排障确需同日再跑时，使用 `run-local.ps1 -ForceRun`，仍应通过隐藏进程启动。修改配置后先检查路径、语法和日志，避免与正在运行的任务重叠。
