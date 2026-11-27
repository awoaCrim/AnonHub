# 安全

## 报告漏洞

请不要在公开的 Issue 里报告安全问题。在本仓库的 [Security → Report a vulnerability](https://github.com/awoaCrim/AnonHub/security/advisories/new) 私下提交，写明：

- 影响的模块和版本（提交号）；
- 复现步骤或概念验证；
- 可能的影响。

我们会尽快确认，并在修复发布后公开说明。

## 支持的版本

只有 `main` 分支的最新代码会收到安全修复。

## 容器权限

默认镜像把宿主、NapCat（QQ）和 agent-wechat 放在同一个容器里，三者都以 root 运行：NapCat 的上游镜像以 root 运行 QQ，同一容器里的宿主和 agent-wechat 沿用了这一点。隔离靠的是容器本身，而不是容器里的用户，所以不要用 `--privileged` 运行它，也不要把 Docker 套接字挂进去。多账号运行时管理器启动的账号容器会去掉全部 Linux capabilities，只加回运行所需的几项，并禁止提权（`no-new-privileges`）。渲染网页的 html-renderer 和执行电脑任务的 computer 两个镜像以普通用户运行。

## 报告时请注意

日志、配置和截图里可能有 API Key、密码、QQ 号或聊天内容，提交前请先去掉。
