'use strict';
// Role-ID access: slash, autocomplete, /sync dropdown, channel messages. Run: node test/access_flow.js
const assert = require('assert');
const unbox = require('./unbox');
const fs = require('fs');
const os = require('os');
const path = require('path');

const access = require('../src/access');
// ---- pure helper ----
assert.deepStrictEqual(access.parseRoleIds(' 111, "222" ;333  111 '), ['111', '222', '333']);
assert.deepStrictEqual(access.parseRoleIds(undefined), []);
assert.deepStrictEqual(access.parseRoleIds(''), []);
const gm = (...ids) => ({ roles: { cache: new Map(ids.map((x) => [x, {}])) } });
assert.strictEqual(access.allowed([], {}), true, 'no roles set -> everyone');
assert.strictEqual(access.allowed(['1'], { member: null }), false, 'DM / no member');
assert.strictEqual(access.allowed(['1', '2'], { member: gm('2') }), true, 'any one role is enough');
assert.strictEqual(access.allowed(['1'], { member: gm('9') }), false);
assert.strictEqual(access.allowed(['1'], { member: { roles: ['5', '1'] } }), true, 'raw API member (roles array)');
assert.strictEqual(access.allowed(['1'], { member: { roles: ['5'] } }), false);
console.log('  ✓ access helper');

const DIR = path.join(os.tmpdir(), `bsb-access-${process.pid}`);
process.env.AUTH_DIR = DIR; process.env.DISCORD_TOKEN = 'x'; process.env.DISCORD_CONTROL_ROLE_ID = '111, 222';
fs.mkdirSync(DIR, { recursive: true });
const season = (channelId) => ({ channelId, server: null, online: false, account: null });
fs.writeFileSync(path.join(DIR, 'sessions.json'), JSON.stringify({
  logChannelId: null, guiLog: { channelId: null, enabled: true, seasons: {} },
  sessions: { bot1: season('C1'), bot2: season('C2') },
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
const calls = [];
Bot.prototype.isOnline = function () { return true; };
Bot.prototype.send = function (t) { calls.push(['send', this.name, t]); };
Bot.prototype.refresh = async function () { calls.push(['refresh', this.name]); return { respawned: false, closedGui: true }; };
gui.invSlotChoices = () => [{ name: 'SECRET diamond', value: '0' }];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 1; const ok = (n) => { passed++; console.log(`  ✓ ${n}`); };

async function slash(commandName, member, opts = {}, sub = null) {
  let out = '';
  const set = async (x) => { out += typeof x === 'string' ? x : unbox(x).content || ''; };
  const i = { isAutocomplete: () => false, isChatInputCommand: () => true, commandName, channelId: 'C1', channel: { id: 'C1' }, member,
    replied: false, deferred: false,
    options: { getString: require('./strictopts')(opts), getInteger: require('./strictopts')(opts), getChannel: () => null, getSubcommand: () => sub },
    reply: set, editReply: set, followUp: set, deferReply: async () => {} };
  for (const f of handlers.interactionCreate) await f(i);
  await sleep(20);
  return out;
}
async function auto(member) {
  let out = null;
  const i = { isAutocomplete: () => true, commandName: 'onjoin', channelId: 'C1', member, options: { getFocused: () => ({ name: 'inv', value: '' }), getSubcommand: () => 'add' }, respond: async (c) => { out = c; } };
  for (const f of handlers.interactionCreate) await f(i);
  return out;
}
async function pick(member, customId = 'sync:pick', values = ['bot1', 'bot2']) {
  let out = '';
  const set = async (x) => { out += typeof x === 'string' ? x : unbox(x).content || ''; };
  const i = { isAutocomplete: () => false, isStringSelectMenu: () => true, isModalSubmit: () => false, isChatInputCommand: () => false, customId, channelId: 'C1', member,
    component: { options: [{ value: 'bot1' }, { value: 'bot2' }] }, values, replied: false, deferred: false, reply: set, update: set, editReply: set, followUp: set };
  for (const f of handlers.interactionCreate) await f(i);
  await sleep(20);
  return out;
}
async function btn(member, customId) {
  let out = '';
  const set = async (x) => { out += typeof x === 'string' ? x : unbox(x).content || ''; };
  const i = { isAutocomplete: () => false, isButton: () => true, isStringSelectMenu: () => false, isModalSubmit: () => false, isChatInputCommand: () => false, customId, channelId: 'C1', member,
    replied: false, deferred: false, reply: set, update: set, editReply: set, followUp: set };
  for (const f of handlers.interactionCreate) await f(i);
  await sleep(20);
  return out;
}
async function modal(member, customId) {
  let out = '';
  const set = async (x) => { out += typeof x === 'string' ? x : unbox(x).content || ''; };
  const i = { isAutocomplete: () => false, isButton: () => false, isStringSelectMenu: () => false, isModalSubmit: () => true, isChatInputCommand: () => false, customId, channelId: 'C1', member,
    fields: { getTextInputValue: () => '55' }, replied: false, deferred: false, reply: set, update: set, editReply: set, followUp: set };
  for (const f of handlers.interactionCreate) await f(i);
  await sleep(20);
  return out;
}
async function say(content, member, extra = {}) {
  const reacts = [];
  const msg = { author: { bot: false, id: 'U1' }, content, channelId: 'C1', member, guild: extra.guild, react: async (e) => reacts.push(e), reply: async () => {} };
  for (const f of handlers.messageCreate) await f(msg);
  await sleep(20);
  return reacts;
}

(async () => {
  const log = console.log; console.log = (...a) => { if (String(a[0]).startsWith('  ✓')) log(...a); }; const warn = console.warn; console.warn = () => {};
  delete require.cache[require.resolve('../src/discord')];
  await require('../src/discord').startDiscord();
  for (const f of handlers.clientReady) await f();

  const good = gm('222'), bad = gm('999'), nobody = null;

  // slash
  assert.ok(/control role/.test(await slash('refresh', bad)), 'wrong role blocked');
  assert.ok(/control role/.test(await slash('refresh', nobody)), 'DM blocked');
  assert.strictEqual(calls.filter((c) => c[0] === 'refresh').length, 0, 'blocked user ran nothing');
  assert.ok(!/control role/.test(await slash('refresh', good)), 'second listed role works');
  assert.ok(!/control role/.test(await slash('refresh', { roles: ['111'] })), 'raw API member works');
  assert.strictEqual(calls.filter((c) => c[0] === 'refresh').length, 2);
  ok('slash: only listed roles run commands (several IDs, raw member, DM blocked)');

  // autocomplete
  assert.deepStrictEqual(await auto(bad), [], 'no suggestions for blocked user');
  assert.deepStrictEqual(await auto(nobody), []);
  assert.ok((await auto(good)).some((c) => /SECRET/.test(c.name)), 'allowed user still gets suggestions');
  ok('autocomplete: blocked users get nothing, allowed users unchanged');

  // sync dropdown
  assert.ok(/control role/.test(await pick(bad)), 'dropdown blocked');
  assert.ok(!/control role/.test(await pick(good)) , 'dropdown allowed');
  ok('/sync dropdown checks role');

  // macro menu (dropdown) bhi role check karta hai
  assert.ok(/control role/.test(await pick(bad, 'macro:name', ['x'])), 'macro menu blocked');
  assert.ok(/control role/.test(await pick(bad, 'macro:when:x', ['once'])), 'macro trigger menu blocked');
  assert.ok(!/control role/.test(await pick(good, 'macro:name', ['x'])), 'macro menu allowed');
  ok('/macro run menu checks role');

  // GUI slot buttons / menus bhi role check karte hain
  assert.ok(/control role/.test(await pick(bad, 'gcs:bot1:3:0', ['1'])), 'gui panel select blocked');
  assert.ok(!/control role/.test(await pick(good, 'gcs:bot1:3:0', ['1'])), 'gui panel select allowed (then fails for other reasons)');
  ok('GUI slot panel checks role');

  // /onjoin use buttons bhi role check karte hain
  assert.ok(/control role/.test(await btn(bad, 'sync:all')), 'sync panel All blocked');
  assert.ok(/control role/.test(await btn(bad, 'sync:off')), 'sync panel OFF blocked');
  assert.ok(!/control role/.test(await btn(good, 'sync:show')), 'sync panel allowed');
  assert.ok(/control role/.test(await btn(bad, 'sp:off:bot1')), 'spawner card Stop blocked');
  assert.ok(/control role/.test(await btn(bad, 'sp:on:bot1')), 'spawner card Start blocked');
  assert.ok(/control role/.test(await btn(bad, 'sp:edit:bot1')), 'spawner Edit blocked');
  assert.ok(/control role/.test(await btn(bad, 'sp:eset:bot1')), 'spawner Item/Min blocked');
  assert.ok(/control role/.test(await btn(bad, 'sp:eclear:bot1')), 'spawner Clear spawner blocked');
  assert.ok(/control role/.test(await modal(bad, 'sp:modal:bot1')), 'spawner Item/Min pop-up submit blocked');
  assert.ok(/control role/.test(await btn(bad, 'oj:off:bot1')), 'onjoin panel off blocked');
  assert.ok(/control role/.test(await btn(bad, 'oj:alloff:-')), 'onjoin panel all-off blocked');
  assert.ok(!/control role/.test(await btn(good, 'oj:show:bot1')), 'onjoin panel allowed');
  ok('/onjoin use buttons check role');

  // channel messages -> game chat
  calls.length = 0;
  assert.deepStrictEqual(await say('hello', bad), ['⛔']);
  assert.deepStrictEqual(await say('hello', nobody), ['⛔']);
  assert.strictEqual(calls.filter((c) => c[0] === 'send').length, 0, 'blocked message never reaches game chat');
  await say('hello', good);
  assert.ok(calls.some((c) => c[0] === 'send' && c[2] === 'hello'), 'allowed message reaches game chat');
  ok('channel messages: blocked -> ⛔ and not sent, allowed -> sent');

  // uncached member: fetched from guild
  calls.length = 0;
  let fetched = 0; let cached = null;
  const guild = { members: { fetch: async () => { fetched++; cached = gm('111'); } } };
  const reacts = []; const msg = { author: { bot: false, id: 'U2' }, content: 'yo', channelId: 'C1', guild, react: async (e) => reacts.push(e), reply: async () => {} };
  Object.defineProperty(msg, 'member', { get: () => cached });
  for (const f of handlers.messageCreate) await f(msg);
  await sleep(20);
  assert.strictEqual(fetched, 1);
  assert.ok(calls.some((c) => c[0] === 'send' && c[2] === 'yo'), 'uncached member got fetched, role checked');
  ok('uncached message member fetched before role check');

  console.log = log; console.warn = warn;
  console.log(`access_flow: ${passed} checks passed`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
