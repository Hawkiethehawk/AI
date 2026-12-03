# 本机 DSH 插件管理器引导升级：隔离准备

本文件和配套预检、快照代码均不提供生产执行入口。不得把 fixture 测试通过当作实际升级或中断恢复已验证。

当前待处理版本为 `dsh-m` 0.12.16；官方 npm 0.12.19 的固定 tarball、SHA-512 及官方清单解析已在内存中核对。当前本机 DSH 采用解包 `resources/app` 布局，宿主版本为 `0.2.2-rc.1`；在无网络、无写入权限、空环境的独立 Node 进程中，实际宿主官方兼容 API 接受该插件声明。此结果不等于 Electron 中的实际安装、加载或用户交互已验证。

`dsh-desktop-bootstrap-preflight.cjs` 固定元数据及 tarball 官方地址、版本和 integrity，并对内存中的 tarball 校验 SHA-512。它核对原有 installed/manifest/lock、Node 版本和传入的官方宿主兼容结果；完成后可验证目标版本、lock integrity，以及其他已声明插件的版本和声明。该模块不请求网络、不写文件、不调用服务，也不能证明调用方提供的响应地址和宿主 API 来源；未来执行器必须自行核验 HTTPS 最终 URL、重定向及 API 来自所选的同一真实宿主树。

手动引导记录必须使用独立的 `manual-dsh-bootstrap-...` run 和 `latest-manual-bootstrap.json`，共用现有 `state/dsh/run.lock`，不得覆盖 08:30 的 `latest-apply.json` 或其 run。手动引导不得发送统一通知；异常应保留在独立结果和恢复日志中。

当前 Desktop profile 的 `node_modules` 约 1.01 GiB，包含 `dsh-report-discipline` 和 `dsh-utools-mcp` 两个 junction。实验中 `fs.cpSync(..., { recursive: true, dereference: false, verbatimSymlinks: true })` 复制 junction 返回 EINVAL；在合成目录中读取 junction 目标并显式创建 junction 可行。`dsh-desktop-snapshot-fixture.cjs` 只允许在 Codex 工作区前缀 fixture 内运行，绝不接受真实 profile；其测试覆盖哈希清单、保留 junction、模拟重命名后中断恢复和 EPERM 保留证据。

生产快照尚未实现。启用前至少需要：

1. 在持有共享锁、确认无其他更新/遗留恢复记录的条件下核验活动 Desktop 进程、profile、可用空间及真实宿主 API；无法确定状态则不停止服务。
2. 先让独立恢复机制就绪，再停止 Desktop。完整快照须核对 `node_modules` 所有受支持文件和 junction，以及 `package.json`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`；不跟随本地插件 junction，不覆盖其目标。必须明确处理 Windows 未知 reparse、ACL、硬链接、只读文件、路径竞争和被占用文件，无法证明时中止。
3. 恢复日志必须在每一步破坏性改名前持久化，并通过独立于更新器进程的恢复执行器处理超时、进程被杀和重启；要核验锁身份及进程创建时间，防止 PID 复用或并发恢复。现有 fixture 没有实际 watchdog、开机恢复、目录持久化或强杀测试，不能用于生产。
4. 使用所验证的官方精确版本，保留包管理器构建审批；预检拒绝未审阅的 `preinstall/install/postinstall`。先核对锁文件 integrity、安装版本、所有既有插件声明和版本以及允许的 workspace 精确版本变化，任何不一致都停止并在可靠恢复后重启 Desktop。
5. 只有服务进程、监听、安装版本、manifest 和 lock 完成回读后才标记完成；插件交互不能仅凭监听推断。失败或中断时保留快照和日志，明确报告恢复状态，不能用退出码单独宣称成功。

## 独立恢复候选

候选是每轮注册独立、名称含事务 ID 的用户级 Windows Task Scheduler 恢复任务，使用当前交互用户身份而不保存密码；它与更新 worker 不属于同一进程树，并在 worker 能停止 Desktop 之前确认已就绪。任务应支持立即接管以及用户下次登录后的未完成事务检查；用户未登录时，不能声称 Desktop 已自动恢复。原有每日任务及其计划不由候选任务覆盖。上述任务只是设计，尚未注册或修改任何生产任务。

恢复任务必须持有独立恢复租约，并使用与 updater 相同的 `run.lock` 序列化；原 worker 的 PID 与进程创建时间必须同时匹配。进程查询权限不足、PID 创建时间无法核验、共享锁冲突、安装子进程是否仍活动不明，均不得恢复或启动。即使 worker 已退出，只要无法证明其子进程和其它包管理器进程已停止，也不得改动 profile。普通每日更新器必须先持有同一 `run.lock`，再检查 bootstrap pending 标记；标记存在或无法读取时不得执行生命周期和安装。

仅凭父 PID 不能证明已孤立的安装子进程全部结束。候选方案是独立 watchdog 持有具名 Windows Job Object，launcher 将 worker 以挂起状态创建、分配到 Job 后再恢复执行，并核对成员关系；不能分配或不能阻止子进程 breakaway 时不得停止 Desktop。watchdog 持有 Job 句柄、设置关闭时终止成员，并以活跃进程数为零作为必要条件之一；重启后 Job 不再存在，仍须通过持久日志和登录触发判断。候选任务的 30 分钟执行上限必须大于 worker 单独强制的 15 分钟上限。上述 Job/launcher 尚未实现，无法证明任务终止或断电后的真实行为。

日志需标记 `prepared`、`stopping`、`snapshotting`、`snapshot-verified`、`install-started`、`install-verified`、`rollback-started`、`rollback-verified`、`service-restored` 和 `finished` 等阶段。安装前中断时，须先重新验证原始 profile 未变；安装中断时，只有完整快照已重验、安装相关进程全部退出且没有新的 Desktop 会话，才可开始恢复。恢复后还要核验原始文件和 junction，再按最初是否运行决定是否启动；原本关闭的 Desktop 保持关闭。用户在故障期间另行启动或更改 profile 时，保留证据并交人工处理，不覆盖其会话。

`dsh-desktop-recovery-decision.cjs` 只是纯决策候选，`test-dsh-desktop-recovery-decision.mjs` 用合成观察验证 PID 复用、未知进程、锁冲突、阶段策略和每日任务门禁。它不会注册任务，也没有操作生产数据的代码。仍需实现并在隔离环境验证任务注册/重启登录触发、真实 PID 创建时间与权限查询、安装子进程隔离、恢复租约持久化，以及重启后读取一致快照的完整路径；尤其目前没有足以证明任意强杀或断电恢复的生产机制。
