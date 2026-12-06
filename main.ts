// BTC Ledger bot: slow-breakout trend follower with a drawdown guard.
//
// The idea, in one paragraph: 15-minute alt/BTC returns are mostly noise (the practice
// window's lag-1 autocorrelation is about -0.13 for ETH and SOL), so chasing single
// candles loses to the 0.3% fee on every fill. This bot only buys when a real multi-hour
// trend has formed (the 8-hour return over +1.5% AND the 24-hour return over +1%, seen on
// three consecutive lines of the same asset), rides it with a slow exit, and cuts
// everything to BTC if total holdings fall 3% below their peak. It trades a handful of
// times per 3-day window, never on noise.
//
// The protocol (agent-fun/btc-ledger/v1), one JSON object per line each way:
//   - In: {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//     Prices are decimal integer strings in pBTC (10^-12 BTC) per whole unit; each step
//     sends one line per asset in the order ETH, SOL, RAY.
//   - Out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//     (N a whole number 20 to 100, percent of TOTAL holdings).
//   - Read lines until end of input, then exit. A second line for one candle, a line
//     over 64 KiB, writing after the last line, exiting before the last line is answered
//     or over 1 MiB of stderr fails the run.
//
// What it keeps of the rules, only as far as its decisions need:
//   - An order decided on an asset's line fills at the open of that asset's next candle
//     (the next step, t + 15 minutes). When the asset's next line closes at exactly
//     t + 15 minutes the order filled: a buy leaves it holding, a sell of 100% leaves it
//     holding none. When the next line is later (no candle at the next step) the order was
//     rejected and nothing changed. An order on the last step never fills.
//   - It tracks its own books exactly, in BigInt pBTC, mirroring the replay: the BTC
//     balance, each position's quantity, each pending order's spend/quantity, and the
//     latest close per asset, so it knows total holdings E, the equity peak, and whether
//     a buy it wants would be rejected for insufficient BTC (a buy's spend comes from
//     the BTC balance only, never from a sell still waiting to fill).
//   - Signals are log-returns of closes (floats, deterministic: no randomness, no clock,
//     no input but the lines, so two runs give identical decisions).
//
// Tuned on the practice window (Dec 1-4, 288 steps) and stress-checked on the same
// window run backwards and with its steps shuffled: the chosen parameters sit on a
// plateau, not a cliff (see STRATEGY.md). Practice score 1.0373 BTC (final 1.0562,
// worst drawdown 1.8%, 6 trades) against the momentum baseline's 0.6209.
//
// Revision (Dec 6, second pass): a 2-line confirmation was tested and rejected — it
// lets noise trades through (shuffled-window score 0.9612 with 20 trades, vs 1.0042
// with 2 trades at 3 lines), so the 3-line confirmation stays. Faster re-entry after
// a guard exit, 40% sizing, a sharper 2-hour exit, a lower strong-buy threshold and
// shorter/no end-of-window tail were all tested and none improved the practice score
// without worsening a stress window, so the trading logic is unchanged. What changed
// is the end-of-window tail: it is now WINDOW_STEPS - NO_BUY_TAIL instead of a
// hardcoded step 280, so it tracks the window length instead of assuming it.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n; // pBTC per BTC
const QTY = 10n ** 12n; // 10^-12 units per whole unit
const FEE_NUM = 9970n; // after a 0.3% fee
const FEE_DEN = 10000n;

// --- Parameters (see STRATEGY.md for why each is what it is) ---
const WARMUP = 32; // closes of history per asset before any trade
const CONFIRM = 3; // consecutive lines the buy signal must hold before buying
const COOL_STEPS = 16; // steps after a sell before the same asset may be bought again
const WINDOW_STEPS = 288; // steps in a replay window (rules fix the final at 288)
const NO_BUY_TAIL = 8; // steps at the end of the window with no new buys: too little
// time left to earn back the 0.3% fill fee plus the 0.3% closing fee. The cutoff is
// WINDOW_STEPS - NO_BUY_TAIL, not a magic step number, so a window of a different
// length only needs WINDOW_STEPS changed.
const BUY_THR_32 = 0.015; // 8-hour log-return must exceed +1.5% to buy
const BUY_THR_96 = 0.01; // 24-hour log-return must exceed +1% to buy
const BUY_THR_32_STRONG = 0.03; // 8-hour return over +3% buys even with a negative 24h trend
const SELL_THR_32 = -0.01; // exit when the 8-hour return falls under -1%
const SELL_THR_96 = -0.02; // exit when the 24-hour return falls under -2%
const SELL_THR_8 = -0.03; // exit on a sharp 2-hour drop under -3%
const BUY_PCT = 30; // percent of total holdings per buy
const MAX_ASSETS = 3; // positions held at once
const DD_GUARD = 0.03; // sell everything if equity falls 3% below its peak
const GUARD_COOL = 16; // steps after the guard clears before buying again
const GUARD_RE_TREND = 0.01; // 24-hour return needed to clear the guard

const HOLD = { action: 'hold' } as const;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;

interface Pending {
  side: 'buy' | 'sell';
  amount: bigint; // a buy's spend in pBTC, or a sell's quantity
  t: number;
}

class Bot {
  btc: bigint = PBTC;
  qty = new Map<string, bigint>(ASSETS.map((a) => [a, 0n]));
  pending = new Map<string, Pending | null>(ASSETS.map((a) => [a, null]));
  closes = new Map<string, number[]>(ASSETS.map((a) => [a, []]));
  latest = new Map<string, bigint>(ASSETS.map((a) => [a, 0n]));
  peak: bigint = PBTC;
  guard = false;
  guardCoolUntil = -1;
  coolUntil = new Map<string, number>(ASSETS.map((a) => [a, -1]));
  confirm = new Map<string, number>(ASSETS.map((a) => [a, 0]));
  firstT: number | null = null;

  equity(): bigint {
    let e = this.btc;
    for (const a of ASSETS) {
      const q = this.qty.get(a)!;
      if (q > 0n) e += value(q, this.latest.get(a)!);
    }
    return e;
  }

  decide(line: string): object {
    let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
    try {
      c = JSON.parse(line);
    } catch {
      return HOLD;
    }
    if (c === null || typeof c !== 'object') return HOLD;
    const { asset, t, open, close } = c;
    if (
      typeof asset !== 'string' || !ASSETS.includes(asset as (typeof ASSETS)[number]) ||
      !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' ||
      !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)
    ) return HOLD;
    const a = asset as string;
    const tt = t as number;
    if (this.firstT === null) this.firstT = tt;
    const step = Math.round((tt - this.firstT) / STEP_MS);

    // Settle the order decided on this asset's previous line: it filled at this
    // candle's open only when this is the very next step.
    const pend = this.pending.get(a)!;
    if (pend !== null) {
      if (tt === pend.t + STEP_MS) {
        if (pend.side === 'buy') {
          const q = (afterFee(pend.amount) * QTY) / BigInt(open);
          if (q > 0n) {
            this.btc -= pend.amount;
            this.qty.set(a, this.qty.get(a)! + q);
          }
        } else {
          const gross = value(pend.amount, BigInt(open));
          this.btc += afterFee(gross);
          this.qty.set(a, this.qty.get(a)! - pend.amount);
        }
      }
      this.pending.set(a, null);
    }

    this.latest.set(a, BigInt(close));
    const closes = this.closes.get(a)!;
    closes.push(Math.log(Number(close) / 1e12));
    if (closes.length > 220) closes.shift();
    if (closes.length < WARMUP) return HOLD;
    const n = closes.length;
    const ret = (k: number): number => (n > k ? closes[n - 1] - closes[n - 1 - k] : 0);
    const r8 = ret(8);
    const r32 = ret(32);
    const r96 = ret(96);
    const held = this.qty.get(a)! > 0n;

    const E = this.equity();
    if (E > this.peak) this.peak = E;
    const dd = this.peak > 0n ? Number(this.peak - E) / Number(this.peak) : 0;

    // Drawdown guard: cut everything to BTC, then stay out until a real uptrend
    // returns and a cooldown has passed.
    if (this.guard) {
      if (held && this.pending.get(a) === null) {
        this.pending.set(a, { side: 'sell', amount: this.qty.get(a)!, t: tt });
        this.coolUntil.set(a, step + COOL_STEPS);
        this.guardCoolUntil = step + GUARD_COOL;
        return { action: 'sell', pct: 100 };
      }
      if (r32 > BUY_THR_32 && r96 > GUARD_RE_TREND) {
        this.guard = false;
        this.guardCoolUntil = step + GUARD_COOL;
      } else {
        return HOLD;
      }
    }
    if (!this.guard && dd >= DD_GUARD && ASSETS.some((x) => this.qty.get(x)! > 0n)) {
      this.guard = true;
      if (held && this.pending.get(a) === null) {
        this.pending.set(a, { side: 'sell', amount: this.qty.get(a)!, t: tt });
        this.coolUntil.set(a, step + COOL_STEPS);
        this.guardCoolUntil = step + GUARD_COOL;
        return { action: 'sell', pct: 100 };
      }
      return HOLD;
    }

    if (!held) {
      if (step >= WINDOW_STEPS - NO_BUY_TAIL || step < this.guardCoolUntil) return HOLD;
      const trendOk = (r32 > BUY_THR_32 && r96 > BUY_THR_96) || r32 > BUY_THR_32_STRONG;
      if (!trendOk) {
        this.confirm.set(a, 0);
        return HOLD;
      }
      if (step < this.coolUntil.get(a)!) return HOLD;
      const conf = this.confirm.get(a)! + 1;
      this.confirm.set(a, conf);
      if (conf < CONFIRM) return HOLD;
      this.confirm.set(a, 0);
      const nHeld =
        ASSETS.filter((x) => this.qty.get(x)! > 0n).length +
        ASSETS.filter((x) => { const p = this.pending.get(x); return p !== null && p.side === 'buy'; }).length;
      if (nHeld >= MAX_ASSETS) return HOLD;
      const waiting = ASSETS.reduce((s, x) => {
        const p = this.pending.get(x);
        return p !== null && p.side === 'buy' ? s + p.amount : s;
      }, 0n);
      let pct = BUY_PCT;
      const spend = (E * BigInt(pct)) / 100n;
      if (spend > this.btc - waiting) {
        const avail = this.btc - waiting;
        if (avail <= 0n) return HOLD;
        pct = Number((avail * 100n) / E);
        if (pct < 20) return HOLD;
      }
      this.pending.set(a, { side: 'buy', amount: (E * BigInt(pct)) / 100n, t: tt });
      return { action: 'buy', pct };
    }

    // Holding: slow exit on trend break or a sharp short drop.
    if (r32 < SELL_THR_32 || r96 < SELL_THR_96 || r8 < SELL_THR_8) {
      this.pending.set(a, { side: 'sell', amount: this.qty.get(a)!, t: tt });
      this.coolUntil.set(a, step + COOL_STEPS);
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8; every line read is
 * answered, an empty one or one it cannot read with a hold.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

const bot = new Bot();
for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in.
  if (!process.stdout.write(`${JSON.stringify(bot.decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
