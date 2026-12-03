// Session-hold + morning-momentum bot for the stocks race.
// Trades four tokenized US stocks/ETFs (NVDAX, QQQX, SPYX, TSLAX) against USDC
// on 1-minute bars, agent-fun/bars-replay/v1, standard library only.
//
// Idea (from the dev window's own structure, not from any single price level):
// the pools track the issuer's market, which only moves while the underlying
// US session is open (pre-market 09:00-14:30 UTC, regular 14:30-21:00 UTC);
// overnight the bars barely move. So the bot is long only inside the session
// and flat outside it, in two equal legs, plus a small morning momentum
// overlay on the two volatile names (NVDAX, TSLAX) that rides the pre-market
// trend and is forced flat before the US open.
//
//   Leg A: buy 12.5% of equity in each asset at 09:00 UTC, in two halves on
//   consecutive minutes; Leg B: the same at 14:30 UTC (US open). Both legs
//   sell at 21:00 UTC, also in two halves; each leg also exits on +3%
//   take-profit or -2% stop-loss against its own cost.
//   Overlay: on NVDAX/TSLAX, when the 60-minute return tops +0.6% with a
//   positive 15-minute return, buy 25% of equity; exit on +3% / -1.2% / a
//   -1% trailing stop, or flat at 14:29 UTC at the latest.
//
// All money math is exact BigInt micro-USDC; only the log-return signals use
// floats, and they are pure functions of the bars, so two runs agree exactly.
// The bot never reads the wall clock, the environment or any file: time is
// the bar time of each batch, and the session clock is derived from it.

import * as readline from "node:readline";

const BPS = 10_000n;
const MAX_SLIPPAGE_BPS = 300;
const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"];
const OVERLAY_SYMBOLS = ["NVDAX", "TSLAX"];

// Strategy constants (fractions are in basis points of equity).
const LEG_A_BPS = 1250; // 12.5% of equity per asset at 09:00 UTC
const LEG_B_BPS = 1250; // 12.5% of equity per asset at 14:30 UTC
const OVERLAY_BPS = 2500; // 25% of equity per overlay buy
const CORE_TP_BPS = 300; // +3% take-profit on a core leg
const CORE_SL_BPS = -200; // -2% stop-loss on a core leg
const OVERLAY_TP_BPS = 300; // +3% take-profit on an overlay position
const OVERLAY_SL_BPS = -120; // -1.2% stop-loss on an overlay position
const OVERLAY_TRAIL_BPS = -100; // -1% trailing stop on an overlay position
const MOM_R60_BPS = 60; // overlay entry: 60-min return above +0.6%
const OVERLAY_MAX_HOLD = 360; // overlay positions never held past 360 bars

interface Bar {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
}

interface Fill {
  client_id: string;
  symbol: string;
  side: string;
  status: string;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface Slice {
  qty: bigint; // raw token units held in this slice
  cost: bigint; // micro-USDC spent on this slice, fees included
}

function emptySlice(): Slice {
  return { qty: 0n, cost: 0n };
}

function utcMs(year: number, month: number, day: number, hour: number, min: number): number {
  return Date.UTC(year, month - 1, day, hour, min, 0);
}

function parseU64(s: string): bigint {
  return BigInt(s);
}

class Bot {
  seq = -1;
  cash = 0n;
  equity = 0n;
  // Latest close per symbol, as a float price in USDC per whole token.
  latestClose = new Map<string, number>();
  // Close history indexed by batch seq, per symbol.
  hist = new Map<string, Map<number, number>>();
  // Ledger slices, from the fills the harness reports.
  core = new Map<string, Slice>();
  ov = new Map<string, Slice>();
  ovEntryBar = new Map<string, number>();
  ovPeak = new Map<string, number>();
  // Latches for the timed legs, keyed by name.
  fired = new Set<string>();
  // Two-tranche execution plans: each timed leg is split into two halves on
  // consecutive batches (a smaller order moves the pool less, and the extra
  // fills keep the bot trading through the session). A plan fires on the
  // first batch at or after its seq.
  plans: Array<{ seq: number; kind: "buy" | "sell"; tag: string; fracBps: number }> = [];
  // Session date, from the first batch's bar time (UTC).
  sessionDate: { y: number; m: number; d: number } | null = null;
  nextId = 1;

  constructor() {
    for (const s of SYMBOLS) {
      this.core.set(s, emptySlice());
      this.ov.set(s, emptySlice());
      this.hist.set(s, new Map());
    }
  }

  private cid(prefix: string): string {
    return `${prefix}-${this.nextId++}`;
  }

  private targetMs(hour: number, min: number): number {
    const d = this.sessionDate;
    if (!d) return Number.POSITIVE_INFINITY;
    return utcMs(d.y, d.m, d.d, hour, min);
  }

  private sliceFor(sym: string, tag: string): Slice {
    return tag === "core" ? this.core.get(sym)! : this.ov.get(sym)!;
  }

  applyFills(fills: Fill[]): void {
    for (const f of fills) {
      if (f.status !== "filled") continue;
      const tag = f.client_id.startsWith("ov-") ? "ov" : "core";
      const s = this.sliceFor(f.symbol, tag);
      const qty = parseU64(f.qty);
      const spent = parseU64(f.notional_quote_units) + parseU64(f.fee_quote_units);
      if (f.side === "buy") {
        s.qty += qty;
        s.cost += spent;
        if (tag === "ov") {
          this.ovPeak.set(f.symbol, Number(f.price) / 1e7);
        }
      } else {
        if (s.qty > 0n) {
          const fracNum = qty;
          const fracDen = s.qty;
          s.cost = (s.cost * (fracDen - fracNum)) / fracDen;
        }
        s.qty -= qty;
        if (s.qty <= 0n) {
          s.qty = 0n;
          s.cost = 0n;
        }
      }
    }
  }

  private valueMicro(sym: string, qty: bigint, priceInt: bigint): bigint {
    // value = qty * price * 10^6 / 10^(8+7) = qty * price / 10^9
    return (qty * priceInt) / 1_000_000_000n;
  }

  private priceInt(sym: string): bigint | null {
    const c = this.latestClose.get(sym);
    if (c === undefined) return null;
    return BigInt(Math.round(c * 1e7));
  }

  private ret(sym: string, back: number): number | null {
    const h = this.hist.get(sym)!;
    const now = h.get(this.seq);
    const old = h.get(this.seq - back);
    if (now === undefined || old === undefined || old <= 0) return null;
    return Math.log(now / old);
  }

  onBatch(batch: any): any[] {
    this.seq = batch.seq;
    const t: number = batch.t;
    for (const b of batch.bars as Bar[]) {
      const px = Number(b.c) / 1e7;
      this.latestClose.set(b.symbol, px);
      this.hist.get(b.symbol)!.set(this.seq, px);
    }
    if (this.sessionDate === null) {
      const d = new Date(t);
      this.sessionDate = { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
    }
    const acct = batch.account;
    this.cash = parseU64(acct.cash_quote_units);
    this.equity = parseU64(acct.equity_quote_units);
    this.applyFills(batch.fills as Fill[]);

    const orders: any[] = [];
    const isLast = this.seq >= 1439;
    if (isLast) return orders;
    // Symbols already sold in this reply (a second sell of the same slice
    // would only be rejected as insufficient_position). The ledger itself is
    // only ever changed by the fills the harness reports.
    const soldThisReply = new Set<string>();

    // --- Timed core legs (latches: first batch at or after the target time).
    // Each leg is split into two halves on consecutive batches.
    const legBuy = (tag: string, fracBps: number) => {
      // Split the remaining cash evenly across the four assets so one leg
      // never starves another when cash is short.
      const perAssetCash = this.cash / 4n;
      for (const sym of SYMBOLS) {
        const byEquity = (this.equity * BigInt(fracBps)) / BPS;
        let n = byEquity < perAssetCash ? byEquity : perAssetCash;
        if (n < 1_000_000n) continue;
        orders.push({
          side: "buy",
          client_id: this.cid(tag),
          symbol: sym,
          notional_quote_units: n.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    };
    const coreSell = (fracBps: number) => {
      for (const sym of SYMBOLS) {
        const s = this.core.get(sym)!;
        if (s.qty === 0n || soldThisReply.has("core:" + sym)) continue;
        const q = fracBps >= 10_000 ? s.qty : (s.qty * BigInt(fracBps)) / BPS;
        if (q === 0n) continue;
        soldThisReply.add("core:" + sym);
        orders.push({
          side: "sell",
          client_id: this.cid("cS"),
          symbol: sym,
          qty: q.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    };

    if (t >= this.targetMs(9, 0) && !this.fired.has("legA")) {
      this.fired.add("legA");
      this.plans.push(
        { seq: this.seq, kind: "buy", tag: "cA", fracBps: LEG_A_BPS / 2 },
        { seq: this.seq + 1, kind: "buy", tag: "cA", fracBps: LEG_A_BPS / 2 },
      );
    }
    if (t >= this.targetMs(14, 30) && !this.fired.has("legB")) {
      this.fired.add("legB");
      this.plans.push(
        { seq: this.seq, kind: "buy", tag: "cB", fracBps: LEG_B_BPS / 2 },
        { seq: this.seq + 1, kind: "buy", tag: "cB", fracBps: LEG_B_BPS / 2 },
      );
    }
    if (t >= this.targetMs(21, 0) && !this.fired.has("coreSell")) {
      this.fired.add("coreSell");
      this.plans.push(
        { seq: this.seq, kind: "sell", tag: "cS", fracBps: 5000 },
        { seq: this.seq + 1, kind: "sell", tag: "cS", fracBps: 10_000 },
      );
    }
    // Execute due plans, oldest first.
    const due = this.plans.filter((p) => p.seq <= this.seq);
    this.plans = this.plans.filter((p) => p.seq > this.seq);
    for (const p of due) {
      if (p.kind === "buy") legBuy(p.tag, p.fracBps);
      else coreSell(p.fracBps);
    }

    // --- Core take-profit / stop-loss, per asset on its own slice.
    for (const sym of SYMBOLS) {
      const s = this.core.get(sym)!;
      const px = this.priceInt(sym);
      if (s.qty === 0n || s.cost === 0n || px === null) continue;
      const val = this.valueMicro(sym, s.qty, px);
      const pnlBps = Number(((val - s.cost) * BPS) / s.cost);
      if ((pnlBps >= CORE_TP_BPS || pnlBps <= CORE_SL_BPS) && !soldThisReply.has("core:" + sym)) {
        soldThisReply.add("core:" + sym);
        orders.push({
          side: "sell",
          client_id: this.cid("cS"),
          symbol: sym,
          qty: s.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }

    // --- Morning momentum overlay on NVDAX / TSLAX.
    for (const sym of OVERLAY_SYMBOLS) {
      const o = this.ov.get(sym)!;
      const px = this.latestClose.get(sym);
      if (px === undefined) continue;
      if (o.qty > 0n) {
        if (px > (this.ovPeak.get(sym) ?? 0)) this.ovPeak.set(sym, px);
        // Forced flat before the US open.
        if (t >= this.targetMs(14, 29)) {
          if (!soldThisReply.has("ov:" + sym)) {
            soldThisReply.add("ov:" + sym);
            orders.push({
              side: "sell",
              client_id: this.cid("ov"),
              symbol: sym,
              qty: o.qty.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
          continue;
        }
        const val = this.valueMicro(sym, o.qty, this.priceInt(sym)!);
        const pnlBps = o.cost > 0n ? Number(((val - o.cost) * BPS) / o.cost) : 0;
        const peak = this.ovPeak.get(sym) ?? px;
        const trailBps = Math.log(px / peak) * 10_000;
        const entryBar = this.ovEntryBar.get(sym) ?? this.seq;
        if (
          pnlBps >= OVERLAY_TP_BPS ||
          pnlBps <= OVERLAY_SL_BPS ||
          trailBps <= OVERLAY_TRAIL_BPS ||
          this.seq - entryBar >= OVERLAY_MAX_HOLD
        ) {
          if (!soldThisReply.has("ov:" + sym)) {
            soldThisReply.add("ov:" + sym);
            orders.push({
              side: "sell",
              client_id: this.cid("ov"),
              symbol: sym,
              qty: o.qty.toString(),
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
          }
        }
      } else {
        if (t < this.targetMs(9, 0) || t >= this.targetMs(14, 29)) continue;
        const r60 = this.ret(sym, 60);
        const r15 = this.ret(sym, 15);
        if (r60 === null || r15 === null) continue;
        if (r60 * 10_000 > MOM_R60_BPS && r15 > 0) {
          const room = (this.equity * 5000n) / BPS - this.valueMicro(sym, this.core.get(sym)!.qty + o.qty, this.priceInt(sym)!);
          let n = (this.equity * BigInt(OVERLAY_BPS)) / BPS;
          if (room < n) n = room;
          if (this.cash < n) n = this.cash;
          if (n < 1_000_000n || n <= 0n) continue;
          orders.push({
            side: "buy",
            client_id: this.cid("ov"),
            symbol: sym,
            notional_quote_units: n.toString(),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          this.ovEntryBar.set(sym, this.seq);
          this.ovPeak.set(sym, px);
        }
      }
    }

    return orders.slice(0, 16);
  }
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const bot = new Bot();
  for await (const line of rl) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      continue;
    }
    if (msg.type === "batch") {
      const orders = bot.onBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      break;
    }
  }
}

main().catch((e) => {
  process.stderr.write(String(e) + "\n");
  process.exit(1);
});
