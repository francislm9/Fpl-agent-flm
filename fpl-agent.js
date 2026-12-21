#!/usr/bin/env node
/**
 * FPL pre-deadline agent
 * ----------------------
 * Runs daily (GitHub Actions). When the next gameweek deadline is ~1 day away it:
 *   1. pulls live data from the official FPL API (players, fixtures, your squad, history)
 *   2. projects expected points (xP) for every player over the next few gameweeks
 *   3. searches 0 / 1 / 2 transfer options (hits allowed when the net gain is worth it)
 *   4. picks the best XI, bench order, captain and vice for the coming gameweek
 *   5. posts the plan to Slack
 * Every daily run also writes plan.json (committed by the workflow) so the Maestro app can show the
 * current plan on its FPL card: raw.githubusercontent.com/francislm9/Fpl-agent-flm/main/plan.json
 *
 * Env vars:
 *   SLACK_WEBHOOK_URL  Slack Incoming Webhook (if missing, prints to console = dry run)
 *   FPL_TEAM_ID        default 1730103
 *   FORCE=true         send now even if the deadline isn't ~1 day away
 *   FREE_TRANSFERS     override the estimated number of free transfers (1-5)
 *   HORIZON            gameweeks to look ahead for transfers (default 3)
 *   FPL_DATA_DIR       read JSON from a local folder instead of the API (testing)
 *   PLAN_FILE          where to write the app feed (default plan.json; empty string = don't write)
 */

const fs = require('fs');
const path = require('path');

const API = 'https://fantasy.premierleague.com/api';
const TEAM_ID = process.env.FPL_TEAM_ID || '1730103';
const WEBHOOK = process.env.SLACK_WEBHOOK_URL || '';
const FORCE = String(process.env.FORCE).toLowerCase() === 'true';
const HORIZON = Math.max(1, Number(process.env.HORIZON || 3));
const DATA_DIR = process.env.FPL_DATA_DIR || '';
const NOW = process.env.FPL_NOW ? new Date(process.env.FPL_NOW) : new Date();
const PLAN_FILE = process.env.PLAN_FILE === undefined ? 'plan.json' : process.env.PLAN_FILE;

// Send window: the daily run that lands 12-36 h before the deadline posts (exactly one run per deadline).
const WINDOW_MIN_H = 12;
const WINDOW_MAX_H = 36;

const HIT_COST = 4;
const MARGIN_FREE = 1.0;  // a free transfer must gain at least this much xP, otherwise roll it
const MARGIN_HIT = 2.0;   // a hit must clear its -4 cost by at least this much
const GW_WEIGHTS = [1.0, 0.85, 0.7, 0.6, 0.5, 0.4]; // nearer gameweeks matter more
const CANDIDATES_PER_POS = 30;
const PAIR_SHORTLIST = 10;

// Fixture difficulty (FDR 1-5) -> multiplier on a player's per-match expected points
const FDR_MULT = { 1: 1.25, 2: 1.15, 3: 1.0, 4: 0.85, 5: 0.7 };
const POS = { 1: 'GK', 2: 'DEF', 3: 'MID', 4: 'FWD' };
const SQUAD_SHAPE = { 1: 2, 2: 5, 3: 5, 4: 3 };

// ---------------------------------------------------------------- data

async function get(apiPath) {
  if (DATA_DIR) {
    const file = apiPath.replace(/^\/+|\/+$/g, '').replace(/[\/?=&]+/g, '_') + '.json';
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  }
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(API + apiPath, { headers: { 'User-Agent': 'Mozilla/5.0 (fpl-agent)' } });
    if (res.ok) return res.json();
    if (attempt === 3) throw new Error(`FPL API ${apiPath} -> HTTP ${res.status}`);
    await new Promise(r => setTimeout(r, 3000 * attempt));
  }
}

// ---------------------------------------------------------------- projections

function availability(p, k) {
  if (p.status === 'u' || p.status === 'n') return 0; // left club / on loan
  const c = p.chance_of_playing_next_round;
  const now = c == null ? (p.status === 'a' ? 1 : 0) : c / 100;
  if (k === 0) return now;
  return Math.min(1, now + 0.35 * k); // injured/doubtful players assumed to recover gradually
}

function buildProjections(boot, fixtures, gws) {
  const fx = new Map(); // `${team}-${gw}` -> [difficulty, ...]
  for (const f of fixtures) {
    if (!f.event) continue;
    const add = (team, diff) => {
      const key = `${team}-${f.event}`;
      if (!fx.has(key)) fx.set(key, []);
      fx.get(key).push(diff);
    };
    add(f.team_h, f.team_h_difficulty);
    add(f.team_a, f.team_a_difficulty);
  }
  const multFor = (team, gw) => (fx.get(`${team}-${gw}`) || []).reduce((s, d) => s + (FDR_MULT[d] || 1), 0);
  const fixtureCount = (team, gw) => (fx.get(`${team}-${gw}`) || []).length;

  const players = new Map();
  for (const p of boot.elements) {
    const ep = parseFloat(p.ep_next) || 0;          // FPL's own expected points for next GW
    const m0 = multFor(p.team, gws[0]);
    const a0 = availability(p, 0);
    const ppg = parseFloat(p.points_per_game) || 0;
    const rate = ep > 0 && m0 > 0 && a0 > 0 ? ep / (m0 * a0) : ppg; // per-match baseline
    const xp = gws.map((gw, k) => {
      if (k === 0 && ep > 0) return ep;
      return rate * multFor(p.team, gw) * availability(p, k);
    });
    const value = xp.reduce((s, v, k) => s + v * GW_WEIGHTS[k], 0);
    players.set(p.id, {
      id: p.id, name: p.web_name, team: p.team, pos: p.element_type,
      cost: p.now_cost, status: p.status, chance: p.chance_of_playing_next_round,
      news: p.news || '', xp, value, fixtures: fixtureCount(p.team, gws[0]),
    });
  }
  return players;
}

// ---------------------------------------------------------------- lineup optimiser

function bestXI(squad, k) {
  const by = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of squad) by[p.pos].push(p);
  for (const pos in by) by[pos].sort((a, b) => b.xp[k] - a.xp[k]);
  const sum = arr => arr.reduce((s, p) => s + p.xp[k], 0);

  let best = null;
  for (let d = 3; d <= 5; d++) for (let m = 2; m <= 5; m++) for (let f = 1; f <= 3; f++) {
    if (d + m + f !== 10) continue;
    const xi = [by[1][0], ...by[2].slice(0, d), ...by[3].slice(0, m), ...by[4].slice(0, f)];
    const pts = sum(xi);
    if (!best || pts > best.pts) best = { xi, pts, formation: `${d}-${m}-${f}` };
  }
  const ranked = [...best.xi].sort((a, b) => b.xp[k] - a.xp[k]);
  const captain = ranked[0], vice = ranked[1];
  const inXI = new Set(best.xi.map(p => p.id));
  const benchOutfield = squad.filter(p => !inXI.has(p.id) && p.pos !== 1).sort((a, b) => b.xp[k] - a.xp[k]);
  const benchGK = by[1][1];
  return { ...best, total: best.pts + captain.xp[k], captain, vice, bench: [benchGK, ...benchOutfield] };
}

function squadValue(squad, horizon) {
  let v = 0;
  for (let k = 0; k < horizon; k++) v += bestXI(squad, k).total * GW_WEIGHTS[k];
  return v;
}

// ---------------------------------------------------------------- transfers

function clubCounts(squad) {
  const c = new Map();
  for (const p of squad) c.set(p.team, (c.get(p.team) || 0) + 1);
  return c;
}

function validSwap(squad, outs, ins, bank) {
  const spend = ins.reduce((s, p) => s + p.cost, 0) - outs.reduce((s, p) => s + p.cost, 0);
  if (spend > bank) return false;
  const outIds = new Set(outs.map(p => p.id));
  const next = squad.filter(p => !outIds.has(p.id)).concat(ins);
  if (new Set(next.map(p => p.id)).size !== 15) return false;
  for (const n of clubCounts(next).values()) if (n > 3) return false;
  return next;
}

function searchTransfers(squad, players, bank, horizon) {
  const base = squadValue(squad, horizon);
  const owned = new Set(squad.map(p => p.id));
  const pool = { 1: [], 2: [], 3: [], 4: [] };
  for (const p of players.values()) {
    if (owned.has(p.id) || p.status === 'u' || p.status === 'n' || availability(p, 0) < 0.75) continue;
    pool[p.pos].push(p);
  }
  for (const pos in pool) pool[pos].sort((a, b) => b.value - a.value);
  const counts = clubCounts(squad);

  // singles: for each player out, the best players that are actually affordable
  const singles = [];
  const shortlist = new Map(); // outId -> replacements to try in pairs
  for (const out of squad) {
    const maxCost = bank + out.cost;
    const options = [];
    let seen = 0;
    for (const inn of pool[out.pos]) {
      if (inn.cost > maxCost) continue;
      if (inn.team !== out.team && (counts.get(inn.team) || 0) >= 3) continue;
      const next = validSwap(squad, [out], [inn], bank);
      if (!next) continue;
      options.push({ outs: [out], ins: [inn], gain: squadValue(next, horizon) - base });
      if (++seen >= CANDIDATES_PER_POS) break;
    }
    // pairs also need cheaper "enabler" moves that free up money, so include those too
    const byGain = [...options].sort((a, b) => b.gain - a.gain);
    const cheaper = options.filter(o => o.ins[0].cost < out.cost).sort((a, b) => b.gain - a.gain).slice(0, 4);
    shortlist.set(out.id, [...new Map([...byGain.slice(0, PAIR_SHORTLIST), ...cheaper].map(o => [o.ins[0].id, o.ins[0]])).values()]);
    singles.push(...byGain.slice(0, 3));
  }
  singles.sort((a, b) => b.gain - a.gain);

  // doubles: every pair of outs x their shortlists
  let bestDouble = null;
  for (let i = 0; i < squad.length; i++) for (let j = i + 1; j < squad.length; j++) {
    const o1 = squad[i], o2 = squad[j];
    for (const a of shortlist.get(o1.id) || []) for (const b of shortlist.get(o2.id) || []) {
      if (a.id === b.id) continue;
      const next = validSwap(squad, [o1, o2], [a, b], bank);
      if (!next) continue;
      const gain = squadValue(next, horizon) - base;
      if (!bestDouble || gain > bestDouble.gain) bestDouble = { outs: [o1, o2], ins: [a, b], gain };
    }
  }
  return { singles, bestDouble };
}

function decide(search, ft) {
  const options = [{ outs: [], ins: [], gain: 0, hits: 0, net: 0, score: 0 }];
  const consider = opt => {
    if (!opt) return;
    const n = opt.outs.length;
    const hits = Math.max(0, n - ft);
    const net = opt.gain - hits * HIT_COST;
    const margin = hits > 0 ? MARGIN_HIT : (ft >= 5 ? 0 : MARGIN_FREE * n);
    options.push({ ...opt, hits, net, score: net - margin });
  };
  consider(search.singles[0]);
  consider(search.bestDouble);
  options.sort((a, b) => b.score - a.score);
  return { pick: options[0], runnerUp: search.singles[0] };
}

// Repeats the 1-2 transfer search so banked free transfers can all be used (max 4 moves, at most one hit round)
function planTransfers(squad, players, bank, ft, horizon) {
  let current = squad, money = bank, used = 0;
  const plan = { outs: [], ins: [], gain: 0, hits: 0, net: 0 };
  let runnerUp = null;
  while (used < 4) {
    const freeLeft = Math.max(0, ft - used);
    if (freeLeft === 0 && plan.hits > 0) break;
    const search = searchTransfers(current, players, money, horizon);
    const { pick, runnerUp: r } = decide(search, freeLeft);
    if (!runnerUp) runnerUp = r;
    if (pick.outs.length === 0) break;
    plan.outs.push(...pick.outs); plan.ins.push(...pick.ins);
    plan.gain += pick.gain; plan.hits += pick.hits; plan.net += pick.net;
    money -= pick.ins.reduce((s, p) => s + p.cost, 0) - pick.outs.reduce((s, p) => s + p.cost, 0);
    const outIds = new Set(pick.outs.map(p => p.id));
    current = current.filter(p => !outIds.has(p.id)).concat(pick.ins);
    used += pick.outs.length;
  }
  return { pick: plan, runnerUp, bankAfter: money };
}

// ---------------------------------------------------------------- free transfers

function estimateFreeTransfers(history, nextGw) {
  if (process.env.FREE_TRANSFERS) return { ft: Number(process.env.FREE_TRANSFERS), estimated: false };
  const chips = new Map((history.chips || []).map(c => [c.event, c.name]));
  const played = (history.current || []).filter(h => h.event < nextGw).sort((a, b) => a.event - b.event);
  let ft = 1;
  played.forEach((h, i) => {
    if (i === 0) { ft = 1; return; } // unlimited before your first deadline, then 1
    const chip = chips.get(h.event);
    if (chip !== 'wildcard' && chip !== 'freehit') ft = Math.max(0, ft - h.event_transfers);
    ft = Math.min(5, ft + 1);
  });
  return { ft: Math.max(1, ft), estimated: true };
}

// ---------------------------------------------------------------- message

const m = c => `£${(c / 10).toFixed(1)}m`;
const x = v => v.toFixed(1);
function flag(p) {
  if (p.status === 'a' && (p.chance == null || p.chance === 100)) return '';
  return ` :warning: ${p.chance ?? 0}%`;
}
function tag(p) { return p.fixtures === 0 ? ' _(blank)_' : p.fixtures > 1 ? ' _(DGW)_' : ''; }

function buildMessage(ctx) {
  const { gw, deadline, hoursLeft, ft, ftEstimated, bank, decision, lineup, teamName, chipsLeft } = ctx;
  const when = deadline.toLocaleString('en-CA', {
    timeZone: 'America/Toronto', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });
  const L = [];
  L.push(`:soccer: *FPL Gameweek ${gw} plan* — ${teamName}`);
  L.push(`Deadline *${when} ET* (in ${Math.round(hoursLeft)}h)`);
  L.push('');
  L.push(`*Transfers* · ${ft} free${ftEstimated ? ' (est.)' : ''} · bank ${m(bank)}`);
  const p = decision.pick;
  if (p.outs.length === 0) {
    const r = decision.runnerUp;
    L.push(`:arrows_counterclockwise: *Roll the transfer.*` +
      (r ? ` Best move was ${r.outs[0].name} → ${r.ins[0].name} for only +${x(r.gain)} xP over ${ctx.horizon} GWs.` : ''));
  } else {
    p.outs.forEach((o, i) => {
      const n = p.ins[i];
      L.push(`• OUT *${o.name}* (${m(o.cost)}) → IN *${n.name}* (${m(n.cost)}) · ${x(n.xp[0])} xP next GW`);
    });
    L.push(`Gain *+${x(p.gain)} xP* over ${ctx.horizon} GWs · bank after ${m(decision.bankAfter)}` +
      (p.hits ? ` · ${p.hits} hit (-${p.hits * HIT_COST}) → net *+${x(p.net)}*` : ''));
  }
  L.push('');
  L.push(`*Captain:* ${lineup.captain.name} (${x(lineup.captain.xp[0])} xP) · *Vice:* ${lineup.vice.name}`);
  L.push(`*Starting XI (${lineup.formation})* · ${x(lineup.total)} xP incl. captain`);
  for (const pos of [1, 2, 3, 4]) {
    const row = lineup.xi.filter(q => q.pos === pos).map(q => `${q.name} ${x(q.xp[0])}${tag(q)}${flag(q)}`);
    L.push(`${POS[pos]}: ${row.join(' · ')}`);
  }
  L.push(`*Bench:* ` + lineup.bench.map((q, i) => `${i === 0 ? 'GK' : i}. ${q.name} ${x(q.xp[0])}${flag(q)}`).join(' · '));
  const worries = lineup.xi.filter(q => flag(q));
  if (worries.length) {
    L.push('');
    L.push(`:warning: *Check team news:* ` + worries.map(q => `${q.name} — ${q.news || 'doubtful'}`).join('; '));
  }
  if (chipsLeft.length) L.push(`_Chips available: ${chipsLeft.join(', ')}_`);
  L.push(`_xP = FPL's expected points, adjusted for fixtures over the next ${ctx.horizon} GWs. Make the moves in the FPL app._`);
  return L.join('\n');
}

// ---------------------------------------------------------------- main

async function main() {
  const boot = await get('/bootstrap-static/');
  const next = boot.events.find(e => e.is_next);
  if (!next) return console.log('No upcoming gameweek — nothing to do.');
  const deadline = new Date(next.deadline_time);
  const hoursLeft = (deadline - NOW) / 36e5;
  const inWindow = FORCE || (hoursLeft >= WINDOW_MIN_H && hoursLeft < WINDOW_MAX_H);
  const current = boot.events.find(e => e.is_current);
  if (!current) return console.log('Season has not started yet — no squad to analyse.');

  const [fixtures, entry, history] = await Promise.all([
    get('/fixtures/'), get(`/entry/${TEAM_ID}/`), get(`/entry/${TEAM_ID}/history/`),
  ]);
  let picks = await get(`/entry/${TEAM_ID}/event/${current.id}/picks/`);
  if (picks.active_chip === 'freehit' && current.id > 1) {
    picks = await get(`/entry/${TEAM_ID}/event/${current.id - 1}/picks/`); // Free Hit squad reverts
  }

  const horizon = Math.min(HORIZON, 38 - next.id + 1, GW_WEIGHTS.length);
  const gws = Array.from({ length: horizon }, (_, k) => next.id + k);
  const players = buildProjections(boot, fixtures, gws);
  const squad = picks.picks.map(pk => players.get(pk.element));
  const bank = picks.entry_history.bank;
  const { ft, estimated } = estimateFreeTransfers(history, next.id);

  const decision = planTransfers(squad, players, bank, ft, horizon);
  const outIds = new Set(decision.pick.outs.map(p => p.id));
  const finalSquad = squad.filter(p => !outIds.has(p.id)).concat(decision.pick.ins);
  const lineup = bestXI(finalSquad, 0);

  const used = new Map();
  for (const c of history.chips || []) used.set(c.name, (used.get(c.name) || 0) + 1);
  const chipNames = { wildcard: 'Wildcard', freehit: 'Free Hit', bboost: 'Bench Boost', '3xc': 'Triple Captain' };
  const half = next.id <= 19 ? 1 : 2; // two sets of chips per season (one per half)
  const chipsLeft = Object.entries(chipNames)
    .filter(([key]) => !(history.chips || []).some(c => c.name === key && (c.event <= 19 ? 1 : 2) === half))
    .map(([, label]) => label);

  const text = buildMessage({
    gw: next.id, deadline, hoursLeft, ft, ftEstimated: estimated, bank, decision, lineup, horizon,
    teamName: entry.name || `Team ${TEAM_ID}`, chipsLeft,
  });

  if (PLAN_FILE) {
    const slim = q => ({ name: q.name, pos: POS[q.pos], xp: +q.xp[0].toFixed(1), cost: q.cost / 10,
      fixtures: q.fixtures, chance: q.status === 'a' && (q.chance == null || q.chance === 100) ? null : (q.chance ?? 0),
      news: q.news || '' });
    const pk = decision.pick, r = decision.runnerUp;
    const plan = {
      generated_at: NOW.toISOString(), team: entry.name || `Team ${TEAM_ID}`, gw: next.id,
      deadline: deadline.toISOString(), horizon, free_transfers: ft, ft_estimated: estimated, bank: bank / 10,
      transfers: pk.outs.map((o, i) => ({ out: slim(o), in: slim(pk.ins[i]) })),
      gain: +pk.gain.toFixed(1), hits: pk.hits, net: +pk.net.toFixed(1), bank_after: decision.bankAfter / 10,
      roll: pk.outs.length === 0,
      best_alternative: pk.outs.length === 0 && r ? { out: r.outs[0].name, in: r.ins[0].name, gain: +r.gain.toFixed(1) } : null,
      captain: lineup.captain.name, vice: lineup.vice.name, formation: lineup.formation,
      xi_points: +lineup.total.toFixed(1), xi: lineup.xi.map(slim), bench: lineup.bench.map(slim), chips_left: chipsLeft,
    };
    fs.writeFileSync(PLAN_FILE, JSON.stringify(plan, null, 1) + '\n');
    console.log(`Wrote ${PLAN_FILE} for GW${next.id}.`);
  }
  if (!inWindow) {
    return console.log(`GW${next.id} deadline in ${hoursLeft.toFixed(1)}h — outside the ${WINDOW_MIN_H}-${WINDOW_MAX_H}h send window. Plan saved, no Slack post.`);
  }
  if (!WEBHOOK) {
    console.log('SLACK_WEBHOOK_URL not set — dry run:\n\n' + text);
    return;
  }
  const res = await fetch(WEBHOOK, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`Slack webhook -> HTTP ${res.status}: ${await res.text()}`);
  console.log(`Posted GW${next.id} plan to Slack.\n\n${text}`);
}

if (require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}
module.exports = { bestXI, estimateFreeTransfers, decide, buildProjections, searchTransfers, planTransfers, squadValue };
