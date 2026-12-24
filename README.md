<h1><img src="docs/banner.png" alt="Captain" /></h1>

English · [简体中文](README.zh-CN.md) · [Русский](README.ru.md) · [Documentation](https://captain.udp.re)

**A scalable, modular and open-source captcha solving service.** One HTTP API solves reCAPTCHA v2, GeeTest v4 and Cloudflare challenges in real browsers, with the decision model you choose. It installs with one command and comes with a web panel.

## Install

**macOS and Linux**

```sh
curl -fsSL https://captain.udp.re/install.sh | sh
```

**Windows (PowerShell)**

```powershell
irm https://captain.udp.re/install.ps1 | iex
```

Have [Docker](https://docs.docker.com/get-started/get-docker/) running first. Then open a new terminal, run `captain start`, and follow the [quick start](#quick-start) to solve your first captcha.

## Web panel

<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/overview-dark.webp" /><img src="site/public/panel/overview-light.webp" alt="Overview page with the success count, runs over time and success by captcha" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/logs-dark.webp" /><img src="site/public/panel/logs-light.webp" alt="Logs page with one row per run" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/challenges-dark.webp" /><img src="site/public/panel/challenges-light.webp" alt="Challenges page with a switch and a model for each captcha type" width="49%" /></picture>
<picture><source media="(prefers-color-scheme: dark)" srcset="site/public/panel/models-dark.webp" /><img src="site/public/panel/models-light.webp" alt="Models page with the default model and a key field for each provider" width="49%" /></picture>

| Page | What you can do |
|---|---|
| Overview | See results, failure reasons, speed and cost |
| Logs | Read every finished run and filter by captcha and result |
| Challenges | Turn each captcha type on or off, and pick a model for it |
| Models | Save provider keys, load their model lists and set the default model |
| Proxy | Set and test the proxy for tasks that bring none of their own |
| API keys | Create and delete keys, and require one on this machine too |
| Account | Change the username and password |

The screenshots show sample data, not benchmark results. [More about the panel](https://captain.udp.re/guides/panel/)

## Why Captain

- **Many challenges, one API.** Every captcha type uses the same endpoint, queue and result format. Only the task fields differ.
- **Built to scale.** One setting controls how many captchas are solved at once. Tasks beyond that wait in a queue, and each one gets its own browser session and can use its own proxy.
- **Modular.** Each captcha is a separate module behind one small interface. Turn off the ones you do not need, or add your own.
- **Configurable.** Pick a model for each captcha, set proxies and create API keys in the panel, without a restart. Concurrency, timeouts and solver settings are environment variables.
- **Measurable.** Every run is logged with its result, reason, duration and model cost.
- **Yours to run.** Captain is self-hosted and licensed under Apache-2.0.

## Supported challenges

| Captcha | Service | Accepted by the server | Median | Model cost per 1,000 |
|---|---|:-:|:-:|:-:|
| <img src="site/public/logos/recaptcha.svg" alt="" width="20" height="20" /> reCAPTCHA v2 image grids | `recaptcha-v2` | 48 of 50 | 15.9 s | $0.055 |
| <img src="site/public/logos/geetest.png" alt="" width="20" height="20" /> GeeTest v4 slide | `geetest-v4-slider` | 48 of 50 | 12.3 s | $0.027 |
| <img src="site/public/logos/cloudflare.svg" alt="" width="20" height="20" /> Cloudflare challenge | `cloudflare` | 3 of 3 | 9.8 s | No model |

reCAPTCHA and GeeTest ran on public demo pages with `d1.3-ultra`, 10 at a time in Docker, with one residential proxy per task. Cloudflare is only a first check: three tasks in a row on one public demo page, without a proxy. Another service, `geetest-v4-slider-analysis`, works from a saved image without a browser.

## Quick start

You need [Docker](https://docs.docker.com/get-started/get-docker/), installed and running, and an [OpenRouter](https://openrouter.ai/settings/keys) key.

### 1. Install

Run the [install command](#install) for your system. The installer puts Captain in `~/.captain` and builds a Docker image of about 3 GB, which takes a few minutes. The `captain` command runs on Node.js, which is downloaded if you do not have version 22 or newer. At the end you get a username and password for the panel, shown only once.

### 2. Start it

Open a new terminal and run:

```sh
captain start
```

| Address | What it is |
|---|---|
| http://127.0.0.1:8787/panel/ | The web panel |
| http://127.0.0.1:8787/v1 | The HTTP API |
| http://127.0.0.1:6080/vnc.html | A live view of the browsers |

All three are reachable only from your machine.

### 3. Add your model key

Sign in to the panel and save your OpenRouter key on the **Models** page. `liquid/d1.3` is the default model.

### 4. Solve a captcha

This solves GeeTest's public demo. In a second terminal, on macOS and Linux:

```sh
curl -s -X POST 'http://127.0.0.1:8787/v1/tasks?wait=60' \
  -H 'content-type: application/json' \
  -d '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

In PowerShell:

```powershell
Invoke-RestMethod -Method Post 'http://127.0.0.1:8787/v1/tasks?wait=60' `
  -ContentType 'application/json' `
  -Body '{"type":"geetest-v4-slider","captchaId":"54088bb07d2df3c46b79f80300b0abbe","domain":"gt4.geetest.com"}'
```

The answer looks like this, with your token in it:

```json
{ "id": "tsk_…", "status": "success", "token": "…", "estimatedCost": 0.00003, "latency": 12300 }
```

If `status` is `pending`, the task is still running: ask again at `/v1/tasks/<id>`. For `fail` or `error`, see [Troubleshooting](https://captain.udp.re/guides/troubleshooting/).

## API

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/v1/tasks` | Create a task. `?wait=60` holds the request until it finishes, for up to 120 seconds |
| `GET` | `/v1/tasks/:id` | Read its status and result |
| `DELETE` | `/v1/tasks/:id` | Cancel it while it is queued |
| `GET` | `/v1/runs/:id` | Read the full record of a finished task |
| `POST` | `/v1/verify` | Check a reCAPTCHA token against the target |
| `GET` | `/v1/stats` | Totals over past runs |
| `GET` | `/v1/health` | Check that the server is up |

`type` picks the service, and each service has its own fields:

| `type` | Required fields | Token |
|---|---|---|
| [`recaptcha-v2`](https://captain.udp.re/captchas/recaptcha-v2/) | `siteKey`, `domain` | The reCAPTCHA response |
| [`geetest-v4-slider`](https://captain.udp.re/captchas/geetest-v4-slider/) | `captchaId`, `domain` | JSON with the values GeeTest checks |
| [`cloudflare`](https://captain.udp.re/captchas/cloudflare/) | `url` | The `cf_clearance` cookie value |

All three also take a `proxy`. The first two take a `verifyEndpoint`, where Captain checks the token with the target before it answers. [API reference](https://captain.udp.re/guides/api/)

## Models

Captain works with decision models that accept images, through OpenRouter, Liquid's API or [open weights on your machine](https://captain.udp.re/guides/models/#run-open-weights-locally). In the panel, the model list loads from the provider, and each captcha can use its own model.

These are the best results from 25 live reCAPTCHA tasks per model on OpenRouter:

| Model | Accepted | Cost per 1,000 |
|---|:-:|:-:|
| `liquid/d1.3` | 25 of 25 | $0.044 |
| `liquid/d1.3-ultra` | 25 of 25 | $0.11 |
| `cloudflare/clef-flash` | 24 of 25 | $0.15 |
| `typesafe/jev-1.14` | 24 of 25 | $0.33 |

[All model results](https://captain.udp.re/models/)

## Scale it

Captain solves one captcha at a time until you raise the limit. Add this line to `~/.captain/.env`, then restart Captain:

```ini
CAPTAIN_BROWSER_CONCURRENCY=10
```

The browser sessions share one Chromium, and further tasks wait in the queue for up to 5 minutes. The benchmarks above ran 10 tasks at a time in one container. Lower the number if the machine runs short of memory or CPU.

To grow past one machine, run Captain on several and spread new tasks between them. Each one keeps its own queue and results, so read a task from the machine that created it.

## Commands

| Command | What it does |
|---|---|
| `captain start` | Runs the API |
| `captain password` | Sets a new random panel password |
| `captain update` | Installs the latest version |
| `captain autoupdate off` | Stops automatic updates, which are on by default. `on` turns them back on |
| `captain version` | Shows the installed version |

While it runs, Captain checks for updates every 6 hours and restarts only after 10 idle minutes. Each update builds a new image, and your settings and run records are kept.

Settings go in `~/.captain/.env`. [Configuration](https://captain.udp.re/guides/configuration/) lists them all.

To remove Captain, delete its `captain-app` images in Docker and the `~/.captain` folder, and take `~/.captain/bin` out of your `PATH`.

## Run from this repository

### With Docker Compose

Create a `.env` file in your copy of the repository:

```ini
# Any long random string, for example from: openssl rand -hex 24
CAPTAIN_API_TOKEN=...

OPENROUTER_API_KEY=sk-or-...
CAPTAIN_MODEL_URL=https://openrouter.ai
CAPTAIN_MODEL=liquid/d1.3
```

Then build and start the container:

```sh
npm run install:service
```

Requests need the header `Authorization: Bearer <token>`. The panel sign-in is in `docker compose logs solver`. [Docker Compose guide](https://captain.udp.re/start/docker/)

### With Node.js

You need Node.js 22 or newer. Use the same `.env` file, where `CAPTAIN_API_TOKEN` is optional:

```sh
npm install
npx patchright install chromium
npm run build:panel
npm run build
node --env-file=.env dist/apps/api.js
```

## Development

| Folder | Contents |
|---|---|
| `src/core/` | Queue, HTTP API, browser, proxy and model client |
| `src/services/` | One module per captcha |
| `src/apps/` | API server and command-line tools |
| `panel/` | Web panel |
| `model/` | Server for open weights |
| `site/` | Documentation and installers |

```sh
npm run check
npm run build
node --test "dist/**/*.test.js"
```

The tests need neither a browser nor a model key.

To support another captcha, write a module with an id, an input schema and a `run()` function, then list it in `src/services/index.ts`. The queue, API, logs and panel pick it up from there. [Contributing](https://captain.udp.re/project/contributing/) has the steps, and explains how to benchmark a model.

## Documentation

- [How it works](https://captain.udp.re/start/how-it-works/)
- [Security](https://captain.udp.re/guides/security/): read this before you expose the API
- [Troubleshooting](https://captain.udp.re/guides/troubleshooting/)
- [Benchmarks](https://captain.udp.re/project/benchmarks/): how Captain was measured
- [Lab log](docs/results.md): every measurement, including the failures

## Limits

- Only public demo pages were tested. Other sites may be stricter.
- Captchas start refusing an address after repeated attempts. On reCAPTCHA that took 9 to 17.
- Tasks are kept in memory, so a restart loses them.

## Responsible use

Captchas protect sites from abuse. Run Captain only on systems you own, systems you have permission to test, or demo pages that vendors publish for testing.

## License

[Apache-2.0](LICENSE). Model weights are not included and have their own licenses.
