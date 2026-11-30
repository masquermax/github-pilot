# GitHub Pilot（简体中文指引）

[English](./README.md) | 简体中文

**专为 Google Antigravity 打造的高可靠 GitHub 读写与分支治理插件**——彻底解决常见 AI GitHub 连接器的四大痛点：提交间歇超时/假成功、权限报错不透明、每次反复贴 Token、以及“能建分支不能删分支”导致的临时分支泛滥。

**零外部 npm 运行时依赖**，支持 **Node.js 16+**，下载安装后即开即用，无需 `npm install`。

---

## 核心特性

1. **一次浏览器授权，永久加密复用（零 Token 烦恼）**
   - 内置 **GitHub OAuth Device Flow**（无需服务端与 `client_secret`），开箱即用。
   - Windows 使用系统级 **DPAPI（CurrentUser）** 加密落盘，macOS/Linux 使用 `0600` 受限权限保存；重启软件或切换任意会话自动恢复登录态。
   - 若 OAuth 令牌带 8 小时有效期，后台自动通过 `refresh_token` **静默无感续期**。
   - 同时支持一次性加密保存 Fine-grained PAT，以及自动复用本机已登录的 `gh` CLI / `GITHUB_TOKEN`。
2. **真·原子多文件提交 + 强制写后回查（杜绝假提交与半截提交）**
   - 基于 GitHub Git Data API（`blobs -> tree -> commit -> ref`）把多个文件的新增、修改、删除打包进 **1 个原子 Commit**。
   - 支持 `expected_head_sha` 乐观锁防并发覆盖。
   - 每次提交后强制回查远端分支最新 `HEAD SHA`，核对 `verified === true` 才汇报成功。
3. **高韧性直连客户端 + 精准 `403` 权限诊断**
   - 原生 `node:https` 直连 `api.github.com`，单请求硬超时 + 瞬断/`429`/`5xx` 指数退避重试 + 非幂等写请求超时不盲重。
   - 自动解析 GitHub `X-Accepted-GitHub-Permissions` 响应头，直接指出缺少的具体权限（如 `contents=write`、`workflow`）。
   - 私有仓触发 GitHub 旧版 `/search/code` 返回 `incompleteResults: true` 时，自动回退按仓库目录树匹配文件名。
4. **安全删分支 + 批量清理冗余临时分支**
   - `github_delete_branch`：4 重护栏（**永久拦截默认分支**、拦截受保护分支、拦截带未合并 Open PR 的分支、支持 `expected_head_sha` 校验）+ 删后 `404` 核验。
   - `github_cleanup_branches`：同时识别**普通合并（`ancestry_merged`）**与 **Squash/Rebase 合并的 PR（精确匹配 HEAD SHA）**，默认先执行 `dry_run: true` 生成清理预览清单，经用户确认后再逐个带 SHA 锁清理并回查 `404`。
   - `github_merge_pull_request`：默认开启 `delete_branch_after_merge: true`，合并 PR 后自动清理源分支，从源头杜绝分支堆积。

---

## 快速上手

### 1. 安装插件
- **通过 Antigravity CLI 一键安装**：
  ```bash
  agy plugin install github:masquermax/github-pilot
  # 或使用完整 GitHub 地址：
  agy plugin install https://github.com/masquermax/github-pilot
  ```
- **通过 Antigravity 桌面端手动安装**：
  将本仓库文件夹复制到 `~/.gemini/config/plugins/github-pilot/`，在左侧 **Customizations -> Plugins** 中启用 **GitHub Pilot**。

### 2. 首次授权登录（仅需 30 秒，以后永久免登）
在 Antigravity 中直接说：
> **“帮我登录 GitHub 并列出我的仓库”**

1. 插件调用 `github_login_start`，返回授权页地址 `https://github.com/login/device` 和一个 8 位授权码。
2. 在浏览器打开该页面，输入 8 位码并点击绿色 **Authorize** 按钮。
3. 回到对话回复 **“好了”**，插件调用 `github_login_complete` 换取令牌并通过 Windows DPAPI / `0600` 加密保存，之后重启或换对话都会自动复用并静默续期。

> 如更偏好限定单个仓库的细粒度权限，也可通过 `github_auth_save_token` 一次性加密保存 Fine-grained PAT，同样永久复用无需重贴。

---

## 常用指令示例

- **查看仓库与文件**：`列出我最近更新的 GitHub 仓库，读取 owner/repo 的 README.md`
- **多文件原子提交**：`把这 3 个文件原子提交到 owner/repo 的 feat/demo 分支，并核验远端 HEAD SHA`
- **体检并清理冗余分支**：`帮我先 dry_run 体检一下 owner/repo 有哪些已经合并的冗余临时分支`
- **合并 PR 并顺手删源分支**：`帮我把 owner/repo 的 PR #12 按 squash 方式合并并清理源分支`

---

## 内置工具（19 个）、技能（3 个）与安全规则

- **认证与诊断（5）**：`github_auth_status`、`github_login_start`、`github_login_complete`、`github_auth_save_token`、`github_logout`
- **读取与检索（4）**：`github_list_repos`、`github_get_repo_tree`、`github_read_file`、`github_search_code`
- **原子提交（1）**：`github_atomic_commit`
- **分支全生命周期（4）**：`github_list_branches`、`github_create_branch`、`github_delete_branch`、`github_cleanup_branches`
- **PR 与 Issue（5）**：`github_list_pull_requests`、`github_create_pull_request`、`github_merge_pull_request`、`github_list_issues`、`github_create_issue`
- **内置技能**：`github-reliable-commit`、`github-branch-cleanup`、`github-repo-explorer`
- **常驻护栏（`rules/AGENTS.md`）**：所有写操作与删除操作必须经用户明确确认；严禁输出或提交 Token；每次写/删均须核验远端结果。

---

## 本地测试与校验

```bash
npm test
```

内置 8 项零依赖单元测试与真实 stdio 子进程端到端测试（覆盖 DPAPI 加密、超时重试、OAuth 静默刷新、403 权限头解析、原子提交漂移检测、删分支 4 重护栏、Squash 合并识别、私有仓搜索回退）及插件规范严格校验。

## 开源协议
[MIT](./LICENSE)
