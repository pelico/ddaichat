# ddaichat

部署在 Cloudflare Pages + D1 上的私人 AI 对话应用。支持任意 OpenAI 兼容模型（DeepSeek / OpenAI / Google Gemini 等）与 Gemini 原生协议，带密码保护、历史上下文、Auto 故障切换、流式输出与手机端适配。

## 功能

- **密码保护**：单密码登录，HMAC 签名 Cookie 30 天有效；同一 IP 15 分钟内失败 10 次临时限制 15 分钟（D1 原子计数，并发无法绕过）；修改 `APP_PASSWORD` 后旧会话立即失效
- **历史与上下文**：会话与消息存 D1，发送时按模型的 `max_context` 携带最近 N 条
- **Auto 自动退避**：按优先级依次尝试模型，遇到 429 / 限流 / 故障自动切换；失败模型指数退避冷却（10s → 20s → … 上限 10 分钟 + 抖动），冷却结束自动恢复；设置页与下拉框实时显示顺位、冷却倒计时与最近错误
- **双协议**：OpenAI 兼容（含 Google AI Studio `/v1beta/openai/`、Cloudflare AI Gateway `/compat`）与 Gemini 原生 `streamGenerateContent`（含 AI Gateway `/google-ai-studio`）
- **自动获取模型列表**：填好接口地址和 Key 可拉取上游模型并多选批量添加
- **流式与超时**：SSE 输出，首段 60s / 空闲 30s / 非流式 180s 超时；上游未返回完成标记（OpenAI `[DONE]` 或 `finish_reason`、Gemini `finishReason`）视为中断，不当作正常回答保存
- **停止生成与重试**：点停止会中止上游请求，并把已输出内容保存进会话；失败消息可「重试」最后一条提问，不会重复插入历史
- **安全**：API Key 用 AES-GCM 加密存 D1；修改模型接口地址时必须重新输入 Key；前端脚本（marked / DOMPurify）自托管并带 SRI 与 CSP；模型输出中的外链图片不自动加载

## 部署（Cloudflare Pages + GitHub）

1. **创建 D1 数据库**：Dashboard → Workers & Pages → D1，名称 `ddaichat-db`，把数据库 ID 填入 `wrangler.toml` 的 `database_id`。表结构在首次登录时自动创建，无需手动执行 `schema.sql`。
2. **绑定仓库**：Workers & Pages → Create → Pages → Connect to Git 选择本仓库。Framework preset 选 None，Build command 留空，Build output directory 填 `public`，**不要填 Deploy command**（否则会报 `Missing entry-point to Worker script`）。
3. **配置环境变量**（Production 和 Preview 都要加）：

   | 变量名 | 说明 |
   |---|---|
   | `APP_PASSWORD` | 登录密码 |
   | `APP_SECRET` | 长随机字符串（如 `openssl rand -hex 32`），用于签名与加密；更换后已保存的 API Key 需重新填写 |

4. **绑定域名**：Settings → Custom domains 添加自己的域名。
5. 访问域名登录，在「模型设置」添加模型。

### 常见模型配置

| 服务 | 协议 | 接口地址 | 模型 ID 示例 |
|---|---|---|---|
| Google AI Studio | OpenAI 兼容 | `https://generativelanguage.googleapis.com/v1beta/openai/` | `gemini-2.5-flash` |
| DeepSeek | OpenAI 兼容 | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenAI | OpenAI 兼容 | `https://api.openai.com/v1` | `gpt-4o-mini` |
| AI Gateway 透传 Gemini | Gemini 原生 | `https://gateway.ai.cloudflare.com/v1/<账号>/<网关>/google-ai-studio` | `gemini-2.5-flash` |
| AI Gateway 统一接口 | OpenAI 兼容 | `https://gateway.ai.cloudflare.com/v1/<账号>/<网关>/compat` | `google-ai-studio/gemini-2.5-flash` |

- Auto 模式按模型优先级数字从小到大尝试，主模型设小（如 10）、备用依次增大。
- AI Gateway 若开启 Authenticated Gateway / BYOK，当前只支持单个 Key 字段，建议用未认证网关 + 厂商 Key。
- 接口地址填好后可点「获取模型列表」自动拉取，失败会显示实际请求地址与错误原因。

## 本地开发与测试

```bash
npm install
npm run dev        # wrangler pages dev，默认 http://localhost:8788
npm run typecheck  # tsc --noEmit
npm test           # 单元测试（node:test + node:sqlite 模拟 D1）
```

本地需创建 `.dev.vars`（不提交）：

```
APP_PASSWORD=你的密码
APP_SECRET=一串长随机字符串
```

## 数据表

`models`（模型配置与冷却状态）、`conversations`、`messages`、`login_attempts`（按 IP 的登录失败计数）、`app_meta`。

## 说明

- 系统提示词保存在浏览器 localStorage，仅本机生效。
- 模型列表接口不返回明文 Key；编辑模型时 Key 留空表示不修改，但修改接口地址必须重填 Key。
- 从旧版本升级：会话签名密钥改为由 `APP_SECRET` + `APP_PASSWORD` 派生，升级后需重新登录一次；修改 `APP_PASSWORD` 也会让已有会话失效，但不会影响已保存的 API Key。

## License

MIT
