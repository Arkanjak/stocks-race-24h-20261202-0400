# stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/Arkanjak/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/Arkanjak/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A paper-trading bot for the make.fun bounty
[stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400):
it trades four tokenized US stocks and ETFs on Solana (NVDAX, QQQX, SPYX,
TSLAX) minute by minute against 1,000 USDC of paper money. Nothing is traded
for real.

## How it runs

`main.ts` (Node 22, standard library only) speaks the
`agent-fun/bars-replay/v1` protocol: newline-delimited JSON on stdin/stdout —
one `hello`, then one `batch` per minute, each answered with exactly one
`reply` echoing its `seq`, then `done`. Orders decided on a batch fill at the
next bar's open. The bot is deterministic and self-contained: it reads no
files, no clock and no environment, so two executions on the same data produce
the same orders.

## Strategy

Long only, at most three symbols held at once, every position capped at 50% of
equity:

- **Trend sleeve** — buy a symbol that closes above its highest close of the
  prior 240 bars, above its 120-bar EMA, with a positive 60-bar return. The
  position is built in four stages (16/12/11/9 percent of equity); later
  stages only fill in while the close keeps confirming the entry. Exits: a
  110 bps trailing stop from the peak close since entry, a 480-bar time stop,
  and two partial profit takes (+90 bps and +160 bps versus average cost,
  30 percent of the position each).
- **Laggard sleeve** — buy a symbol whose 60-bar return trails the
  four-symbol average by at least 50 bps while its close stays above its
  120-bar EMA. Small size (9 percent of equity); exits on +45 bps, -70 bps,
  120 bars, or when the lag closes to -10 bps.
- No new entries after bar 1395 of the window or while equity sits more than
  10 percent below its peak. Buys respect the cash on hand; sell proceeds
  never fund a buy in the same reply.

## Local dev grade

Graded locally with the kit's `grade-local` on the published dev window:
net PnL +7.328406 USDC, 28 trades, max drawdown 0.63%, guardrails met.

## License

MIT — see [LICENSE](LICENSE).
