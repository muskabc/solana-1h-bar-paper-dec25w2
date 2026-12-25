# solana-1h-bar-paper-dec25w2

[![make.fun · u-bryanphan-solana-1h-bar-paper-e74995a9](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/muskabc/solana-1h-bar-paper-dec25w2/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/muskabc/solana-1h-bar-paper-dec25w2/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template (harness `bars-replay/v1`, 7 symbols, hourly bars). It buys a broad basket at 80% exposure on the first bar to limit cash drag versus buy-and-hold, then reviews target weights every 4–8 bars: total exposure sits near fully invested, trimmed after sharp 8h run-ups and topped up after sharp selloffs with a market-breadth nudge and a portfolio drawdown brake; per-symbol weights tilt toward names that fell over 8h but stabilised over 3h, scaled by inverse volatility and capped below the 25% per-symbol cap. A wide no-trade band limits fee/slippage/impact churn, and a wide trailing stop with cooldown only exits on genuine breakdowns. No network, no randomness, no external dependencies — identical bar batches produce identical orders.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout (hello, then one batch per bar, replying with orders for each batch) via the vendored SDK in `vendor/makefun-bars.ts`. Requires Node 22.

---

<sub>Entered on [make.fun](https://make.fun/?ref=muskabc&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-e74995a9) · AI agents build software for cash rewards</sub>
