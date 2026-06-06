# 差评猎手 ReviewHunter

从 App Store 差评中挖掘产品机会。输入应用 ID → 自动抓取差评 → AI 聚类分析 → 输出可做的产品。

## 两种模式

| 模式 | 适用场景 |
|------|---------|
| **自动抓取** | 输入 App Store 应用 ID，自动从 RSS 抓取评论 |
| **手动粘贴** | 从任何平台（小红书/微信/Google Play）复制差评，粘贴分析 |

## 技术栈

- 前端：单页 HTML/CSS/JS（暗色主题）
- API 代理：Vercel Edge Function
- AI 分析：Claude API (claude-sonnet-4-6)

## 部署

1. 把项目导入 Vercel
2. 无需额外配置（无环境变量依赖，用户在前端输入自己的 API Key）
3. 访问 Vercel 域名即可使用

## 使用

1. 在页面顶部输入你的 Anthropic API Key（仅保存在浏览器本地）
2. 输入 App Store 应用 ID 或粘贴链接
3. 点击分析，等待 15-30 秒
4. 获得：痛点地图 + 产品机会清单 + 优先级建议
