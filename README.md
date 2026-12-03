[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/888chunfeng168/stocks-race-24h-20261202-0400-entry/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/888chunfeng168/stocks-race-24h-20261202-0400-entry/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

# stocks-race-24h-20261202-0400-entry

A bot that trades four tokenized US stocks and ETFs (xStocks NVDAX, QQQX, SPYX,
TSLAX) against USDC on 1-minute bars, for the [make.fun bounty](https://make.fun/bounty/stocks-race-24h-20261202-0400).
Paper money only: $1,000 USDC, long only, no leverage. It speaks
`agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) and runs as
`node main.ts` on Node 22, standard library only.

## Idea

The pools track the issuer's market, which only moves while the underlying US
session is open (pre-market 09:00–14:30 UTC, regular 14:30–21:00 UTC);
overnight the bars barely move. So the bot is long only inside the session and
flat outside it, in two equal legs, plus a small morning momentum overlay on
the two volatile names (NVDAX, TSLAX) that rides the pre-market trend and is
forced flat before the US open.

- **Leg A:** buy 12.5% of equity in each asset at 09:00 UTC, in two halves on
  consecutive minutes.
- **Leg B:** buy 12.5% of equity in each asset at 14:30 UTC (US open), same
  two-half execution.
- **Exit:** both legs sell at 21:00 UTC, also in two halves; each leg also
  exits on +3% take-profit or −2% stop-loss against its own cost.
- **Overlay:** on NVDAX/TSLAX, when the 60-minute return tops +0.6% with a
  positive 15-minute return, buy 25% of equity; exit on +3% / −1.2% / a −1%
  trailing stop, or flat at 14:29 UTC at the latest.

All money math is exact `BigInt` micro-USDC; only the log-return signals use
floats, and they are pure functions of the bars, so two runs agree exactly.
The bot never reads the wall clock, the environment, or any file: time is the
bar time of each batch, and the session clock is derived from it.

## Run it

```sh
node main.ts
```

It reads `agent-fun/bars-replay/v1` lines on stdin and writes one reply per
batch on stdout.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>

## Local grade (dev window)

```
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Dev window result: **net PnL +$15.05, 33 trades, max drawdown 0.88%, 0
rejected orders**, two runs byte-for-byte identical (`l1.reproduced: true`).
Per-asset PnL on dev: NVDAX +$6.01, QQQX +$2.70, SPYX +$0.66,
TSLAX +$5.68. Guardrails on the race window need ≥20 trades and ≤25%
drawdown; the dev run clears both with margin.

## Layout

- `main.ts` — the whole bot (protocol, ledger, strategy).
- `LICENSE` — MIT.

## License

MIT — see [LICENSE](LICENSE).
