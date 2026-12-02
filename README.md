# btc-race-24h-20261201-1800 — Emberline

[![make.fun · btc-race-24h-20261201-1800](https://make.fun/badge/btc-race-24h-20261201-1800.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![rank](https://make.fun/badge/btc-race-24h-20261201-1800/akhmadfitriyanramadhan23-wq/btc-race-24h-20261201-1800/rank.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)
[![reward](https://make.fun/badge/btc-race-24h-20261201-1800/akhmadfitriyanramadhan23-wq/btc-race-24h-20261201-1800/reward.svg)](https://make.fun/bounty/btc-race-24h-20261201-1800?utm_source=github&utm_medium=readme&utm_campaign=btc-race-24h-20261201-1800)

**Emberline** trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars for the make.fun 24-hour BTC race: $1,000 of paper money, long only, fills at the next minute's open, 4 bps fee + 2 bps modelled slippage + pool price impact per fill. It is built to clear the dev gate (net PnL above $0 on the frozen dev window) and then to bank PnL on the live race window, whatever BTC does over those 24 hours.

## Strategy — a core trend sleeve plus a dip ladder

One position, two sleeves, each with its own job:

- **Core trend sleeve ($300).** The trend is confirmed only when the close sits 30 bps above its 120-bar EMA; then a $300 core is bought and held. It is cut only when the close falls 100 bps below its own entry price — a confirmed uptrend is ridden, not churned. After a cut it can re-enter if the trend confirms again. In the dev window the core is what captures the window's +2.9% drift instead of sitting it out.
- **Dip-ladder sleeve (up to 4 × $150).** Rung *k* opens when the close dips 8·(*k*+1) bps below the 12-bar EMA, so the deeper the dip, the more rungs are in — the first rung at −8 bps, the fourth only at −32 bps. Each rung exits at +50 bps from its own fill, stops at −60 bps, or ages out after 400 bars, so capital turns over even when a dip keeps drifting sideways. Small rungs keep each fill's pool impact near 2–3 bps; a full-size $1,000 fill at one open would pay ~14 bps of impact alone, more than the edge a dip offers.

## Risk and cost discipline

- **Costs:** every buy is a fixed $150 or $300 (far above the $1 minimum notional), every sell is a whole rung or the whole core, so no order is ever refused as dust. `max_slippage_bps` is 150 (1.5%) on every order — wide enough for any 1-minute move in the dev data, tight enough to refuse a fill that jumped away from the close it was decided on.
- **Cash discipline:** a sell's proceeds never fund a buy of the same reply, so a buy is only sent with cash actually on hand, and at most one buy per reply. A rung is only opened when the dip threshold for the next rung is met *and* the cash for it is there.
- **End-of-window discipline:** no new position is opened in the final 10 bars and nothing is sent on the final batch at all — its orders would be rejected (`after_end`) and the harness flattens every position at the end anyway.
- **Drawdown:** max drawdown on the dev window is 1.02%, far inside the 25% guardrail, with 48% average exposure — the bot is in the market about half the time, never all-in on a single idea.
- **Determinism:** every decision is integer (`bigint`) arithmetic on the closes the harness sent — integer EMAs, cross-multiplied comparisons, no clock, no environment, no randomness. Two grade-local runs reproduce byte for byte (see below).

## Dev-window results (grade-local, frozen 24h dev window, 1,440 bars)

- Net PnL: **+16.29 USDC** (return 1.63%) — clears the dev gate with margin
- Trades: **64** (0 rejected)
- Win rate: 50.0%
- Max drawdown: **1.02%**
- Fees paid: 4.21 USDC
- Average exposure: 48.5%
- Action log: deterministic — two grade-local runs reproduced byte for byte (`action_log_sha256` identical across runs; the kit's own L1 double-run also reports `reproduced: true`)

For comparison, on the same window buy-and-hold makes +$28.67 but only by being 100% exposed for 24 hours, and a dip ladder on its own makes +$10.88. Emberline's core-plus-ladder sits between them on PnL while keeping drawdown near 1% and staying positive on both halves of the dev window in offline checks.

## Files

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's `sdk/makefun-bars.ts` protocol shim
- `README.md`, `LICENSE` (MIT), `.makefun/owner.json`

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` on stdin/stdout: one JSON line per 1-minute bar in, exactly one reply per batch out. Grade it locally from the unpacked kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/this/repo --driver process
```
