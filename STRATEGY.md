# Regime-Scaled Core-Tilt Hourly Bot

Deterministic, long-only, paper-money bot for the make.fun `solana-bars-1h`
replay (`agent-fun/bars-replay/v1`): hourly bars for FARTCOIN, JITOSOL, POPCAT,
RAY, SOL, WETH and WIF against USDC, $10,000 starting capital, orders decided
on one bar filling at the next bar's open. The goal is to beat equal-weight
buy-and-hold on the unseen 72-hour final window while meeting the guardrails
(at least 8 trades, max drawdown at most 25%).

## Design

The edge sought is exposure control, not direction prediction:

1. **Probe entry.** With no warm-up history, the first tradable bar buys an
   equal-weight basket of every priced symbol at 40% gross exposure, so the
   bot participates from hour one without committing the whole account before
   any regime signal exists. With 12+ warm-up bars it skips the probe and goes
   straight to a regime target.
2. **Regime-scaled gross exposure** (first recomputed at bar 8, then every
   12 bars). Exposure follows the median symbol's trend (log return scaled to
   a 12h equivalent), market breadth (share of symbols with a positive score)
   and median volatility (a vol-targeting scale-down when hourly vol exceeds
   ~0.8%). It is clamped to 10%–97%: mostly cash in a clear downtrend, near
   fully invested in a broad uptrend, so the bot can beat buy-and-hold in both
   directions instead of only defending.
3. **Core-plus-tilt allocation.** 65% of the target is an inverse-volatility
   core over the whole universe, each name's core weight mildly scaled by its
   score so persistent losers shrink. The other 35% tilts to the top 4 symbols
   by volatility-adjusted multi-horizon momentum (6/12/24h return z-scores,
   with an incumbent bonus for hysteresis). New tilt entries need a score
   above 0.15; incumbents are kept above −0.3. If no name has positive
   momentum, only a small (≤30%) defensive core is held. Per-symbol weight is
   capped at 24% — under the harness 25% cap — with excess redistributed.
4. **Risk guardrails, checked hourly.**
   - Trailing stop: exit if a name falls `max(6%, 5 × hourly vol)` below its
     peak close since entry; hard stop at −7% versus average cost. Either
     stop puts the symbol in a 10-bar re-entry cooldown.
   - Daily-loss halt: −3.5% equity versus the UTC day start flattens the book
     and halts new buys for the rest of the day; trading resumes the next day
     at 60% exposure.
   - Drawdown brake: equity drawdown past −9% halves exposure at rebalances;
     past −16% flattens and halts, protecting the 25% guardrail.
5. **Execution hygiene.** Sells are sent before buys (sell proceeds never fund
   same-bar buys); a 3.5%-of-equity no-trade band limits churn and fees; buys
   respect available cash, the weight cap and a pool-impact budget (scaled
   down above ~50 bps estimated impact); slippage is capped at 250 bps; a
   late-window check forces a tighter-band refresh if fills are below the
   8-trade minimum. No shorts, no leverage, no keys, no network, no clock /
   environment / randomness — the UTC day is derived from the bar timestamp,
   so both grading runs produce identical action logs.

Parameters are round, structural choices (probe size, 12-bar cadence, 65/35
core/tilt, stop widths in volatility units), not fitted to the dev window;
the dev window is a downtrend, which flatters any defensive design, so the
exposure rule is deliberately symmetric enough to stay invested in a rally.

## Dev-window results (honest)

Graded locally with the kit's `grade-local` (process driver, bot run twice,
action logs reproduced) on the published 136-bar dev window, against the
house buy-and-hold baseline graded the same way:

| Metric | This bot | Buy-and-hold |
| --- | ---: | ---: |
| Net PnL | **−$621.39** | −$869.34 |
| Return | −6.21% | −8.69% |
| Margin over buy-and-hold | **+$247.95** | — |
| Trades | 46 | 7 |
| Max drawdown | 6.92% | 10.92% |
| Fees paid | $37.10 | $19.14 |
| Average exposure | 43.1% | 99.3% |
| Rejected orders | 0 | 0 |
| Guardrails (≥8 trades, ≤25% DD) | compliant | trades not met |

Both lose money on this window — it is a broad sell-off (every symbol down
3%–15%) — but regime scaling kept average exposure at 43%, so the bot lost
about 29% less than buy-and-hold with a materially smaller drawdown. That is
evidence the defense works; it is not evidence about the unseen final window,
where a strong rally would test the other side (near-full exposure plus the
momentum tilt versus buy-and-hold's head start).

## Usage

The entrypoint is `main.ts` at the repository root; it imports the vendored
SDK at `vendor/makefun-bars.ts` (byte-identical copy of the kit's
`sdk/makefun-bars.ts`). It runs on Node 22.18+ with no dependencies:

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout
```

To reproduce the dev score with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <repository> --driver docker
```

Paper money only: the bot places no real orders and reads no credentials,
environment variables or files.

Validated locally before submission.
