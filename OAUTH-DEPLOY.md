# 待办网页的 GitHub 登录部署

把 `oauth-server.cjs` 和 `todo-dashboard-oauth.html` 放在同一目录，用 Node.js 24 和 `node oauth-server.cjs` 启动，或用同目录的 Dockerfile 构建。服务需要一个长期运行、支持 HTTPS 和自定义域名的 Node.js 或容器托管平台。

## 注册 GitHub App

在 GitHub 注册仅自己可安装的 GitHub App，并将其安装到 `sinnyan/todo-db`。仓库权限设为 Contents 读写。关闭 Webhook。首页填写网页的 HTTPS 地址，Callback URL 填写同一个地址加 `/auth/callback`。正式域名的回调为 `https://todo.sinnyan.com/auth/callback`。

生成 Client secret 与私钥，并在托管平台的加密环境变量中配置以下值。部署测试用新地址时，也需要在 GitHub App 注册对应的回调地址。

| 环境变量 | 值 |
|---|---|
| `TODO_ORIGIN` | 网页的 HTTPS 源地址，结尾没有斜杠 |
| `GITHUB_CLIENT_ID` | GitHub App 的 Client ID |
| `GITHUB_CLIENT_SECRET` | GitHub App 的 Client secret |
| `GITHUB_INSTALLATION_ID` | 安装到待办仓库的安装 ID |
| `GITHUB_PRIVATE_KEY` | 下载的 PEM 私钥内容 |
| `TODO_SESSION_SECRET` | 应用自己的随机会话密钥，用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"` 生成 |

服务使用短期的安装令牌访问私有仓库。网页登录仅接受 `sinnyan` 对应的 GitHub 用户 ID。浏览器使用有效期 30 天的应用会话，在不同浏览器中分别登录。

## 切换现有入口

先在临时 HTTPS 地址完成 GitHub 授权，确认能够读取待办、更新一个测试事项、刷新后继续登录并退出。再按托管平台显示的 DNS 值，在 DNSPod 更新 `todo` 的记录，确认正式地址的 HTTPS 证书和 GitHub 回调生效。
