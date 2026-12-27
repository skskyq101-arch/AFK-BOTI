'use strict';
// /spawner card (Start / Stop / Once / Refresh, same numbers as the log), light auto-refresh, "GUI opened" spam off,
// macro <-> /spawner refuse rules, synced /guiclick + macro fan-out skip a bot that runs /spawner (or a macro).
// Run: node test/spawner_card_flow.js   (no token / network needed)
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.tmpdir(), `bsb-spcard-${process.pid}`);
process.env.AUTH_DIR = DIR; process.env.DISCORD_TOKEN = 'x'; process.env.DISCORD_CONTROL_ROLE_ID = '';
Object.assign(process.env, { SPAWNER_GAP_MS: '60000', SPAWNER_CARD_MS: '80', SPAWNER_GUI_MS: '200', SPAWNER_OPEN_WAIT_MS: '300', SPAWNER_RECLICK_MS: '100' });
fs.rmSync(DIR, { recursive: true, force: true });
fs.mkdirSync(DIR, { recursive: true });
const season = (channelId) => ({ channelId, server: null, online: false, account: null });
fs.writeFileSync(path.join(DIR, 'sessions.json'), JSON.stringify({
  logChannelId: null, guiLog: { channelId: 'GL', enabled: true, seasons: {} },
  sessions: { bot1: season('C1'), bot2: season('C2'), bot3: season('C3') },
}));

const real = require('discord.js');
let handlers = {}; const sent = [];
const channel = (id) => ({ id, send: async (m) => { sent.push({ id, m }); return {}; } });
class FakeClient {
  constructor() { this.user = { tag: 't' }; this.application = { id: '1' }; this.guilds = { cache: new Map() }; this.channels = { cache: new Map(), fetch: async (id) => channel(id) }; }
  on(e, f) { (handlers[e] ||= []).push(f); return this; }
  once(e, f) { return this.on(e, f); }
  async login() {}
}
class FakeREST { setToken() { return this; } async put() {} }
const key = require.resolve('discord.js');
require.cache[key] = { id: key, filename: key, loaded: true, exports: { ...real, Client: FakeClient, REST: FakeREST } };

const { Bot } = require('../src/bot');
const gui = require('../src/gui');
const sc = require('../src/sc');
const spawner = require('../src/spawner');
let runner = null;                                                        // discord.js ka runner pakad lo (counters set karne ke liye)
const origCreate = spawner.createRunner;
spawner.createRunner = (deps) => { runner = origCreate(deps); return runner; };

let calls = []; const inst = {}; const online = new Set(['bot1', 'bot2', 'bot3']);
const origOn = Bot.prototype.on;
Bot.prototype.on = function (...a) { inst[this.name] = this; return origOn.apply(this, a); };
Bot.prototype.isOnline = function () { return online.has(this.name); };
Object.defineProperty(Bot.prototype, 'connected', { get() { return online.has(this.name); }, set() {}, configurable: true });
Bot.prototype.send = function (t) { calls.push(['send', this.name, t]); };
Bot.prototype.leave = async function () {};
Bot.prototype.join = async function () {};
Bot.prototype.getOpenContainer = function () { return null; };
Bot.prototype.closeContainer = async function () { return true; };
gui.clickSlotOnce = async (bot, slot) => { calls.push(['click', bot.name, String(slot)]); return { ok: true, label: 'Item' }; };
gui.dumpOpenContainer = () => ({ windowId: 3, slots: [] });
sc.runAction = async () => ({ ok: false, error: 'test: koi block nahi' });  // spawner round turant fail -> 60s backoff, kuchh nahi karta

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0; const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };
const text = (p) => (p?.embeds || []).map((e) => `${e.title}\n${e.description}\n${(e.fields || []).map((f) => `${f.name}=${f.value}`).join('\n')}`).join('\n');
const comps = (p) => (p?.components || []).map((r) => (r.toJSON ? r.toJSON() : r)).flatMap((r) => r.components);
const field = (p, re) => (p.embeds[0].fields.find((f) => re.test(f.name)) || {}).value;
const stat = (p, w) => (new RegExp(`\\*\\*([^*]+)\\*\\* ${w}`).exec(p.embeds[0].description) || [])[1];   // 🔁 **14** round  ·  📦 **12** deliver ...
const sentTo = (id) => sent.filter((s) => s.id === id).map((s) => (typeof s.m === 'string' ? s.m : `${(s.m.embeds || []).map((e) => `${e.title} ${e.description}`).join(' ')}${s.m.content || ''}`));
const saved = () => JSON.parse(fs.readFileSync(path.join(DIR, 'sessions.json'), 'utf8')).sessions;
const SY = require('./syncui')(() => handlers);

async function boot() {
  handlers = {};
  delete require.cache[require.resolve('../src/discord')];
  await require('../src/discord').startDiscord();
  for (const f of handlers.clientReady) await f();
}
async function fire(i) { for (const f of handlers.interactionCreate) await f(i); await sleep(20); }
const edits = [];
/** `/spawner` -> the card; `fetchReply` gives a fake message whose edits are recorded. */
async function slash(channelId, opts = {}, msgEdit = null) {
  let out = null;
  const get = require('./strictopts')(opts);
  const msg = { edit: msgEdit || (async (x) => { edits.push(x); }) };
  await fire({ isAutocomplete: () => false, isChatInputCommand: () => true, commandName: 'spawner', channelId, channel: { id: channelId }, member: null,
    options: { getString: get, getInteger: get }, reply: async (x) => { out = x; }, fetchReply: async () => msg });
  return out;
}
/** Card button -> the updated card (and the message the timer may edit). */
async function press(customId, { channelId = 'C1', member = null, edit = null } = {}) {
  let out = null;
  const msg = { edit: edit || (async (x) => { edits.push(x); }) };
  await fire({ isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => true, isStringSelectMenu: () => false, isModalSubmit: () => false,
    customId, channelId, channel: { id: channelId }, member, message: msg, update: async (x) => { out = x; }, reply: async (x) => { out = x; } });
  return out;
}
async function cmd(commandName, channelId, opts = {}, sub = null) {
  let out = null;
  const set = async (x) => { out = x; };
  const get = require('./strictopts')(opts);
  await fire({ isAutocomplete: () => false, isChatInputCommand: () => true, commandName, channelId, channel: { id: channelId }, member: null,
    options: { getString: get, getInteger: get, getChannel: () => null, getSubcommand: () => sub }, reply: set, editReply: set, followUp: set, deferReply: async () => {} });
  return out;
}
// ── /macro run (menu -> macro -> trigger -> pop-up), as in macro_flow ──
const comp1 = (p, id) => comps(p).find((c) => c.custom_id === id);
async function pickMenu(customId, channelId, values) {
  const r = { out: null, modal: null }; const set = async (x) => { r.out = x; };
  await fire({ isAutocomplete: () => false, isChatInputCommand: () => false, isStringSelectMenu: () => true, isModalSubmit: () => false, customId, values, channelId, channel: { id: channelId }, member: null,
    reply: set, update: set, editReply: set, followUp: set, showModal: async (m) => { r.modal = m.toJSON(); } });
  return r;
}
async function runLoop(channelId, name) {
  const p0 = await cmd('macro', channelId, {}, 'run');
  if (!comp1(p0, 'macro:name')) return text(p0);
  await pickMenu('macro:name', channelId, [name]);
  const r = await pickMenu(`macro:when:${name}`, channelId, ['loop']);
  let out = null; const set = async (x) => { out = x; };
  await fire({ isAutocomplete: () => false, isChatInputCommand: () => false, isStringSelectMenu: () => false, isModalSubmit: () => true, customId: `macro:loop:${name}`, channelId, channel: { id: channelId }, member: null,
    fields: { getTextInputValue: (k) => ({ delay: '2s' }[k] ?? '') }, reply: set, update: set, editReply: set, followUp: set });
  return text(out) || String(r.out && text(r.out));
}

(async () => {
  console.log = ((l) => (...a) => { if (/^  ✓|passed/.test(String(a[0]))) l(...a); })(console.log);
  await boot();

  // 1) /spawner only opens the card; Start is a button
  let card = await slash('C1');
  assert.ok(/\/spawner — bot1/.test(card.embeds[0].title) && /OFF/.test(card.embeds[0].description), text(card));
  assert.ok(!runner.isRunning('bot1') && !saved().bot1.spawner, '/spawner does not start anything and saves nothing');
  card = await slash('C1');
  assert.ok(!runner.isRunning('bot1'), 'a second /spawner does not toggle');
  card = await press('sp:on:bot1');
  assert.ok(/ON/.test(card.embeds[0].description), text(card));
  assert.deepStrictEqual(comps(card).map((c) => [c.custom_id, c.label, !!c.disabled]), [['sp:on:bot1', 'Start', true], ['sp:off:bot1', 'Stop', false], ['sp:once:bot1', 'Once', true], ['sp:edit:bot1', 'Edit', false], ['sp:show:bot1', 'Refresh', false]]);
  assert.strictEqual(field(card, /Spawner/), 'jahan bot dekh raha hai');
  assert.ok(runner.isRunning('bot1') && saved().bot1.spawner.on === true);
  assert.deepStrictEqual(Object.keys(saved().bot1.spawner).sort(), ['item', 'on'], 'card adds nothing new to sessions.json (order / error live in memory only)');
  ok('/spawner opens a card (embed + Start/Stop/Once/Edit/Refresh), no toggle; nothing new saved in sessions.json');

  // 2) numbers = the ones the log uses (task.ok / items / money, ₹ in en-IN)
  const t = runner.status('bot1');
  Object.assign(t, { rounds: 14, ok: 12, items: 3456, money: 1234567.89, fails: 0, waiting: false, err: null, last: '192 → ₹14.4K · CRYO_008 @ ₹75', phase: 'sleeping' });
  card = await press('sp:show:bot1');
  assert.strictEqual(stat(card, 'round'), '14');
  assert.strictEqual(stat(card, 'deliver'), '12');
  assert.strictEqual(stat(card, 'items'), '3456');
  assert.strictEqual(stat(card, 'mila'), `₹${Math.round(1234567.89).toLocaleString('en-IN')}`, 'same ₹ format as the "Ab tak" log line');
  assert.ok(/📝 192 → ₹14.4K · CRYO_008 @ ₹75/.test(card.embeds[0].description));
  const line = card.embeds[0].description.split('\n').find((l) => /📦/.test(l));
  assert.ok(/🔁/.test(line) && /deliver/.test(line) && /items/.test(line) && /mila/.test(line), `all four numbers sit in ONE line: ${line}`);
  assert.ok(/auto 0\.08s/.test(card.embeds[0].footer.text), 'footer shows the refresh interval');
  assert.strictEqual(card.embeds[0].fields.length, 3, 'one inline row of 3 fields (compact, horizontal)');
  assert.ok(card.embeds[0].fields.every((f) => f.inline));
  assert.ok(/😴/.test(card.embeds[0].description));
  assert.ok(!/fail/.test(card.embeds[0].description), 'fail streak only when > 0');
  ok('card numbers = the runner numbers the log prints (rounds, deliver, items, ₹ en-IN, last order)');

  // 3) rejoin: bot offline -> card says so, numbers stay; back online -> same numbers, no /spawner needed
  online.delete('bot1');
  card = await press('sp:show:bot1');
  assert.ok(/🟡 \*\*ON\*\* — bot offline/.test(card.embeds[0].description) && stat(card, 'deliver') === '12' && stat(card, 'mila').includes('12,34,568'), text(card));
  online.add('bot1'); t.phase = 'running';
  card = await press('sp:show:bot1');
  assert.ok(/🟢 \*\*ON\*\* — chal raha/.test(card.embeds[0].description) && stat(card, 'deliver') === '12' && runner.status('bot1') === t, 'same task object: counters survive the rejoin');
  t.waiting = true; card = await press('sp:show:bot1');
  assert.ok(/ruka hai/.test(card.embeds[0].description)); t.waiting = false;
  t.phase = 'waiting'; card = await press('sp:show:bot1');
  assert.ok(/⏳/.test(card.embeds[0].description)); t.phase = 'running';
  t.fails = 3; card = await press('sp:show:bot1');
  assert.strictEqual(stat(card, 'fail'), '3'); t.fails = 0;
  ok('rejoin / offline / waiting / min-price pause: card state is honest, counters never reset');

  // 4) Stop: OFF card keeps the last run's numbers; saved on:false; Start again
  card = await press('sp:off:bot1');
  assert.ok(/OFF/.test(card.embeds[0].description) && /Pichhle run/.test(card.embeds[0].description) && stat(card, 'deliver') === '12', text(card));
  assert.deepStrictEqual(comps(card).map((c) => !!c.disabled), [false, true, false, false, false], 'Start/Once enabled, Stop disabled');
  assert.ok(!runner.isRunning('bot1') && saved().bot1.spawner.on === false);
  card = await press('sp:on:bot1');
  assert.ok(runner.isRunning('bot1') && stat(card, 'deliver') === '0' && saved().bot1.spawner.on === true);
  card = await press('sp:once:bot1');                                     // loop already runs
  assert.ok(/pehle se chal raha/.test(card.embeds[0].description) && runner.isRunning('bot1'));
  card = await press('sp:off:bot1');
  card = await press('sp:once:bot1');
  assert.ok(/1️⃣ Ek round shuru/.test(card.embeds[0].description) && saved().bot1.spawner.on === false, 'once starts one round and does not turn the saved on flag');   // (test me round turant fail hota hai, once wahi khatam)
  await press('sp:off:bot1');
  ok('Stop shows the last run, Start/Once work from buttons, once while looping is explained (not "ON")');

  // 5) auto-refresh: one timer, only changed numbers are edited, stops on off / edit failure
  edits.length = 0;
  await press('sp:on:bot1');
  card = await slash('C1');
  runner.status('bot1').phase = 'sleeping';
  await sleep(350);
  const base = edits.length;
  assert.ok(base <= 1, `unchanged card is not re-edited every tick (${base})`);
  runner.status('bot1').ok = 13;
  await sleep(300);
  assert.ok(edits.length === base + 1 && /\*\*13\*\* deliver/.test(edits.at(-1).embeds[0].description), `changed numbers edited once: ${edits.length}`);
  await press('sp:off:bot1');
  const n0 = edits.length; await sleep(300);
  assert.strictEqual(edits.length, n0, 'timer stopped after Stop');
  let failing = 0;
  await press('sp:on:bot1');
  await slash('C1', {}, async () => { failing++; throw new Error('Unknown Message'); });
  runner.status('bot1').ok = 99; await sleep(350);
  assert.strictEqual(failing, 1, 'edit failure (message deleted) stops the timer');
  runner.status('bot1').ok = 100; await sleep(300);
  assert.strictEqual(failing, 1, 'no more edits after the failure');
  await press('sp:off:bot1');
  // spawner khud ruk jaye (jaise once khatam) -> timer ek aakhri OFF edit karke ruk jata hai, phir chalu hone par bhi nahi chalta
  await press('sp:on:bot1');
  edits.length = 0;
  await slash('C1');
  runner.stop('bot1'); await sleep(300);
  assert.ok(edits.length === 1 && /OFF/.test(edits[0].embeds[0].description), `one last OFF edit: ${edits.length}`);
  const e1 = edits.length;
  runner.start('bot1'); runner.status('bot1').ok = 7; await sleep(300);
  assert.strictEqual(edits.length, e1, 'timer is gone after the spawner stopped');
  await press('sp:off:bot1');
  ok('auto-refresh: unchanged = no edit, changed = one edit, stops on Stop and on a failed edit');

  // 6) "GUI opened" line in the season channel: gone while /spawner runs, back when it stops
  sent.length = 0;
  inst.bot1.emit('containerOpen', { windowType: 'container', windowId: 3 }); inst.bot1.emit('containerContent', { windowId: 3, slots: [] });
  await sleep(1800);
  assert.ok(sentTo('C1').some((x) => /GUI opened/.test(x)), 'normal: the line is there');
  await press('sp:on:bot1'); sent.length = 0;
  for (let k = 0; k < 3; k++) { inst.bot1.emit('containerOpen', { windowType: 'container', windowId: 3 }); inst.bot1.emit('containerContent', { windowId: 3, slots: [] }); }
  await sleep(1800);
  assert.ok(!sentTo('C1').some((x) => /GUI opened/.test(x)) && !sentTo('GL').length, `no GUI opened spam while /spawner runs: ${JSON.stringify(sentTo('C1'))}`);
  await press('sp:off:bot1'); sent.length = 0;
  inst.bot1.emit('containerOpen', { windowType: 'container', windowId: 3 }); inst.bot1.emit('containerContent', { windowId: 3, slots: [] });
  await sleep(1800);
  assert.ok(sentTo('C1').some((x) => /GUI opened/.test(x)), 'line is back after /spawner off');
  ok('"GUI opened" line: 0 while /spawner runs, back after off');

  // 6b) once run finishes by itself -> OFF card still shows that run's numbers (bot3 never ran /spawner before)
  await press('sp:once:bot3', { channelId: 'C3' });
  await sleep(200);
  card = await press('sp:show:bot3', { channelId: 'C3' });
  assert.ok(!runner.isRunning('bot3') && /OFF/.test(card.embeds[0].description) && /Pichhle run/.test(card.embeds[0].description) && stat(card, 'round') === '1', `finished once-run keeps its numbers: ${text(card)}`);

  // 7) macro <-> /spawner: refuse with a clear message
  await cmd('macro', 'C2', { name: 'm2' }, 'set'); await cmd('macro', 'C2', { name: 'm2', action: 'cmd', value: '/m2' }, 'add');
  await cmd('macro', 'C3', { name: 'm3' }, 'set'); await cmd('macro', 'C3', { name: 'm3', action: 'cmd', value: '/m3' }, 'add');
  await press('sp:on:bot2', { channelId: 'C2' });                          // bot2: /spawner on
  assert.ok(runner.isRunning('bot2'));
  const refuse = await runLoop('C2', 'm2');
  assert.ok(/\/spawner/.test(refuse) && /spawner off/.test(refuse), `macro refused while /spawner runs: ${refuse}`);
  assert.ok(!calls.some((c) => c[0] === 'send' && c[2] === '/m2'), 'macro never started');
  await press('sp:off:bot2', { channelId: 'C2' });
  const started = await runLoop('C3', 'm3');                               // bot3: macro loop running
  assert.ok(/shuru/.test(started), started);
  const opened = await slash('C3');
  assert.ok(/OFF/.test(opened.embeds[0].description) && !runner.isRunning('bot3'), 'opening the card while a macro runs starts nothing');
  const refuse2 = await press('sp:on:bot3', { channelId: 'C3' });
  assert.ok(/macro stop/.test(JSON.stringify(refuse2)) && !runner.isRunning('bot3'), `spawner refused while a macro runs: ${JSON.stringify(refuse2)}`);
  const refuse3 = await press('sp:on:bot3', { channelId: 'C3' });
  assert.ok(/macro stop/.test(text(refuse3)) && !runner.isRunning('bot3'), 'button start refused too');
  await cmd('macro', 'C3', {}, 'stop');
  ok('macro <-> /spawner: each refuses the other with a clear message (/macro stop, /spawner off)');

  // 8) synced /guiclick: the bot running /spawner (or macro) is skipped - note in the reply AND in its own channel
  await press('sp:on:bot2', { channelId: 'C2' });                          // bot2 /spawner
  await runLoop('C3', 'm3');                                                // bot3 macro
  await SY.pick(['bot1', 'bot2', 'bot3']);
  calls = []; sent.length = 0;
  const gc = await cmd('guiclick', 'C1', { action: 'gui', slot: 2 });
  await sleep(1800);
  const gcText = text(gc) + sentTo('C1').join(' ');
  assert.ok(/skip: bot2 \(`\/spawner` chal raha - `\/spawner off`\), bot3 \(macro \*\*m3\*\* chal raha - `\/macro stop`\)/.test(gcText), gcText);
  assert.ok(calls.some((c) => c[0] === 'click' && c[1] === 'bot1') && !calls.some((c) => c[0] === 'click' && c[1] !== 'bot1'), 'only bot1 clicked');
  assert.ok(sentTo('C2').some((x) => /skip/.test(x) && /spawner/.test(x) && /bot1/.test(x)), `bot2's own channel got the skip line: ${JSON.stringify(sentTo('C2'))}`);
  assert.ok(sentTo('C3').some((x) => /skip/.test(x) && /macro/.test(x)), 'bot3 channel too');
  ok('synced /guiclick skips a bot running /spawner or a macro, tells both channels, the others click');

  // 9) synced macro: peer with /spawner is skipped (other peer runs it)
  await cmd('macro', 'C3', {}, 'stop');
  await SY.off();
  await SY.pick(['bot1', 'bot2', 'bot3']);
  await cmd('macro', 'C1', { name: 'm1' }, 'set'); await cmd('macro', 'C1', { name: 'm1', action: 'cmd', value: '/m1' }, 'add');   // sync: saathiyon ko bhi copy
  calls = []; sent.length = 0;
  const syncRun = await runLoop('C1', 'm1');
  await sleep(1800);
  const all = syncRun + sentTo('C1').join(' ');
  assert.ok(/skip: bot2 \(`\/spawner` chal raha/.test(all), all);
  assert.ok(sentTo('C2').some((x) => /skip/.test(x) && /spawner/.test(x)), 'bot2 channel has the skip line');
  assert.ok(!calls.some((c) => c[0] === 'send' && c[1] === 'bot2'), 'macro did not run on the /spawner bot');
  await cmd('macro', 'C1', {}, 'stop');
  ok('synced macro run: a peer with /spawner running is skipped (note + its channel), never started there');

  // 10) macro chat trigger does nothing while /spawner runs
  await SY.off();
  await cmd('macro', 'C2', { name: 'tr' }, 'set'); await cmd('macro', 'C2', { name: 'tr', action: 'cmd', value: '/tr' }, 'add');
  const macro = require('../src/macro');
  macro.setTrigger('bot2', 'tr', { user: 'skSky', cmd: 'zz', paused: false });
  calls = [];
  inst.bot2.emit('chat', { type: 'chat', sender: 'skSky', message: 'zz' });
  await sleep(300);
  assert.ok(!calls.some((c) => c[2] === '/tr'), 'trigger ignored while /spawner runs');
  await press('sp:off:bot2', { channelId: 'C2' });
  await sleep(1500);
  assert.ok(!calls.some((c) => c[2] === '/tr'), 'the ignored trigger did not wait in the background and fire after /spawner off');
  macro.setTrigger('bot2', 'tr', { user: 'skSky', cmd: 'yy', paused: false });
  inst.bot2.emit('chat', { type: 'chat', sender: 'skSky', message: 'yy' });
  await sleep(1500);
  assert.ok(calls.some((c) => c[2] === '/tr'), 'trigger works again once /spawner is off');
  await cmd('macro', 'C2', {}, 'stop');
  ok('macro chat trigger is ignored while /spawner runs, works after off');


  // 11) order + error on the card (log prints errors only)
  const tk = (await press('sp:on:bot1'), runner.status('bot1'));
  Object.assign(tk, { rounds: 5, ok: 4, items: 800, money: 5000, fails: 0, waiting: false, phase: 'sleeping', err: null, last: '200 → ₹5K',
    order: { who: "CRYO_008's Order", price: 65, priceText: '₹65', total: 20000, filled: 1662, left: 18338 } });
  card = await press('sp:show:bot1');
  let d = card.embeds[0].description;
  assert.ok(/🏷️ Order: \*\*CRYO_008's Order\*\* · ₹65 each — \*\*1\.66K\*\* \/ \*\*20K\*\* bhara \(8%\) · \*\*18\.34K\*\* baki/.test(d), d);
  assert.ok(!/🚨/.test(d) && /📝 200/.test(d), 'no error line when the last round was fine');
  tk.order = { who: "X's Order", price: 70, priceText: '₹70', total: 500, filled: 500, left: 0 };
  d = (await press('sp:show:bot1')).embeds[0].description;
  assert.ok(/\*\*500\*\* \/ \*\*500\*\* bhara \(100%\) · \*\*0\*\* baki/.test(d), d);
  Object.assign(tk, { fails: 3, err: { step: 'orders', msg: '`/orders bone` ka GUI nahi khula', at: Date.now() }, last: 'fail (orders): x' });
  d = (await press('sp:show:bot1')).embeds[0].description;
  assert.ok(/🚨 \*\*Error\*\* \(`orders`\): `\/orders bone` ka GUI nahi khula — lagatar \*\*3\*\* fail/.test(d) && !/📝/.test(d) && stat({ embeds: [{ description: d }] }, 'fail') === '3', d);
  tk.err = { step: 'x', msg: 'y'.repeat(900), at: 0 };
  d = (await press('sp:show:bot1')).embeds[0].description;
  assert.ok(d.length < 1500, 'long error is cut');
  card = await press('sp:off:bot1');
  assert.ok(/Aakhri order/.test(card.embeds[0].description) && /🚨/.test(card.embeds[0].description), 'OFF card keeps the last order and error');
  ok('card shows whose order is being filled (filled / total, left) and the error of the last failed round');

  // 12) Edit: panel (only for you), Item / Min pop-up, Clear spawner
  const ui = async (customId, extra = {}) => {
    const r = { out: null, modal: null };
    await fire({ isAutocomplete: () => false, isChatInputCommand: () => false, isButton: () => !extra.fields, isStringSelectMenu: () => false, isModalSubmit: () => !!extra.fields, isFromMessage: () => true,
      customId, channelId: 'C1', channel: { id: 'C1' }, member: null, message: { edit: async () => {} },
      fields: extra.fields && { getTextInputValue: (k) => extra.fields[k] ?? '' },
      update: async (x) => { r.out = x; }, reply: async (x) => { r.out = x; }, showModal: async (m) => { r.modal = m.toJSON(); } });
    return r;
  };
  let e = (await ui('sp:edit:bot1')).out;
  assert.strictEqual(e.flags, require('discord.js').MessageFlags.Ephemeral, 'edit panel is ephemeral (only you see it)');
  assert.ok(/✏️ \/spawner edit — bot1/.test(e.embeds[0].title) && field(e, /Item/) === '`bone`' && field(e, /Min/) === '₹40' && /saved nahi/.test(field(e, /Spawner/)), text(e));
  assert.deepStrictEqual(comps(e).map((c) => [c.custom_id, c.label, !!c.disabled]), [['sp:eset:bot1', 'Item / Min', false], ['sp:eclear:bot1', 'Clear spawner', true]], 'Clear is disabled when no position is saved');
  const m = (await ui('sp:eset:bot1')).modal;
  assert.strictEqual(m.custom_id, 'sp:modal:bot1');
  assert.deepStrictEqual(m.components.map((r) => [r.components[0].custom_id, r.components[0].value, r.components[0].required]), [['item', 'bone', false], ['min', '40', false]], 'pop-up pre-filled with the current item / min');
  // only min -> item stays
  e = (await ui('sp:modal:bot1', { fields: { item: 'bone', min: '50' } })).out;
  assert.ok(/min \*\*₹50\*\*/.test(e.embeds[0].description) && !/item \*\*/.test(e.embeds[0].description) && field(e, /Min/) === '₹50', text(e));
  assert.deepStrictEqual([saved().bot1.spawner.item, saved().bot1.spawner.min], ['bone', 50]);
  // only item (min blank) -> min stays
  e = (await ui('sp:modal:bot1', { fields: { item: ' Diamond ', min: '' } })).out;
  assert.deepStrictEqual([saved().bot1.spawner.item, saved().bot1.spawner.min], ['diamond', 50]);
  assert.ok(/item \*\*diamond\*\*/.test(e.embeds[0].description) && field(e, /Item/) === '`diamond`');
  e = (await ui('sp:modal:bot1', { fields: { item: '', min: '₹1,000' } })).out;
  assert.strictEqual(saved().bot1.spawner.min, 1000, '₹ and commas are accepted');
  assert.ok(/Kuchh nahi badla/.test((await ui('sp:modal:bot1', { fields: { item: 'diamond', min: '1000' } })).out.embeds[0].description), 'same values = nothing changed');
  for (const bad of [{ item: 'b@d!', min: '' }, { item: '', min: 'abc' }, { item: '', min: '0' }, { item: 'x'.repeat(41), min: '' }, { item: '', min: '-5' }]) {
    const r = (await ui('sp:modal:bot1', { fields: bad })).out;
    assert.ok(/❌/.test(JSON.stringify(r)), `refused ${JSON.stringify(bad)}`);
  }
  assert.deepStrictEqual([saved().bot1.spawner.item, saved().bot1.spawner.min], ['diamond', 1000], 'bad input changes nothing');
  assert.ok(/₹1000/.test(field(await press('sp:show:bot1'), /Item/)) && /`diamond`/.test(field(await press('sp:show:bot1'), /Item/)), 'main card shows the new item / min after Refresh');
  // Clear spawner
  runner.stop('bot1');
  const sess = JSON.parse(fs.readFileSync(path.join(DIR, 'sessions.json'), 'utf8'));
  sess.sessions.bot1.spawner.pos = { x: 5, y: 6, z: 7 };
  fs.writeFileSync(path.join(DIR, 'sessions.json'), JSON.stringify(sess));
  await boot();                                                             // fresh process reads the saved position
  e = (await ui('sp:edit:bot1')).out;
  assert.strictEqual(field(e, /Spawner/), '5 6 7');
  assert.strictEqual(comps(e).find((c) => c.custom_id === 'sp:eclear:bot1').disabled, false);
  e = (await ui('sp:eclear:bot1')).out;
  assert.ok(!('pos' in saved().bot1.spawner) && /saved nahi/.test(field(e, /Spawner/)) && /hata di/.test(e.embeds[0].description) && comps(e).find((c) => c.custom_id === 'sp:eclear:bot1').disabled, 'position gone from sessions.json and the panel');
  assert.deepStrictEqual([saved().bot1.spawner.item, saved().bot1.spawner.min], ['diamond', 1000], 'item / min untouched by Clear');
  assert.strictEqual(field(await press('sp:show:bot1'), /Spawner/), 'jahan bot dekh raha hai');
  ok('Edit: ephemeral panel, pre-filled Item / Min pop-up (min only / item only / both, ₹ and commas, bad input refused), Clear spawner removes only the position');

  console.log(`\nspawner_card_flow: ${passed} passed`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
