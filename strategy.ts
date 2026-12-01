// Tape-spike bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Finding from the dev window (see NOTES.md): the first ~30 seconds of a launch
// tell you almost everything. Coins whose opening tape shows many distinct
// buyers, strong net SOL inflow and a rising price go on to spike in the next
// few minutes about half the time; coins without that tape almost never do.
// Buying at launch (age 0-3 slots, no tape yet) is blind, and buying after
// 500+ slots is buying the top. So this bot waits for the tape to form, buys
// once on a strong tape, and sells into the spike with a take-profit ladder
// plus a trailing stop — it never holds a coin to a fixed late time, because
// the data shows the spike gives everything back within ~375 slots.
//
// One entry per coin, ever. Exits are decided from the position's own cost
// basis and the live curve reserves; sells go out wide open on slippage so a
// dumping coin is never held for a refused sell.
//
// Deterministic: pure function of the hello/batch stream the replay sends.
// No clock, no randomness, no I/O, no timestamps in any output.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface TapeSpikeParams {
  /** Slots after CreateEvent when the entry tape is judged. */
  entryAge: number;
  /** Batches after entryAge during which a still-undecided coin may be bought. */
  entryGrace: number;
  /** Distinct non-creator buyers seen in the entry window. */
  minBuyers: number;
  /** Net SOL bought minus sold in the entry window. */
  minNetSol: number;
  /** Real SOL reserve at decision time. */
  minRealSol: number;
  /** Price now over the create price, at least. */
  minRunup: number;
  /** Price now over the create price, at most: a coin that already ran this
   *  far in its first seconds is topped out — its early buyers are about to
   *  dump, and the worst dev trips all entered at 1.6x-4.4x create. */
  maxRunup: number;
  /** Skip the coin when the creator sold during the entry window. */
  skipCreatorSold: boolean;
  /** SOL to put into one coin. */
  stakeSol: number;
  /** Smallest buy worth paying the tx fee for. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Sell half the position once it is worth cost * (1 + takeProfit1). */
  takeProfit1: number;
  /** Sell the rest once it is worth cost * (1 + takeProfit2). */
  takeProfit2: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exits on a fall of this share from the peak value. */
  trailDrop: number;
  /** Hard stop: exit when value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit at once when the creator sells while we hold. */
  exitOnCreatorSell: boolean;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
}

export const DEFAULT_PARAMS: TapeSpikeParams = {
  entryAge: 30,
  entryGrace: 25,
  minBuyers: 6,
  minNetSol: 1,
  minRealSol: 5,
  minRunup: 1.05,
  maxRunup: 1.6,
  skipCreatorSold: false,
  stakeSol: 0.2,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  takeProfit1: 0.3,
  takeProfit2: 0.5,
  trailArm: 0.08,
  trailDrop: 0.1,
  stopLoss: 0.08,
  maxHold: 50,
  exitOnCreatorSell: true,
  maxEntriesPerBatch: 4,
};

const LAMPORTS = 1e9;
/** Curve fee on a sell: protocol 95 bps + creator 30 bps. */
const SELL_FEE = 0.0125;

interface OpeningTape {
  createdSlot: number;
  creator: string;
  createPrice: number;
  buyers: Set<string>;
  buySol: number;
  sellSol: number;
  creatorSold: boolean;
  /** Entry decision taken (bought or rejected for good). */
  decided: boolean;
}

interface OpenTrade {
  openedSlot: number;
  peakValueSol: number;
  tookFirstProfit: boolean;
  creatorSoldAtOpen: boolean;
}

/** What selling `tokens` against these reserves pays, curve fee deducted. */
function sellProceeds(tokens: bigint, vq: bigint, vt: bigint): number {
  if (tokens <= 0n || vt <= 0n) return 0;
  const out = (tokens * vq) / (vt + tokens);
  return (Number(out) / LAMPORTS) * (1 - SELL_FEE);
}

export function createStrategy(p: TapeSpikeParams = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, OpeningTape>();
  const open = new Map<Pubkey, OpenTrade>();

  const tapeFor = (mint: Pubkey, slot: number): OpeningTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot,
        creator: '',
        createPrice: 0,
        buyers: new Set(),
        buySol: 0,
        sellSol: 0,
        creatorSold: false,
        decided: false,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txSol = Number(state.txFeeLamports()) / LAMPORTS;
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;

      // --- fold this batch's events into the opening tapes -----------------
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeFor(e.mint, e.slot);
          t.createdSlot = e.slot;
          t.creator = e.creator;
          t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        } else if (e.event === 'TradeEvent') {
          const t = tapeFor(e.mint, e.slot);
          if (t.createPrice === 0) {
            t.createPrice = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
          }
          const age = now - t.createdSlot;
          const sol = Number(e.sol_amount) / LAMPORTS;
          if (age <= p.entryAge + p.entryGrace) {
            if (e.is_buy) {
              t.buySol += sol;
              if (e.user !== t.creator) t.buyers.add(e.user);
            } else {
              t.sellSol += sol;
              if (e.user === t.creator) t.creatorSold = true;
            }
          } else if (!e.is_buy && e.user === t.creator) {
            t.creatorSold = true;
          }
        } else {
          // CompleteEvent: the replay closes any position; forget the tape.
          tapes.delete(e.mint);
          open.delete(e.mint);
        }
      }

      // --- resolve fills: a buy that landed opens a trade, a sell closes it
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          open.delete(f.mint);
          continue;
        }
        if (f.side === 'buy' && f.status === 'filled' && !open.has(f.mint)) {
          const t = tapes.get(f.mint);
          open.set(f.mint, {
            openedSlot: f.slot,
            peakValueSol: 0,
            tookFirstProfit: false,
            creatorSoldAtOpen: t?.creatorSold ?? false,
          });
        }
        if (f.side === 'sell' && !state.positions.has(f.mint)) {
          open.delete(f.mint);
        }
      }
      // A position with no trade record (e.g. bought before a restart) still
      // needs exits: adopt it with the current slot as its open.
      for (const mint of state.positions.keys()) {
        if (!open.has(mint)) {
          open.set(mint, { openedSlot: now, peakValueSol: 0, tookFirstProfit: false, creatorSoldAtOpen: false });
        }
      }

      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'sell') pendingSell.add(po.order.mint);
      }

      // --- exits first: ladder, trail, hard stop, creator dump, staleness --
      for (const [mint, trade] of open) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!state.pending.has(mint)) open.delete(mint);
          continue;
        }
        if (pendingSell.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const mark = batch.marks.find((m) => m.mint === mint);
        const vq = mark ? BigInt(mark.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mark ? BigInt(mark.virtual_token_reserves) : curve.virtual_token_reserves;
        const value = sellProceeds(pos.token_amount, vq, vt) - txSol;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > trade.peakValueSol) trade.peakValueSol = value;
        const tape = tapes.get(mint);
        const creatorDumped =
          p.exitOnCreatorSell && tape !== undefined && tape.creatorSold && !trade.creatorSoldAtOpen;

        if (!trade.tookFirstProfit && value >= cost * (1 + p.takeProfit1)) {
          const half = pos.token_amount / 2n;
          if (half > 0n && half < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: 10_000 });
            trade.tookFirstProfit = true;
            trade.peakValueSol = value;
            continue;
          }
        }
        let exit = false;
        if (value >= cost * (1 + p.takeProfit2)) exit = true;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && trade.peakValueSol >= cost * (1 + p.trailArm) && value <= trade.peakValueSol * (1 - p.trailDrop)) {
          exit = true;
        }
        if (!exit && creatorDumped) exit = true;
        if (!exit && now - trade.openedSlot >= p.maxHold) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- entries: one decision per coin, at entryAge ----------------------
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let entered = 0;
      const pendingMints = new Set<Pubkey>();
      for (const po of state.pending.values()) pendingMints.add(po.order.mint);

      for (const [mint, tape] of tapes) {
        if (orders.length >= cap || entered >= p.maxEntriesPerBatch) break;
        if (tape.decided || tape.createPrice === 0) continue;
        const age = now - tape.createdSlot;
        if (age < p.entryAge) continue;
        tape.decided = true;
        if (age > p.entryAge + p.entryGrace) continue;
        if (slotsLeft <= 0) continue;
        if (open.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (p.skipCreatorSold && tape.creatorSold) continue;
        if (tape.buyers.size < p.minBuyers) continue;
        if (tape.buySol - tape.sellSol < p.minNetSol) continue;
        if (Number(curve.real_quote_reserves) / LAMPORTS < p.minRealSol) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (price < tape.createPrice * p.minRunup) continue;
        if (price > tape.createPrice * p.maxRunup) continue;
        const sizeCap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
        let amount = Math.min(sizeCap, p.stakeSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < p.minBuySol) continue;
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
          max_slippage_bps: p.buySlipBps,
        });
        free -= amount + txSol;
        slotsLeft -= 1;
        entered += 1;
      }
      return orders;
    },
  };
}
