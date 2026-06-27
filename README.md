# auto-operation

本地自动运营控制台，用于小红书极简食谱账号的评论候选发现、AI 评论草稿生成和人工审核辅助。

## 使用方式

```bash
cd auto-operation
npm install
npm run start
```

打开：

```text
http://localhost:8787
```

## 功能

- 优先抓取小红书首页推荐内容。
- 首页没有足够候选时自动刷新。
- 可配置 OpenAI-compatible API Key、Base URL 和 Model。
- 读取笔记详情后生成贴合帖子内容的评论草稿。
- 默认过滤硬广词，不生成下载、私信、主页、链接等营销话术。
- 每小时最多辅助处理 10 条。
- 只辅助填入评论框，不自动点击发送，发送前必须人工确认。

## 环境变量

```bash
XHS_COMMENT_WEB_PORT=8787
XHS_USER_DATA_DIR=/private/tmp/xiaohongshu-playwright-profile
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4.1-mini
```

AI Key 可以在网页里填写，也可以用服务运行期间的内存配置。请不要把 Key 提交到 Git。
