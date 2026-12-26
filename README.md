# 🎩 GoodSir Tracker · 好先生

移动端优先的客户购买与续费记录追踪 Web App / 手机 PWA 应用，直连私人 **Google Sheet**，零后端服务器部署。

## 安全架构（仓库零密码、零密钥）

- **代码仓库零敏感信息**：GitHub 仓库内**不包含任何管理员密码、默认弱密码、Token 签名密钥或 Apps Script 地址**。
- **密码与密钥全部托管在 Google 私有脚本属性（Script Properties）**：
  - 管理员账号密码保存在 Google Sheet → Apps Script → **项目设置 → 脚本属性 (`ADMIN_ACCOUNTS`)**。
  - 登录签名密钥 `TOKEN_SECRET` 首次运行自动随机生成并存入私有脚本属性。
  - **Fail-Closed**：未配置 `ADMIN_ACCOUNTS` 时拒绝一切登录，绝不回退默认密码。
  - **防爆破限流**：同一账号连续输错 5 次密码自动锁定 10 分钟。
- **GitHub Actions 安全注入部署**：Apps Script `/exec` 地址保存在仓库 **Secrets (`APPS_SCRIPT_URL`)** 中，仅在构建发布 GitHub Pages 时注入，不会写入源码仓库。

## 组织仓库部署步骤

1. **配置 Google Sheet Apps Script（v6）**
   - 打开你的 Google Sheet → **扩展程序 → Apps Script**，将 [google-apps-script/Code.gs](./google-apps-script/Code.gs) 粘贴覆盖并保存。
   - 点击左侧齿轮 **项目设置（Project Settings）→ 脚本属性（Script Properties）→ 添加脚本属性**：
     - 属性名：`ADMIN_ACCOUNTS`
     - 值：`账号1:强密码1,账号2:强密码2,账号3:强密码3,账号4:强密码4`（请设置 8 位以上强密码！）
   - 点击右上角 **部署 → 管理部署 → 编辑 → 新版本 → 部署**。
2. **在 GitHub 仓库配置 Secret 并开启 GitHub Pages**
   - 进入仓库 **Settings → Secrets and variables → Actions → New repository secret**：
     - Name: `APPS_SCRIPT_URL`
     - Secret: 你的 Apps Script `/exec` 网址
   - 进入 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
   - 推送代码到 `main` 分支（或在 Actions 页面点 Run workflow），约 1 分钟自动上线！

## 本地开发与测试

```bash
npm start            # 启动本地 Node.js 服务（需先配置 .env）
npm run build:pages  # 本地构建静态 PWA 到 dist/
npm test             # 运行自动化测试
```
