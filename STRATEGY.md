# STRATEGY.md — BTC Ledger bot

## The market in one paragraph

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting with
1.0 BTC of paper money. Every trade fills at the *next* candle's open and pays a
0.3% fee, and every trade must be at least 20% of total holdings. The score is
`final BTC × (1 − worst drawdown)`, so a deep drawdown hurts exactly as much as
losing the same fraction of the final balance. An entry with no filled trade ranks
below every entry that traded.

## What the data says

On the practice window (Dec 1–4, 288 steps) all three alts rose 7–10% against BTC,
but almost all of it came on the last day (ETH +9.7%, SOL +9.4%, RAY +11.7% on
Dec 3; the first two days were flat). 15-minute returns are mostly noise — the
lag-1 autocorrelation is about −0.13 for ETH and −0.16 for SOL, i.e. single candles
slightly *mean-revert* — and the three assets move together (pairwise correlations
0.49–0.78). The shipped momentum baseline, which buys after every up candle and
sells after every down candle, scores **0.6209** on the practice window: it is
whipsawed 440 times and finishes at 0.788 BTC.

## How the bot decides

**1. Wait for a real trend.** It keeps each asset's log-closes and buys only when
the 8-hour return is over +1.5% **and** the 24-hour return is over +1%, with the
signal holding for 3 consecutive lines of that asset (confirmation). A violent
8-hour move over +3% may buy even with a negative 24-hour trend (a sharp recovery
after a crash). No trade is taken before 32 closes of history exist, and no new
buy is taken in the last 8 steps of the window (too little time left to earn back
the fee).

**2. Size modestly, diversify a little.** Each buy is 30% of total holdings, up to
3 positions at once. 30% keeps the portfolio's drawdown inside the guard band
during normal volatility (bigger sizes were tested and whipsawed the guard).

**3. Ride with a slow exit.** While holding, it sells everything only when the
8-hour return falls under −1%, the 24-hour return under −2%, or the 2-hour return
under −3%. After any sell, that asset may not be bought again for 16 steps (4h),
which kills re-entry whipsaw.

**4. Drawdown guard.** It tracks total holdings (BTC balance + positions at their
latest closes) against their peak, in exact integer pBTC. If holdings fall 3%
below the peak, it sells every position to BTC and stays out until the 8-hour
return is again over +1.5% with the 24-hour return over +1%, plus a 16-step
cooldown. The guard is crash insurance: it never fired on the practice window.

**5. Books kept exactly.** The bot mirrors the replay's arithmetic in BigInt: BTC
balance, each position's quantity, each pending order (fills happen at the next
candle's open, so an order decided now only changes holdings when the asset's
next line arrives), and the latest close per asset. A buy is capped so its spend
never exceeds the BTC balance left after buys already waiting to fill, so it is
never rejected for insufficient funds.

## What it does not do

- No single-candle chasing (that is the baseline's losing behaviour).
- No dip-buying, no volatility scaling, no partial sells: each was tested and
  either never triggered or did not help on the practice window.
- No randomness, no clock, no network: every decision is a pure function of the
  lines seen, so two runs give identical decisions.

## Measured results (practice window, exact replay of the kit's grader logic)

| Entry | Final BTC | Worst drawdown | Score | Trades |
|---|---|---|---|---|
| This bot | 1.0562 | 1.8% | **1.0373** | 6 |
| Momentum baseline | 0.7880 | 21.2% | 0.6209 | 440 |
| Hold (never trades) | 1.0000 | 0.0% | 1.0000 | 0 |

The 6 trades: one small false-breakout buy/sell in the chop (about breakeven),
then ETH + RAY bought into the Dec 3 rally and held to near the end.

## Second pass (Dec 6 revision)

A 2-line confirmation was tested as a way to enter trends earlier and rejected:
it lets noise trades through — on the shuffled stress window the score falls to
0.9612 with 20 trades (vs 1.0042 with 2 trades at 3 lines), and the practice
score also slips to 1.0321. Faster re-entry after a guard exit, 40% sizing, a
sharper 2-hour exit (−2%), a lower strong-buy threshold (+2.5%) and a shorter or
removed end-of-window tail were all tested the same way; none improved the
practice score without worsening a stress window. So the trading logic is
unchanged. What changed is the end-of-window tail: it is now expressed as
`WINDOW_STEPS − NO_BUY_TAIL` (288 − 8) instead of a hardcoded step 280, so it
tracks the window length rather than assuming it. Practice and stress scores
after the change are byte-identical to before (1.0373 / 0.9915 / 1.0042).

## Robustness (why the parameters are not overfit)

The same parameters were run on two stress windows built from the practice data:
the window played backwards (a sharp decline first, then chop) scores **0.9915**,
and the window with its steps shuffled (pure noise, no trend to catch) scores
**1.0042** — the bot stays nearly flat when there is nothing to catch. Loosening
the buy threshold to +0.8% collapses the score to 0.78 on the real window, which
is why the thresholds are set where they are (+1.5% / +1%); across +1.0% to
+2.0% the score stays in 1.03–1.04, so the choice sits on a plateau, not a cliff.

## Risks

- The final window (Dec 11–14) is a different 3 days. If it trends down, the bot
  should stay mostly in BTC and score near 1.0; if it rallies like the practice
  window, it should catch the bulk of the move. A flat, choppy window costs a
  little in false-breakout fees (the chop half of the practice window cost ~1%).
- The score's drawdown factor means one bad held position can cost more than its
  own loss; that is what the 3% guard is for, but a fast crash inside one 15-minute
  candle can still open below the guard before the bot can act.
