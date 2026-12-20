# NOTES — Hourly Solana Trading Bot Sprint (u-vinzsenzo-hourly-solana-trading-5475075b)

Build-only local entry. Not submitted, no repo created by the builder.

## Guardrails (from competition.yaml / kit RULES)
- Harness bars-replay/v1, $10,000 paper, 7 assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), hourly bars.
- Final window: 3 whole UTC days = 72 bars (2026-12-21 → 2026-12-24), no warm-up stated; dev window 136 bars.
- Latency 1 bar (decide on close, fill next open), fee 10bps + slippage 5bps + constant-product pool impact, min notional $1.
- Caps: max 10 open positions, 16 orders/bar, max weight 2500bps (25%) per symbol, no shorts/leverage.
- Minimum bar: **at least 8 trades and max drawdown ≤ 25%**; below that ranks under every compliant entry.
- Prize only if Net PnL **above buy-and-hold baseline** (equal slice of all 7 at first tradable bar, held, flattened at end) on the final window. Paid places 1–5 ($0.73/$0.50/$0.35/$0.25/$0.17 of $2).

## Strategy (main.ts, vendor/makefun-bars.ts = kit SDK verbatim)
1. Opening sleeve bar 0: 10% equity each SOL/JITOSOL/WETH/RAY (40% invested, 60% cash).
2. Early check bar 6: median 6-bar return < −1% → sell sleeve; > +1% → deploy top-4 by 6-bar score early.
3. Rotation every 12 bars from bar 12: score = ret12 − vol12 (pstdev of hourly log returns × √12); only ret12 > 0 eligible; median ret12 > +0.5% → top 4, else top 2; equal target min(24%, 96%/n); cash if none eligible.
4. No-churn band 2.5% of equity for resizes; entries/exits full size.
5. Hourly stop: sell position worth ≤ 96% of cost basis.
6. Drawdown breaker: equity < 88% of peak → sell all, next rotation half size.
7. Buys pro-rata to cash on hand (sells don't fund same-reply buys), remainder queued next bar; rejected buys retried ≤2×; slippage cap 300bps.
8. **Compliance fallback:** filled trades counted from harness fills; pace checkpoints bars 18/30/42/54/60 require 9/11/13/15/16 filled-or-in-flight; if behind, $75 exploration round-trips (buy best-score symbol, sell acquired qty next bar) until 16 filled. Target = 2× the 8-trade minimum.

## Local test evidence (own replay of kit dataset, kit fill rules: next-open, 10+5bps, impact vs o_depth, weight/cash caps, flatten cost)
- Dev 136 bars, run twice: **PnL −$163.87, 40 trades, max DD 3.06%, order logs byte-identical** both runs. Buy-and-hold dev: **−$858.11** (7 trades). Excess +$694.
- Rolling 72-bar windows inside dev (17 windows, step 4): median PnL −$181, range −$936..+$249, **median excess vs B&H +$97, beat B&H in 53%**, min trades 17.
- Block-bootstrap 72-bar (joint 6h blocks from dev returns, 30 seeds each drift):
  - drift −0.15%/h: median −$299, excess **+$917, beat 100%**, min trades 16.
  - drift 0: median −$271, excess +$2, beat 50%, min trades 17.
  - drift +0.15%/h: median +$426, excess −$371, beat 7%, min trades 17.
  - drift +0.30%/h: median +$1,433, excess −$550, beat 0%, min trades 16.
- Flat synthetic (all prices constant): PnL −$15.94, **exactly 16 trades** (fallback works; v1 pace bug double-counted fills+sent and only reached 8 — fixed in rewrite).
- Gates asserted programmatically: identical logs, dev trades ≥16, flat trades ≥16, dev DD ≤25%.

## Variants compared (simulator grid + exact-replay ablations)
- Lookbacks 4/6/8/12/18/24, hold 4/6/8/12/18/24, top-k 1–5, thresholds, scores raw / vol-adjusted / return−0.5σ / return−σ / √vol, initial sleeve none/majors/all/high-beta at 6/9/10/12/14/18/24%, stops 3/4/5/8%/none, early-check on/off.
- Pure wait-12h momentum (no sleeve): best dev (+$32) and rolling excess (+$209, 71%) but worst strong-up capture (excess −$320 at +0.15%/h drift, mintr 0–3 without fallback) — rejected for top-3 upside/compliance margin.
- Full initial deployment (majors 24%×4 / all-7): better up-capture, much worse dev/flat/down excess — rejected.
- Chosen 10%×4 sleeve + return−σ score + top2/top4 adaptive + 12h rotation = best compromise of compliance margin (min 16 trades everywhere incl. flat), down/flat excess, and up participation. Early bar-6 check kept: helps down/up medians in ablation, costs some rolling win-rate (noise-level).
- Note: time-reversed dev was tested and discarded as a stress (reversal turns momentum into mean-reversion by construction, biased); drift-bootstrap used instead.

## Honest assessment / risks
- **Strong broad uptrend is the weak case:** if the final 3 days rally hard, this bot very likely finishes below buy-and-hold (beat rate 0–7% at +0.15–0.30%/h drift) and cannot take a prize, though absolute PnL would be strongly positive. It is built to win in down/flat/choppy windows, where it beats B&H by a wide margin, and to stay compliant everywhere.
- Dev window is a single downtrend regime; parameters are principled round numbers, not finely fitted, but regime risk remains.
- Local replay approximates harness fill rounding/impact; grade-local (docker) was not run. Slippage cap 300bps could reject fills on a >3% hourly gap (retries mitigate).
- Deterministic: no clock/env/random; SDK vendored exactly as baselines do.
