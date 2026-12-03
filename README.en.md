# Quota Pacer · dsh-quota-pacer

English · [中文](README.md)

A DSH plugin that puts OpenCode Go's 5-hour, weekly and monthly quotas next to elapsed time, so you can see whether current usage will hit the limit before the window resets. It supports OpenCode Go and the DeepSeek official API.

Percentages and reset times come from the official usage endpoint; the plugin doesn't re-price tokens. Version 0.2.0, tested on DSH 0.2.2-rc.5.

![Sidebar card](docs/sidebar.png)

## Features

- Three windows: 5 hours, this week, this month. Each shows used %, elapsed time %, pace and projected end-of-window usage.
- Pace = used % ÷ elapsed %. Above the threshold it turns red and reports an estimated time to the limit plus a slowdown suggestion.
- A permanent card at the bottom left: DeepSeek peak/off-peak state, balance, today's spend, and three Go progress rows. The white tick marks elapsed time.
- DeepSeek prepaid budgets: set separate spend limits for 5 hours, this week and this month, in USD or CNY.
- Peak hours: weekdays 09:00–12:00 and 14:00–18:00 Beijing time. Everything else, weekends and Chinese public holidays are off-peak. DeepSeek official is half price off-peak; Go is 2× during peak.
- Four card themes, default Forest. CNY by default; USD and the exchange rate are configurable.
- The pacing view and settings use one sheet per provider.

![Full panel](docs/panel.png)

## Install

Requires DSH 0.2.2-rc.5 or newer.

```bash
git clone https://github.com/huihui308/dsh-quota-pacer.git
```

In DSH Web: Plugins → Add plugin, enter the local absolute path to the repo (or the Git URL), then enable it. Open **Quota Pacer** from the sidebar.

Credentials, either one:

- OpenCode Go: `OPENCODE_GO_API_KEY`, or the local `opencode auth login` session.
- DeepSeek official: `DEEPSEEK_API_KEY`.

The first query sends a 1-token request to read the plan tier and allowance multiplier. Disable **auto probe** in settings if you don't want that request.

## Settings

Each provider has its own sheet:

- OpenCode Go: windows, plan tier, primary model, amount toggle.
- DeepSeek official: balance, locally metered spend, 5-hour / weekly / monthly budgets and budget currency (USD / CNY).
- Appearance and amounts: card theme, display currency, exchange rate.
- Refresh and alerts: refresh interval, fast/limit thresholds.

Config file: `$DSH_HOME/quota-pacer/config.json`.

## How amounts are counted

OpenCode Go normalizes quota percentages by each model's monthly allowance. DeepSeek V4.1 Flash has a $100 allowance on Go, $200 on Go Plus and $105 on Go Teams.

Go charges `allowance`, not the token list price. On Go Plus, the observed `allowance` was about 1.2× `list_cost`. The plugin shows plan consumption as official percentage × window allowance, and puts the list price on the same today row.

DeepSeek balance comes from the official balance endpoint. Today/month spend is metered by the plugin from local session logs: each `provider:model` call is priced from `/v1/models` (Go, including peak multipliers) or a built-in official price table. cost-meter is no longer required. Amounts default to CNY; Go allowances stay in USD.

Prepaid budgets are estimated from call timestamps in local session logs: 5 hours is a rolling window, the week is the calendar week and the month is the calendar month. Set 0 to disable a window. Budgets can be entered in USD or CNY; the card converts them to the display currency and exchange rate.

## Data sources

| Data | Source |
| --- | --- |
| 5h / weekly / monthly percentages and reset times | `https://opencode.ai/zen/go/v1/usage` |
| Model prices, peak multipliers, monthly allowances | `https://opencode.ai/zen/go/v1/models` |
| DeepSeek balance | `https://api.deepseek.com/user/balance` |
| Local spend | `$DSH_HOME/sessions/**/session[.vN].jsonl[.zstd]` (read-only, computed from usage events) |
| Spend cache | `$DSH_HOME/quota-pacer/usage.json` (cursors and per-day aggregates) |

## Limits

- Official percentages are integers, so amount reconciliation has a ±0.5% granularity.
- The first run backfills historical session logs in slices (about 1–2 seconds per refresh, usually done within a minute or two). Today's numbers are available immediately; week/month totals converge as the backfill completes.
- Providers without a built-in price (such as Xiaomi token plans) count calls but contribute 0 cost, tracked in `unpricedCalls`.
- With mixed models, amounts are normalized against the primary model's monthly allowance, not split per model.
- The 5-hour window is treated as the official fixed 5-hour block.
- Public holidays are handled as weekends by default. Add dates under `sources.*.holidays` if needed.

## Development

```bash
npm test
```

- `host.js`: routes, config, data fetching.
- `lib/pacing.js`: pacing math.
- `lib/peak.js`: peak/off-peak schedule.
- `client.js`: panel, sidebar card, settings.

`master` is the stable branch; `develop` is for development.

## License

MIT
