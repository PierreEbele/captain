<h1><img src="docs/banner.png" alt="Captain" /></h1>

[English](README.md) · 简体中文 · [Русский](README.ru.md) · [文档](https://captain.udp.re/zh-cn/)

**可扩展、模块化的开源验证码求解服务。** 通过一个 HTTP API，在真实浏览器中求解 reCAPTCHA v2、GeeTest v4 和 Cloudflare 质询，决策模型由你选择。一条命令即可安装，并自带 Web 面板。

## 安装

**macOS 和 Linux**

```sh
curl -fsSL https://captain.udp.re/install.sh | sh
```

**Windows（PowerShell）**

```powershell
irm https://captain.udp.re/install.ps1 | iex
```

请先启动 [Docker](https://docs.docker.com/get-started/get-docker/)。安装后打开新的终端，运行 `captain start`，再按照[快速开始](#快速开始)求解第一个验证码。

## Web 面板

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/overview-dark.webp" /><img src="site/public/panel/overview-light.webp" alt="Overview 页面：成功次数、运行趋势和各验证码的成功率" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/logs-dark.webp" /><img src="site/public/panel/logs-light.webp" alt="Logs 页面：每次运行一行" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/challenges-dark.webp" /><img src="site/public/panel/challenges-light.webp" alt="Challenges 页面：每种验证码的开关和模型" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/models-dark.webp" /><img src="site/public/panel/models-light.webp" alt="Models 页面：默认模型和每个提供商的密钥" width="49%" /></picture>

| 页面 | 功能 |
|---|---|
| Overview | 查看结果、失败原因、速度和成本 |
| Logs | 查看每次已完成的运行，按验证码和结果筛选 |
| Challenges | 开关每种验证码，并为其选择模型 |
| Models | 保存提供商密钥，加载模型列表，设置默认模型 |
| Proxy | 设置并测试代理，供未自带代理的任务使用 |
| API keys | 创建和删除密钥，也可要求本机请求携带密钥 |
| Account | 修改用户名和密码 |

截图使用示例数据，不是基准测试结果。[进一步了解面板](https://captain.udp.re/zh-cn/guides/panel/)

## 为什么选择 Captain

- **多种验证码，一个 API。** 所有验证码类型共用同一个接口、队列和结果格式，只有任务字段不同。
- **为扩展而设计。** 一项设置即可控制同时求解的数量，超出的任务进入队列。每个任务都有独立的浏览器会话，并可使用自己的代理。
- **模块化。** 每种验证码都是独立模块，共用一个精简的接口。可以关闭不需要的模块，也可以添加自己的模块。
- **可配置。** 在面板中为每种验证码选择模型、设置代理、创建 API 密钥，无需重启。并发数、超时和求解参数通过环境变量设置。
- **可衡量。** 每次运行都会记录结果、原因、耗时和模型成本。
- **由你掌控。** Captain 自行部署，采用 Apache-2.0 许可证。

## 支持的验证码

| 验证码 | 服务 | 服务器接受 | 中位耗时 | 每千次模型成本 |
|---|---|:-:|:-:|:-:|
| <img src="site/public/logos/recaptcha.svg" alt="" width="20" height="20" /> reCAPTCHA v2 图片网格 | `recaptcha-v2` | 48/50 | 15.9 s | $0.055 |
| <img src="site/public/logos/geetest.png" alt="" width="20" height="20" /> GeeTest v4 滑块 | `geetest-v4-slider` | 48/50 | 12.3 s | $0.027 |
| <img src="site/public/logos/cloudflare.svg" alt="" width="20" height="20" /> Cloudflare 质询 | `cloudflare` | 3/3 | 9.8 s | 不使用模型 |

reCAPTCHA 和 GeeTest 使用 `d1.3-ultra`，在公开演示页面上测试，Docker 中 10 个并发，每个任务使用一个住宅代理。Cloudflare 只是一次小规模测试：在一个公开演示页面上依次运行三个任务，未使用代理。另一个服务 `geetest-v4-slider-analysis` 直接分析保存的图片，不需要浏览器。

## 快速开始

你需要已安装并正在运行的 [Docker](https://docs.docker.com/get-started/get-docker/)，以及一个 [OpenRouter](https://openrouter.ai/settings/keys) 密钥。

### 1. 安装

运行适合你系统的[安装命令](#安装)。安装程序把 Captain 安装到 `~/.captain`，并构建约 3 GB 的 Docker 镜像，需要几分钟。`captain` 命令依赖 Node.js，如果没有 22 或更新版本，会自动下载。安装结束时会显示面板的用户名和密码，只显示一次。

### 2. 启动

打开新的终端并运行：

```sh
captain start
```

| 地址 | 内容 |
|---|---|
| http://127.0.0.1:8787/panel/ | Web 面板 |
| http://127.0.0.1:8787/v1 | HTTP API |
| http://127.0.0.1:6080/vnc.html | 浏览器实时画面 |

这三个地址都只能从本机访问。

### 3. 添加模型密钥

登录面板，在 **Models** 页面保存 OpenRouter 密钥。默认模型是 `liquid/d1.3`。

### 4. 求解验证码

下面的任务求解 GeeTest 的公开演示。在另一个终端中运行，macOS 和 Linux：

```sh
curl -s -X POST 'http://127.0.0.1:8787/v1/tasks?wait=60' \
  -H 'content-type: application/json' \
  -d '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

PowerShell：

```powershell
Invoke-RestMethod -Method Post 'http://127.0.0.1:8787/v1/tasks?wait=60' `
  -ContentType 'application/json' `
  -Body '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

返回结果如下，其中包含你的 token：

```json
{ "id": "tsk_…", "status": "success", "token": "…", "estimatedCost": 0.00003, "latency": 12300 }
```

如果 `status` 是 `pending`，说明任务仍在运行，请稍后查询 `/v1/tasks/<id>`。如果是 `fail` 或 `error`，请参阅[故障排查](https://captain.udp.re/zh-cn/guides/troubleshooting/)。

## API

| 方法 | 路径 | 用途 |
|---|---|---|
| `POST` | `/v1/tasks` | 创建任务。`?wait=60` 会等待任务完成，最多 120 秒 |
| `GET` | `/v1/tasks/:id` | 查询状态和结果 |
| `DELETE` | `/v1/tasks/:id` | 取消排队中的任务 |
| `GET` | `/v1/runs/:id` | 读取已完成任务的完整记录 |
| `POST` | `/v1/verify` | 向目标站点校验 reCAPTCHA token |
| `GET` | `/v1/stats` | 历史运行的汇总 |
| `GET` | `/v1/health` | 检查服务是否在运行 |

`type` 选择服务，每个服务有自己的字段：

| `type` | 必填字段 | token |
|---|---|---|
| [`recaptcha-v2`](https://captain.udp.re/zh-cn/captchas/recaptcha-v2/) | `siteKey`、`domain` | reCAPTCHA 响应 |
| [`geetest-v4-slider`](https://captain.udp.re/zh-cn/captchas/geetest-v4-slider/) | `captchaId`、`domain` | 包含 GeeTest 校验所需值的 JSON |
| [`cloudflare`](https://captain.udp.re/zh-cn/captchas/cloudflare/) | `url` | `cf_clearance` cookie 的值 |

三者都支持 `proxy`。前两者还支持 `verifyEndpoint`：Captain 会先向目标站点校验 token，再返回结果。[API 参考](https://captain.udp.re/zh-cn/guides/api/)

## 模型

Captain 支持能接收图片的决策模型，可通过 OpenRouter、Liquid API 或[本机上的开放权重](https://captain.udp.re/zh-cn/guides/models/#在本机运行开放权重)使用。面板会从提供商加载模型列表，每种验证码都可以使用不同的模型。

以下是 OpenRouter 上每个模型 25 次 reCAPTCHA 实时测试中的最佳结果：

| 模型 | 服务器接受 | 每千次成本 |
|---|:-:|:-:|
| `liquid/d1.3` | 25/25 | $0.044 |
| `liquid/d1.3-ultra` | 25/25 | $0.11 |
| `cloudflare/clef-flash` | 24/25 | $0.15 |
| `typesafe/jev-1.14` | 24/25 | $0.33 |

[全部模型测试结果](https://captain.udp.re/zh-cn/models/)

## 扩展

默认情况下，Captain 一次求解一个验证码。要提高上限，请在 `~/.captain/.env` 中加入下面这一行，然后重启 Captain：

```ini
CAPTAIN_BROWSER_CONCURRENCY=10
```

所有浏览器会话共用一个 Chromium，其余任务在队列中最多等待 5 分钟。上面的基准测试在一个容器中同时运行 10 个任务。如果内存或 CPU 不足，请调低这个数字。

单台机器不够用时，可以在多台机器上运行 Captain，并把新任务分配给它们。每台机器有各自的队列和结果，因此要向创建任务的那台机器查询结果。

## 命令

| 命令 | 作用 |
|---|---|
| `captain start` | 运行 API |
| `captain password` | 重新生成随机的面板密码 |
| `captain update` | 安装最新版本 |
| `captain autoupdate off` | 关闭自动更新（默认开启），用 `on` 重新开启 |
| `captain version` | 显示已安装的版本 |

运行期间，Captain 每 6 小时检查一次更新，并且只在空闲 10 分钟后重启。每次更新都会构建新镜像，设置和运行记录会保留。

设置写在 `~/.captain/.env` 中，全部选项见[配置](https://captain.udp.re/zh-cn/guides/configuration/)。

要移除 Captain，请在 Docker 中删除 `captain-app` 镜像，删除 `~/.captain` 文件夹，并从 `PATH` 中去掉 `~/.captain/bin`。

## 从本仓库运行

### 使用 Docker Compose

在仓库副本中创建 `.env` 文件：

```ini
# 任意足够长的随机字符串，例如 openssl rand -hex 24 的输出
CAPTAIN_API_TOKEN=...

OPENROUTER_API_KEY=sk-or-...
CAPTAIN_MODEL_URL=https://openrouter.ai
CAPTAIN_MODEL=liquid/d1.3
```

然后构建并启动容器：

```sh
npm run install:service
```

请求需要带上 `Authorization: Bearer <token>`。面板的登录信息可用 `docker compose logs solver` 查看。[Docker Compose 指南](https://captain.udp.re/zh-cn/start/docker/)

### 使用 Node.js

需要 Node.js 22 或更新版本。使用同样的 `.env` 文件，其中 `CAPTAIN_API_TOKEN` 可以省略：

```sh
npm install
npx patchright install chromium
npm run build:panel
npm run build
node --env-file=.env dist/apps/api.js
```

## 开发

| 目录 | 内容 |
|---|---|
| `src/core/` | 队列、HTTP API、浏览器、代理和模型客户端 |
| `src/services/` | 每种验证码一个模块 |
| `src/apps/` | API 服务器和命令行工具 |
| `panel/` | Web 面板 |
| `model/` | 开放权重的模型服务器 |
| `site/` | 文档和安装程序 |

```sh
npm run check
npm run build
node --test "dist/**/*.test.js"
```

测试不需要浏览器或模型密钥。

要支持新的验证码，只需编写一个包含 id、输入 schema 和 `run()` 函数的模块，并在 `src/services/index.ts` 中列出。队列、API、日志和面板会自动使用它。具体步骤和模型测试方法见[参与贡献](https://captain.udp.re/zh-cn/project/contributing/)。

## 文档

- [工作原理](https://captain.udp.re/zh-cn/start/how-it-works/)
- [安全](https://captain.udp.re/zh-cn/guides/security/)：对外开放 API 之前必读
- [故障排查](https://captain.udp.re/zh-cn/guides/troubleshooting/)
- [基准测试](https://captain.udp.re/zh-cn/project/benchmarks/)：测量方法
- [实验日志](docs/results.md)（英文）：所有测量结果，包括失败情况

## 限制

- 只在公开演示页面上测试过，其他站点可能更严格。
- 同一地址反复尝试后，验证码会拒绝出题。在 reCAPTCHA 上，这发生在 9 到 17 次之后。
- 任务只保存在内存中，重启后会丢失。

## 负责任地使用

验证码保护站点免受滥用。只能在你拥有的系统、获准测试的系统，或厂商为测试而公开的演示页面上运行 Captain。

## 许可证

[Apache-2.0](LICENSE)。模型权重不包含在内，并有各自的许可证。
