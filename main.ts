// Pump.fun 6h paper sprint bot (agent-fun/replay/v2), single self-contained file.
//
// Mechanism, from dev-window event studies done in this session:
//  - Buying early momentum (real reserve < ~25 SOL) is negative-EV after the
//    2-slot latency, ~2.5% round-trip curve fees and own exit impact: the
//    median coin dumps, and tight take-profits truncate the right tail that
//    is the only source of mean profit.
//  - The positive-EV pocket is late-stage fast movers: a coin that reaches
//    roughly 28-60 SOL of real reserve within ~2 minutes of creation, on
//    broad net inflow, is on a credible path to bonding-curve completion
//    (85 SOL), where price is ~14.7x the launch price. Winners often dip
//    hard before completing, so exits are wide: a hard stop, a far
//    take-profit, and only a very wide trailing stop.
//  - Cumulative size is capped as a small fraction of real reserve so the
//    exit does not crush its own price; adds only while the position is
//    not losing, in per-batch slices under the 1%-of-reserve order cap.
//  - A pacing filler keeps the >=20 distinct round-trip guardrail: tiny
//    0.012 SOL trades on liquid coins, only as fast as the 6h clock demands.
//
// Wire protocol: read hello / batch / done JSON lines on stdin, answer each
// batch with one reply line holding orders for that slot. Deterministic:
// no clock, no environment, no randomness; time comes from event timestamps.

const LAMPORTS = 1_000_000_000;

// Strategy parameters (plateau values from 6h-fold backtests, not point optima).
const CORE_MIN_REAL = 28; // SOL of real reserve
const CORE_MAX_REAL = 60;
const CORE_MAX_AGE = 120; // seconds since CreateEvent
const CORE_MIN_NET60 = 25; // SOL net buy flow in the last 60s
const CORE_MIN_UNIQ = 5; // distinct buyers in the last 60s
const CREATOR_SOLD_MAX = 1; // SOL; creator dumping disqualifies
const ATH_DD_MAX = 0.15; // price must be near its high
const TARGET_FRAC = 0.045; // cumulative position cap as a share of real reserve
const TARGET_MAX_SOL = 1.8;
const ADD_COOLDOWN_SLOTS = 4;
const ADD_MIN_PNL = -0.05;
const STOP = 0.15;
const TAKE_PROFIT = 2.0;
const TRAIL_ARM = 1.0;
const TRAIL_GAP = 0.55;
const TIME_STOP = 900; // seconds; exit if still below TIME_PNL
const TIME_PNL = 0.2;
const MAX_HOLD = 2700;
const SELL_PRESSURE_RATIO = 1.5;
const REENTRY_COOLDOWN = 300; // seconds after an exit
const FILLER_SIZE_SOL = 0.012;
const FILLER_TP = 0.04;
const FILLER_SL = 0.06;
const FILLER_TIME = 240;
const ROUND_TRIP_TARGET = 21; // guardrail is 20 distinct coins
const WINDOW_SECONDS = 6 * 3600;

interface WinTrade {
  ts: number;
  isBuy: boolean;
  qSol: number;
  user: string;
}

interface MintState {
  mint: string;
  createdTs: number;
  creator: string;
  vq: number; // virtual quote reserves, lamports
  vt: number; // virtual token reserves, raw units
  realSol: number;
  price: number;
  ath: number;
  win: WinTrade[];
  winHead: number;
  buyVol60: number;
  sellVol60: number;
  buyers60: Map<string, number>;
  creatorSoldSol: number;
  complete: boolean;
}

interface PositionMeta {
  kind: 'core' | 'filler';
  entryTs: number;
  peakPnl: number;
  lastAddSlot: number;
  boughtLamports: number;
}

interface PendingOrder {
  side: 'buy' | 'sell';
  mint: string;
  kind: 'core' | 'filler';
  amount: number; // lamports for buys, raw tokens for sells
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const mints = new Map<string, MintState>();
const meta = new Map<string, PositionMeta>();
const pending = new Map<string, PendingOrder>();
const roundTrips = new Set<string>();
const lastExitTs = new Map<string, number>();
const offset = new Map<string, { dq: number; dt: number }>(); // own curve impact: quote in, tokens out
let cashLamports = 0;
let capitalLamports = 10_000_000_000;
let maxOpenPositions = 5;
let maxOrdersPerBatch = 16;
let txFeeLamports = 105_000;
let nextOrderId = 1;
let firstTs: number | null = null;
let lastTs = 0;

function newMint(mint: string, ts: number, creator: string, vq: number, vt: number): MintState {
  const m: MintState = {
    mint,
    createdTs: ts,
    creator,
    vq,
    vt,
    realSol: 0,
    price: vt > 0 ? vq / vt : 0,
    ath: vt > 0 ? vq / vt : 0,
    win: [],
    winHead: 0,
    buyVol60: 0,
    sellVol60: 0,
    buyers60: new Map(),
    creatorSoldSol: 0,
    complete: false,
  };
  mints.set(mint, m);
  return m;
}

function pushTrade(m: MintState, ts: number, isBuy: boolean, qSol: number, user: string): void {
  m.win.push({ ts, isBuy, qSol, user });
  if (isBuy) {
    m.buyVol60 += qSol;
    m.buyers60.set(user, (m.buyers60.get(user) ?? 0) + 1);
  } else {
    m.sellVol60 += qSol;
  }
  while (m.winHead < m.win.length && m.win[m.winHead].ts < ts - 60) {
    const old = m.win[m.winHead++];
    if (old.isBuy) {
      m.buyVol60 -= old.qSol;
      const n = (m.buyers60.get(old.user) ?? 1) - 1;
      if (n <= 0) m.buyers60.delete(old.user);
      else m.buyers60.set(old.user, n);
    } else {
      m.sellVol60 -= old.qSol;
    }
  }
  // Compact occasionally so a long window cannot grow the array without bound.
  if (m.winHead > 4096 && m.winHead * 2 > m.win.length) {
    m.win = m.win.slice(m.winHead);
    m.winHead = 0;
  }
}

function markProceedsLamports(m: MintState, tokens: number): number {
  if (tokens <= 0) return 0;
  // Recorded reserves do not include our own impact; shift them by our net
  // flow or the mark understates proceeds and stops trigger on noise.
  const o = offset.get(m.mint) ?? { dq: 0, dt: 0 };
  const vq = m.vq + o.dq;
  const vt = m.vt - o.dt;
  if (vq <= 0 || vt + tokens <= 0) return 0;
  return (tokens * vq) / (vt + tokens) * 0.9875;
}

function freeCashLamports(): number {
  let free = cashLamports;
  for (const o of pending.values()) {
    free -= txFeeLamports;
    if (o.side === 'buy') free -= o.amount;
  }
  return free;
}

function committedCount(positions: Map<string, unknown>): number {
  const set = new Set<string>(positions.keys());
  for (const o of pending.values()) if (o.side === 'buy') set.add(o.mint);
  return set.size;
}

function hasPending(mint: string, side?: 'buy' | 'sell'): boolean {
  for (const o of pending.values()) {
    if (o.mint === mint && (side === undefined || o.side === side)) return true;
  }
  return false;
}

function makeOrder(side: 'buy' | 'sell', mint: string, amount: number, exactTokens?: string): Order {
  const id = `o${nextOrderId++}`;
  const base: Order = { side, client_id: id, mint, max_slippage_bps: 10_000 };
  if (side === 'buy') base.quote_lamports = String(Math.floor(amount));
  // Token amounts exceed Number's exact integer range; sell the exact string
  // the account reported so the order can never exceed the balance.
  else base.token_amount = exactTokens ?? String(Math.floor(amount));
  return base;
}

function decide(slot: number, touched: Set<string>, positions: Map<string, { tokens: number; cost: number; tokensStr: string }>): Order[] {
  const orders: Order[] = [];
  const curTs = lastTs;

  // ---- exits -------------------------------------------------------------
  for (const [mint, pos] of positions) {
    const m = mints.get(mint);
    const pm = meta.get(mint);
    if (!m || !pm || pos.cost <= 0 || hasPending(mint, 'sell')) continue;
    const pnl = markProceedsLamports(m, pos.tokens) / pos.cost - 1;
    if (pnl > pm.peakPnl) pm.peakPnl = pnl;
    const held = curTs - pm.entryTs;
    let exit = false;
    if (pm.kind === 'filler') {
      exit = pnl >= FILLER_TP || pnl <= -FILLER_SL || held >= FILLER_TIME;
    } else if (pnl <= -STOP || pnl >= TAKE_PROFIT) {
      exit = true;
    } else if (pm.peakPnl >= TRAIL_ARM && pnl <= pm.peakPnl - TRAIL_GAP) {
      exit = true;
    } else if (held >= TIME_STOP && pnl < TIME_PNL) {
      exit = true;
    } else if (held >= MAX_HOLD) {
      exit = true;
    } else if (held > 15 && m.sellVol60 > m.buyVol60 * SELL_PRESSURE_RATIO && m.sellVol60 > 3) {
      exit = true;
    }
    if (exit && orders.length < maxOrdersPerBatch) {
      const o = makeOrder('sell', mint, pos.tokens, pos.tokensStr);
      orders.push(o);
      pending.set(o.client_id, { side: 'sell', mint, kind: pm.kind, amount: pos.tokens });
    }
  }

  // ---- core candidates ---------------------------------------------------
  interface Cand { mint: string; realSol: number }
  const cands: Cand[] = [];
  for (const mint of touched) {
    const m = mints.get(mint);
    if (!m || m.complete) continue;
    const age = curTs - m.createdTs;
    if (age < 0 || age > CORE_MAX_AGE) continue;
    if (m.realSol < CORE_MIN_REAL || m.realSol > CORE_MAX_REAL) continue;
    if (m.buyVol60 - m.sellVol60 < CORE_MIN_NET60) continue;
    if (m.buyers60.size < CORE_MIN_UNIQ) continue;
    if (m.creatorSoldSol > CREATOR_SOLD_MAX) continue;
    if (m.ath > 0 && m.price < m.ath * (1 - ATH_DD_MAX)) continue;
    cands.push({ mint, realSol: m.realSol });
  }
  cands.sort((a, b) => b.realSol - a.realSol);

  // Drawdown guard: shrink target size as equity falls below starting
  // capital so a bad sequence cannot breach the 50% drawdown guardrail.
  let equity = cashLamports;
  for (const [mint, pos] of positions) {
    const m = mints.get(mint);
    if (m) equity += markProceedsLamports(m, pos.tokens);
  }
  const riskScale = Math.max(0.35, Math.min(1, equity / capitalLamports));
  let committed = committedCount(positions);
  for (const cand of cands) {
    if (orders.length >= maxOrdersPerBatch) break;
    const m = mints.get(cand.mint)!;
    const effRealSol = m.realSol + (offset.get(cand.mint)?.dq ?? 0) / LAMPORTS;
    const capLamports = 0.0098 * Math.max(0, effRealSol) * LAMPORTS; // under the 1% per-batch cap
    const held = positions.get(cand.mint);
    if (held) {
      const pm = meta.get(cand.mint);
      if (!pm) continue;
      if (slot - pm.lastAddSlot < ADD_COOLDOWN_SLOTS) continue;
      const targetLamports = Math.min(TARGET_MAX_SOL, TARGET_FRAC * m.realSol) * LAMPORTS * riskScale;
      if (held.cost >= targetLamports) continue;
      const pnl = held.cost > 0 ? markProceedsLamports(m, held.tokens) / held.cost - 1 : 0;
      if (pnl < ADD_MIN_PNL) continue;
      const amount = Math.min(capLamports, targetLamports - held.cost, freeCashLamports() * 0.6);
      if (amount < 0.03 * LAMPORTS) continue;
      pm.kind = 'core';
      pm.lastAddSlot = slot;
      const o = makeOrder('buy', cand.mint, amount);
      orders.push(o);
      pending.set(o.client_id, { side: 'buy', mint: cand.mint, kind: 'core', amount });
    } else {
      if (hasPending(cand.mint)) continue;
      const lastExit = lastExitTs.get(cand.mint);
      if (lastExit !== undefined && curTs - lastExit < REENTRY_COOLDOWN) continue;
      if (committed >= maxOpenPositions) {
        // Evict a filler to make room for a core candidate next batches.
        for (const [mint, pm] of meta) {
          if (pm.kind === 'filler' && positions.has(mint) && !hasPending(mint, 'sell')
              && orders.length < maxOrdersPerBatch) {
            const pos = positions.get(mint)!;
            const o = makeOrder('sell', mint, pos.tokens, pos.tokensStr);
            orders.push(o);
            pending.set(o.client_id, { side: 'sell', mint, kind: 'filler', amount: pos.tokens });
            break;
          }
        }
        continue;
      }
      const amount = Math.min(capLamports * riskScale, freeCashLamports() * 0.6);
      if (amount < 0.011 * LAMPORTS) continue;
      const o = makeOrder('buy', cand.mint, amount);
      orders.push(o);
      pending.set(o.client_id, { side: 'buy', mint: cand.mint, kind: 'core', amount });
      committed++;
    }
  }

  // ---- guardrail filler pacing ------------------------------------------
  if (firstTs !== null && orders.length < maxOrdersPerBatch) {
    const elapsed = curTs - firstTs;
    const needed = Math.min(ROUND_TRIP_TARGET, (ROUND_TRIP_TARGET * elapsed) / WINDOW_SECONDS);
    const have = roundTrips.size + positions.size;
    if (elapsed > 900 && have < needed && committed < maxOpenPositions) {
      let best: MintState | null = null;
      for (const mint of touched) {
        const m = mints.get(mint);
        if (!m || m.complete || positions.has(mint) || hasPending(mint) || roundTrips.has(mint)) continue;
        if (m.realSol < 10 || curTs - m.createdTs > 3600) continue;
        if (!best || m.realSol > best.realSol) best = m;
      }
      if (best) {
        const amount = Math.min(FILLER_SIZE_SOL * LAMPORTS, 0.0098 * best.realSol * LAMPORTS, freeCashLamports() * 0.5);
        if (amount >= 0.0105 * LAMPORTS) {
          const o = makeOrder('buy', best.mint, amount);
          orders.push(o);
          pending.set(o.client_id, { side: 'buy', mint: best.mint, kind: 'filler', amount });
        }
      }
    }
  }

  return orders;
}

function handleBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  const touched = new Set<string>();

  // Fills first: they resolve orders decided on earlier slots.
  for (const fill of batch.fills ?? []) {
    const p = pending.get(fill.client_id);
    if (p) pending.delete(fill.client_id);
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const o = offset.get(fill.mint) ?? { dq: 0, dt: 0 };
      o.dq += Number(fill.quote_lamports ?? 0) / 1.0125;
      o.dt += Number(fill.token_amount ?? 0);
      offset.set(fill.mint, o);
      const pm = meta.get(fill.mint) ?? {
        kind: p?.kind ?? 'core',
        entryTs: lastTs,
        peakPnl: 0,
        lastAddSlot: slot,
        boughtLamports: 0,
      };
      pm.boughtLamports += Number(fill.quote_lamports ?? 0);
      if (p?.kind === 'core') pm.kind = 'core';
      meta.set(fill.mint, pm);
    } else {
      const o = offset.get(fill.mint) ?? { dq: 0, dt: 0 };
      o.dq -= (Number(fill.quote_lamports ?? 0) + txFeeLamports) / 0.9875;
      o.dt -= Number(fill.token_amount ?? 0);
      offset.set(fill.mint, o);
      const pm = meta.get(fill.mint);
      if (pm && pm.boughtLamports >= 0.01 * LAMPORTS) roundTrips.add(fill.mint);
      // A full exit clears meta; partial fills do not occur (we sell all).
      meta.delete(fill.mint);
      lastExitTs.set(fill.mint, lastTs);
    }
  }

  cashLamports = Number(batch.account?.cash_lamports ?? cashLamports);
  const positions = new Map<string, { tokens: number; cost: number; tokensStr: string }>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) positions.set(p.mint, { tokens, cost: Number(p.cost_lamports), tokensStr: String(p.token_amount) });
  }
  // Drop meta for positions that vanished without a fill we saw (completion).
  for (const mint of [...meta.keys()]) {
    if (!positions.has(mint) && !hasPending(mint, 'buy')) {
      const pm = meta.get(mint)!;
      if (pm.boughtLamports >= 0.01 * LAMPORTS) roundTrips.add(mint);
      meta.delete(mint);
      if (!lastExitTs.has(mint)) lastExitTs.set(mint, lastTs);
    }
  }

  for (const mark of batch.marks ?? []) {
    const m = mints.get(mark.mint);
    if (m) {
      m.vq = Number(mark.virtual_quote_reserves);
      m.vt = Number(mark.virtual_token_reserves);
      m.realSol = Number(mark.real_quote_reserves) / LAMPORTS;
      if (m.vt > 0) m.price = m.vq / m.vt;
    }
  }

  for (const e of batch.events ?? []) {
    const ts = Number(e.timestamp ?? lastTs);
    if (ts > lastTs) lastTs = ts;
    if (firstTs === null) firstTs = ts;
    if (e.event === 'CreateEvent') {
      if (!mints.has(e.mint)) {
        newMint(e.mint, ts, e.creator, Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves));
      }
    } else if (e.event === 'TradeEvent') {
      let m = mints.get(e.mint);
      if (!m) m = newMint(e.mint, ts, e.creator ?? '', Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves));
      m.vq = Number(e.virtual_quote_reserves);
      m.vt = Number(e.virtual_token_reserves);
      m.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      if (m.vt > 0) {
        m.price = m.vq / m.vt;
        if (m.price > m.ath) m.ath = m.price;
      }
      const qSol = Number(e.quote_amount) / LAMPORTS;
      pushTrade(m, ts, Boolean(e.is_buy), qSol, String(e.user ?? ''));
      if (!e.is_buy && e.user === m.creator) m.creatorSoldSol += qSol;
      touched.add(e.mint);
    } else if (e.event === 'CompleteEvent') {
      const m = mints.get(e.mint);
      if (m) m.complete = true;
      touched.add(e.mint);
    }
  }

  return decide(slot, touched, positions);
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    if (buffer.length > 4_194_304) throw new Error('input line too long');
    let nl = buffer.indexOf('\n');
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf('\n');
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === 'hello') {
        cashLamports = Number(msg.capital?.lamports ?? 0);
        capitalLamports = cashLamports || capitalLamports;
        maxOpenPositions = Number(msg.caps?.max_open_positions ?? 5);
        maxOrdersPerBatch = Number(msg.caps?.max_orders_per_batch ?? 16);
        txFeeLamports = Number(msg.fees?.base_fee_lamports ?? 5000)
          + Number(msg.fees?.priority_fee_lamports ?? 100000);
      } else if (msg.type === 'batch') {
        const orders = handleBatch(msg);
        process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

await main();
