# ddaichat

一个部署在 Cloudflare 上的私人网页版 AI 对话应用。支持自定义任意 OpenAI 兼容模型（DeepSeek / ChatGPT / Google Gemini 等）与 Gemini 原生协议，具备密码保护、历史上下文、Auto 自动退避切换、流式输出和手机端适配。

## 功能

- **密码保护**：单密码登录，会话用 HMAC 签名 Cookie，30 天有效；同一 IP 15 分钟内失败 10 次后临时限制登录 15 分钟（D1 计数）
- **历史记录**：会话列表 + 消息持久化到 D1，发送时自动携带最近 N 条上下文
- **Auto 自动退避**：按优先级依次尝试模型，遇到 429 / 限流 / 故障自动切换下一个；每个模型按自己的 `max_context` 裁剪上下文后再发送；失败模型进入指数退避冷却（10s → 20s → 40s … 上限 10 分钟 + 随机抖动），冷却结束后自动恢复
- **状态可见**：模型设置页每张卡片显示 `第 N 顺位`（Auto 实际调用顺序）、可用/冷却中/已禁用徽标、冷却截止时间与剩余倒计时、连续失败次数、最近一次错误原因；聊天页模型下拉框同步标注冷却剩余时间（冷却中的模型不可手动选择），冷却到期自动恢复可用；若手动选中的模型进入冷却会自动切回 Auto 并提示；切换模型时聊天区实时显示「模型 A 调用失败（原因），正在切换到模型 B…」，回答落款标注已跳过的模型。编辑保存或重新启用模型（改了地址/模型/Key）会立即清除旧的失败与冷却状态
- **双协议**：OpenAI 兼容（含 Google AI Studio 的 `.../v1beta/openai/`、Cloudflare AI Gateway 的 `/compat`）与 Gemini 原生 `streamGenerateContent`（含 AI Gateway 的 `.../google-ai-studio`）
- **自动获取模型**：填好接口地址和 Key，点一下即可拉取上游可用模型列表并直接选择，无需手填模型 ID；兼容 AI Gateway，必要时自动回退到 Google 官方列表
- **失败重试**：回复失败（网络中断、全部模型调用失败、输出中断等）时，失败消息下方出现「重试」按钮；点击后复用已保存的原提问重新请求，不会在历史和上下文中重复插入同一条提问
- **流式打字**：SSE 流式输出，首个 token 前失败可无缝切换模型；可随时点「停止生成」保留已输出内容；Markdown 节流渲染避免长回复卡顿
- **自由滚动**：流式输出时若上滑查看历史，不会被自动拉回底部；离开底部时右下角浮出「回到底部」按钮，点击平滑滚回最新回复，回到底部后自动隐藏
- **等待/退避进度可见**（精简 3 行）：发送后助手消息处实时显示「等待「模型B」响应 · 第 2/3 个 · 已等 12 秒（本模型 3 秒）」、「顺序：模型A（HTTP 429 quota） → 模型B → 模型C」、「跳过：模型D（冷却剩 1:30）、模型E（已禁用）」；切换瞬间显示「「模型A」失败（原因）→ 切到「模型B」… · 已等 N 秒」，开始输出后自动清理
- **超时策略**：首段响应 60 秒超时、流式相邻数据块 30 秒空闲超时（每收到数据即重置）、非流式 180 秒；不限制整条回复的总时长
- **密钥安全**：模型 API Key 用 AES-GCM 加密后存入 D1，不落明文
- **手机适配**：响应式布局，侧栏抽屉，触摸友好

## 架构

| 层 | 技术 |
|---|---|
| 前端 | 原生 HTML/CSS/JS（无构建步骤） |
| 后端 | Cloudflare Pages Functions（Workers 运行时） |
| 数据库 | Cloudflare D1（SQLite） |
| 部署 | Cloudflare Pages，绑定 GitHub 自动部署 |

## 部署（Cloudflare Dashboard + GitHub 自动部署）

### 1. 创建 D1 数据库

在 Cloudflare Dashboard → **Workers & Pages → D1** → 创建数据库，名称 `ddaichat-db`。

创建后复制数据库 ID，填入 `wrangler.toml` 的 `database_id`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "ddaichat-db"
database_id = "填你的数据库ID"
```

> 表结构会在首次登录时自动创建，无需手动执行 `schema.sql`。

### 2. 绑定 GitHub 仓库

Dashboard → **Workers & Pages → Create → Pages → Connect to Git**，选择本仓库。

- Framework preset：**None**
- Build command：**留空**（纯静态，无构建）
- Build output directory：`public`
- **Deploy command：不要填 / 保持默认**。Pages 的 GitHub 集成会自动部署静态资源与 Functions，不需要也不应该手动执行 `npx wrangler deploy`。

> ⚠️ 常见错误：如果构建日志出现 `Executing user deploy command: npx wrangler deploy` 并报 `Missing entry-point to Worker script`，说明项目被建成了 **Workers** 或填写了 Deploy command。请删除该项目，重新用 **Pages → Connect to Git** 创建，不填 Deploy command。本项目是 Pages 结构（`public/` + `functions/`），不是 Worker 脚本项目。

### 3. 配置 Secret（环境变量）

在 Pages 项目 → **Settings → Environment variables** 添加：

| 变量名 | 说明 | 示例 |
|---|---|---|
| `APP_PASSWORD` | 登录密码 | 一个强密码 |
| `APP_SECRET` | 签名与加密密钥 | 一串长随机字符串（如 `openssl rand -hex 32` 生成） |

> 两个变量都要添加到 **Production** 和 **Preview** 环境。`APP_SECRET` 请妥善保存，更换后已加密的 API Key 将无法解密。

### 4. 绑定域名

Pages 项目 → **Settings → Custom domains** → 添加你已经拥有的域名，按提示完成 DNS 验证。

### 5. 完成

访问你的域名，用 `APP_PASSWORD` 登录，进入「模型设置」添加模型即可。

## 添加模型示例

### 自动获取模型列表（推荐）

添加模型时，填好**接口地址**和 **API Key** 后，点「**获取模型列表**」，应用会调用上游接口拉取可用模型，列出复选框供你勾选，**支持多选、一次性批量添加**。

- **新增模型**：勾选多个模型（可「全选」/「清空」），点保存后一次性全部添加。每个模型的显示名称为「填写的显示名称 · 模型 ID」，优先级从填写的起点按勾选顺序自动递增（如 10、20、30、40），其余配置（接口、Key、上下文等）共用。模型温度不再单独设置，统一使用上游官方默认值，避免影响推理质量或与部分模型不兼容。
- **编辑模型**：列表为单选，勾选后自动填入模型 ID，保存仍只更新当前模型。
- OpenAI 兼容接口：调用 `GET {base_url}/models`
- Gemini 原生：依次尝试 `GET {base_url}/v1beta/models`、`{base_url}/v1/models`，并同时兼容 `x-goog-api-key` 与 `Authorization: Bearer` 两种认证（适配第三方中转）
- Cloudflare AI Gateway：自动识别 `gateway.ai.cloudflare.com` 地址；`/google-ai-studio` 优先请求 `.../v1beta/openai/models`（GET 不带 `Content-Type`），再试 `v1beta` / `v1` 原生列表；`/compat` 先探测 `.../compat/v1/models`；若 Key 是 `AIza` 开头的 Google Key，最后自动回退到 Google 官方列表（只取模型名录，对话仍走你的网关）
- 返回结构兼容 OpenAI `data[].id`、Gemini `models[].name`，以及网关包装的 `result[]` / `result.data[]` 等嵌套形态

如果拉取失败，提示会带上尝试过的地址与上游返回的错误；仍可手动填写模型 ID 走单条添加。

### Google Gemini（AI Studio，推荐）

在 [Google AI Studio](https://aistudio.google.com/apikey) 生成 API Key，然后在设置页点「填入 Gemini 兼容配置」，或直接填：

- **协议**：OpenAI 兼容
- **接口地址**：`https://generativelanguage.googleapis.com/v1beta/openai/`
- **模型 ID**：`gemini-2.5-flash`（或 `gemini-2.5-pro` 等）
- **API Key**：`AIza...`

### 通过 Cloudflare AI Gateway 中转（Google AI Studio）

两种接法都支持：

**方式 A：网关透传 Gemini 原生协议（推荐）**

- **协议**：Google Gemini 原生
- **接口地址**：`https://gateway.ai.cloudflare.com/v1/<账号ID>/<网关名>/google-ai-studio`（不用带 `/v1beta`，代码会自动补）
- **模型 ID**：`gemini-2.5-flash`
- **API Key**：Google AI Studio 的 `AIza...`

**方式 B：网关统一接口（OpenAI 兼容）**

- **协议**：OpenAI 兼容
- **接口地址**：`https://gateway.ai.cloudflare.com/v1/<账号ID>/<网关名>/compat`
- **模型 ID**：`google-ai-studio/gemini-2.5-flash`（要带 `提供商/` 前缀）
- **API Key**：对应厂商 Key（Google 即 `AIza...`）

说明：

- `/compat` 统一接口本身不提供模型列表，点「获取模型列表」时若 Key 为 `AIza...` 会自动改为从 Google 官方拉取模型名录，否则提示手动填写模型 ID；这不影响对话走网关
- 网关若开启了 **Authenticated Gateway** 或 **BYOK / Unified Billing**（需要 `cf-aig-authorization` 或把 Cloudflare Token 当 Key），当前版本只支持单个 Key 字段，暂不直接支持；请使用未认证网关 + 厂商 Key
- 若列表拉取失败，错误提示会列出实际请求的地址和 HTTP 状态，方便排查

### DeepSeek

- **协议**：OpenAI 兼容
- **接口地址**：`https://api.deepseek.com/v1`
- **模型 ID**：`deepseek-chat`
- **API Key**：你的 DeepSeek Key

### OpenAI / ChatGPT

- **协议**：OpenAI 兼容
- **接口地址**：`https://api.openai.com/v1`
- **模型 ID**：`gpt-4o-mini`（等）
- **API Key**：`sk-...`

### Auto 模式

模型按**优先级**数字从小到大尝试。把质量最高/最稳定的模型优先级设为最小（如 10），备用模型依次设大（20、30…）。Auto 模式下会自动退避切换，无需手动换模型。

## 本地开发

```bash
npm install
npx wrangler d1 create ddaichat-db   # 生成本地 D1 配置
npx wrangler d1 execute ddaichat-db --local --file=./schema.sql
```

创建 `.dev.vars` 文件（不提交）：

```
APP_PASSWORD=你的密码
APP_SECRET=一串长随机字符串
```

```bash
npm run dev      # http://localhost:8788
```

## 数据表

- `models`：模型配置（含加密后的 key、优先级、冷却状态）
- `conversations`：会话
- `messages`：消息（含实际使用的模型名）
- `login_attempts`：登录失败计数与临时封禁（按 IP）
- `app_meta`：初始化标记与结构版本

## 说明

- 系统提示词保存在浏览器 localStorage，仅本机生效
- API Key 用 AES-GCM 加密存入 D1，模型列表接口不返回明文；编辑时 Key 留空表示不修改
- 登录防爆破基于 D1 按 IP 计数：15 分钟内失败 10 次后限制登录 15 分钟（第 10 次失败即返回 429）
- 单密码模式适合个人/小圈子使用；如需多用户请自行扩展

## License

MIT
