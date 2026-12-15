# Changelog

## 工作区临时文件与运行记录清理 - 2026-12-15

Maintenance tag: `patch-20261215-104533`

### Changed

- 清理 `.scratch/` 下 472 个历史临时文件和本机测试缓存，移除 7 个嵌套仓库引用，保留独立仓库本身。
- 停止跟踪 `ops/agent-updater/state/` 的 260 个条目。按 30 天保留期清除本机 32 次过期运行记录，保留近期记录、最新状态和手动备份。
- 在 `.gitignore` 中排除上述目录及 pytest 缓存。

### Validation

- `node ops/agent-updater/test-updater.mjs` 的 8 项测试通过。核对清理前后的文件摘要，保留的 168 个状态文件和 10 个已有改动文件内容一致。

## 云服务器主力机迁往 vpsjp 与 agent-updater 切换 - 2026-12-04

Maintenance tag: `patch-20261204-112100`

### Changed

- `AGENTS.md`：更新云服务器主机分工说明，明确日本大阪 `vpsjp`（`129.225.188.116:2333`，默认用户 `hawkie`）为主力机、香港 `vpshk`（TCP `12000` 主连 / `vpshk-direct` 备用）为留守备用机、上海 `vps` 保持不变。
- `ops/agent-updater/config.local.json`、`config.dsh.json`、`config.cloud.json`、`inspect.ps1`、`notification-state.mjs`、`notify.mjs`、`agent-updater.service`、`agent-updater-notify.service`、`README.md`：将云端定时更新与统一通知目标由 `vpshk`（`ubuntu`）切换为 `vpsjp`（`hawkie`，`/home/hawkie/.local/share/agent-updater/`），移除香港本地代理 `127.0.0.1:7890` 依赖，并同步更新单测（`test-notifications.mjs`、`test-notifications-two-hosts.mjs`、`test-inspect-without-dsh-mocked.ps1`）。

### Validation

- `ops/agent-updater` 单元测试全绿：`test-notifications.mjs`、`test-notifications-two-hosts.mjs`、`test-notification-lock.mjs`（8/8）、`test-updater.mjs`、`test-inspect-without-dsh-mocked.ps1`、`test-register-local-mocked.ps1` 全部通过（注：旧 `test-daily-without-dsh.cjs` 仍保留历史组件断言列表，未作顺带改动）。
- 本机实测运行 `inspect.ps1` 通过 SSH 免密只读连接 `vpsjp` 验证云端定时器与配置状态正常；暂存 diff 密钥扫描 0 命中。

## aiTak 906 Playwright 网页适配交付 - 2026-11-04

Maintenance tag: `patch-20261104-085838`

### Changed

- 新增 `scripts/aitak-906-playwright.mjs`：使用飞书登录后的同一浏览器页面执行 906 参数填写、完整六图上传、显式单张提交、任务回收与下载，并调用 PushLab 原有裁切器。
- 新增 `scripts/aitak-906-playwright.test.mjs`：覆盖四尺寸契约、六图完整性、原子防重提、离线网页操作、命名会话通信和裁切集成。
- 新增使用说明及 `docs/aitak-906-playwright-delivery-20261104.md`，记录交付范围、运行步骤、异常处理和未完成的在线验收。公开示例使用计划与参考包路径占位符。
- 普通脚本交付不设置版本号；PushLab 正式代码、素材、登录态和本机运行产物不纳入本次发布。

### Validation

- 2026-11-04 设置 `PUSHLAB_TEST_ROOT` 后执行 `node --test scripts/aitak-906-playwright.test.mjs`：5 passed、0 failed、0 skipped。浏览器部分全部为离线 fixture，真实业务请求 0；合成图经原裁切器产出四个精确尺寸。
- 主脚本及测试脚本的 `node --check` 均通过。
- 重新读取 2026-11-03 真实网页预检记录：四尺寸 Flare 图生图参数、完整提示词及六图回读通过，检查前后任务数均为 0；本次未重新进行线上生成。
- 真实生图、额度扣费、线上结果下载、成品视觉质量和独立 CLI 完整线上会话仍未验证，不将离线结果记为线上验收通过。

## version-manager 1.3.0 - 2026-10-30

### Changed

- `skill/version-manager/SKILL.md`: 版本体系由两级 `主版本.次版本` 改为三级 `主版本.次版本.修订号`。Patch／缺陷修复递增修订号并照常发布（更新版本源、写 CHANGELOG 版本条目、打同版本标签）；功能更新递增次版本并把修订号归零；破坏性变更递增主版本并归零后两段。版本标签统一 `vX.Y.Z`，`patch-YYYYMMDD-HHMMSS` 维护标签只用于非版本对象。
- `skill/version-manager/references/project-profiles.md`、`references/github.md`: AI / AMTools / Monety 的标签与 Patch 规则同步为三级（`<skill-name>-vX.Y.Z`、`vX.Y.Z`）；`publish` 的标签参数改为 `<component>-vX.Y.Z`。
- `skill/version-manager/scripts/version_inspect.py`: `VERSION_RE` 收紧为 `^\d+\.\d+\.\d+$`，两级写法不再静默忽略而是明确报 `two-part version is no longer valid; migrate to X.Y.Z`；输出增加 `version format`。

### Validation

- `version_inspect.py --repo F:\AMTools` 读出 `1.0.1`（对应已推送标签 `v1.0.1`）；`--repo F:\Monety --project monety` 读出 `1.2.0`（对应已推送标签 `monety-v1.2.0`）。
- 解析自测：`1.2.3` 通过、`1.2` 返回迁移错误、非版本内容忽略；本 Skill 自身 `SKILL.md` 读出 `1.3.0`。
- `version_inspect.py` 语法解析通过，文本与 `--json` 输出正常，`version format` 行存在。
- 关联仓库迁移：AMTools `VERSION` `1.0` → `1.0.1`、README 同步，已推送 `v1.0.1`；Monety `monety/SKILL.md` `1.2` → `1.2.0`，已推送 `monety-v1.2.0`；ScrDrop `VERSION` `0.2` → `0.2.0`（本地非 Git 仓库，未推送）。

## wake-hawkie 0.1 - 2026-10-27

### Changed

- `skill/wake-hawkie/scripts/wake-hawkie`: detect `rtn=10109` (`E_LOGIN`) and automatically sign in with the credentials from the mode-`0600` local config, persist the refreshed `owcode`, then retry the wake request once; add `--refresh` for forced token renewal.
- `skill/wake-hawkie/SKILL.md`, `skill/wake-hawkie/README.md`: document the login-token lifecycle and automatic refresh behavior.
- `skill/wake-hawkie/.gitignore`: ignore `node-xiaobao.env`, `node-xiaobao-login.env`, `*.env`, and `env.local.md`.

### Validation

- `bash -n` passed on the bundled command.
- Live Node Xiaobao wake request accepted with `rtn=0` and exit code `0`; the token-refresh path was exercised end to end.
- Credential sweep of tracked files found no account identifiers, passwords, or tokens.
- `git diff --check` passed.

## Rules title and output path cleanup - 2026-10-03

Maintenance tag: `patch-20261003-151701`

### Changed

- `AGENTS.md`: rename the document title from `# Codex Workspace Rules` to `# 工作区通用规则`; the file is shared by every agent harness, not one workspace.
- `output/code/export_fanqie_book.py`, `output/code/download_38ksw_novel.py`: resolve their output locations from the repository root (`Path(__file__).resolve().parents[2]`) instead of the retired `E:\LLM-Sandbox\Codex` path.

### Validation

- `python -m py_compile` passed for both modified scripts.
- Sweep for `E:\LLM-Sandbox\Codex` in the changed files reports zero references.
- `git diff --check` passed.

## Workspace path de-hardcoding - 2026-10-03

Maintenance tag: `patch-20261003-145244`

### Changed

- `AGENTS.md`: rewrite the sync-target list as an actual-location rule with an existence check, dropping four dead paths (`.codex`, `.codex-claw`, and the two `E:\LLM-Sandbox\Codex` entries).
- `skill/version-manager/SKILL.md`, `references/github.md`, `references/project-profiles.md`: replace the hardcoded `E:\LLM-Sandbox\Codex` locations with repo-relative references resolved through `git rev-parse --show-toplevel`, so the rules no longer depend on a single agent workspace.

### Validation

- Full sweep for `E:\LLM-Sandbox\Codex` in `AGENTS.md` and `skill/version-manager/` reports zero remaining references.
- `git diff --check` passed.

## Workspace path maintenance - 2026-10-02

Maintenance tag: `patch-20261002-141233`

### Changed

- Point the default workspace path and the logo path in `AGENTS.md` at the new AI clone location `E:\LLM-Sandbox\Hermes\AI`; the previous `E:\LLM-Sandbox\Codex` directory no longer exists.

### Validation

- Confirmed `E:\LLM-Sandbox\Codex` is absent; `AGENTS.md`, `HAWKIE.png`, and `scripts/github.sh` are present in the new clone root.
- `git diff --check` passed.

## push-material-library 0.3 - 2026-09-30

### Changed

- Add the `push-material-library` Skill under `skill/push-material-library`: material matrix (5 app categories x 9 trigger scenes x 5 languages), contentId allocation, rich-text and 906 image rules, NotifyScenesConfig JSON assembly, and a five-layer duplicate-check design.
- Publish with placeholders for internal identifiers (Feishu base/wiki/doc tokens, table id, space id, automation id, user id); the public copy contains no internal links.

### Validation

- All five `scripts/*.py` pass `python -m py_compile`.
- Full-pattern sweep for internal identifiers and internal domains reports zero leftovers.
- Skill frontmatter version normalized to two-part `0.3`.
- `git diff --check` passed.

## Gitee compatibility layer retirement - 2026-09-28

Maintenance tag: `patch-20260928-163506`

### Changed

- Remove the deprecated `scripts/gitee.sh` and `scripts/gitee-hook.sh` compatibility wrappers; the GitHub entrypoints remain the only supported path.
- Drop the legacy `.gitee-synced-skills` manifest migration from `scripts/skill-selfcheck.sh`.
- Publish the pending `AGENTS.md` rule updates: retire the MS Rewards upstream section, add Google Play metadata verification, default to local-only scope until a remote is specified, and add the web deployment readback rules.

### Validation

- Bash syntax validation passed for the GitHub adapter, the release hook, and the skill self-check.
- `git diff --check` passed before commit.

## Local workspace history publication - 2026-09-08

Maintenance tag: `patch-20260908-144511`

### Changed

- Publish the three previously local commits on top of the GitHub migration baseline.
- Publish workspace cleanup, legacy GADC copy retirement, and the tracked `HAWKIE.png` asset with its local atlas ignore rule.

### Validation

- Git merge from the protected local history completed without conflicts.
- GitHub migration shell, JSON, and repository checks remain available on the merged baseline.

## GitHub migration maintenance - 2026-09-08

Maintenance tag: `patch-20260908-142326`

### Changed

- Replace the AI repository release adapter, hook, and version profiles with GitHub-based operation.
- Keep deprecated entrypoints as compatibility wrappers that route to GitHub; retain historical Gitee records only.
- Synchronize the updated version-manager skill to the local Codex and Claude runtime copies.

### Validation

- Bash syntax validation passed for the GitHub adapter, compatibility wrappers, release hook, and skill self-check.
- `git diff --check`, version-profile JSON parsing, `github.sh status`, and `github.sh info` passed.

## wake-hawkie maintenance - 2026-08-15

## wake-hawkie maintenance - 2026-08-15

Maintenance tag: `patch-20260815-054744`

### Changed

- Replace the retired Cudy TR3000 LuCI transport with a local Node Xiaobao web API call.
- Read the target and Node Xiaobao account or relay identifiers from a mode-`0600` external configuration file.
- Normalize the target MAC locally and validate both the API response and required dependencies before reporting success.
- Keep the skill generic so the AI layer only invokes the local command and checks its result.

### Validation

- Skill structure validation passed with `quick_validate.py`.
- Bash syntax validation passed on the Ubuntu runtime host.
- Failure-path validation reached the configured API transport without exposing credentials.
- A live Node Xiaobao WOL request was accepted with exit code `0`.
- Repository credential scan and diff-format checks passed.

## Maintenance 2026-08-18

### Changed

- Add the Xiaomi GetApps regional ranking collector under `apps/xiaomi-ranking-collector`.
- Add the `gadc` Skill under `skill/gadc` with device setup, collection workflow, metadata fallback, link validation, and export guidance.
- Normalize collector update dates to `yyyy/mm/dd`.

### Validation

- `python -m unittest discover -s tests -v` passed with 12 tests.
- GADC Skill structure validation passed with `quick_validate.py`.

Maintenance tag: `patch-20260818-170145`.

## version-manager 1.2 - 2026-08-13

### Changed

- Require every push to include a repository-level changelog update and a new immutable tag pointing to the pushed HEAD.
- Keep two-part versions: compatible feature or UI changes increment the minor version, breaking changes increment the major version, and patches do not change the version.
- Use `patch-YYYYMMDD-HHMMSS` maintenance tags for patch and non-versioned pushes.
- Require `scripts/gitee.sh publish` to receive and validate a version or maintenance tag, verify the root changelog, and atomically push the branch and tag.
- Expose changelog and maintenance-tag configuration in project inspection output.

### Validation

- Skill structure validation passed with `quick_validate.py`.
- Project profile JSON parsing passed.
- `version_inspect.py` syntax and execution checks passed.
- `scripts/gitee.sh` Bash syntax validation passed.
- Publishing without a tag was confirmed to fail.
- `git diff --check` passed.
