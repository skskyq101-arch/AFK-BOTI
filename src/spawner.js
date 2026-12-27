'use strict';

/**
 * spawner.js - "/spawner": virtual spawner ka loot best /orders buyer ko bechna, loop me.
 *
 *   1. spawner pe right-click (saved x y z; na ho to aim-click - jo block mila wo save ho jata hai)
 *   2. GUI: "Spawner Storage"   3. GUI: "Spawner" (Collect your loot) -> loot inventory me   4. GUI band
 *   5. `/orders <item>` -> har order ka lore padho, sabse zyada ₹/each wala (jisme abhi maal chahiye) chuno
 *   6. loot GUI me daalo -> Deliver -> Confirm -> GUI band. Phir se 1.
 *
 * Buttons NAAM se dhoondhe jaate hain (slot number se nahi) - "Sell All" / "Drop Loot" kabhi click nahi hote.
 * Item ids pe bharosa nahi (Geyser + purana minecraft-data = bone "paper" dikhta hai): loot = order ke icon jaisa network_id.
 * Live-tested: BattlePie survival, 170 Skeleton Spawners, `/orders bone` (2026-12-26).
 */

const gui = require('./gui');
const sc = require('./sc');

const num = (k, d) => (Number.isFinite(Number(process.env[k])) && process.env[k] !== '' && process.env[k] !== undefined ? Number(process.env[k]) : d);
const T = {
  gap: () => num('SPAWNER_GAP_MS', 5000),           // ek round ke baad itna ruko
  gui: () => num('SPAWNER_GUI_MS', 8000),           // GUI khulne / badalne ka max wait
  put: () => num('SPAWNER_PUT_MS', 250),            // har stack GUI me daalne ke beech
  settle: () => num('SPAWNER_SETTLE_MS', 1000),     // loot inventory me aane ka time
  openWait: () => num('SPAWNER_OPEN_WAIT_MS', 90000),   // spawner ka GUI itni der tak na khule to sab band karke shuru se
  reclick: () => num('SPAWNER_RECLICK_MS', 15000),      // us dauran har itne ms par spawner pe dobara right-click
  backoffMax: () => num('SPAWNER_BACKOFF_MAX_MS', 60000), // fail ke baad restart se pehle max itna ruko (1 fail = gap, 2 = 2x gap ...)
  minPrice: () => num('SPAWNER_MIN_PRICE', 40),
  closeWait: () => num('SPAWNER_CLOSE_WAIT_MS', 700),
  syncWait: () => num('SPAWNER_SYNC_WAIT_MS', 3000),     // Deliver se pehle: cursor khali + inventory se loot gaya - itni der tak ruko
  retryGap: () => num('SPAWNER_RETRY_MS', 1000),         // Deliver / Confirm "error" par dobara click se pehle   // GUI band karne ke baad server ka naya GUI (Confirm/Deliver loop) pakadne ka wait      // isse sasta order kabhi nahi (₹0.01 waale orders me loot na lute)
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Text: colours, icons, small caps (ᴅᴇʟɪᴠᴇʀ) -> plain lowercase ──────────────────────────────────────
const SMALL = { ᴀ: 'a', ʙ: 'b', ᴄ: 'c', ᴅ: 'd', ᴇ: 'e', ғ: 'f', ɢ: 'g', ʜ: 'h', ɪ: 'i', ᴊ: 'j', ᴋ: 'k', ʟ: 'l', ᴍ: 'm', ɴ: 'n', ᴏ: 'o', ᴘ: 'p', ǫ: 'q', ʀ: 'r', ꜱ: 's', ᴛ: 't', ᴜ: 'u', ᴠ: 'v', ᴡ: 'w', ʏ: 'y', ᴢ: 'z' };
const norm = (s) => gui.cleanLabel(s).replace(/[ᴀʙᴄᴅᴇғɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ]/g, (c) => SMALL[c]).toLowerCase();

function loreOf(item) {
  const root = item?.extra?.nbt?.nbt?.value ?? item?.raw?.extra?.nbt?.nbt?.value ?? null;
  const l = root?.display?.value?.Lore?.value?.value;
  return Array.isArray(l) ? l.map((x) => gui.cleanLabel(x)) : [];
}

/** "1.47K" -> 1470, "₹9.91M" -> 9910000, "0.5" -> 0.5. Galat -> NaN. */
const MULT = { '': 1, k: 1e3, m: 1e6, b: 1e9, t: 1e12, q: 1e15, qi: 1e18 };
function amount(s) {
  const m = /^\s*₹?\s*([\d.,]+)\s*(qi|[kmbtq])?\s*$/i.exec(String(s ?? ''));
  return m ? Number(m[1].replace(/,/g, '')) * MULT[(m[2] || '').toLowerCase()] : NaN;
}

/**
 * Orders GUI ka ek slot -> { slot, who, item, price, priceText, total, delivered, left, nid } ya null.
 * Lore: ["200K Bone", "₹55 each", "", "183.59K/200K Delivered", "₹9.91M/₹11M Paid", "", "Click to deliver ..."]
 */
function parseOrder(it, slot) {
  if (gui.isEmptySlot(it)) return null;
  const lines = loreOf(it);
  const head = /^([\d.,]+(?:qi|[kmbtq])?)\s+(.+)$/i.exec(lines[0] || '');
  const price = lines.map((l) => /^₹\s*([\d.,]+(?:qi|[kmbtq])?)\s+each$/i.exec(l)).find(Boolean);
  const del = lines.map((l) => /^([\d.,]+(?:qi|[kmbtq])?)\s*\/\s*([\d.,]+(?:qi|[kmbtq])?)\s+delivered$/i.exec(l)).find(Boolean);
  if (!head || !price || !del) return null;
  const total = amount(del[2]); const delivered = amount(del[1]);
  const left = total - delivered;
  return { slot, who: gui.cleanLabel(gui.itemDisplayName(it)), item: head[2].trim().toLowerCase(), price: amount(price[1]), priceText: `₹${price[1]}`, total, delivered, left, nid: Number(it.network_id) };
}

/** Sabse zyada ₹/each wala order jisme abhi maal chahiye (barabar ho to jisme zyada jagah). Sirf exact item ("bone", "bone block" nahi). */
function bestOrder(slots, item, minPrice = T.minPrice()) {
  const want = String(item).trim().toLowerCase();
  return (slots || []).map(parseOrder)
    .filter((o) => o && o.item === want && o.price > 0 && o.price >= minPrice && o.left > 0)
    .sort((a, b) => b.price - a.price || b.left - a.left)[0] || null;
}

/** Khule GUI me wo slot jiska naam ya lore `re` se mile. -1 = nahi. */
function findSlot(oc, re) {
  return (oc?.slots || []).findIndex((it) => !gui.isEmptySlot(it) && !isDanger(it) && [gui.itemDisplayName(it), ...loreOf(it)].some((t) => re.test(norm(t))));
}

/** Fail-safe: in naam / lore wale button KABHI click nahi hote (loot bechna / girana / spawner bechna). */
const DANGER = /sell|drop|\bxp\b|pick ?up|break|remove/;
const isDanger = (it) => !gui.isEmptySlot(it) && !parseOrder(it, 0) && [gui.itemDisplayName(it), ...loreOf(it)].some((t) => DANGER.test(norm(t)));   // order ka naam player ka hai ("xXdropXx's Order") - wo check nahi

/** Confirm screen ka payout: "(₹149.76K)" -> 149760. Nahi mila = NaN. */
function payoutOf(it) {
  const m = loreOf(it).map((l) => /^\(?\s*(₹\s*[\d.,]+(?:qi|[kmbtq])?)\s*\)?$/i.exec(l)).find(Boolean);
  return m ? amount(m[1].replace(/\s+/g, '')) : NaN;
}

const RE = {
  storage: /^spawner storage$/,
  collect: /collect your loot/,
  deliver: /click to deliver the items placed above/,
  confirm: /^click to deliver items$/,
};

/** GUI me `pick(oc)` >= 0 hone tak ruko. @returns {number} slot, -1 = time khatam / ruk gaye */
async function waitSlot(bot, pick, alive, ms = T.gui()) {
  const end = Date.now() + ms;
  while (Date.now() < end && alive() && bot.connected) {
    const oc = bot.getOpenContainer?.();
    const i = oc ? pick(oc) : -1;
    if (i >= 0) { await sleep(150); return i; }
    await sleep(100);
  }
  return -1;
}

/** GUI ka item wapas inventory ke khali slot `dest` me. Live: BattlePie Deliver screen ne "ok" diya. @returns {boolean} */
async function takeBack(bot, slot, dest) {
  const it = bot.getOpenContainer?.()?.slots?.[slot];
  if (gui.isEmptySlot(it)) return false;
  const si = (c, s, id) => ({ slot_type: { container_id: c, dynamic_container_id: undefined }, slot: s, stack_id: id });
  try {
    const reqId = await bot.sendItemStackRequest([{ type_id: 'place', count: gui.countOf(it), source: si('container', slot, gui.stackIdOf(it)), destination: si('hotbar_and_inventory', dest, 0) }]);
    const resp = await gui.waitForEvent(bot, 'itemStackResponse', (p) => (p?.responses || []).some((r) => String(r.request_id) === String(reqId)), 3000);
    const r = resp?.responses?.find((x) => String(x.request_id) === String(reqId));
    return !r || r.status === 'ok';
  } catch { return false; }
}

/**
 * Har GUI band karo - "fasa hua" Deliver bhi. BattlePie: order bhar jaye aur kuch item Deliver screen me bach jayein to
 * band karne par Confirm khulta hai, Confirm band karne par Deliver phir khulta hai (infinite - bot wahin atak jata tha).
 * Isliye Deliver screen me pade items pehle wapas inventory me, phir band. Max `tries` baar. @returns {boolean} sab band hua
 */
async function closeAll(bot, tries = 8) {
  for (let k = 0; k < tries; k++) {
    const oc = bot.getOpenContainer?.();
    if (!oc || !bot.connected) return !oc;
    const d = findSlot(oc, RE.deliver);
    if (d >= 0) {
      const used = new Set();
      for (let s = 0; s < d - (d % 9); s++) {                              // button wali row se upar = items ki jagah
        if (gui.isEmptySlot(oc.slots[s])) continue;
        const dest = (bot.inventory?.slots || []).slice(0, 36).findIndex((x, i) => !used.has(i) && gui.isEmptySlot(x));
        if (dest < 0) break;                                               // inventory full - jo bacha wo server ke paas
        used.add(dest);
        await takeBack(bot, s, dest);
        await sleep(150);
      }
    }
    await bot.closeContainer();
    await sleep(T.closeWait());                                            // server turant naya GUI khole to agle loop me pakdo
  }
  return !bot.getOpenContainer?.();
}

/** "You delivered 2304 Bone and received ₹149.76K" */
function watchDelivered(bot, ms) {
  return new Promise((resolve) => {
    const onChat = (c) => {
      const t = gui.cleanLabel([c?.message, ...(c?.parameters || [])].join(' '));
      const m = /you delivered\s+([\d.,]+(?:qi|[kmbtq])?)\s+.+?\s+and received\s+(₹\s*[\d.,]+(?:qi|[kmbtq])?)/i.exec(t);
      if (m) { done(); resolve({ count: amount(m[1]), money: m[2].replace(/\s+/g, ''), moneyValue: amount(m[2]) }); }
    };
    const timer = setTimeout(() => { done(); resolve(null); }, ms);
    function done() { clearTimeout(timer); bot.removeListener('chat', onChat); }
    bot.on('chat', onChat);
  });
}

/**
 * Ek poora round. Never throws.
 * cfg: { pos?:{x,y,z}, item:'bone' }   hooks: alive(), locked(fn), onFound(pos) - aim-click ne spawner dhoondha, onOrder(order) - order chun liya
 * @returns {{ok:true, empty?:true, order?, delivered?, pos?} | {ok:false, error, step} | {cancelled:true}}
 */
async function round(bot, cfg, hooks = {}) {
  const alive = hooks.alive || (() => true);
  const locked = hooks.locked || ((fn) => fn());
  const item = String(cfg.item || 'bone').trim().toLowerCase();
  let step = 'start';
  const fail = (error) => ({ ok: false, error, step });
  const gone = () => !alive() || !bot.connected;
  const close = async () => { if (bot.getOpenContainer?.()) await closeAll(bot); };
  // Server (Geyser) har stack pehle CURSOR (ui slot 0) pe rakhta hai, phir GUI me; "cursor khali" update der se aata hai.
  // Cursor par maal ho tab Deliver click "error" deta hai (live: har 2nd round). Isliye cursor ki khabar rakhte hain.
  // Kabhi aakhri (chhota) stack server ke cursor pe hi atak jata hai aur kabhi khali nahi hota - tab use khud GUI ke khali slot me rakhte hain.
  let cursor = 0; let cursorItem = null;
  const onSlot = (p) => { if ((p?.window_id === 'ui' || Number(p?.window_id) === 124) && Number(p?.slot) === 0) { cursorItem = p?.item || null; cursor = Number(p?.item?.network_id) ? (Number(p.item.count) || 1) : 0; } };
  const client = bot.client;
  client?.on?.('inventory_slot', onSlot);
  const synced = async (sources) => {                                      // cursor khali + jo slots daale wo inventory me khali
    const end = Date.now() + T.syncWait();
    while (Date.now() < end && !gone()) {
      if (!cursor && sources.every((k) => gui.isEmptySlot(bot.inventory?.slots?.[k]))) return true;
      await sleep(100);
    }
    return false;
  };
  /** Cursor pe atka stack -> Deliver GUI ka pehla khali slot (item_stack_request place cursor -> container). @returns {boolean} cursor khali hua */
  const dropCursor = async () => {
    if (!cursor || !cursorItem) return !cursor;
    const oc = bot.getOpenContainer?.();
    const d = findSlot(oc, RE.deliver);
    if (d < 0) return false;
    const dest = (oc.slots || []).findIndex((x, k) => k < d - (d % 9) && gui.isEmptySlot(x));
    if (dest < 0) return false;
    const si = (c, sl, id) => ({ slot_type: { container_id: c, dynamic_container_id: undefined }, slot: sl, stack_id: id });
    try {
      await locked(async () => {
        const reqId = await bot.sendItemStackRequest([{ type_id: 'place', count: cursor, source: si('cursor', 0, gui.stackIdOf(cursorItem)), destination: si('container', dest, 0) }]);
        await gui.waitForEvent(bot, 'itemStackResponse', (p) => (p?.responses || []).some((r) => String(r.request_id) === String(reqId)), 3000);
        return true;
      });
    } catch { return false; }
    const end = Date.now() + T.syncWait();
    while (cursor && Date.now() < end && !gone()) await sleep(100);
    return !cursor;
  };
  const click = async (slot, what) => {
    const it = bot.getOpenContainer?.()?.slots?.[slot];
    if (isDanger(it)) return `${what}: slot ${slot} ("${norm(gui.itemDisplayName(it))}") sell/drop jaisa button hai - click NAHI kiya (fail-safe)`;
    const r = await locked(() => gui.clickSlotOnce(bot, slot));
    if (!r) return 'cancelled';
    return r.ok ? null : `${what} click fail: ${r.error || r.status}`;
  };
  /** Server ne "error" diya (cursor / state abhi sync nahi) to thoda ruk ke dobara - max 3 baar, sirf jab wahi button abhi bhi khula ho. */
  const clickRetry = async (slot, what, re, sources = []) => {
    let e = null;
    for (let k = 0; k < 3; k++) {
      e = await click(slot, what);
      if (!e || e === 'cancelled' || !/: error$/.test(e)) return e;
      await sleep(T.retryGap());
      if (!(await synced(sources))) await dropCursor();
      if (gone() || findSlot(bot.getOpenContainer?.(), re) !== slot) return e;
    }
    return e;
  };
  try {
    if (!bot.connected) return fail('bot connected nahi hai');

    step = 'spawner';
    const pos = cfg.pos || null;
    const hit = await locked(async () => { await close(); return sc.runAction(bot, pos ? { action: 'click', ...pos } : { action: 'click' }); });
    if (!hit) return { cancelled: true };
    if (!hit.ok) return fail(`spawner right-click: ${hit.error}`);
    const found = !pos && hit.target ? hit.target : null;
    if (found) hooks.onFound?.(found);

    step = 'storage';
    // Server lag / click drop: GUI na khule to har T.reclick() par dobara right-click, max T.openWait(). Phir bhi nahi = fail -> loop sab GUI band karke shuru se.
    const again = pos || found ? { action: 'click', ...(pos || found) } : { action: 'click' };
    const until = Date.now() + T.openWait();
    let clicks = 1;
    let i = -1;
    for (;;) {
      i = await waitSlot(bot, (oc) => findSlot(oc, RE.storage), alive, Math.max(0, Math.min(T.reclick(), until - Date.now())));
      if (i >= 0 || gone() || Date.now() >= until) break;
      const re = await locked(async () => { await close(); return sc.runAction(bot, again); });
      if (!re) return { cancelled: true };
      clicks++;
    }
    if (gone()) return { cancelled: true };
    if (i < 0) return fail(`spawner ka GUI ${Math.round(T.openWait() / 1000)}s me nahi khula (${clicks} right-click) - bot spawner ko dekh / pahunch nahi pa raha?`);
    let e = await click(i, 'Spawner Storage'); if (e) return e === 'cancelled' ? { cancelled: true } : fail(e);

    step = 'collect';
    i = await waitSlot(bot, (oc) => findSlot(oc, RE.collect), alive);
    if (gone()) return { cancelled: true };
    if (i < 0) return fail('storage GUI me "Spawner / Collect your loot" button nahi mila');
    e = await click(i, 'Collect loot'); if (e) return e === 'cancelled' ? { cancelled: true } : fail(e);
    await sleep(T.settle());
    await locked(close);

    step = 'orders';
    if (gone()) return { cancelled: true };
    await locked(async () => { bot.send(`/orders ${item}`); return true; });
    i = await waitSlot(bot, (oc) => (bestOrder(oc.slots, item) || (oc.slots || []).some((s, k) => parseOrder(s, k)) ? 0 : -1), alive);
    if (gone()) return { cancelled: true };
    if (i < 0) return fail(`\`/orders ${item}\` ka GUI nahi khula`);
    const minPrice = Number(cfg.min) > 0 ? Number(cfg.min) : T.minPrice();   // /spawner min:40 ya SPAWNER_MIN_PRICE
    const order = bestOrder(bot.getOpenContainer()?.slots, item, minPrice);
    const top = order ? null : bestOrder(bot.getOpenContainer()?.slots, item, 0);
    if (top) { await locked(close); return { ok: true, waiting: true, top, minPrice, pos: found }; }   // sab order min se sasta: becho mat, loot inventory/storage me rakho
    if (!order) { await locked(close); return fail(`**${item}** ka koi order nahi jisme abhi maal chahiye (price > 0)`); }
    hooks.onOrder?.(order);
    // Loot = order wala network_id + koi custom naam nahi (asli bone ka naam khali hota hai; lobby / kit items ka naam hota hai)
    const isLoot = (it) => !gui.isEmptySlot(it) && Number(it.network_id) === order.nid && !norm(gui.itemDisplayName(it));
    const loot = () => (bot.inventory?.slots || []).slice(0, 36).map((it, k) => (isLoot(it) ? k : -1)).filter((k) => k >= 0);
    if (!loot().length) { await locked(close); return { ok: true, empty: true, order, pos: found }; }
    e = await click(order.slot, 'order'); if (e) return e === 'cancelled' ? { cancelled: true } : fail(e);

    step = 'deliver';
    const dSlot = await waitSlot(bot, (oc) => findSlot(oc, RE.deliver), alive);
    if (gone()) return { cancelled: true };
    if (dSlot < 0) return fail('"Deliver Items" GUI nahi khula');
    let put = 0; let items = 0; let bad = '';
    const used = new Set(); const sources = [];
    for (const src of loot()) {
      if (gone()) return { cancelled: true };
      if (items >= order.left) break;                                      // order me jitna chahiye usse zyada nahi - baaki agle order ko
      const oc = bot.getOpenContainer();
      if (!oc) return fail('Deliver GUI beech me band ho gaya');
      const dest = (oc.slots || []).findIndex((s, k) => !used.has(k) && gui.isEmptySlot(s));
      if (dest < 0) break;                                                 // GUI full - baaki agle round
      if (!isLoot(bot.inventory?.slots?.[src])) continue;                 // beech me inventory badal gaya (server restart -> lobby): galat item mat daalo
      used.add(dest);
      const had = gui.countOf(bot.inventory?.slots?.[src]);
      const r = await locked(() => gui.putInvSlot(bot, src, dest, Math.ceil(order.left - items)));   // aakhri stack ka sirf bacha hissa
      if (!r) return { cancelled: true };
      if (r.acked === false) return fail('server ne put ka jawab nahi diya (kick / restart?) - round roka');
      if (r.ok) { put++; items += r.count || 0; if ((r.count || 0) >= had) sources.push(src); } else bad ||= r.error || 'fail';
      await sleep(T.put());
    }
    if (!put) return fail(`ek bhi stack GUI me nahi gaya${bad ? ` (${bad})` : ''}`);
    await sleep(300);
    if (!(await synced(sources))) await dropCursor();                      // aakhri stack cursor pe atka ho to khud GUI me rakho
    e = await clickRetry(dSlot, 'Deliver', RE.deliver, sources); if (e) return e === 'cancelled' ? { cancelled: true } : fail(e);

    step = 'confirm';
    i = await waitSlot(bot, (oc) => findSlot(oc, RE.confirm), alive);
    if (gone()) return { cancelled: true };
    if (i < 0) return fail('"Confirm Delivery" GUI nahi khula');
    const payout = payoutOf(bot.getOpenContainer()?.slots?.[i]);
    if (!(payout > 0)) { await locked(close); return fail(`Confirm pe payout ${Number.isNaN(payout) ? 'nahi dikha' : '₹0'} - confirm NAHI kiya, GUI band (items inventory me wapas aane chahiye)`); }
    const paid = watchDelivered(bot, 5000);
    e = await clickRetry(i, 'Confirm', RE.confirm); if (e) return e === 'cancelled' ? { cancelled: true } : fail(e);
    const delivered = await paid;
    await sleep(300);
    await locked(close);                                                   // confirm ke baad Deliver GUI phir khulta hai
    return { ok: true, order, stacks: put, items, payout, delivered, pos: found };
  } catch (err) {
    return fail(err.message);
  } finally {
    client?.removeListener?.('inventory_slot', onSlot);
  }
}

// ── Runner: season-wise loop ────────────────────────────────────────────────────────────────────────

/**
 * deps: getBot(season); canStart(season) (onjoin / macro na chal raha ho); say(season, level 'ok'|'warn'|'error'|'info', title, text);
 *       getCfg(season) -> {pos?, item}; savePos(season, pos)
 */
function createRunner(deps) {
  const tasks = new Map();
  const say = (...a) => { try { deps.say(...a); } catch (e) { console.warn(`[Spawner] log fail: ${e.message}`); } };

  const backoff = (fails) => Math.min(T.backoffMax(), T.gap() * Math.max(1, fails));

  /** Stop ke baad bot ke paas koi GUI khula ho (Deliver / Confirm) to items wapas lekar band karo - warna server use baar baar phir kholta hai. */
  const tidy = async (b) => {
    try { if (b?.connected && b.getOpenContainer?.()) await b.runExclusive(async () => { if (b.connected) await closeAll(b); }); } catch { /* connection closing */ }
  };

  async function loop(task) {
    const { season } = task;
    const alive = () => tasks.get(season) === task;
    const title = (x = '') => `🦴 /spawner — ${season}${x}`;
    while (alive()) {
      const b = deps.getBot(season);
      if (!b || !b.connected || !deps.canStart(season)) { task.phase = b?.connected ? 'waiting' : 'offline'; await sleep(1000); continue; }
      task.phase = 'running';
      const cfg = deps.getCfg(season);
      const roundAlive = () => alive() && !!deps.getBot(season)?.connected;
      const r = await round(b, cfg, {
        alive: roundAlive,
        locked: (fn) => b.runExclusive(() => (roundAlive() ? fn() : null)),
        onFound: (pos) => deps.savePos(season, pos),
        onOrder: (o) => { task.order = { who: o.who, price: o.price, priceText: o.priceText, total: o.total, filled: o.delivered, left: o.left }; },   // card: kiska order, kitna bhara
      });
      if (!alive()) { await tidy(b); break; }                             // Stop beech round me aaya: Deliver / Confirm GUI khula na chhodo
      if (r.cancelled) { await sleep(1000); continue; }                   // disconnect: rejoin ke baad phir chalega
      task.rounds++;
      if (r.ok) {
        task.fails = 0; task.err = null;
        if (r.waiting) {
          task.last = `sabse accha order ${r.top.priceText} < min ₹${r.minPrice} - nahi becha, ruk raha`;
          task.waiting = true;
        } else if (r.empty) { task.last = 'storage khali'; task.waiting = false; }
        else {
          const d = r.delivered;
          task.waiting = false;
          task.ok++; task.items += d?.count || 0; task.money += d?.moneyValue || 0;
          task.last = `${d ? `${d.count} → ${d.money}` : `${r.stacks} stack`} · ${r.order.who} @ ${r.order.priceText}`;
          const n = d?.count ?? r.items ?? 0;                                // order me ab kitna bhara / kitna baki
          task.order = { who: r.order.who, price: r.order.price, priceText: r.order.priceText, total: r.order.total, filled: Math.min(r.order.total, r.order.delivered + n), left: Math.max(0, r.order.left - n) };
        }
      } else {
        task.fails++; task.totalFails++;
        task.last = `fail (${r.step}): ${r.error}`;
        task.err = { step: r.step, msg: String(r.error || ''), at: Date.now() };       // card pe dikhta hai, agli success par hat jata hai
        // Kabhi band nahi hota: sab GUI band (mara ho to respawn), phir round shuru se. Log: streak ka pehla fail + har 10th.
        try { await b.runExclusive(async () => { if (!b.connected) return; await closeAll(b); if (b.dead) await b.refresh(); }); } catch { /* connection closing */ }
        const wait = backoff(task.fails);
        if (task.fails === 1 || task.fails % 10 === 0) {
          say(season, 'warn', title(' — restart'), `Step **${r.step}**: ${r.error}\n🔁 Sab GUI band kiye - **${Math.round(wait / 1000)}s** baad shuru se (lagatar fail: **${task.fails}**). Loop band nahi hoga - rokna ho to \`/spawner off\``);
        }
      }
      if (task.once) { tasks.delete(season); deps.onStop?.(season, task); break; }
      task.phase = 'sleeping';
      await sleep(r.ok ? (r.waiting ? T.backoffMax() : r.empty ? Math.max(T.gap(), 15000) : T.gap()) : backoff(task.fails));
    }
  }

  /** @returns {{ok:true}|{ok:false,error}} */
  function start(season, { once = false } = {}) {
    if (tasks.has(season)) return { ok: false, error: 'pehle se chal raha hai' };
    const task = { season, once, rounds: 0, ok: 0, fails: 0, totalFails: 0, items: 0, money: 0, last: '', order: null, err: null, phase: 'starting', since: Date.now() };
    tasks.set(season, task);
    const run = () => loop(task).catch((e) => {                              // andar ki galti bhi loop nahi maarti: 10s baad phir
      console.warn(`[Spawner:${season}] ${e.stack || e.message}`);
      if (tasks.get(season) === task) setTimeout(() => { if (tasks.get(season) === task) run(); }, 10000);
    });
    run();
    return { ok: true };
  }
  const stop = (season) => { const t = tasks.get(season) || null; tasks.delete(season); return t; };
  const status = (season) => tasks.get(season) || null;
  return { start, stop, status, isRunning: (season) => tasks.has(season) };
}

module.exports = { norm, loreOf, amount, parseOrder, bestOrder, findSlot, isDanger, payoutOf, closeAll, takeBack, round, createRunner, T, RE };
