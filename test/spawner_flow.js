'use strict';
// /spawner: order lore parsing (real BattlePie lore), one full round on a fake server, Discord on/off + loop + log.
// Run: node test/spawner_flow.js   (no token / network needed)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const DIR = path.join(os.tmpdir(), `bsb-spawner-${process.pid}`);
process.env.AUTH_DIR = DIR; process.env.DISCORD_TOKEN = 'x';
Object.assign(process.env, { SPAWNER_GAP_MS: '50', SPAWNER_GUI_MS: '800', SPAWNER_PUT_MS: '0', SPAWNER_SETTLE_MS: '0', SPAWNER_OPEN_WAIT_MS: '1000', SPAWNER_RECLICK_MS: '200', SPAWNER_CLOSE_WAIT_MS: '20', SPAWNER_RETRY_MS: '50' });
fs.mkdirSync(DIR, { recursive: true });
fs.writeFileSync(path.join(DIR, 'sessions.json'), JSON.stringify({
  logChannelId: 'LOG', guiLog: { channelId: null, enabled: true, seasons: {} },
  sessions: { bot1: { channelId: 'C1', server: null, online: false } },
}));

const real = require('discord.js');
const handlers = {}; const channels = new Map(); const sent = [];
const mkChannel = (id) => { channels.set(id, { id, send: async (m) => { sent.push({ id, m }); return {}; } }); };
class FakeClient {
  constructor() { this.user = { tag: 't' }; this.application = { id: '1' }; this.guilds = { cache: new Map() }; this.channels = { cache: new Map(), fetch: async (id) => channels.get(id) }; }
  on(e, f) { (handlers[e] ||= []).push(f); return this; }
  once(e, f) { return this.on(e, f); }
  async login() {}
}
let commands = [];
class FakeREST { setToken() { return this; } async put(_r, { body }) { commands = body; } }
const key = require.resolve('discord.js');
require.cache[key] = { id: key, filename: key, loaded: true, exports: { ...real, Client: FakeClient, REST: FakeREST } };

const gui = require('../src/gui');
const sc = require('../src/sc');
const sp = require('../src/spawner');
const { Bot } = require('../src/bot');
const inst = {};
const origReset = Bot.prototype._resetPlayState;
Bot.prototype._resetPlayState = function () { inst[this.name] = this; return origReset.call(this); };
const { startDiscord } = require('../src/discord');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 4000) => { const end = Date.now() + ms; while (!f()) { if (Date.now() > end) throw new Error('timeout'); await sleep(20); } };
let passed = 0; const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };
const embedsTo = (id) => sent.filter((s) => s.id === id).flatMap((s) => s.m.embeds || []);
const saved = () => JSON.parse(fs.readFileSync(path.join(DIR, 'sessions.json'), 'utf8')).sessions;

// Items as the server sends them (bone = network id 418 on BattlePie, shown as "paper" by old minecraft-data).
const item = (nid, name, lore = [], count = 1) => ({ network_id: nid, count, extra: { nbt: { nbt: { value: { display: { value: { Name: { value: name }, Lore: { value: { value: lore } } } } } } } } });
const order = (who, what, price, del, nid = 418) => item(nid, `§a${who}'s Order`, [`§a${what}`, `§a₹${price} each`, '', `§b${del} §dDelivered`, '₹0/₹1M Paid', '', `Click to deliver ${who} Bone`]);
const BONE = 418; const BONE_BLOCK = 216;

/** Fake BattlePie: right-click -> spawner GUI -> storage -> collect -> /orders -> deliver -> confirm. Records every click. */
/**
 * Real BattlePie behaviour copied here: closing a Deliver screen that still holds items opens Confirm for them, closing
 * Confirm reopens Deliver with them (forever) - the bot used to get stuck there. `realLeft` = what the order really still
 * takes (the lore is rounded, e.g. "1.47K"), so more can go in than it accepts.
 */
function fakeServer(b, { orders, storage = 3, payout = '(₹149.76K)', collectSlot = 49, lag = { ignore: 0 }, realLeft = Infinity, cursorLag = 0, rejectDeliver = 0 }) {
  const log = [];
  let screen = null;
  const pane = item(-649, ' ');
  const open = (name, slots) => { screen = name; b.openContainer = { windowId: name, windowType: 'container', slots }; };
  const blank = (n) => Array.from({ length: n }, () => ({ network_id: 0 }));
  b.inventory = { slots: blank(36), heldSlot: 0 };
  b.getOpenContainer = () => b.openContainer;
  const deliverScreen = (items = []) => { const s = blank(54); items.forEach((x, k) => { s[k] = x; }); for (let k = 45; k < 54; k++) s[k] = pane; s[49] = item(537, 'ᴅᴇʟɪᴠᴇʀ', ['Click to deliver the items placed above']); open('deliver', s); };
  const confirmScreen = () => { const s = blank(27); s[10] = item(-626, 'ᴄᴀɴᴄᴇʟ', ['Click to go back']); s[13] = b._order; s[16] = item(-617, 'ᴄᴏɴғɪʀᴍ', ['Click to deliver items', payout]); open('confirm', s); };
  const placed = () => b.openContainer.slots.slice(0, 45).filter((x) => x.network_id === BONE);
  b._held = [];
  let cursorCount = 0; let rejects = rejectDeliver;
  b.client = new EventEmitter();                                            // inventory_slot packets: ui slot 0 = cursor
  b.closeContainer = async () => {
    log.push('close');
    const was = screen; const items = was === 'deliver' ? placed() : [];
    b.openContainer = null; screen = null;
    if (was === 'deliver' && items.length) { b._held = items; confirmScreen(); log.push('server reopened confirm'); }
    else if (was === 'confirm' && b._held.length) { deliverScreen(b._held); log.push('server reopened deliver'); }
  };
  let req = 0;
  b.sendItemStackRequest = async ([a]) => {                                 // take back: Deliver slot -> inventory
    const id = ++req;
    const it = b.openContainer.slots[a.source.slot];
    b.inventory.slots[a.destination.slot] = it; b.openContainer.slots[a.source.slot] = { network_id: 0 };
    b._held = b._held.filter((x) => x !== it);
    log.push(`take ${a.source.slot}->${a.destination.slot}`);
    setTimeout(() => b.emit('itemStackResponse', { responses: [{ request_id: id, status: 'ok' }] }), 5);
    return id;
  };
  b.send = (t) => { log.push(t); if (t.startsWith('/orders')) { const s = blank(54); orders.forEach((o, k) => { s[k] = o; }); s[50] = item(-617, 'sᴇᴀʀᴄʜ', ['Click to search']); open('orders', s); } };
  sc.runAction = async (_bot, cfg) => { log.push(`rclick ${cfg.x ?? 'aim'}`); if (lag.ignore > 0) { lag.ignore--; const j = blank(27); j[4] = item(1, 'Some other menu'); open('junk', j); return { ok: true }; } const s = blank(27); s[11] = item(54, 'SPAWNER STORAGE', ['58K Bone']); s[13] = item(-967, '170 SKELETON SPAWNERS', ['● Click to sell items and collect xp']); s[15] = item(519, 'COLLECT XP'); open('spawner', s); return cfg.x === undefined ? { ok: true, target: { x: 1, y: 2, z: 3 } } : { ok: true }; };
  gui.clickSlotOnce = async (_bot, slot) => {
    const it = b.openContainer.slots[slot];
    log.push(`${screen}:${slot}`);
    if (screen === 'spawner' && slot === 11) {
      const s = blank(54); for (let k = 0; k < 45; k++) s[k] = item(BONE, '', [], 64);
      s[collectSlot] = item(873, 'SPAWNER', ['● Collect your loot from the storage']); if (collectSlot !== 49) s[49] = item(308, 'SELL', ['● Collect your loot and sell it']); s[50] = item(308, 'SELL ALL', ['Click to sell all mob drops!']); s[52] = item(23, 'DROP LOOT', ['Click to drop all items']);
      open('storage', s);
    } else if (screen === 'storage' && slot === collectSlot) {
      for (let k = 0; k < storage; k++) b.inventory.slots[k] = item(BONE, '', [], 64);
    } else if (screen === 'orders') {
      b._order = it;
      deliverScreen();
    } else if (screen === 'deliver' && slot === 49) {
      if (cursorCount > 0 || rejects-- > 0) { log.push('deliver rejected'); return { ok: false, acked: true, status: 'error' }; }   // real server: stack still on the cursor
      b._held = placed();
      b._delivering = b._held.reduce((n, x) => n + x.count, 0);
      confirmScreen();
    } else if (screen === 'confirm' && slot === 16) {
      const took = Math.min(b._delivering, realLeft);
      let extra = b._delivering - took;
      b._held = extra > 0 ? [item(BONE, '', [], extra)] : [];             // what the order didn't take stays in the screen
      extra = 0;
      setTimeout(() => b.emit('chat', { type: 'raw', message: `§aYou delivered ${took} Bone and received ₹149.76K` }), 30);
      deliverScreen(b._held);
    } else throw new Error(`unexpected click ${screen}:${slot}`);
    return { ok: true, label: gui.itemDisplayName(it) };
  };
  gui.putInvSlot = async (_bot, src, dest, max) => {
    log.push(`put ${src}->${dest}`);
    const st = b.inventory.slots[src]; const n = max > 0 ? Math.min(st.count, max) : st.count;
    b.openContainer.slots[dest] = item(BONE, '', [], n);
    b.inventory.slots[src] = n < st.count ? item(BONE, '', [], st.count - n) : { network_id: 0 };
    if (cursorLag) {                                                        // Geyser: stack sits on the cursor first, "cursor empty" comes later
      cursorCount = n; b.client.emit('inventory_slot', { window_id: 'ui', slot: 0, item: item(BONE, '', [], n) });
      setTimeout(() => { cursorCount = 0; b.client.emit('inventory_slot', { window_id: 'ui', slot: 0, item: { network_id: 0 } }); }, cursorLag);
    }
    return { ok: true, count: n };
  };
  return log;
}

(async () => {
  // ── 1. parsing: real lore from BattlePie /orders bone ──
  assert.strictEqual(sp.amount('1.47K'), 1470);
  assert.strictEqual(sp.amount('₹9.91M'), 9910000);
  assert.strictEqual(sp.amount('0.5'), 0.5);
  assert.ok(Math.abs(sp.amount('9.22Qi') / 9.22e18 - 1) < 1e-9);
  assert.strictEqual(sp.norm('§aᴅᴇʟɪᴠᴇʀ'), 'deliver');
  assert.strictEqual(sp.norm('ᴄᴏɴғɪʀᴍ'), 'confirm');
  const list = [
    order('ARSHAN04', '1M Bone', '60', '447.88K/1M'),
    order('NotParsant', '200K Bone', '55', '200K/200K'),                  // full: skip
    order('Nimish_2011', '10K Bone Block', '250', '595/10K', BONE_BLOCK),  // bone block: skip
    order('CRYO_008', '20K Bone', '65', '1.47K/20K'),
    order('GokuXApurv', '10B Bone', '0', '3/10B'),                         // pays nothing: skip
    item(-617, 'ɴᴇxᴛ', ['Click to go to the next page']),
  ];
  const best = sp.bestOrder(list, 'bone');
  assert.deepStrictEqual([best.slot, best.who, best.price, best.left, best.nid], [3, "CRYO_008's Order", 65, 18530, BONE]);
  assert.strictEqual(sp.bestOrder(list, 'bone block').who, "Nimish_2011's Order");
  assert.strictEqual(sp.bestOrder(list.slice(1, 3), 'bone'), null);
  ok('lore parsing: K/M/Qi amounts, small caps, highest ₹/each order that still needs items, "Bone Block" and full / ₹0 orders skipped');

  // ── 2. one round on a fake server ──
  const b = new EventEmitter();
  b.connected = true; b.runExclusive = (fn) => fn();
  const log = fakeServer(b, { orders: list });
  let found = null;
  const r = await sp.round(b, { item: 'bone' }, { onFound: (p) => { found = p; } });
  assert.ok(r.ok, JSON.stringify(r));
  assert.deepStrictEqual(found, { x: 1, y: 2, z: 3 }, 'aim-click target saved');
  assert.strictEqual(r.order.who, "CRYO_008's Order");
  assert.deepStrictEqual([r.order.total, r.order.delivered, r.order.left, r.items], [20000, 1470, 18530, 192], 'order total / delivered / left and put count come back for the card');
  assert.deepStrictEqual(r.delivered, { count: 192, money: '₹149.76K', moneyValue: 149760 });
  assert.deepStrictEqual(log, ['rclick aim', 'spawner:11', 'storage:49', 'close', '/orders bone', 'orders:3', 'put 0->0', 'put 1->1', 'put 2->2', 'deliver:49', 'confirm:16', 'close']);
  assert.ok(!log.some((l) => /storage:5[02]|spawner:13/.test(l)), 'never Sell All / Drop Loot / sell spawner');
  assert.strictEqual(b.openContainer, null, 'GUI closed at the end');
  ok('round: spawner → Storage → Collect → close → /orders bone → best order → put loot → Deliver → Confirm → close; chat amount read');

  const log2 = fakeServer(b, { orders: list, storage: 0 });
  const r2 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r2.ok && r2.empty, JSON.stringify(r2));
  assert.deepStrictEqual(log2, ['rclick 5', 'spawner:11', 'storage:49', 'close', '/orders bone', 'close']);
  const log3 = fakeServer(b, { orders: [list[1], list[4]] });
  const r3 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(!r3.ok && r3.step === 'orders' && /koi order nahi/.test(r3.error), JSON.stringify(r3));
  assert.strictEqual(log3.at(-1), 'close');
  ok('saved x y z used; empty storage = nothing delivered; no paying order = clear error, GUI closed');

  // ── fail-safes ──
  assert.strictEqual(sp.bestOrder([order('cheap', '1M Bone', '10', '0/1M')], 'bone'), null, 'below SPAWNER_MIN_PRICE (default 40)');
  let lgMin = fakeServer(b, { orders: [order('cheap', '1M Bone', '10', '0/1M'), order('meh', '1M Bone', '32', '0/1M')] });
  const rMin = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(rMin.ok && rMin.waiting && rMin.top.who === "meh's Order" && rMin.minPrice === 40 && !lgMin.some((l) => l.startsWith('orders:')) && !b.openContainer, `all orders < ₹40 = no sale, GUI closed, wait: ${JSON.stringify(rMin)} ${lgMin.join(',')}`);
  fakeServer(b, { orders: [order('meh', '1M Bone', '32', '0/1M')] });
  const rMin2 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 }, min: 30 });
  assert.ok(rMin2.ok && !rMin2.waiting && rMin2.order.who === "meh's Order", '/spawner min:30 overrides the default');
  assert.ok(sp.isDanger(item(308, 'SELL ALL', ['Click to sell all mob drops!'])) && sp.isDanger(item(23, 'DROP LOOT')) && sp.isDanger(item(-967, '170 SKELETON SPAWNERS', ['● Click to sell items and collect xp'])));
  assert.ok(!sp.isDanger(order('xXdropXx', '1M Bone', '60', '0/1M')), "a player's name never blocks their order");
  assert.strictEqual(sp.payoutOf(item(-617, 'ᴄᴏɴғɪʀᴍ', ['Click to deliver items', '(₹149.76K)'])), 149760);
  let lg = fakeServer(b, { orders: [order('tiny', '100 Bone', '70', '0/100')] });
  const r4 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r4.ok && r4.stacks === 2, JSON.stringify(r4));                 // 100 needed -> 2 stacks, third stays for the next order
  assert.ok(lg.includes('put 1->1') && !lg.includes('put 2->2'), lg.join(','));
  const bones = () => b.inventory.slots.filter((x) => x.network_id === BONE).reduce((n, x) => n + x.count, 0);
  assert.strictEqual(bones(), 92, `exactly 100 went in, 92 stay (28 of stack 2 + stack 3): ${lg.join(',')} ${JSON.stringify(b.inventory.slots.filter((x) => x.network_id === BONE).map((x) => x.count))}`);
  lg = fakeServer(b, { orders: list, payout: '(₹0)' });
  const r5 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(!r5.ok && r5.step === 'confirm' && /NAHI/.test(r5.error), JSON.stringify(r5));
  assert.ok(!lg.includes('confirm:16') && lg.at(-1) === 'close', lg.join(','));
  // the order is known to the runner (card) as soon as it is picked - even when the round then fails
  let picked = null;
  fakeServer(b, { orders: list, payout: '(₹0)' });
  await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } }, { onOrder: (o) => { picked = o; } });
  assert.ok(picked && picked.who === "CRYO_008's Order" && picked.total === 20000, 'round tells the order it picked');
  fakeServer(b, { orders: list, payout: '(₹0)' });
  const rn = sp.createRunner({ getBot: () => b, canStart: () => true, say: () => {}, getCfg: () => ({ item: 'bone', pos: { x: 5, y: 6, z: 7 } }), savePos: () => {} });
  rn.start('bot1');
  await until(() => rn.status('bot1').fails >= 1, 8000);
  const tf = rn.status('bot1'); rn.stop('bot1');
  assert.ok(tf.order && tf.order.who === "CRYO_008's Order" && tf.order.filled === 1470 && tf.order.left === 18530 && tf.err.step === 'confirm', `failed round: order + error both on the task: ${JSON.stringify([tf.order, tf.err])}`);
  lg = fakeServer(b, { orders: list, collectSlot: 51 });                   // decoy SELL button (slot 49) also says "collect your loot", comes first
  const r6 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(!lg.includes('storage:49') && lg.includes('storage:51') && r6.ok, `never clicked the sell button: ${lg.join(',')} ${JSON.stringify(r6)}`);
  lg = fakeServer(b, { orders: list, payout: '(₹0)' });
  await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(lg.includes('server reopened deliver') && lg.filter((l) => l.startsWith('take')).length === 3 && bones() === 192 && !b.openContainer, `₹0: loot taken back, all closed: ${lg.join(',')}`);
  ok('fail-safes: min price, Sell/Drop/XP buttons never clicked (player names exempt), never more than the order needs, ₹0 payout = no confirm');

  // ── stuck Deliver loop (the "11 GUIs and nothing happens" bug): order takes less than what went in ──
  lg = fakeServer(b, { orders: [order('tiny', '100 Bone', '70', '0/100')], realLeft: 90 });
  const r9 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r9.ok && r9.delivered.count === 90, JSON.stringify(r9));
  assert.ok(lg.includes('take 0->0') && !b.openContainer, `leftover taken back, GUI really closed: ${lg.join(',')}`);
  assert.strictEqual(bones(), 192 - 90, 'only the 90 the order took are gone; the 10 it refused are back in the inventory');
  lg = fakeServer(b, { orders: list });
  b._held = [item(BONE, '', [], 24)]; b._order = list[0];
  const s9 = []; for (let k = 0; k < 45; k++) s9.push({ network_id: 0 }); s9[15] = b._held[0]; for (let k = 45; k < 54; k++) s9.push(item(-649, ' ')); s9[49] = item(537, 'ᴅᴇʟɪᴠᴇʀ', ['Click to deliver the items placed above']);
  b.openContainer = { windowId: 'stuck', slots: s9 };
  assert.ok(await sp.closeAll(b) && !b.openContainer && bones() === 24, `closeAll gets out of the loop: ${lg.join(',')}`);
  ok('stuck Deliver screen: leftover loot taken back to the inventory, then every GUI really closes (live bug on BattlePie)');

  // ── cursor lag (live: every 2nd round "Deliver click fail: error") ──
  lg = fakeServer(b, { orders: list, cursorLag: 600 });
  const r10 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r10.ok && !lg.includes('deliver rejected'), `waited for the cursor to empty before Deliver: ${JSON.stringify(r10)} ${lg.join(',')}`);
  lg = fakeServer(b, { orders: list, rejectDeliver: 2 });
  const r11 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r11.ok && lg.filter((l) => l === 'deliver rejected').length === 2, `retried Deliver after "error": ${JSON.stringify(r11)} ${lg.join(',')}`);
  lg = fakeServer(b, { orders: list, rejectDeliver: 9 });
  const r12 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(!r12.ok && r12.step === 'deliver' && lg.filter((l) => l === 'deliver rejected').length === 3, `3 tries then fail: ${JSON.stringify(r12)}`);
  assert.ok(await sp.closeAll(b) && !b.openContainer && b.inventory.slots.filter((x) => x.network_id === BONE).length === 3, 'the runner\'s closeAll takes the loot back and closes');
  fakeServer(b, { orders: list });
  b.inventory.slots[30] = item(BONE, '§dMagic Arrow', ['Lobby item'], 1);   // same network_id, but a named kit / lobby item
  const r13 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r13.ok && r13.stacks === 3 && b.inventory.slots[30].network_id === BONE, `named item with the loot's id is never delivered: ${JSON.stringify(r13)}`);
  b.inventory.slots[30] = { network_id: 0 };
  ok('Deliver waits until the server says the cursor is empty; "error" = wait + retry (max 3), then restart');

  // ── never gives up: GUI slow -> re-click; never opens -> fail, close all, restart; runner never stops ──
  lg = fakeServer(b, { orders: list, lag: { ignore: 2 } });
  const r7 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(r7.ok, JSON.stringify(r7));
  assert.strictEqual(lg.filter((l) => l === 'rclick 5').length, 3, `right-clicked again while the spawner GUI did not open: ${lg.join(',')}`);
  lg = fakeServer(b, { orders: list, lag: { ignore: Infinity } });
  const t0 = Date.now();
  const r8 = await sp.round(b, { item: 'bone', pos: { x: 5, y: 6, z: 7 } });
  assert.ok(!r8.ok && r8.step === 'storage' && /1s me nahi khula/.test(r8.error), JSON.stringify(r8));
  assert.ok(Date.now() - t0 >= 950 && lg.filter((l) => l === 'rclick 5').length >= 4, `waited the full time, kept clicking: ${lg.join(',')}`);

  const lag = { ignore: Infinity };
  fakeServer(b, { orders: list, lag });
  let refreshed = 0;
  const realClose = b.closeContainer; b.closeContainer = async () => { if (b.openContainer) refreshed++; return realClose(); };
  const said = [];
  const runner = sp.createRunner({ getBot: () => b, canStart: () => true, say: (_s, level, title) => said.push(`${level} ${title}`), getCfg: () => ({ item: 'bone', pos: { x: 5, y: 6, z: 7 } }), savePos: () => {} });
  runner.start('bot1');
  await until(() => runner.status('bot1').fails >= 6, 15000);
  assert.ok(runner.isRunning('bot1'), 'still running after 6 failed rounds (old code stopped at 5)');
  assert.ok(refreshed >= 6, `every fail closes all GUIs: ${refreshed}`);
  assert.strictEqual(said.filter((t) => /restart/.test(t)).length, 1, `log not spammed: ${said}`);
  assert.ok(runner.status('bot1').err && runner.status('bot1').err.step === 'storage' && /nahi khula/.test(runner.status('bot1').err.msg), 'error kept for the card');
  lag.ignore = 0;                                                          // server answers again
  await until(() => runner.status('bot1').ok >= 1, 15000);
  const tk = runner.status('bot1');
  assert.ok(tk.fails === 0 && tk.err === null, 'recovered: streak 0, error gone from the card');
  assert.ok(said.every((t) => /restart/.test(t)), `only the error log is printed, no success / recovery logs: ${said.join(' | ')}`);
  assert.ok(tk.order && tk.order.who === "CRYO_008's Order" && tk.order.total === 20000 && tk.order.filled === 1470 + 192 && tk.order.left === 18530 - 192, `order filled / left updated after the deliver: ${JSON.stringify(tk.order)}`);
  runner.stop('bot1');
  delete b.refresh;
  ok('GUI slow = right-click again; never opens in time = fail, close all GUIs, restart from step 1; runner never stops, recovers by itself');

  // Stop in the middle of a delivery: the Deliver GUI (with loot in it) is not left open for the server to re-open again and again
  fakeServer(b, { orders: list });
  const rs = sp.createRunner({ getBot: () => b, canStart: () => true, say: () => {}, getCfg: () => ({ item: 'bone', pos: { x: 5, y: 6, z: 7 } }), savePos: () => {} });
  rs.start('bot1');
  await until(() => b.openContainer?.windowId === 'deliver' && b.openContainer.slots.slice(0, 45).some((x) => x.network_id === BONE), 8000);
  rs.stop('bot1');
  await until(() => !b.openContainer, 8000);
  await sleep(300);
  assert.ok(!b.openContainer, 'Stop mid-delivery closes the Deliver GUI');
  assert.ok(b.inventory.slots.filter((x) => x.network_id === BONE).length >= 1, 'loot is back in the inventory');
  ok('Stop in the middle of a delivery: loot taken back and every GUI closed (no Deliver GUI left to re-open)');

  // ── 3. Discord: /spawner on runs the loop, logs, saves; off stops ──
  mkChannel('C1'); mkChannel('LOG');
  await startDiscord();
  for (const f of handlers.clientReady) await f();
  assert.ok(commands.some((c) => c.name === 'spawner'), '/spawner registered');
  const bot = inst.bot1;
  bot.connected = true;
  bot.runExclusive = (fn) => fn();
  fakeServer(bot, { orders: list });
  let last = null;
  const cmd = async (opts = {}) => {
    const get = require('./strictopts')(opts);
    const i = { isAutocomplete: () => false, isChatInputCommand: () => true, commandName: 'spawner', channelId: 'C1', channel: { id: 'C1' }, member: null,
      options: { getString: get, getInteger: get }, reply: async (x) => { last = x; } };
    for (const f of handlers.interactionCreate) await f(i);
    return last;
  };
  const press = async (customId) => {
    const i = { isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => true, isStringSelectMenu: () => false, isModalSubmit: () => false,
      customId, channelId: 'C1', channel: { id: 'C1' }, member: null, message: { edit: async () => {} }, update: async (x) => { last = x; }, reply: async (x) => { last = x; } };
    for (const f of handlers.interactionCreate) await f(i);
    return last;
  };
  const submit = async (fields) => {
    const i = { isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => true, isFromMessage: () => true,
      customId: 'sp:modal:bot1', channelId: 'C1', channel: { id: 'C1' }, member: null, fields: { getTextInputValue: (k) => fields[k] ?? '' }, update: async (x) => { last = x; }, reply: async (x) => { last = x; } };
    for (const f of handlers.interactionCreate) await f(i);
    return last;
  };
  const spCmd = commands.find((c) => c.name === 'spawner');
  assert.deepStrictEqual(spCmd.options.map((o) => o.name), ['session'], '/spawner has no mode/item/min/x/y/z options any more - the card does everything');
  let res = await cmd();
  assert.ok(/\/spawner — bot1/.test(res.embeds[0].title) && /OFF/.test(res.embeds[0].description), `/spawner only opens the card (no toggle): ${JSON.stringify(res)}`);
  assert.ok(!saved().bot1.spawner, 'opening the card saves nothing');
  res = await press('sp:on:bot1');
  assert.ok(/ON/.test(res.embeds[0].description), JSON.stringify(res));
  const cardNow = async () => (await press('sp:show:bot1')).embeds[0].description;
  let d = '';
  for (let k = 0; k < 400 && !/\*\*[1-9]\d*\*\* deliver/.test(d); k++) { await sleep(30); d = await cardNow(); }
  assert.ok(/\*\*1\*\* deliver/.test(d) && /192/.test(d) && /CRYO_008/.test(d), `card shows the delivered order: ${d}`);
  assert.ok(/CRYO_008's Order\*\* · ₹65 each — \*\*1\.66K\*\* \/ \*\*20K\*\* bhara \(8%\) · \*\*18\.34K\*\* baki/.test(d), `whose order + filled / left: ${d}`);
  assert.deepStrictEqual(saved().bot1.spawner, { item: 'bone', pos: { x: 1, y: 2, z: 3 }, on: true }, 'aim-click found the spawner and saved it');
  await sleep(1800);
  assert.ok(!embedsTo('LOG').some((e) => /spawner — bot1/.test(e.title)), `no progress log for a good round: ${JSON.stringify(embedsTo('LOG'))}`);
  res = await press('sp:off:bot1');
  assert.ok(/OFF/.test(res.embeds[0].description) && /\*\*[1-9]\d*\*\* deliver/.test(res.embeds[0].description) && /Aakhri order/.test(res.embeds[0].description), JSON.stringify(res));
  assert.strictEqual(saved().bot1.spawner.on, false);
  ok('/spawner = card only; Start -> aim-click saves the spawner, card shows deliver + whose order / filled / left; no success log; Stop');

  // Edit: Item / Min pop-up and Clear spawner
  res = await submit({ item: 'bone', min: '70' });                            // CRYO pays 65 < 70 -> waits, does not sell
  assert.ok(/min \*\*₹70\*\*/.test(res.embeds[0].description) && saved().bot1.spawner.min === 70 && saved().bot1.spawner.item === 'bone', JSON.stringify(res));
  await press('sp:on:bot1');
  for (let k = 0, w = ''; k < 400 && !/ruka hai/.test(w); k++) { await sleep(30); w = await cardNow(); }
  assert.ok(/ruka hai/.test(await cardNow()) && /₹70/.test(JSON.stringify(last)), 'edited min is used by the loop: ₹65 order not sold');
  await press('sp:off:bot1');
  res = await press('sp:eclear:bot1');
  assert.ok(!('pos' in saved().bot1.spawner) && /hata di/.test(res.embeds[0].description), `Clear spawner removed the saved position: ${JSON.stringify(saved().bot1.spawner)}`);
  await submit({ min: '50' });
  assert.strictEqual(saved().bot1.spawner.min, 50);
  await press('sp:on:bot1');
  for (let k = 0; k < 400 && !saved().bot1.spawner.pos; k++) await sleep(30);
  assert.deepStrictEqual(saved().bot1.spawner.pos, { x: 1, y: 2, z: 3 }, 'running again with no saved spawner: aim-click found it and saved it again');
  await press('sp:off:bot1');
  ok('Edit: min from the pop-up used by the loop; Clear spawner removes the position and the next run saves it again by aim-click');

  console.log(`\nspawner_flow: ${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error('FAILED', e); process.exit(1); });
