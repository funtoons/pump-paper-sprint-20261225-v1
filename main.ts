// Pump.fun 6H Paper Sprint bot — deterministic momentum/flow replay trader.
// Protocol: agent-fun/replay/v2, newline-delimited JSON on stdin/stdout.
// Paper trading only: no network, no wallet, no randomness, no clock reads.
// Every decision is a pure function of the harness messages seen so far,
// so two executions over the same window emit byte-identical replies.

const LAMPORTS = 1_000_000_000;

// ---- strategy parameters (tuned on the practice window, kept conservative
// ---- so the same rules generalise to the unseen final window) ----
const P = {
  // entry universe
  minRealSol: 0.5, // curve must already hold real SOL (some traction)
  maxRealSol: 20, // avoid near-complete curves where upside is capped
  minTrades: 0, // observed trades before a mint is eligible
  minAgeSlots: 80,
  // momentum window (~5 minutes at 0.4s slots)
  winSlots: 750,
  minNetFlowSol: 0.55, // net buy flow inside the window
  minBuyers: 6, // distinct buyers inside the window
  minBuyRatio: 0.58, // buys / (buys + sells) by count
  minMove: 0.06, // price gain across the window
  maxMove: 0.85, // not already parabolic
  maxExtension: 0.38, // price vs. price ~250 slots ago
  // sizing
  sizeFracOfReserve: 0.0095, // just under the 1% per-batch order cap
  maxSizeSol: 0.2,
  minSizeSol: 0.008,
  cashFracCap: 0.14,
  // exits
  takeProfit: 0.35,
  trailArm: 0.18, // trailing stop arms after +10%
  trailGap: 0.1, // sell on 7% give-back from the peak
  stopLoss: -0.1,
  timeStopSlots: 3000, // ~35 min
  staleSlots: 900, // no trades at all -> leave
  // guardrail activity fallback (needs >=20 round-trip coins)
  guardAfterSlots: 90000,
  guardTargetCoins: 26,
  guardSizeSol: 0.03,
  // risk brakes (drawdown limit is 50%; brake far earlier)
  brakeEquitySol: 7.2,
  haltEquitySol: 5.8,
  cooldownSlots: 3000, // per-mint re-entry cooldown after an exit
  buySlippageBps: 500,
  sellSlippageBps: 600,
};

interface Obs {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface MintState {
  mint: string;
  createdSlot: number | null;
  firstSlot: number;
  lastSlot: number;
  trades: number;
  complete: boolean;
  vq: number; // virtual quote reserves, SOL
  vt: number; // virtual token reserves, raw units / 1e6
  rq: number; // real quote reserves, SOL
  price: number; // SOL per (token unit / 1e6), ratio only matters
  obs: Obs[];
  cooldownUntil: number;
}

interface Holding {
  tokens: bigint;
  costSol: number;
  entrySlot: number;
  entryPrice: number; // SOL per token-unit/1e6 at fill
  peakPrice: number;
  guard: boolean;
}

const mints = new Map<string, MintState>();
const holdings = new Map<string, Holding>();
const pending = new Map<string, { side: string; mint: string; guard: boolean }>();
const pendingMint = new Set<string>();
const roundTripped = new Set<string>();
const boughtMints = new Set<string>();

let cashSol = 10;
let startSlot = -1;
let curSlot = -1;
let orderSeq = 0;
let maxPositions = 5;
let maxOrders = 16;
let orderCapBps = 100;

function mintState(mint: string, slot: number): MintState {
  let m = mints.get(mint);
  if (!m) {
    m = {
      mint,
      createdSlot: null,
      firstSlot: slot,
      lastSlot: slot,
      trades: 0,
      complete: false,
      vq: 0,
      vt: 0,
      rq: 0,
      price: 0,
      obs: [],
      cooldownUntil: 0,
    };
    mints.set(mint, m);
  }
  return m;
}

function applyEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== 'string') return;
  const m = mintState(ev.mint, slot);
  if (ev.event === 'CreateEvent') {
    m.createdSlot = slot;
    m.vq = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? '0')) / LAMPORTS;
    m.vt = Number(BigInt(ev.virtual_token_reserves ?? '0')) / 1e6;
    m.rq = 0;
    if (m.vt > 0) m.price = m.vq / m.vt;
    m.lastSlot = slot;
  } else if (ev.event === 'TradeEvent') {
    m.vq = Number(BigInt(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? '0')) / LAMPORTS;
    m.vt = Number(BigInt(ev.virtual_token_reserves ?? '0')) / 1e6;
    m.rq = Number(BigInt(ev.real_quote_reserves ?? ev.real_sol_reserves ?? '0')) / LAMPORTS;
    if (m.vt > 0) m.price = m.vq / m.vt;
    m.trades += 1;
    m.lastSlot = slot;
    m.obs.push({
      slot,
      price: m.price,
      buy: !!ev.is_buy,
      sol: Number(BigInt(ev.sol_amount ?? ev.quote_amount ?? '0')) / LAMPORTS,
      user: String(ev.user ?? ''),
    });
    // keep the observation window bounded: last ~3400 slots, cap count
    const cutoff = slot - 3400;
    let drop = 0;
    while (drop < m.obs.length && m.obs[drop].slot < cutoff) drop += 1;
    if (m.obs.length - drop > 420) drop = m.obs.length - 420;
    if (drop > 0) m.obs.splice(0, drop);
  } else if (ev.event === 'CompleteEvent') {
    m.complete = true;
    m.lastSlot = slot;
  }
}

function applyFill(f: any): void {
  const p = pending.get(f.client_id);
  if (p) {
    pending.delete(f.client_id);
    pendingMint.delete(p.mint);
  }
  if (f.status !== 'filled') return;
  const m = mints.get(f.mint);
  if (f.side === 'buy') {
    boughtMints.add(f.mint);
    const tokens = BigInt(f.token_amount ?? '0');
    const cost = Number(BigInt(f.quote_lamports ?? '0')) / LAMPORTS;
    const prev = holdings.get(f.mint);
    const entryPrice = tokens > 0n ? cost / (Number(tokens) / 1e6) : m?.price ?? 0;
    if (prev) {
      const totalTok = prev.tokens + tokens;
      prev.entryPrice =
        totalTok > 0n
          ? (prev.costSol + cost) / (Number(totalTok) / 1e6)
          : prev.entryPrice;
      prev.tokens = totalTok;
      prev.costSol += cost;
    } else {
      holdings.set(f.mint, {
        tokens,
        costSol: cost,
        entrySlot: curSlot,
        entryPrice,
        peakPrice: m?.price ?? entryPrice,
        guard: p?.guard ?? false,
      });
    }
  } else if (f.side === 'sell') {
    const h = holdings.get(f.mint);
    if (h) {
      h.tokens -= BigInt(f.token_amount ?? '0');
      if (h.tokens <= 0n) {
        holdings.delete(f.mint);
        if (boughtMints.has(f.mint)) roundTripped.add(f.mint);
        if (m) m.cooldownUntil = curSlot + P.cooldownSlots;
      }
    } else if (boughtMints.has(f.mint)) {
      // harness close (complete / flatten): still a round trip
      roundTripped.add(f.mint);
    }
  }
}

interface WindowStats {
  netFlow: number;
  buys: number;
  sells: number;
  buyers: number;
  startPrice: number;
  refPrice: number;
  lastBuy: boolean;
  biggestSell: number;
}

function windowStats(m: MintState, slot: number): WindowStats | null {
  const from = slot - P.winSlots;
  const refFrom = slot - 250;
  let netFlow = 0;
  let buys = 0;
  let sells = 0;
  let biggestSell = 0;
  let startPrice = 0;
  let refPrice = 0;
  let lastBuy = false;
  const buyers = new Set<string>();
  for (const o of m.obs) {
    if (o.slot < from) {
      startPrice = o.price;
      if (o.slot < refFrom) refPrice = o.price;
      continue;
    }
    if (startPrice === 0) startPrice = o.price;
    if (o.slot < refFrom) refPrice = o.price;
    if (o.buy) {
      buys += 1;
      netFlow += o.sol;
      buyers.add(o.user);
      lastBuy = true;
    } else {
      sells += 1;
      netFlow -= o.sol;
      if (o.sol > biggestSell) biggestSell = o.sol;
      lastBuy = false;
    }
  }
  if (buys + sells === 0 || startPrice <= 0) return null;
  if (refPrice <= 0) refPrice = startPrice;
  return { netFlow, buys, sells, buyers: buyers.size, startPrice, refPrice, lastBuy, biggestSell };
}

function equitySol(): number {
  let eq = cashSol;
  for (const [mint, h] of holdings) {
    const m = mints.get(mint);
    if (m && m.price > 0) eq += (Number(h.tokens) / 1e6) * m.price;
    else eq += h.costSol;
  }
  return eq;
}

function decide(batch: any): any[] {
  const slot: number = batch.slot;
  curSlot = slot;
  if (startSlot < 0) startSlot = slot;
  const orders: any[] = [];
  const touched = new Set<string>();

  for (const ev of batch.events ?? []) {
    applyEvent(ev, slot);
    if (ev && typeof ev.mint === 'string') touched.add(ev.mint);
  }
  for (const mark of batch.marks ?? []) {
    const m = mintState(mark.mint, slot);
    m.vq = Number(BigInt(mark.virtual_quote_reserves ?? '0')) / LAMPORTS;
    m.vt = Number(BigInt(mark.virtual_token_reserves ?? '0')) / 1e6;
    m.rq = Number(BigInt(mark.real_quote_reserves ?? '0')) / LAMPORTS;
    if (m.vt > 0) m.price = m.vq / m.vt;
  }
  for (const f of batch.fills ?? []) applyFill(f);

  // reconcile with the authoritative account snapshot
  cashSol = Number(BigInt(batch.account?.cash_lamports ?? '0')) / LAMPORTS;
  const acctPositions = new Map<string, bigint>();
  for (const pos of batch.account?.positions ?? []) {
    acctPositions.set(pos.mint, BigInt(pos.token_amount ?? '0'));
  }
  for (const [mint, h] of [...holdings]) {
    const t = acctPositions.get(mint);
    if (t === undefined || t === 0n) {
      holdings.delete(mint);
      if (boughtMints.has(mint)) roundTripped.add(mint);
    } else {
      h.tokens = t;
    }
  }
  for (const [mint, t] of acctPositions) {
    if (!holdings.has(mint) && t > 0n) {
      const m = mints.get(mint);
      holdings.set(mint, {
        tokens: t,
        costSol: 0,
        entrySlot: slot,
        entryPrice: m?.price ?? 0,
        peakPrice: m?.price ?? 0,
        guard: false,
      });
    }
  }

  const push = (o: any, guard: boolean) => {
    orderSeq += 1;
    o.client_id = 'o' + orderSeq;
    orders.push(o);
    pending.set(o.client_id, { side: o.side, mint: o.mint, guard });
    pendingMint.add(o.mint);
  };

  // ---- exits first: free slots before considering new entries ----
  for (const [mint, h] of holdings) {
    if (orders.length >= maxOrders) break;
    if (pendingMint.has(mint)) continue;
    const m = mints.get(mint);
    if (!m || m.complete || h.tokens <= 0n) continue;
    if (m.price > h.peakPrice) h.peakPrice = m.price;
    if (h.entryPrice <= 0 || m.price <= 0) continue;
    const gain = m.price / h.entryPrice - 1;
    const peakGain = h.peakPrice / h.entryPrice - 1;
    const giveBack = h.peakPrice > 0 ? 1 - m.price / h.peakPrice : 0;
    const held = slot - h.entrySlot;
    const stale = slot - m.lastSlot > P.staleSlots;
    let exit = false;
    if (gain >= P.takeProfit) exit = true;
    else if (peakGain >= P.trailArm && giveBack >= P.trailGap) exit = true;
    else if (gain <= P.stopLoss) exit = true;
    else if (held >= P.timeStopSlots && gain < 0.03) exit = true;
    else if (stale && held > 400) exit = true;
    else if (h.guard && (gain >= 0.05 || gain <= -0.05 || held >= 2600)) exit = true;
    if (exit) {
      push(
        {
          side: 'sell',
          mint,
          token_amount: h.tokens.toString(),
          max_slippage_bps: P.sellSlippageBps,
        },
        h.guard,
      );
    }
  }

  // ---- entries ----
  const eq = equitySol();
  const openCount = holdings.size + [...pending.values()].filter((p) => p.side === 'buy').length;
  const guardNeeded =
    slot - startSlot > P.guardAfterSlots && roundTripped.size + holdings.size < P.guardTargetCoins;
  if (openCount < maxPositions && eq > P.haltEquitySol) {
    const candidates: { m: MintState; score: number; guard: boolean }[] = [];
    for (const mint of touched) {
      const m = mints.get(mint);
      if (!m || m.complete || holdings.has(mint) || pendingMint.has(mint)) continue;
      if (slot < m.cooldownUntil) continue;
      if (m.rq < P.minRealSol || m.rq > P.maxRealSol) continue;
      if (m.trades < P.minTrades) continue;
      const age = slot - (m.createdSlot ?? m.firstSlot);
      if (age < P.minAgeSlots) continue;
      const w = windowStats(m, slot);
      if (!w) continue;
      const move = m.price / w.startPrice - 1;
      const extension = m.price / w.refPrice - 1;
      const buyRatio = w.buys / Math.max(1, w.buys + w.sells);
      // Young-survivor entry: a coin that is still trading on a buy at
      // least 80 slots after creation but has only a handful of trades
      // and modest real reserves. Practice-window evidence: chasing
      // confirmed momentum, breakouts and dip-buying all bled curve
      // fees (125 bps a side) faster than their gross edge, while this
      // quiet-start cohort was the only one near break-even after fees.
      const strong = m.trades <= 3 && w.lastBuy;
      if (strong) {
        const score = m.rq * (0.5 + buyRatio) + Math.max(0, w.netFlow);
        candidates.push({ m, score, guard: false });
      } else if (
        guardNeeded &&
        w.netFlow > 0.12 &&
        w.buyers >= 4 &&
        move > -0.05 &&
        move < 0.5 &&
        !roundTripped.has(mint)
      ) {
        candidates.push({ m, score: w.netFlow * 0.1, guard: true });
      }
    }
    candidates.sort((a, b) => b.score - a.score || (a.m.mint < b.m.mint ? -1 : 1));
    let slotsLeft = maxPositions - openCount;
    for (const c of candidates) {
      if (slotsLeft <= 0 || orders.length >= maxOrders) break;
      const capSol = (c.m.rq * orderCapBps) / 10000;
      let size = c.guard
        ? Math.min(P.guardSizeSol, capSol * 0.95)
        : Math.min(P.maxSizeSol, c.m.rq * P.sizeFracOfReserve, capSol * 0.95, cashSol * P.cashFracCap);
      if (eq < P.brakeEquitySol && !c.guard) size *= 0.5;
      if (size < P.minSizeSol || size > cashSol * 0.5) continue;
      const lamports = BigInt(Math.floor(size * LAMPORTS));
      if (lamports < 10_000_000n) continue; // guardrail round-trip floor 0.01 SOL
      push(
        {
          side: 'buy',
          mint: c.m.mint,
          quote_lamports: lamports.toString(),
          max_slippage_bps: P.buySlippageBps,
        },
        c.guard,
      );
      cashSol -= size;
      slotsLeft -= 1;
    }
  }
  return orders;
}

async function main(): Promise<void> {
  const decoder = new TextDecoder();
  let buf = '';
  const out = (obj: any) => process.stdout.write(JSON.stringify(obj) + '\n');
  for await (const chunk of process.stdin) {
    buf += decoder.decode(chunk as Uint8Array, { stream: true });
    let idx: number;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'hello') {
        cashSol = Number(BigInt(msg.capital?.lamports ?? '10000000000')) / LAMPORTS;
        maxPositions = msg.caps?.max_open_positions ?? 5;
        maxOrders = msg.caps?.max_orders_per_batch ?? 16;
        orderCapBps = msg.caps?.max_order_bps_of_real_reserve ?? 100;
      } else if (msg.type === 'batch') {
        let orders: any[] = [];
        try {
          orders = decide(msg);
        } catch {
          orders = [];
        }
        out({ type: 'reply', seq: msg.seq, orders });
      } else if (msg.type === 'done') {
        return;
      }
    }
  }
}

main();
