# 🎩 GoodSir Tracker · 好先生

移动端优先的客户购买与续费记录追踪 Web App / 手机 PWA 应用，直连私人 **Google Sheet**，零后端服务器部署。

## 安全架构（仓库零密码、零密钥）

- **代码仓库零敏感信息**：GitHub 仓库内**不包含任何管理员密码、默认弱密码、Token 签名密钥或 Apps Script 地址**。
- **密码与密钥全部托管在 Google 私有脚本属性（Script Properties）**：
  - 管理员账号密码保存在 Google Sheet → Apps Script → **项目设置 → 脚本属性 (`ADMIN_ACCOUNTS`)**。
  - 登录签名密钥 `TOKEN_SECRET` 首次运行自动随机生成并存入私有脚本属性。
  - 可选：`API_SECRET`（仅本地 Node.js 服务端直连 Apps Script 时需要）。
  - 可选：`SCREENSHOT_FOLDER_ID`（收款截图保存的 Google Drive 根文件夹 ID）。未配置时，Apps Script 会自动创建或复用名为 `GoodSir Payment Screenshots` 的私人文件夹，并把文件夹 ID 写回脚本属性。截图按「交付号邮箱 / 月份文件」扁平保存；未交付订单回退到 `unassigned/<orderId>/`。
  - **Fail-Closed**：未配置 `ADMIN_ACCOUNTS` 时拒绝一切登录，绝不回退默认密码。
  - **防爆破限流**：同一账号连续输错 5 次密码自动锁定 10 分钟。
- **GitHub Actions 安全注入部署**：Apps Script `/exec` 地址保存在仓库 **Secrets (`APPS_SCRIPT_URL`)** 中，仅在构建发布 GitHub Pages 时注入，不会写入源码仓库。

## GoodSirRecords 列说明

| 列 | 字段 | 说明 |
| --- | --- | --- |
| A:S | 既有订单字段 | 由 Apps Script 读写 |
| T:Z | Account ID / Account status / Payment Method / Next pay date / On Hold Date / Ban Date / Survival Days | 线上公式与独立自动化列，**Apps Script 绝不写入、覆盖或清空** |
| AA | `Warranty Tier` | 存 `Yes`（前端显示「包退款」）或 `No`（前端显示「不退款」）；旧记录可为空 |
| AB | `Payment Screenshot` | 最新一张收款截图的 Google Drive 文件链接；未上传则为空 |

创建/更新记录时，Apps Script 会分别写入 `A:S` 与 `AA:AB`，不会触碰 `T:Z`。表头初始化也只更新 `A1:S1` 与 `AA1:AB1`。账号 ID 只从列 `T` 读取，用于流水关联。

## Transactions 收支流水

`GoodSirRecords` 仍然是每个已交付账号一行。升级补差、续费、退款和旧订单首付补录记在独立的 `Transactions` 标签页（`A:M`）：

| 列 | 字段 |
| --- | --- |
| A | `Transaction ID`（如 `TX-...`） |
| B | `Order ID`（对应 `GoodSirRecords` 列 A） |
| C | `Account ID`（对应列 T，只读复制） |
| D | `Delivery Email` |
| E | `Type`（`Initial` / `Upgrade` / `Renewal` / `Refund`） |
| F | `Plan` |
| G | `Amount`（一律存正数；退款由 Type 决定从实收中扣减） |
| H | `Currency`（默认 `CNY`） |
| I | `Transaction Date`（`YYYY-MM-DD`） |
| J | `Screenshot URLs`（可多张；多条链接用换行分隔，旧的单条 URL 仍可读取） |
| K | `Notes` |
| L | `Operator` |
| M | `Created At` |

`GoodSirRecords` 的 `方案价格` 保存 **客户成交价（含销售抽成）**。公司真正到账的现金记在 `Transactions.Amount`：新登记且已支付的订单会写入一笔 `Initial`，金额取 **公司实收首付**（`companyReceivedAmount`），不再默认等于客户成交价。公司实收按 Pricing 表的 **官方价 − 该计划提成** 计算，并随具体计划与 Warranty Tier（不退款 / 包退款）变化；销售高出官方价的溢价归销售，不计入公司实收。仅当请求未传 `companyReceivedAmount`（`undefined` / `null` / `""`）时，后端才回退到成交价，以兼容旧客户端；传入 `0` 会如实记账。

旧订单如果还没有 `Initial` 流水，界面会暂时按原订单成交价显示基线，并提示「尚未写入公司实收流水，暂按订单成交价显示」。流水窗口顶部汇总为 **公司累计实收 / 公司累计实退 / 公司实收净额**。

收款截图只在两个地方上传：
- **新增记录**：已支付订单必须上传首付截图。
- **收支流水**：之后的升级、续费、退款，以及旧订单「补传首付截图」，都在这里处理。编辑已有订单时不再出现第二个截图上传框，保存修改也不会因为缺少截图被拦住。

订单已有真实 `Initial` 流水时，流水窗口只显示「升级补差 / 续费 / 退款」。只有旧订单还没有 `Initial` 时，基线卡片会提供「补传首付截图」，必要时也可使用「补录首付（仅旧订单）」。

一笔流水（尤其是退款或 reseller 结算）可以附带多张聊天/转账截图。列 `J` 用换行保存多个 Drive 链接；之后若补来转账截图，可在流水时间线里「追加截图」。已写入的真实流水可点「编辑」，改类型、公司实收/实退金额、日期、计划、币种和备注；原截图会保留，新选文件只会追加。

`Refund` 允许金额为 `¥0`，用于留下对账备注或截图；此时必须至少填写备注或附带一张截图。负数金额仍会被拒绝。

已支付订单把 `账号状态` 从 `ON` 改为 `OFF` 时，如果该订单还没有任何 `Refund` 流水，必须同时登记关停退款：要么写入一笔大于 0 的退款（金额、日期，以及备注或截图），要么写入一笔 `¥0` 退款并选择无需退款原因。订单若已有退款记录，或原本就是 `OFF`，或尚未支付，则可直接保存关停。识别订单时使用交付号邮箱与方案，不使用 Account ID。

新增已支付订单时，可勾选「关联旧单退款抵扣」：选择仍有可退余额的旧单，填写本次客户实际补付，系统自动计算旧单抵扣退款额，并同时写入新单 `Initial` 与旧单 `Refund`。界面和备注一律用 **交付号邮箱 · 购买方案 / 具体计划** 识别订单，内部绑定唯一 `Order ID`，因此同一登录邮箱下的 Claude / ChatGPT / Gemini 账号可以分开抵扣。若第二笔流水写入失败，会回滚第一笔流水，避免账本只写一半。

## 收款截图文件夹结构

根目录为脚本属性 `SCREENSHOT_FOLDER_ID` 指向的文件夹；未配置时自动创建或复用私人文件夹 `GoodSir Payment Screenshots`。每个 Claude / 交付账号的收款、升级、续费、退款截图都落在以 **交付号邮箱**（`GoodSirRecords` 列 M / `Transactions` 列 D）命名的同一扁平文件夹中：

```text
GoodSir Payment Screenshots/
  tanaidchristine1@gmail.com/        ← 交付号邮箱（trim + 小写 + 去掉不安全文件夹字符）
    2026-12-initial-Max_<recordId>_<timestamp>_<rand>.jpg
    2026-12-upgrade-Ultra_<txId>_<timestamp>_<rand>.png
    2027-01-renewal-Ultra_<txId>_<timestamp>_<rand>.png
    2026-12-refund-Pro_<txId>_<timestamp>_<rand>.png
  unassigned/
    GS-XXXX/                         ← 仅当交付号邮箱为空（例如尚未交付）
      2026-12-initial-Pro_<recordId>_<timestamp>_<rand>.png
```

- 已存在的同名子文件夹会被复用，不会重复创建。
- 文件名以账单月份 `YYYY-MM` 开头：优先取订单的 `方案开始时间` / `startDate`；该值为 `0` 或无效时，使用 `Asia/Hong_Kong`（UTC+8）的当前月份。其后依次附加流水类型 `initial` / `upgrade` / `renewal` / `refund`，以及安全化后的具体计划名（如 `Max`、`Ultra`、`Ultra-5X`）；计划为空时省略该段。
- 更新订单并上传新截图时，**不会删除或覆盖**以往月份的 Drive 文件；列 `AB` 只保存最新一张截图的链接。既有截图 URL 保持原样，旧的「买家邮箱 / 方案」路径仍可读取。
- 上传文件保持私人权限（`DriveApp.Access.PRIVATE`, `DriveApp.Permission.NONE`）。
- Apps Script 清单 `google-apps-script/appsscript.json` 的 `oauthScopes` 必须同时包含 `https://www.googleapis.com/auth/spreadsheets` 与 `https://www.googleapis.com/auth/drive`。

## 组织仓库部署步骤

1. **配置 Google Sheet Apps Script（v18）**
   - 打开你的 Google Sheet → **扩展程序 → Apps Script**，将 [google-apps-script/Code.gs](./google-apps-script/Code.gs) 粘贴覆盖并保存。若项目显示清单文件，同步 [google-apps-script/appsscript.json](./google-apps-script/appsscript.json)，确认 `oauthScopes` 含 Spreadsheets 与 Drive。
   - 点击左侧齿轮 **项目设置（Project Settings）→ 脚本属性（Script Properties）→ 添加脚本属性**：
     - 属性名：`ADMIN_ACCOUNTS`
     - 值：`账号1:强密码1,账号2:强密码2,账号3:强密码3,账号4:强密码4`（请设置 8 位以上强密码！）
     - 可选：`SCREENSHOT_FOLDER_ID` = 你准备用来存放收款截图的 Google Drive 根文件夹 ID。不填也可以，首次上传时会自动创建私人文件夹 `GoodSir Payment Screenshots`，并在其下按交付号邮箱建立子文件夹。
   - 点击右上角 **部署 → 管理部署 → 编辑 → 新版本 → 部署**。
   - **首次启用收款截图上传时**，Google 会要求授权 Drive 权限，请使用表格所有者账号同意。截图保存在私人 Drive 文件夹中，查看时需登录有权限的 Google 账号。
2. **在 GitHub 仓库配置 Secret 并开启 GitHub Pages**
   - 进入仓库 **Settings → Secrets and variables → Actions → New repository secret**：
     - Name: `APPS_SCRIPT_URL`
     - Secret: 你的 Apps Script `/exec` 网址
   - 进入 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。
   - 推送代码到 `main` 分支（或在 Actions 页面点 Run workflow），约 1 分钟自动上线！

更新 Apps Script 后必须重新部署新版本，否则线上仍会运行旧脚本，Warranty Tier、收款截图、Pricing 与 Transactions 流水都不会生效。

## Pricing 官方销售定价

登录后，顶部栏 **Pricing** 按钮会只读拉取 Google Sheet 中名为 `Pricing` 的标签页。前端不写死价格；在表格里增改行后，点刷新即可看到最新内容。

- Apps Script 新增只读操作 `getPricing`，需要登录后的 Token（或本地服务端 `API_SECRET`）。
- 只读取 `Pricing` 标签页，不会读取或展示内部成本、KYC 打款或利润表。
- 更新 `Code.gs` 后必须重新部署新版本，否则 App 会提示需要重新部署。
- 本地 Node 模式没有真实 Pricing 表时，会返回结构相同的本地预览，便于调试界面。

## 本地开发与测试

```bash
npm start            # 启动本地 Node.js 服务（需先配置 .env）
npm run build:pages  # 本地构建静态 PWA 到 dist/
npm test             # 运行自动化测试
```

本地模式下，收款截图保存在 `data/screenshots/<buyer-email>/<plan>/`，文件名同样以 `YYYY-MM` 开头，并通过登录后的 `/uploads/screenshots/...` 查看。路径会做安全化处理，防止目录穿越。流水截图使用同一目录结构，文件名带类型后缀，例如 `YYYY-MM-upgrade_...`、`YYYY-MM-refund_...`。本地流水保存在 `data/transactions.json`。
