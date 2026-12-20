# ddaichat

一个部署在 Cloudflare 上的私人网页版 AI 对话应用。支持自定义任意 OpenAI 兼容模型（DeepSeek / ChatGPT / Google Gemini 等）与 Gemini 原生协议，具备密码保护、历史上下文、Auto 自动退避切换、流式输出和手机端适配。

## 功能

- **密码保护**：单密码登录，会话用 HMAC 签名 Cookie，30 天有效
- **历史记录**：会话列表 + 消息持久化到 D1，发送时自动携带最近 N 条上下文
- **Auto 自动退避**：按优先级依次尝试模型，遇到 429 / 限流 / 故障自动切换下一个；失败模型进入指数退避冷却（10s → 20s → 40s … 上限 10 分钟 + 随机抖动），冷却结束后自动恢复
- **双协议**：OpenAI 兼容（含 Google AI Studio 的 `/v1beta/openai/`）与 Gemini 原生 `streamGenerateContent`
- **自动获取模型**：填好接口地址和 Key，点一下即可拉取上游可用模型列表并直接选择，无需手填模型 ID
- **流式打字**：SSE 流式输出，首个 token 前失败可无缝切换模型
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

- **新增模型**：勾选多个模型（可「全选」/「清空」），点保存后一次性全部添加。每个模型的显示名称为「填写的显示名称 · 模型 ID」，优先级从填写的起点按勾选顺序自动递增（如 10、20、30、40），其余配置（接口、Key、上下文、温度等）共用。
- **编辑模型**：列表为单选，勾选后自动填入模型 ID，保存仍只更新当前模型。
- OpenAI 兼容接口：调用 `GET {base_url}/models`
- Gemini 原生：调用 `GET {base_url}/v1beta/models`

如果拉取失败（接口不支持列表、Key 无权限等），仍可手动填写模型 ID 走单条添加。

### Google Gemini（AI Studio，推荐）

在 [Google AI Studio](https://aistudio.google.com/apikey) 生成 API Key，然后在设置页点「填入 Gemini 兼容配置」，或直接填：

- **协议**：OpenAI 兼容
- **接口地址**：`https://generativelanguage.googleapis.com/v1beta/openai/`
- **模型 ID**：`gemini-2.5-flash`（或 `gemini-2.5-pro` 等）
- **API Key**：`AIza...`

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
- `app_meta`：初始化标记

## 说明

- 系统提示词保存在浏览器 localStorage，仅本机生效
- API Key 在设置页可明文回显（需登录），用于编辑
- 单密码模式适合个人/小圈子使用；如需多用户请自行扩展

## License

MIT
