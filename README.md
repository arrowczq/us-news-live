# 美股一线 · 实时新闻 + 客观走势研判

一个移动端 H5 应用：聚合 17 个一手/权威美股新闻源，自动更新，并对每条新闻做**事件层面的方向推演**（不采信媒体观点）。

## 在线地址

部署在 Render（免费档），固定入口见仓库右侧 Environment / 或部署时输出的 `https://*.onrender.com`。

## 本地运行

```bash
node app.mjs          # http://127.0.0.1:8899
node start.mjs        # 本地服务 + serveo 公网隧道（自动重连）
```

零依赖，需要 Node 18+（用到全局 fetch）。

## 目录

| 文件 | 作用 |
| --- | --- |
| `app.mjs` | 抓取、去重、打分、研判、SSE、HTTP API、静态服务 |
| `public/index.html` | 前端单页（移动端优先，深色金融终端风） |
| `start.mjs` | 本地一键启动 + 隧道自动重连 |
| `Dockerfile` | 云端构建（Node 22 alpine） |
| `.github/workflows/keepalive.yml` | 每 10 分钟 ping 一次，避免 Render 免费实例休眠 |

## 研判口径

新闻 → 约 40 类可定价事件（利率、通胀、就业、关税、并购、财报、指引、FDA、停牌、回购、指数纳入等）→ 带方向的传导链 → 净方向与强度；否定/澄清自动翻转或剔除；消息后用标普/纳指实际走势校准。输出仅作信息参考，不构成投资建议。

## 部署

Render 免费 Web Service（Docker），`/api/health` 作为健康检查；`PORT` 环境变量由平台注入。
