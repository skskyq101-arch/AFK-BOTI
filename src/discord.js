'use strict';

/**
 * discord.js - ONE Discord bot controlling any number of Minecraft bots ("seasons").
 *
 *   /newseason name        create a bot and bind it to THIS channel
 *   /login [name]          Microsoft login only (no server) - links this channel to the season
 *   /join address [port]   join a server (RakNet <-> NetherNet smart switch, 3 cycles)
 *   /leave                 leave the server
 *   /setlogchannel         this channel gets logs (Microsoft login links, transport swaps, errors)
 *   /guiclick action slot   GUI slot click / inventory item use
 *   /setguilog             all seasons' GUI info -> this channel (hamesha ON, off ka option nahi)
 *   /refresh               bot mar gaya to respawn, GUI khula ho to close
 *   /removeseason name     delete a season (stops the bot)
 *   /seasons               dashboard: har season ka account, server, proxy, uptime + totals
 *   /sc set user cmd action x y z [block]   saved player jab game chat me exactly `cmd` bheje to bot block pe right-click
 *                          (lever/door/trapdoor) ya inventory ka block place kare (sc.js)
 *   /sc run action x y z [block]   wahi action ABHI ek baar (chest/spawner access) - JSON me save nahi
 *   /sc del [sc]           saved sc delete (naam suggest hote hain)
 *   /onjoin add|list|del   join / reconnect ke baad apne aap: command, inventory item, GUI click (onjoin.js)
 *   /sync                  panel: bots chuno (dropdown) / All bots / Sync OFF - ek ke channel ka command sab synced par chale (sync.js, save nahi hota)
 *   /status                bot ki poori status: username, server, proxy, uptime, potion, zinda/mara + mods ✅/❌
 *   /hit [on|off]          auto-hit: har 1.5s left-click (paas ka mob maaro); dobara /hit = band. Card me Start/Stop button
 *   /spawner                virtual spawner ka card panel (Start/Stop/Once/Edit): loot collect -> /orders me sabse mehenga order -> deliver, loop (spawner.js)
 *
 * Chat bridge: whatever is typed in a season's channel goes to Minecraft through that
 * season's bot ("/cmd" = command, anything else = chat). In-game chat is mirrored back.
 */

const {
  Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, Events, MessageFlags,
  ActionRowBuilder, StringSelectMenuBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, ButtonBuilder, ButtonStyle,
} = require('discord.js');
const store = require('./store');
const { Bot, HIT } = require('./bot');
const authSync = require('./auth_cache_sync');
const { explain } = require('./explain');
const gui = require('./gui');
const sc = require('./sc');
const { createSync } = require('./sync');
const onjoin = require('./onjoin');
const macro = require('./macro');
const spawner = require('./spawner');
const ui = require('./ui');
const access = require('./access');
const fs = require('fs');
const path = require('path');

const NAME_RE = /^[a-zA-Z0-9_-]{1,32}$/;

// Shadowsocks proxies for /join (proxies.json: [{ "location", "link" }]).
// The choice shows location + address:port; its value is the address:port.
const PROXIES = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(process.cwd(), 'proxies.json'), 'utf8'))
      .map((p) => ({ ...p, id: String(p.link).split('@')[1]?.split('#')[0] }))
      .filter((p) => p.id);
  } catch { return []; }
})();
const proxyLabel = (p) => `${p.location} · ${p.id}`;
const MAX_BUFFER = 300;               // lines kept per channel while waiting for the next flush
const FLUSH_MS = 1500;
const EPHEMERAL = MessageFlags.Ephemeral;
const WAIT_GUI_OPEN_MS = 3000;           // GUI khula hai par content abhi aa raha (slow network) - itna wait, phir click
const SYNC_JOIN_GAP_MS = 3000;           // /sync + /join: bots ek-ek karke judte hain (logins ek saath na ho)
const ONJOIN_MAX_RUNS = 3;               // 5 min me itni baar chal chuka (bot baar-baar rejoin kar raha) to ab dheema: har 2 min me ek baar
const ONJOIN_WINDOW_MS = 5 * 60 * 1000;
const ONJOIN_SLOW_GAP_MS = Number(process.env.ONJOIN_GAP_MS) || 2 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Embed "boxes" (GUI log, bot log, important messages) ─────────────────────────────────────
const COLORS = { gui: 0x5865F2, closed: 0x747F8D, ok: 0x57F287, warn: 0xFEE75C, error: 0xED4245, death: 0x992D22, login: 0xF1C40F, info: 0x5865F2, macro: 0x9B59B6 };
const fitText = (s, max = 3900) => { const t = String(s); return t.length > max ? `${t.slice(0, max - 14)}\n… (kat gaya)` : t; };
/** { embed } item for the outbox (rendered as a coloured box). */
function box({ color, title, description, fields, footer }) {
  return { embed: { title: String(title).slice(0, 250), description: description ? fitText(description) : undefined, color, fields, footer: footer ? { text: String(footer).slice(0, 2000) } : undefined, timestamp: new Date().toISOString() } };
}
/** 3725 -> "1h 2m", 59 -> "59s", 200000 -> "2d 7h 33m" */
function fmtDur(ms) {
  const t = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(t / 86400); const h = Math.floor((t % 86400) / 3600); const m = Math.floor((t % 3600) / 60); const x = t % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${x}s`;
  return `${x}s`;
}
const EMOJI_LEVEL = [
  [['❌', '🔴', '🚫', '⛔', '💀'], COLORS.error],
  [['⚠', '📡', '🌐', '⏱', '🔌', '⏳', '🔢', '☁', '🛠', '🔁', '🟠', '🆕'], COLORS.warn],
  [['🔑'], COLORS.login],
  [['✅', '🟢'], COLORS.ok],
];
const colorOfEmoji = (emoji) => {
  const e = String(emoji || '').replace(/\uFE0F/g, '');
  return (EMOJI_LEVEL.find(([list]) => list.includes(e)) || [0, COLORS.info])[1];
};

const clean = (s) => String(s ?? '').replace(/§./g, '').trim();
const clip = (e, n = 300) => { const m = String(e?.message || e || ''); return m.length > n ? `${m.slice(0, n - 1)}…` : m; };

function chunk(text, size = 1900) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size / 2) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length) out.push(rest);
  return out;
}

/** In-game text packet -> one Discord line (or null to skip). */
function formatChat({ type, sender, message, parameters }) {
  if (['popup', 'jukebox_popup', 'tip'].includes(type)) return null;          // action-bar spam
  if (type === 'translation') {
    const params = (parameters || []).map(clean);
    const key = String(message || '');
    if (/chat\.type\.(text|emote|announcement)/.test(key)) return `**${params[0] || '?'}**: ${params[1] || ''}`;
    let i = 0;
    const text = clean(key).replace(/^%/, '').replace(/%s|%\d\$s/g, () => params[i++] ?? '');
    const full = i === 0 && params.length ? `${text} ${params.join(' ')}` : text;
    return full.trim() || null;
  }
  const msg = clean(message);
  if (!msg) return null;
  const who = clean(sender);
  return who && who.toLowerCase() !== 'undefined' ? `**${who}**: ${msg}` : msg;
}

function buildCommands() {
  const session = (o) => o.setName('session').setDescription("Season name (default: this channel's)").setRequired(false).setAutocomplete(true);
  return [
    new SlashCommandBuilder().setName('newseason').setDescription('Create a bot and bind it to this channel')
      .addStringOption((o) => o.setName('name').setDescription('Short name, e.g. bot1').setRequired(true)),
    new SlashCommandBuilder().setName('login').setDescription('Microsoft login (bina server join kiye) - is channel ko bot se link karta hai')
      .addStringOption((o) => o.setName('name').setDescription('Naya season ka naam (sirf jab ye channel abhi kisi season se linked nahi)').setRequired(false)),
    new SlashCommandBuilder().setName('join').setDescription('Join a Bedrock server')
      .addStringOption((o) => o.setName('address').setDescription('Server IP or hostname').setRequired(true))
      .addIntegerOption((o) => o.setName('port').setDescription('Port (default 19132)').setRequired(false).setMinValue(1).setMaxValue(65535))
      .addStringOption((o) => {
        o.setName('proxy').setDescription('Join through a proxy (location · address:port) - NetherNet servers only').setRequired(false);
        if (PROXIES.length) o.addChoices(...PROXIES.slice(0, 25).map((p) => ({ name: proxyLabel(p).slice(0, 100), value: p.id })));
        return o;
      })
      .addStringOption(session),
    new SlashCommandBuilder().setName('leave').setDescription('Leave the server').addStringOption(session),
    new SlashCommandBuilder().setName('reconnect').setDescription('Saved server + same proxy par wapas join (retry khatam ya /leave ke baad bhi)').addStringOption(session),
    new SlashCommandBuilder().setName('setlogchannel').setDescription('Send logs to this channel')
      .addChannelOption((o) => o.setName('channel').setDescription('Other channel (default: this one)').setRequired(false)),
    new SlashCommandBuilder().setName('guiclick')
      .setDescription('GUI ka slot click ya bot ke inventory ka item use (server selector etc.)')
      .addStringOption((o) => o.setName('action').setDescription('inv = apne inventory ka item use · gui = khule GUI ka slot click').setRequired(true)
        .addChoices({ name: 'inv - inventory item use (server selector etc.)', value: 'inv' }, { name: 'gui - khule GUI ka slot click', value: 'gui' }))
      .addIntegerOption((o) => o.setName('slot').setDescription('Slot - suggestions me asli item naam (inv: 0-8 hotbar, 9-35 inventory)').setRequired(true).setAutocomplete(true))
      .addStringOption(session),
    new SlashCommandBuilder().setName('setguilog').setDescription('Saare seasons ke bots ki GUI info is channel me aayegi')
      .addChannelOption((o) => o.setName('channel').setDescription('Other channel (default: this one)').setRequired(false)),
    new SlashCommandBuilder().setName('refresh').setDescription('Bot mar gaya ho to respawn karo, aur khula GUI ho to close karo').addStringOption(session),
    new SlashCommandBuilder().setName('status').setDescription('Is bot ki status: proxy, server, username, uptime, potion, zinda/mara + mods on/off').addStringOption(session),
    new SlashCommandBuilder().setName('hit').setDescription('Auto-hit: har 1.5s left-click, paas ka mob maaro - dobara /hit = band')
      .addStringOption((o) => o.setName('mode').setDescription('on / off (khali = ulta kar do: chal raha ho to band, band ho to shuru)').setRequired(false)
        .addChoices({ name: 'on', value: 'on' }, { name: 'off', value: 'off' }))
      .addStringOption(session),
    new SlashCommandBuilder().setName('spawner').setDescription('Spawner card panel: Start / Stop / Once / Edit (item, min, spawner position) - sab buttons se')
      .addStringOption(session),
    new SlashCommandBuilder().setName('removeseason').setDescription('Delete a season (the bot leaves first)').addStringOption(session),
    new SlashCommandBuilder().setName('seasons').setDescription('Dashboard: every season - account, server, proxy, uptime'),
    new SlashCommandBuilder().setName('sc').setDescription('Chat trigger: player + command save karo, game me bheje to bot action kare')
      .addSubcommand((s) => s.setName('set').setDescription('Save player + chat command + what the bot does')
        .addStringOption((o) => o.setName('user').setDescription('Minecraft username').setRequired(true))
        .addStringOption((o) => o.setName('cmd').setDescription('In-game chat trigger command, e.g. pull').setRequired(true))
        .addStringOption((o) => o.setName('action').setDescription('click = block pe right-click (lever/door/trapdoor) · place = inventory ka block place').setRequired(true)
          .addChoices({ name: 'click - right-click block (lever, trapdoor, door...)', value: 'click' }, { name: 'place - place a block from inventory', value: 'place' }))
        .addIntegerOption((o) => o.setName('x').setDescription('Block X (x y z khali = bot jahan dekh raha hai wahi click)').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addIntegerOption((o) => o.setName('y').setDescription('Block Y').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addIntegerOption((o) => o.setName('z').setDescription('Block Z').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addStringOption((o) => o.setName('block').setDescription('action:place - bot ke inventory ka block (suggestions)').setRequired(false).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('run').setDescription('Run the action ONCE now (chest / spawner / lever...) - nothing is saved')
        .addStringOption((o) => o.setName('action').setDescription('click = block pe right-click · place = inventory ka block place').setRequired(true)
          .addChoices({ name: 'click - right-click block (chest, spawner, lever, trapdoor...)', value: 'click' }, { name: 'place - place a block from inventory', value: 'place' }))
        .addIntegerOption((o) => o.setName('x').setDescription('Block X (x y z khali = bot jahan dekh raha hai wahi click)').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addIntegerOption((o) => o.setName('y').setDescription('Block Y').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addIntegerOption((o) => o.setName('z').setDescription('Block Z').setRequired(false).setMinValue(-30000000).setMaxValue(30000000))
        .addStringOption((o) => o.setName('block').setDescription('action:place - bot ke inventory ka block (suggestions)').setRequired(false).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('del').setDescription('Delete a saved /sc (names are suggested)')
        .addStringOption((o) => o.setName('sc').setDescription('Which saved /sc to delete (suggestions)').setRequired(false).setAutocomplete(true))),
    new SlashCommandBuilder().setName('onjoin').setDescription('Server join / reconnect ke baad apne aap chalne wale kaam')
      .addSubcommand((s) => s.setName('add').setDescription('Naya kaam: command, ya inventory item + GUI slot')
        .addStringOption((o) => o.setName('cmd').setDescription('Command ya chat, jaise /server survival').setRequired(false))
        .addIntegerOption((o) => o.setName('inv').setDescription('Inventory slot ka item use karo (suggestions)').setRequired(false).setMinValue(0).setMaxValue(35).setAutocomplete(true))
        .addIntegerOption((o) => o.setName('gui').setDescription('GUI khulne ke baad is slot par click').setRequired(false).setMinValue(0).setMaxValue(255).setAutocomplete(true))
        .addStringOption((o) => o.setName('time').setDescription('Kitni der baad, jaise 3s (default 3s)').setRequired(false)))
      .addSubcommand((s) => s.setName('list').setDescription('Saved kaam dikhao'))
      .addSubcommand((s) => s.setName('panel').setDescription('Buttons: kaunsa saved onjoin chalega chuno, ya onjoin off karo'))
      .addSubcommand((s) => s.setName('del').setDescription('Saved kaam delete karo')
        .addStringOption((o) => o.setName('step').setDescription('Kaunsa (suggestions)').setRequired(true).setAutocomplete(true))),
    new SlashCommandBuilder().setName('macro').setDescription('Macro: saved kaamon ki list - ek baar, loop me, inventory full par ya game chat se')
      .addSubcommand((s) => s.setName('set').setDescription('Naya khali macro banao')
        .addStringOption((o) => o.setName('name').setDescription('Macro ka naam (a-z, 0-9, _ -)').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('add').setDescription('Macro me step jodo (har step ke beech apne aap 2s)')
        .addStringOption((o) => o.setName('name').setDescription('Kis macro me (suggestions)').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('action').setDescription('Kya karna hai').setRequired(true).addChoices(
          { name: 'gui - khule GUI ka slot click', value: 'gui' },
          { name: 'inv - inventory slot ka item use', value: 'inv' },
          { name: 'putinv - inventory ka saman khule GUI me daalo', value: 'putinv' },
          { name: 'rclick - block pe right-click', value: 'rclick' },
          { name: 'cmd - command ya chat bhejo', value: 'cmd' },
          { name: 'wait - ruko', value: 'wait' },
          { name: 'close - GUI band karo', value: 'close' }))
        .addStringOption((o) => o.setName('value').setDescription('gui/inv: slot · putinv: all/slot/item · rclick: x y z / aim · cmd: text · wait: 10s · close: -').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('time').setDescription('Is step se pehle kitni der, jaise 3s (default 2s apne aap)').setRequired(false)))
      .addSubcommand((s) => s.setName('show').setDescription('Macro ke steps dikhao')
        .addStringOption((o) => o.setName('name').setDescription('Kaunsa macro (suggestions)').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('list').setDescription('Is season ke saare macro'))
      .addSubcommand((s) => s.setName('del').setDescription('Macro ka step, chat trigger ya poora macro delete karo')
        .addStringOption((o) => o.setName('name').setDescription('Kaunsa macro (suggestions)').setRequired(true).setAutocomplete(true))
        .addStringOption((o) => o.setName('step').setDescription('Kaunsa (suggestions)').setRequired(true).setAutocomplete(true)))
      .addSubcommand((s) => s.setName('run').setDescription('Macro chalao - menu khulega: macro chuno, phir trigger (one time / full inv / loop / chat)'))
      .addSubcommand((s) => s.setName('status').setDescription('Kaunsa macro chal raha hai, kis step par, triggers'))
      .addSubcommand((s) => s.setName('stop').setDescription('Sab kuch roko: chalta macro, loop, inventory-full wait aur chat triggers')),
    new SlashCommandBuilder().setName('sync').setDescription('Sync panel: kaun se bots jude hon (select karo), ek channel ka command sab synced bots par chale'),
  ].map((c) => c.toJSON());
}

async function startDiscord() {
  const token = process.env.DISCORD_TOKEN;
  const guildId = String(process.env.DISCORD_GUILD_ID || '').trim().replace(/^["']|["']$/g, '') || null;
  const roleIds = access.parseRoleIds(process.env.DISCORD_CONTROL_ROLE_IDS || process.env.DISCORD_CONTROL_ROLE_ID);   // ek ya kai role ID

  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [] },              // in-game text must never ping @everyone / roles
  });

  let data = store.load();
  const onlineSince = new Map();                 // season -> ms jab current connection spawn hui (uptime)
  const seasonOfChannel = (channelId) => store.sessionForChannel(data, channelId) || (bots.size === 1 ? [...bots.keys()][0] : null);   // /sc: channel -> season
  let scList = sc.loadAll();                     // saved /sc list - restart ke baad bhi wapas load hota hai
  const bots = new Map();                        // name -> Bot
  const sync = createSync();                     // /sync group - jaan-boojh kar save nahi hota
  const pendingJoins = new Map();                // season -> timer (synced /join apni baari ka wait kar raha)
  const outbox = new Map();                      // channelId -> lines waiting to be sent
  const logBacklog = [];                         // log lines before /setlogchannel was used
  const channelCache = new Map();

  const hasRole = (x) => access.allowed(roleIds, x);
  if (roleIds.length) console.log(`[Discord] 🔒 Sirf ${roleIds.length} role ID wale log bot chala sakte hain.`);
  else console.warn('[Discord] ⚠️ DISCORD_CONTROL_ROLE_ID set nahi hai - server ka koi bhi member bot chala sakta hai.');
  const persist = () => store.save(data);
  const sessionOf = (name) => data.sessions[name];

  // ── Outgoing messages (batched, so a busy chat cannot hit Discord's rate limit) ──
  /** Bot ke apne messages: string bhi box ban jata hai. Game chat ke liye seedha `push`. */
  function queueTo(channelId, item) {
    if (typeof item !== 'string') return push(channelId, item);
    for (const b of ui.boxes(item)) push(channelId, b);
  }
  function push(channelId, item) {                    // item: string (plain line) or box() embed
    if (!channelId || !item) return;
    if (!outbox.has(channelId)) outbox.set(channelId, []);
    const buf = outbox.get(channelId);
    if (buf.length >= MAX_BUFFER) buf.shift();
    buf.push(item);
  }

  function sendLog(item) {
    if (data.logChannelId) return queueTo(data.logChannelId, item);
    if (logBacklog.length >= 100) logBacklog.shift();
    logBacklog.push(item);
  }

  async function getChannel(id) {
    if (channelCache.has(id)) return channelCache.get(id);
    try {
      const ch = client.channels.cache.get(id) || await client.channels.fetch(id);
      if (ch) channelCache.set(id, ch);
      return ch;
    } catch { return null; }
  }

  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      for (const [channelId, items] of outbox) {
        if (!items.length) continue;
        outbox.set(channelId, []);
        const ch = await getChannel(channelId);
        if (!ch?.send) { console.warn(`[Discord] channel ${channelId} unreachable - dropped ${items.length} message(s)`); continue; }
        const send = async (payload) => { try { await ch.send(payload); } catch (e) { console.warn(`[Discord] send failed: ${e.message}`); } };
        let lines = []; let embeds = [];
        const flushLines = async () => { if (lines.length) { for (const part of chunk(lines.join('\n'))) await send({ content: part }); lines = []; } };
        const flushEmbeds = async () => { for (const group of ui.batches(embeds.splice(0))) await send({ embeds: group }); };
        for (const it of items) {                       // order preserved: text lines and boxes never reorder
          if (typeof it === 'string') { await flushEmbeds(); lines.push(it); }
          else if (it.components) { await flushLines(); await flushEmbeds(); await send({ embeds: [it.embed], components: it.components }); }   // GUI box + click buttons (ek hi message)
          else { await flushLines(); embeds.push(it.embed); }
        }
        await flushLines(); await flushEmbeds();
      }
    } finally { flushing = false; }
  }
  setInterval(flush, FLUSH_MS).unref?.();

  // ── Microsoft login -> env var blob (persistent disk na ho to) ──────────────────
  const authDumped = new Set();
  const lastDump = new Map();
  async function dumpAuth(name) {
    const d = authSync.dumpToEnvValue(name);
    if (!d || lastDump.get(name) === d.value) return;     // same blob already sent
    lastDump.set(name, d.value);
    console.log(`\n[AuthCacheSync:${name}] ${d.envVar} (host ke env var me daalo):\n${d.envVar}=${d.value}\n`);
    const ch = data.logChannelId && await getChannel(data.logChannelId);
    if (!ch?.send) return;
    try {
      await ch.send({
        content: `🔐 **${name}** login saved. File ki poori line host ke env var me paste karo (naam: \`${d.envVar}\`) taaki restart pe login na maange.\n⚠️ Ye tera Microsoft token hai - is channel ko private rakho.`,
        files: [{ attachment: Buffer.from(`${d.envVar}=${d.value}`, 'utf8'), name: `${d.envVar}.txt` }],
      });
    } catch (e) { console.warn(`[AuthCacheSync] log channel pe file nahi gayi: ${e.message}`); }
  }

  // ── Repeat-message filter: same error on every retry prints ONCE ──────────────────────────────
  const DEDUPE_MS = 30 * 60 * 1000;
  const dedupe = new Map();                 // `${season}|${channel}|${normalised text}` -> { at, hidden }
  const normKeyText = (t) => String(t).replace(/\d+(?:\.\d+)?/g, '#').replace(/\s+/g, ' ').trim().slice(0, 300);
  /** text to send, or null when an identical message was already printed recently. */
  function once(name, channelId, text) {
    const k = `${name}|${channelId}|${normKeyText(text)}`;
    const e = dedupe.get(k);
    const now = Date.now();
    if (!e) { dedupe.set(k, { at: now, hidden: 0 }); return text; }
    if (now - e.at > DEDUPE_MS) {
      const h = e.hidden; e.at = now; e.hidden = 0;
      return h ? `${text}\n🔕 (ye message pichle 30 min me ${h} baar aur aaya)` : text;
    }
    e.hidden++;
    return null;
  }
  function takeHidden(name) {               // success / reset: kitne repeats hide hue, aur memory saaf
    let n = 0;
    for (const [k, v] of dedupe) if (k.startsWith(`${name}|`)) { n += v.hidden; dedupe.delete(k); }
    return n;
  }
  /** Season ka uptime (ms) - sirf jab bot sach me connected ho. */
  const uptimeOf = (name) => (bots.get(name)?.connected && onlineSince.has(name) ? Date.now() - onlineSince.get(name) : null);
  /** Connection khatam: session ka uptime (ms, ya null) dedo aur reset karo - bot.connected tab tak false ho chuka hota hai. */
  function endSession(name) {
    const since = onlineSince.get(name);
    onlineSince.delete(name);
    return since ? Date.now() - since : null;
  }
  /** Har log box ka footer: 👤 account • 🖥️ server • 🛰️ proxy • ⏱️ uptime (ya state). */
  function ctxLine(name) {
    const b = bots.get(name);
    if (!b) return undefined;
    const st = b.status(); const sv = sessionOf(name)?.server; const up = uptimeOf(name);
    const parts = [`👤 ${st.account || 'login nahi'}`, `🖥️ ${sv ? `${sv.address}:${sv.port}` : 'server nahi'}`];
    if (sv?.proxy) parts.push(`🛰️ ${sv.proxy}`);
    parts.push(up !== null ? `⏱️ ${fmtDur(up)}` : `⚪ ${st.state}`);
    if (sync.peers(name).length) parts.push('🔗 sync');
    return parts.join('  •  ');
  }
  /** Bot-log box in the log channel; dedupe=true -> identical text prints once per retry storm. */
  function logBox(name, emoji, text, dedupe) {
    const out = dedupe ? once(name, data.logChannelId || 'LOG', text) : text;
    if (out) sendLog(box({ color: colorOfEmoji(emoji), title: `${emoji} ${name}`, description: out, footer: ctxLine(name) }));
  }
  /** Important message: highlighted box in the season channel (+ log channel when `alsoLog`). */
  function important(name, { color, title, description, once: dd = false, alsoLog = true }) {
    const ch = sessionOf(name)?.channelId;
    const mk = (d) => box({ color, title, description: d, footer: ctxLine(name) });
    const seasonOut = dd ? (ch && once(name, ch, description || title)) : description;
    if (ch && (seasonOut || !dd)) queueTo(ch, mk(seasonOut ?? description));
    if (alsoLog && ch !== data.logChannelId) {
      const logOut = dd ? once(name, data.logChannelId || 'LOG', description || title) : description;
      if (logOut || !dd) sendLog(mk(logOut ?? description));
    }
  }

  // ── GUI info (container tracking -> /setguilog channel) ────────────────────────
  const lastGui = new Map();             // season -> { open, windowType, windowId, totalSlots, slots, closedAt? }
  const lastGuiAnnouncedAt = new Map();  // season -> ms of last auto-printed GUI contents (dedupe vs /guiclick follow-up)

  const guiCfg = () => { data.guiLog ||= { channelId: null }; return data.guiLog; };
  const guiOn = () => !!guiCfg().channelId;                         // /setguilog ho gaya = GUI log hamesha ON (off ka option nahi)
  function guiPrint(name, item) {
    if (!guiOn() || spawnerRunner.isRunning(name)) return false;             // /spawner har round me 6 GUI kholta hai - log spam nahi
    queueTo(guiCfg().channelId, item);
    return true;
  }

  /** GUI info box - same layout everywhere (auto log + /guiclick follow-up): named slots, real slot numbers, window info. */
  function guiBox(name, title, dump) {
    const named = gui.namedSlots(dump.slots);
    const lines = named.map((x) => `Slot **${x.slot}**: ${x.text}${x.count > 1 ? ` x${x.count}` : ''}`);
    return box({
      color: COLORS.gui,
      title: `${title} — ${name}`,
      description: lines.length ? lines.join('\n') : '(koi named item nahi)',
      fields: [{ name: 'Window info', value: `Type: \`${dump.windowType ?? '?'}\` • Window ID: \`${dump.windowId ?? '?'}\` • Total slots: ${dump.totalSlots ?? (dump.slots || []).length}` }],
    });
  }

  /** /guiclick slot suggestions: khula GUI > last-seen GUI (inv: bot ka inventory). */
  function slotChoices(i, typed) {
    const name = i.options.getString('session') || store.sessionForChannel(data, i.channelId);
    const bot = name && bots.get(name);
    if (!bot) return [];
    if ((i.options.getString('action') || 'gui') === 'inv') return gui.invSlotChoices(bot, typed);
    const dump = gui.dumpOpenContainer(bot);
    if (dump.open) return gui.guiSlotChoices(dump.slots, typed);
    const last = lastGui.get(name);
    return last?.slots?.length ? gui.guiSlotChoices(last.slots, typed, ' (last seen)') : [];
  }

  // ── Same-account safety ─────────────────────────────────────────────────────────
  const realXuid = (x) => (x && String(x) !== '0' ? String(x) : null);
  const accountOwner = (xuid, except) =>
    Object.keys(data.sessions).find((n) => n !== except && realXuid(data.sessions[n].account?.xuid) === realXuid(xuid)) || null;

  /** Returns the season that already owns this account, or null (and links it to `name`). */
  function claimAccount(name, p) {
    if (!realXuid(p?.xuid)) return null;
    const owner = accountOwner(p.xuid, name);
    if (owner) return owner;
    const s = sessionOf(name);
    if (s && String(s.account?.xuid) !== String(p.xuid)) { s.account = { xuid: String(p.xuid), name: p.name }; persist(); }
    return null;
  }

  const wipeAuth = (name) => { try { fs.rmSync(path.join(store.ROOT, name), { recursive: true, force: true }); } catch { /* nothing to wipe */ } };

  function createSeason(name, channelId) {
    if (!NAME_RE.test(name)) return '❌ Name: letters, numbers, `_` or `-` only (max 32).';
    if (data.sessions[name]) return `❌ Season **${name}** already exists.`;
    const bound = store.sessionForChannel(data, channelId);
    if (bound) return `❌ This channel already belongs to season **${bound}**. Use another channel, or /removeseason first.`;
    data.sessions[name] = { channelId, server: null, online: false, account: null };
    persist();
    spawnBot(name);
    return null;
  }

  async function runLogin(name) {
    const bot = bots.get(name);
    try {
      const p = await bot.login();
      const owner = claimAccount(name, p);
      if (owner) {
        important(name, { color: COLORS.error, title: `⛔ ${name} - account conflict`,
          description: `Account **${p.name}** season **${owner}** se already linked hai. Ek account = ek season. Pehle \`/removeseason ${owner}\` karo ya doosra Microsoft account use karo. **${name}** ka login hata diya.` });
        bot.profile = null;
        wipeAuth(name);
        return;
      }
      const ch = sessionOf(name)?.channelId;
      queueTo(ch, box({ color: COLORS.ok, title: `✅ ${name} login ho gaya`, description: `Account: **${p.name}**\n➡️ Ab \`/join address port\` chalao - dobara login nahi maangega.` }));
      sendLog(box({ color: COLORS.ok, title: `✅ ${name}`, description: `login ok (${p.name}), token cache save ho gaya` }));
      await dumpAuth(name);
    } catch (e) {
      if (e.code === 'BUSY') { important(name, { color: COLORS.warn, title: `⚠️ ${name}`, description: clip(e), alsoLog: false }); return; }
      const x = explain(e);
      important(name, { color: COLORS.error, title: `${x.emoji} ${name} login fail`, description: `${x.title}\n💡 ${x.hint}\n🧾 ${clip(e, 200)}` });
    }
  }

  // ── /sc trigger ──────────────────────────────────────────────────────────────────────────────
  /** /sc result box (trigger + run). `who` = kisne chalaya; `title` = "/sc" ya "/sc run". */
  async function reportSc(name, title, who, cfg, r, tag) {
    const ch = sessionOf(name)?.channelId;
    if (!r.ok) {
      console.warn(`[SC:${name}] ${tag} -> failed: ${r.error}`);
      queueTo(ch, box({ color: COLORS.error, title: `❌ ${title} — ${name}`, description: `${who} par action fail: ${r.error}` }));
      return;
    }
    const fb = await r.feedback;                             // lock pehle hi chhoot chuka - sirf ye message ruka
    const heard = fb.block || fb.sound || fb.gui;
    const what = cfg.action === 'place' ? `**${r.label}** place kiya` : 'right-click kiya';
    const at = r.target || cfg;                                // aim-click: jo block mila
    const where = at.x === undefined || at.x === null ? '' : ` @ ${at.x} ${at.y} ${at.z}${r.target ? ` (aim se mila, ${r.tried} try)` : ''}`;
    const resp = heard
      ? `📨 Server response: ${[fb.gui ? `📦 GUI khula (\`${fb.gui}\`) - slots ke liye \`/guiclick\` / gui log` : '', fb.block ? `block update ×${fb.block} ✅` : '', fb.sound ? `sound ×${fb.sound} 🔊` : ''].filter(Boolean).join(' · ')}`
      : '⚠️ Server se koi response nahi aaya - click ignore hua ya wahan koi interactive block nahi. Coords check karo: Java F3 me **Targeted Block** (jis block pe crosshair ho) lo - "Block:" line tumhari apni position hoti hai.';
    console.log(`[SC:${name}] ${tag} -> ${cfg.action}${where} (response: block=${fb.block} sound=${fb.sound} gui=${fb.gui})`);
    queueTo(ch, box({ color: heard ? COLORS.ok : COLORS.warn, title: `⚡ ${title} — ${name}`, description: `${who} → ${what}${where}\n${resp}` }));
  }

  function handleSc(name, bot, chat) {
    const hit = sc.match(scList, name, chat, [bot.profile?.name, bot.client?.username]);
    if (!hit) return;
    const { cfg } = hit;
    bot.runExclusive(() => sc.runAction(bot, cfg))
      .then((r) => reportSc(name, '/sc', `**${hit.sender}** ne \`${hit.cmd}\` bheja`, cfg, r, `${hit.sender}: ${hit.cmd}`))
      .catch((e) => console.warn(`[SC:${name}] action error: ${e.message}`));
  }

  // ── /onjoin ──────────────────────────────────────────────────────────────────
  const onjoinRun = new Map();                   // season -> run number; badla = purana run band
  const onjoinHistory = new Map();               // season -> haal ke runs ka time (loop guard)
  const cancelOnjoin = (name) => onjoinRun.set(name, (onjoinRun.get(name) || 0) + 1);

  const onjoinActive = new Map();                // season -> chal rahe /onjoin runs (macro inke baad shuru hota hai)
  async function runOnjoin(name) {
    onjoinActive.set(name, (onjoinActive.get(name) || 0) + 1);
    try { await runOnjoinSteps(name); } finally { onjoinActive.set(name, onjoinActive.get(name) - 1); }
  }

  async function runOnjoinSteps(name) {
    cancelOnjoin(name);
    const run = onjoinRun.get(name);
    const bot = bots.get(name);
    const steps = onjoin.activeSteps(name);
    if (!steps.length) return;
    const ch = sessionOf(name)?.channelId;
    const alive = () => onjoinRun.get(name) === run && bots.get(name) === bot && bot.connected;
    const recent = (onjoinHistory.get(name) || []).filter((t) => Date.now() - t < ONJOIN_WINDOW_MS);
    if (recent.length >= ONJOIN_MAX_RUNS) {                     // baar-baar rejoin: roko nahi, pichhle run ke 2 min baad chalao
      const wait = recent[recent.length - 1] + ONJOIN_SLOW_GAP_MS - Date.now();
      if (wait > 0) {
        console.log(`[OnJoin:${name}] baar-baar rejoin - ${Math.ceil(wait / 1000)}s baad chalega`);
        await sleep(wait);
        if (!alive()) return;                                   // bot tab tak gaya / naya rejoin aaya -> wo apna run dekhega
      }
    }
    onjoinHistory.set(name, [...recent, Date.now()]);
    for (const [k, step] of steps.entries()) {
      await sleep(step.time * 1000);
      if (!alive()) return;
      const r = await onjoin.runStep(bot, step, {
        alive,
        locked: (fn) => bot.runExclusive(() => (alive() ? fn() : null)),
        notify: (t) => queueTo(ch, box({ color: COLORS.warn, title: `⏳ /onjoin ${k + 1}/${steps.length} — ${name}`, description: t })),
      });
      if (!r || r.cancelled || onjoinRun.get(name) !== run) return;
      const left = steps.length - k - 1;
      const lines = [...r.done.map((t) => `▸ ${t}`), r.ok ? '' : `**Fail:** ${r.error}${left ? `\nBaaki ${left} kaam roke.` : ''}`].filter(Boolean);
      queueTo(ch, box({ color: r.ok ? COLORS.ok : COLORS.error, title: `${r.ok ? '⚙️' : '❌'} /onjoin ${k + 1}/${steps.length} — ${name}`, description: lines.join('\n') }));
      if (!r.ok) return;
    }
  }

  const onjoinText = (name) => {
    const marked = onjoin.getMode(name) !== 'all';             // 'use' se chuna gaya ho to har kaam par 🟢 ON / 🔴 OFF
    return onjoin.forSeason(name).map((s, k) => `${marked ? (onjoin.isActive(name, s.id) ? '🟢 ' : '🔴 ') : ''}**${k + 1}.** \`${onjoin.describe(s).replace(/`/g, "'")}\``).join('\n') || '_koi kaam nahi_';
  };

  /** /onjoin use: saved kaamon ke buttons (🟢 chalu / 🔴 band) + Onjoin OFF + OFF for all bots. */
  function onjoinPanel(name, notice) {
    const steps = onjoin.forSeason(name);
    const mode = onjoin.getMode(name);
    const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
    const state = !steps.length ? '⚪ Koi onjoin saved nahi - pehle `/onjoin add` karo.'
      : mode === 'off' ? '🔴 **Onjoin OFF** — join par kuchh nahi chalega. Koi kaam chuno ya naya `/onjoin add` karo.'
      : mode === 'one' ? '🟢 **Ek onjoin ON** — agle join / reconnect par sirf wahi chalega.'
      : '🟢 **Sab ON** (purana tarika) — saare saved kaam chalte hain. Ek chuno to sirf wahi chalega.';
    const lines = steps.map((s, k) => `${onjoin.isActive(name, s.id) ? '🟢' : '🔴'} **${k + 1}.** \`${onjoin.describe(s).replace(/`/g, "'")}\``);
    const embed = {
      title: `⚙️ /onjoin — ${name}`,
      color: !steps.length ? COLORS.warn : mode === 'off' ? COLORS.error : COLORS.ok,
      description: [notice, state, lines.join('\n')].filter(Boolean).join('\n\n'),
      footer: { text: 'Kaam par click = wahi ON (baaki OFF) · naya /onjoin add ho to off ke baad wahi use hoga' },
      timestamp: new Date().toISOString(),
    };
    const components = [];
    for (let r = 0; r < steps.length; r += 5) {
      components.push(new ActionRowBuilder().addComponents(steps.slice(r, r + 5).map((s, k) => new ButtonBuilder()
        .setCustomId(`oj:pick:${name}:${s.id}`).setLabel(clip(`${r + k + 1}. ${onjoin.describe(s)}`, 80))
        .setStyle(onjoin.isActive(name, s.id) ? ButtonStyle.Success : ButtonStyle.Danger))));
    }
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`oj:off:${name}`).setLabel('Onjoin OFF').setEmoji('⏹️').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId('oj:alloff:-').setLabel('OFF — all bots').setEmoji('🛑').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`oj:show:${name}`).setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
    ));
    return { embeds: [embed], components };
  }

  /** Panel buttons (customId `oj:pick:<season>:<id>` | `oj:off:<season>` | `oj:alloff:-` | `oj:show:<season>`). Sirf is bot ka kaam; "all bots" ke siva. */
  async function handleOnjoinPanel(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const parts = String(i.customId).split(':');
    const act = parts[1];
    const id = act === 'pick' ? parts[parts.length - 1] : null;
    const name = act === 'pick' ? parts.slice(2, -1).join(':') : parts.slice(2).join(':');
    if (act === 'alloff') {
      const here = seasonOfChannel(i.channelId);
      for (const n of bots.keys()) { onjoin.setOff(n); cancelOnjoin(n); }
      return i.update(here && bots.has(here) ? onjoinPanel(here, `🛑 **Sab bots** ka onjoin OFF kiya (${bots.size}).`) : { content: `🛑 Sab bots ka onjoin OFF kiya (${bots.size}).`, embeds: [], components: [] });
    }
    if (!bots.has(name)) return i.update({ content: `❌ Season **${name}** ab nahi hai.`, embeds: [], components: [] });
    let notice;
    if (act === 'pick') {
      if (onjoin.getMode(name) === 'one' && onjoin.selectedId(name) === id) notice = 'ℹ️ Ye pehle se ON hai.';
      else if (!onjoin.setOne(name, id)) notice = '⚠️ Ye kaam ab saved nahi hai (delete ho gaya) - list refresh ki.';
      else { cancelOnjoin(name); notice = '✅ ON kiya - agle join / reconnect par chalega.'; }
    } else if (act === 'off') {
      onjoin.setOff(name); cancelOnjoin(name);
      notice = '⏹️ Onjoin OFF kiya.';
    }
    return i.update(onjoinPanel(name, notice));
  }

  function handleOnjoin(i) {
    const sn = seasonOfChannel(i.channelId);
    if (!sn || !bots.has(sn)) return reply(i, '❌ `/onjoin` kisi season ke channel me chalao.');
    const sub = i.options.getSubcommand();
    const peers = peersFor(i);
    if (sub === 'panel') return i.reply(onjoinPanel(sn));
    if (sub === 'list') {
      const all = [sn, ...peers].map((n) => `__**${n}**__\n${onjoinText(n)}`).join('\n\n');
      return i.reply(`⚙️ Join ke baad (upar se neeche, \`time\` pichhle kaam ke baad):\n\n${all}`);
    }
    if (sub === 'del') {
      const id = String(i.options.getString('step', true)).trim();
      const removed = onjoin.remove(sn, id);
      if (!removed.length && id !== '*') return reply(i, '❌ Ye kaam nahi mila - `step` ke suggestions me se chuno.');
      const cleared = [];
      for (const n of peers) {
        const gone = id === '*' ? onjoin.remove(n, '*') : onjoin.removeSame(n, removed);
        if (!gone.length) continue;
        cancelOnjoin(n);
        cleared.push(n);
        syncLine(n, sn, `\`/onjoin del\` - ${gone.map(onjoin.describe).join(', ')}`);
      }
      if (removed.length) cancelOnjoin(sn);
      const note = cleared.length ? `\n🔗 sync: ${cleared.join(', ')} se bhi delete kiya` : '';
      if (!removed.length) return reply(i, `ℹ️ **${sn}** me koi kaam saved nahi tha.${note}`);
      return i.reply(`🗑️ **${sn}**: delete hua - ${removed.map(onjoin.describe).join(', ')}\n\n${onjoinText(sn)}${note}`);
    }
    const v = onjoin.validate({ cmd: i.options.getString('cmd'), inv: i.options.getInteger('inv'), gui: i.options.getInteger('gui'), time: i.options.getString('time') });
    if (!v.ok) return reply(i, v.error);
    const r = onjoin.add(sn, v.step);
    if (!r.ok) return reply(i, `❌ Save nahi hua: ${r.error}.`);
    const copied = []; const failed = [];
    for (const n of peers) {                                  // synced: har bot ki apni copy (offline ho tab bhi)
      const pr = onjoin.add(n, v.step);
      if (!pr.ok) { failed.push(`${n} (${pr.error})`); continue; }
      copied.push(n);
      syncLine(n, sn, `\`/onjoin add\` - ${onjoin.describe(v.step)} (saved)`);
    }
    return i.reply(`✅ **${sn}**: kaam **${r.count}** saved - \`${onjoin.describe(v.step).replace(/`/g, "'")}\`\nAgle join / reconnect se chalega.\n\n${onjoinText(sn)}${syncNote(copied, failed)}`);
  }

  // ── /macro ───────────────────────────────────────────────────────────────────
  /** Macro ke saare auto-messages log channel me (set na ho to season ke channel me). */
  const macroSay = (season, level, title, text) => {
    queueTo(data.logChannelId || sessionOf(season)?.channelId, box({ color: COLORS.macro, title, description: text }));   // macro ke saare logs purple (icon = ok / warn / error)
  };
  const macroRunner = macro.createRunner({
    getBot: (n) => bots.get(n),
    canStart: (n) => !(onjoinActive.get(n) > 0) && !spawnerRunner.isRunning(n),
    say: macroSay,
  });

  // ── /spawner ─────────────────────────────────────────────────────────────────
  const SPAWNER_COLOR = { ok: COLORS.ok, warn: COLORS.warn, error: COLORS.error, info: COLORS.info };
  const spawnerCfg = (n) => ({ item: 'bone', ...(sessionOf(n)?.spawner || {}) });
  const setSpawnerCfg = (n, patch) => { if (!sessionOf(n)) return; sessionOf(n).spawner = { ...spawnerCfg(n), ...patch }; persist(); };
  const clearSpawnerPos = (n) => { const c = { ...spawnerCfg(n) }; delete c.pos; if (sessionOf(n)) { sessionOf(n).spawner = c; persist(); } };
  const spawnerLast = new Map();                     // season -> aakhri band hua run (sirf OFF card ke numbers ke liye, memory me)
  const spawnerRunner = spawner.createRunner({
    getBot: (n) => bots.get(n),
    canStart: (n) => !(onjoinActive.get(n) > 0) && !macroRunner.status(n).task,
    say: (n, level, title, text) => queueTo(data.logChannelId || sessionOf(n)?.channelId, box({ color: SPAWNER_COLOR[level] || COLORS.info, title, description: text, footer: ctxLine(n) })),
    getCfg: spawnerCfg,
    savePos: (n, pos) => setSpawnerCfg(n, { pos }),
    onStop: (n, t) => { setSpawnerCfg(n, { on: false }); if (t) spawnerLast.set(n, { ...t, stoppedAt: Date.now() }); },
  });
  /** Is bot par macro ya /spawner chal raha ho to kaaran (text), warna null. Synced /guiclick aur macro fan-out me skip ke liye. */
  const busyWhy = (n) => {
    const m = macroRunner.status(n).task?.name;
    return m ? `macro **${m}** chal raha - \`/macro stop\`` : spawnerRunner.isRunning(n) ? '`/spawner` chal raha - `/spawner off`' : null;
  };
  const spawnerBusy = (n) => (spawnerRunner.isRunning(n) ? '`/spawner` chal raha - `/spawner off`' : null);
  const macroLines = (season, name) => {
    const m = macro.get(season, name);
    if (!m) return '_macro nahi mila_';
    const steps = m.steps.map((s, k) => `**${k + 1}.** \`${macro.describe(s).replace(/`/g, "'")}\``).join('\n') || '_abhi koi step nahi_';
    const trig = m.trigger ? `\n🔔 chat: **${m.trigger.user}** → \`${m.trigger.cmd}\` ${m.trigger.paused ? '(⏸️ paused)' : '(active)'}` : '';
    return `${steps}${trig}`;
  };
  function macroStatusText(n) {
    const st = macroRunner.status(n);
    const t = st.task;
    const lines = [];
    if (t) {
      const mode = { once: 'ek baar', chat: 'chat trigger', every: `har ${fmtDur(t.everyMs)}`, full: 'inventory full par' }[t.mode] || t.mode;
      const where = {
        running: `step **${t.stepIdx}/${t.total}** · \`${t.stepText}\``,
        sleeping: `agla round ${t.nextAt ? `**${Math.max(0, Math.ceil((t.nextAt - Date.now()) / 1000))}s** me` : 'jaldi'}`,
        'waiting-full': 'inventory full hone ka intezaar',
        'waiting-onjoin': '`/onjoin` chal raha hai - uske baad shuru hoga',
      }[t.phase] || t.phase;
      lines.push(`▶️ **${t.name}** (${mode}${t.by ? ` · ${t.by}` : ''}) — round **${t.round}** · ok **${t.ok}** · GUI-restart **${t.restarts}**`);
      lines.push(`📍 ${where}`);
      lines.push(`⏱️ chal raha: ${fmtDur(Date.now() - t.since)}${t.lastText ? ` · pichhla round: ${t.lastText}` : ''}`);
    } else lines.push('💤 Abhi koi macro nahi chal raha.');
    for (const g of st.triggers) lines.push(`🔔 \`${g.name}\` ← **${g.user}**: \`${g.cmd}\` ${g.paused ? '(⏸️ paused - `/macro run` menu → In-game chat se dobara chalu)' : '(active)'}`);
    return lines.join('\n');
  }

  function handleMacro(i) {
    const sn = seasonOfChannel(i.channelId);
    if (!sn || !bots.has(sn)) return reply(i, '❌ `/macro` kisi season ke channel me chalao.');
    const sub = i.options.getSubcommand();
    const peers = peersFor(i);
    const nameOpt = () => macro.cleanName(i.options.getString('name', true));
    const need = (n) => (macro.get(sn, n) ? null : reply(i, `❌ Macro **${n}** nahi mila - \`/macro set name:${n}\` se banao (ya \`/macro list\`).`));

    if (sub === 'list') {
      const row = (n) => {
        const ms = macro.names(n).map((m) => { const g = macro.get(n, m); return `• **${m}** — ${g.steps.length} step${g.trigger ? ` · 🔔 ${g.trigger.user}: ${g.trigger.cmd}${g.trigger.paused ? ' ⏸️' : ''}` : ''}`; });
        return `__**${n}**__\n${ms.join('\n') || '_koi macro nahi_'}`;
      };
      return i.reply(`📋 Macros:\n\n${[sn, ...peers].map(row).join('\n\n')}`);
    }
    if (sub === 'status') return i.reply(`📊 Macro status:\n\n${[sn, ...peers].map((n) => `__**${n}**__\n${macroStatusText(n)}`).join('\n\n')}`);
    if (sub === 'stop') {
      const out = [];
      for (const n of [sn, ...peers]) {
        const r = macroRunner.stop(n);
        const bits = [];
        if (r.task) bits.push(`macro **${r.task.name}** roka (round ${r.task.round}, ok ${r.task.ok})`);
        if (r.triggers) bits.push(`${r.triggers} chat trigger pause`);
        out.push(`**${n}**: ${bits.join(' · ') || 'kuchh chal nahi raha tha'}`);
        if (n !== sn) syncLine(n, sn, '`/macro stop` - sab roka');
      }
      return i.reply(`⏹️ ${out.join('\n')}`);
    }

    if (sub === 'set') {
      const name = nameOpt();
      const r = macro.create(sn, name);
      if (!r.ok) return reply(i, r.error);
      const copied = [];
      for (const n of peers) { if (macro.create(n, name).ok) { copied.push(n); syncLine(n, sn, `\`/macro set ${name}\``); } }
      return i.reply(`${r.created ? '✅ Macro' : 'ℹ️ Macro pehle se hai:'} **${name}**${r.created ? ' ban gaya (khali)' : ''}.\nAb step jodo: \`/macro add name:${name} action:gui value:2\`\n\n${macroLines(sn, name)}${syncNote(copied, [])}`);
    }
    if (sub === 'run') return openMacroPanel(i, sn);
    const name = nameOpt();
    if (sub === 'show') return need(name) || i.reply(`📋 Macro **${name}** (upar se neeche, har step ke beech apne aap 2s):\n\n${macroLines(sn, name)}`);
    if (sub === 'add') {
      if (need(name)) return null;
      const v = macro.validateStep({ action: i.options.getString('action', true), value: i.options.getString('value', true), time: i.options.getString('time') });
      if (!v.ok) return reply(i, v.error);
      const r = macro.addStep(sn, name, v.step);
      if (!r.ok) return reply(i, r.error);
      const copied = []; const failed = [];
      for (const n of peers) {
        macro.create(n, name);
        const pr = macro.addStep(n, name, v.step);
        if (!pr.ok) { failed.push(`${n} (${pr.error.replace(/^❌ /, '')})`); continue; }
        copied.push(n);
        syncLine(n, sn, `\`/macro add ${name}\` - ${macro.describe(v.step)} (saved)`);
      }
      return i.reply(`✅ **${name}**: step **${r.count}** saved - \`${macro.describe(v.step).replace(/`/g, "'")}\`\n\n${macroLines(sn, name)}${syncNote(copied, failed)}`);
    }
    if (sub === 'del') {
      if (need(name)) return null;
      const step = String(i.options.getString('step', true)).trim();
      const m = macro.get(sn, name);
      let what = '';
      const cleared = [];
      if (step === '*') {
        what = `poora macro **${name}**`;
        for (const n of [sn, ...peers]) {
          if (macroRunner.status(n).task?.name === name) macroRunner.halt(n);
          if (macro.removeMacro(n, name) && n !== sn) { cleared.push(n); syncLine(n, sn, `\`/macro del ${name}\` - poora macro`); }
        }
      } else if (step === 'trigger') {
        if (!m.trigger) return reply(i, 'ℹ️ Is macro ka koi chat trigger nahi.');
        what = `chat trigger (${m.trigger.user}: ${m.trigger.cmd})`;
        for (const n of [sn, ...peers]) if (macro.get(n, name)?.trigger && macro.setTrigger(n, name, null) && n !== sn) { cleared.push(n); syncLine(n, sn, `\`/macro del ${name}\` - chat trigger`); }
      } else {
        const gone = macro.removeStep(sn, name, step);
        if (!gone) return reply(i, '❌ Ye step nahi mila - `step` ke suggestions me se chuno.');
        what = `step \`${macro.describe(gone).replace(/`/g, "'")}\``;
        for (const n of peers) if (macro.removeStep(n, name, gone)) { cleared.push(n); syncLine(n, sn, `\`/macro del ${name}\` - ${macro.describe(gone)}`); }
      }
      const note = cleared.length ? `\n🔗 sync: ${cleared.join(', ')} se bhi delete kiya` : '';
      return i.reply(`🗑️ **${sn}**: ${what} delete hua.${macro.get(sn, name) ? `\n\n${macroLines(sn, name)}` : ''}${note}`);
    }

  }

  // ── /macro run: menu (macro chuno -> trigger chuno) ──────────────────────────
  const MACRO_WHEN = [
    { value: 'once', label: '▶️ One time', description: 'Ek baar chalao' },
    { value: 'full', label: '🎒 After full inventory', description: 'Inventory full hote hi chalao' },
    { value: 'loop', label: '🔁 Loop', description: 'Har kitne delay par dobara - delay puchhunga' },
    { value: 'chat', label: '💬 In-game chat', description: 'Game chat me player ka command aane par - player + cmd puchhunga' },
  ];
  /** Menu ka message: row 1 = macro ka naam, row 2 (macro chunne ke baad) = trigger. */
  function macroPanel(sn, selected, notice) {
    const names = macro.names(sn).slice(0, 25);
    const pick = new StringSelectMenuBuilder().setCustomId('macro:name').setPlaceholder('1) Macro chuno')
      .addOptions(names.map((n) => {
        const g = macro.get(sn, n);
        return { label: n.slice(0, 100), value: n, description: `${g.steps.length} step${g.trigger ? ` · 🔔 ${g.trigger.user}: ${g.trigger.cmd}${g.trigger.paused ? ' ⏸️' : ''}` : ''}`.slice(0, 100), default: n === selected };
      }));
    const rows = [new ActionRowBuilder().addComponents(pick)];
    if (selected && macro.get(sn, selected)) {
      rows.push(new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId(`macro:when:${selected}`).setPlaceholder('2) Trigger chuno').addOptions(MACRO_WHEN)));
    }
    const head = selected ? `▶️ **${sn}** · macro **${selected}**:\n${macroLines(sn, selected)}\n\nAb neeche **trigger** chuno.` : `▶️ **${sn}**: pehle neeche se **macro** chuno, phir trigger.`;
    return { content: `${notice ? `${notice}\n\n` : ''}${head}${macro.names(sn).length > 25 ? '\n_List me sirf 25 macro aate hain._' : ''}`, components: rows };
  }
  function openMacroPanel(i, sn) {
    if (!macro.names(sn).length) return reply(i, `❌ **${sn}** me koi macro nahi - pehle \`/macro set name:try\` aur \`/macro add\`.`);
    return i.reply({ ...macroPanel(sn), flags: EPHEMERAL });
  }

  /** macro ek baar / loop / full shuru karo (sn + online synced saathi). @returns {{error}|{text}} */
  function macroStart(sn, name, opts, peers) {
    if (!macro.get(sn, name)) return { error: `❌ Macro **${name}** nahi mila - \`/macro set name:${name}\` se banao (ya \`/macro list\`).` };
    if (!bots.get(sn).isOnline()) return { error: `❌ **${sn}** online nahi hai - pehle \`/join\`.` };
    if (spawnerRunner.isRunning(sn)) return { error: `⛔ **${sn}**: \`/spawner\` chal raha hai - pehle \`/spawner off\`, phir macro.` };
    const r = macroRunner.start(sn, name, opts);
    if (!r.ok) return { error: `❌ ${r.error}.` };
    const label = { once: 'ek baar', every: `har ${fmtDur(opts.everyMs)} par (round khatam hone ke baad)`, full: 'inventory full hote hi' }[opts.mode];
    const what = `\`/macro run ${name}\` - ${label}`;
    const note = fanOut(sn, peers, what, (n) => { const pr = macroRunner.start(n, name, opts); if (!pr.ok) throw new Error(pr.error); }, spawnerBusy);
    return { text: `▶️ **${sn}**: macro **${name}** shuru (${label}). Result / errors **${data.logChannelId ? 'log channel' : 'is channel'}** me aayenge. Rokne ke liye \`/macro stop\`.${note}` };
  }
  /** In-game chat trigger save karo (sn + saathi jinke paas ye macro hai). */
  function macroChatTrigger(sn, name, user, cmd, peers) {
    const copied = []; const skipped = [];
    for (const n of [sn, ...peers]) {
      if (!macro.get(n, name)) { skipped.push(`${n} (macro nahi)`); continue; }
      macro.setTrigger(n, name, { user, cmd, paused: false });
      if (n !== sn) { copied.push(n); syncLine(n, sn, `\`/macro run ${name}\` - chat trigger **${user}**: \`${cmd}\``); }
    }
    return `🔔 Chat trigger saved: jab **${user}** game chat me exactly \`${cmd}\` likhega, **${sn}** macro **${name}** chalayega (restart ke baad bhi). Rokne ke liye \`/macro stop\`.${syncNote(copied, skipped)}`;
  }

  /** Menu / pop-up form ke jawab (customId `macro:...`). */
  async function handleMacroUi(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const sn = seasonOfChannel(i.channelId);
    if (!sn || !bots.has(sn)) return reply(i, '❌ `/macro` kisi season ke channel me chalao.');
    const peers = syncPeers(sn);
    const [, kind, ...rest] = String(i.customId).split(':');
    const name = macro.cleanName(rest.join(':'));

    if (i.isStringSelectMenu?.()) {
      if (kind === 'name') {
        const picked = macro.cleanName(i.values[0]);
        if (!macro.get(sn, picked)) return i.update(macroPanel(sn, null, `❌ Macro **${picked}** ab nahi hai.`));
        return i.update(macroPanel(sn, picked));
      }
      if (kind !== 'when') return null;
      const when = i.values[0];
      if (!macro.get(sn, name)) return i.update(macroPanel(sn, null, `❌ Macro **${name}** ab nahi hai.`));
      if (when === 'once' || when === 'full') {
        const r = macroStart(sn, name, { mode: when }, peers);
        if (r.error) return i.update(macroPanel(sn, name, r.error));
        return i.update({ content: r.text, components: [] });
      }
      if (when === 'loop') {
        return i.showModal(new ModalBuilder().setCustomId(`macro:loop:${name}`).setTitle(`Loop - ${name}`.slice(0, 45)).addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('delay').setLabel('Loop delay (5s, 30s, 1m - kam se kam 2s)').setStyle(TextInputStyle.Short).setPlaceholder('5s').setRequired(true).setMaxLength(10))));
      }
      if (when === 'chat') {
        return i.showModal(new ModalBuilder().setCustomId(`macro:chat:${name}`).setTitle(`In-game chat - ${name}`.slice(0, 45)).addComponents(
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('user').setLabel('Player ka naam (game me)').setStyle(TextInputStyle.Short).setRequired(true).setMaxLength(32)),
          new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('cmd').setLabel('Command (jo wo chat me likhega)').setStyle(TextInputStyle.Short).setPlaceholder('dump').setRequired(true).setMaxLength(100))));
      }
      return null;
    }

    if (i.isModalSubmit?.()) {
      if (!macro.get(sn, name)) return reply(i, `❌ Macro **${name}** nahi mila.`);
      if (kind === 'loop') {
        const sec = macro.secs(i.fields.getTextInputValue('delay'));
        if (sec === undefined || sec === null || sec < 2) return reply(i, '❌ Delay aise likho: `5s`, `30s`, `1m` (kam se kam 2s).');
        const r = macroStart(sn, name, { mode: 'every', everyMs: Math.round(sec * 1000) }, peers);
        return r.error ? reply(i, r.error) : i.reply(r.text);
      }
      if (kind === 'chat') {
        const user = String(i.fields.getTextInputValue('user') || '').trim();
        const cmd = String(i.fields.getTextInputValue('cmd') || '').trim();
        if (!user || !cmd) return reply(i, '❌ Player aur command dono likho.');
        if (/\s/.test(user)) return reply(i, '❌ Player ka naam bina space ke likho.');
        if (cmd.length > 100 || /[\u0000-\u001f]/.test(cmd)) return reply(i, '❌ `cmd` ek line ka, max 100 characters.');
        return i.reply(macroChatTrigger(sn, name, user, cmd, peers));
      }
    }
    return null;
  }

  // ── Bots ─────────────────────────────────────────────────────────────────────
  function spawnBot(name) {
    authSync.restoreFromEnv(name);                          // Microsoft login env var se wapas (agar set hai)
    const bot = new Bot(name, store.ROOT);
    bots.set(name, bot);
    const chan = () => sessionOf(name)?.channelId;

    bot.on('log', ({ emoji, text, dedupe: rep }) => logBox(name, emoji, text, rep));
    bot.on('msa', (t) => {                                  // Microsoft device-code link: logs channel AND the season's channel
      important(name, { color: COLORS.login, title: `🔑 ${name} - Microsoft login chahiye`, description: t });
    });
    bot.on('chat', (c) => push(chan(), formatChat(c)));       // game chat plain
    bot.on('chat', (c) => handleSc(name, bot, c));           // /sc: configured player + exact command -> action
    bot.on('chat', (c) => { try { if (!spawnerRunner.isRunning(name)) macroRunner.onChat(name, bot, c); } catch (e) { console.warn(`[Macro:${name}] chat trigger: ${e.message}`); } });   // /macro run -> In-game chat

    // GUI info: lastGui hamesha updated rehta hai (suggestions ke liye); print sirf /setguilog ke baad (hamesha ON)
    let contentAnnounced = false;
    bot.on('containerOpen', (oc) => {
      contentAnnounced = false;
      lastGui.set(name, { open: true, windowType: oc.windowType ?? 'unknown', windowId: oc.windowId, totalSlots: 0, slots: [] });
    });
    bot.on('containerContent', ({ slots }) => {
      const items = gui.slotsOf(slots);
      const prev = lastGui.get(name) || { open: true, windowType: 'unknown' };
      lastGui.set(name, { ...prev, open: true, totalSlots: (slots || []).length, slots: items });
      if (contentAnnounced) return;                             // sirf pehla full dump; baad ke single-slot updates nahi
      contentAnnounced = true;
      if (guiOn()) lastGuiAnnouncedAt.set(name, Date.now());
      guiPrint(name, guiBox(name, 'GUI opened', lastGui.get(name)));
      const gch = guiCfg().channelId;
      const differs = guiOn() && chan() && chan() !== gch;
      const line = differs ? `GUI opened — slots <#${gch}> me dekho.` : `GUI opened — **${name}**`;
      const busy = (onjoinActive.get(name) || 0) > 0 || !!macroRunner.status(name).task || spawnerRunner.isRunning(name);                  // /onjoin / macro chal raha ho to buttons nahi (unka apna click chal raha hota hai)
      const panel = guiOn() && chan() && !busy ? guiPanel(name, lastGui.get(name), line) : null;      // wahi blue box + slot-naam ke buttons (ek message)
      if (panel) queueTo(chan(), panel);
      else if (differs && !spawnerRunner.isRunning(name)) queueTo(chan(), `🪟 ${line}`);   // /spawner har round me ~6 GUI kholta hai - ye line bhi spam hoti thi
    });
    bot.on('containerClose', () => {
      const prev = lastGui.get(name);
      if (!prev || !prev.open) return;                          // server close + hamara ACK dono aate hain - ek hi baar print
      lastGui.set(name, { ...prev, open: false, closedAt: Date.now() });
      guiPrint(name, box({ color: COLORS.closed, title: `GUI closed — ${name}`, description: `Type: \`${prev.windowType ?? '?'}\` • Window ID: \`${prev.windowId ?? '?'}\`` }));
    });
    bot.on('spawn', () => {
      const hidden = takeHidden(name);                           // retries khatam: naya error aaye to phir print hoga
      if (hidden) sendLog(box({ color: COLORS.info, title: `🔕 ${name}`, description: `retries ke dauran ${hidden} repeat error messages hide kiye` }));
      if (!authDumped.has(name)) { authDumped.add(name); setTimeout(() => dumpAuth(name), 4000); }
      onlineSince.set(name, Date.now());
      const s = bot.status(); const sv = sessionOf(name)?.server;
      const px = sv?.proxy ? PROXIES.find((p) => p.id === sv.proxy) : null;
      queueTo(chan(), box({
        color: COLORS.ok, title: `🟢 ${name} connected`, description: `\`${s.server}\` over **${s.transport}** (v${s.version})`,
        fields: [
          { name: '👤 Account', value: s.account ? `\`${s.account}\`` : '—', inline: true },
          { name: '🛰️ Proxy', value: px ? `${px.location} · \`${px.id}\`` : sv?.proxy ? `\`${sv.proxy}\`` : 'Direct', inline: true },
          { name: '📡 Transport', value: `${s.transport} · v${s.version}`, inline: true },
        ],
      }));
    });
    bot.on('spawn', () => { runOnjoin(name).catch((e) => console.warn(`[OnJoin:${name}] ${e.message}`)); });
    bot.on('spawn', () => { if (bot.autoHit?.on) sendLog(box({ color: COLORS.ok, title: `🗡️ ${name} — Auto-hit chalu`, description: `Join ke baad phir se maar raha hai (har **${HIT.everyMs / 1000}s**). Band: \`/hit off\``, footer: ctxLine(name) })); });
    if (sessionOf(name)?.hit) bot.setAutoHit(true);
    if (sessionOf(name)?.spawner?.on) spawnerRunner.start(name);   // /spawner on tha (restart se pehle) - join + onjoin ke baad apne aap           // /hit on tha (restart se pehle) - wapas chalu
    bot.on('died', () => important(name, { color: COLORS.death, title: `💀 ${name} mar gaya`, description: 'Respawn handshake chal raha hai, na ho to `/refresh`.' }));
    bot.on('alive', () => queueTo(chan(), box({ color: COLORS.ok, title: `🟢 ${name} wapas zinda` })));
    bot.on('down', (r) => {
      cancelOnjoin(name);
      const mname = macroRunner.status(name).task?.name;
      if (macroRunner.halt(name)) macroSay(name, 'warn', `⏹️ /macro ${mname} — ${name}`, 'Bot disconnect ho gaya - macro roka gaya. Rejoin ke baad apne aap nahi chalega, dobara `/macro run` karo.');
      const up = endSession(name);
      important(name, { color: COLORS.warn, title: `🟠 ${name} disconnected`, description: `${clean(r)}${up !== null ? `\n⏱️ Session uptime: **${fmtDur(up)}**` : ''}`, once: true, alsoLog: false });
    });
    bot.on('gaveup', (r) => {
      if (sessionOf(name)) { sessionOf(name).online = false; persist(); }
      const up = endSession(name);
      important(name, { color: COLORS.error, title: `🔴 ${name} - band`, description: `${clean(r)}${up !== null ? `\n⏱️ Last session uptime: **${fmtDur(up)}**` : ''}\n🔁 Dobara join: \`/reconnect\` (same server + proxy)` });
    });

    // Same-account safety: ek Microsoft account = ek season (live ya saved, dono check hote hain).
    bot.on('profile', (p) => {
      const owner = claimAccount(name, p);
      if (!owner) return;
      important(name, { color: COLORS.error, title: `⛔ ${name} - account conflict`,
        description: `Account **${p.name}** season **${owner}** se already linked hai. Ek account = ek season - **${name}** ko disconnect karke uska login hata diya. (Env var \`${authSync.envVarName(name)}\` set ho to use bhi hatao.)` });
      bot.leave().catch(() => {});
      wipeAuth(name);
      if (sessionOf(name)) { sessionOf(name).online = false; persist(); }
    });
    return bot;
  }

  const cancelPendingJoin = (name) => { clearTimeout(pendingJoins.get(name)); pendingJoins.delete(name); };

  async function joinSession(name, address, port, proxyId = null, opts = {}) {
    cancelPendingJoin(name);                                    // naya join purane queued join ko hata deta hai
    cancelOnjoin(name);
    onjoinHistory.delete(name);                                 // user ne khud join kiya - loop guard naya
    const bot = bots.get(name);
    const s = sessionOf(name);
    const proxy = proxyId ? PROXIES.find((p) => p.id === proxyId) : null;
    s.server = { address, port, proxy: proxy ? proxy.id : null };
    s.online = true;
    persist();
    try {
      await bot.join(address, port, proxy ? proxy.link : null, opts);
    } catch (e) {
      if (e.code === 'CONNECT_ABORTED') return;                 // superseded by a newer /join or /leave
      s.online = false; persist();
      let body;
      if (e.code === 'ALL_CYCLES_FAILED' && e.errors) {
        body = Object.entries(e.errors).map(([t, er]) => {
          const x = explain(er);
          return `${x.emoji} **${t === 'nethernet' ? 'NetherNet' : 'RakNet'}** - ${x.title}\n   💡 ${x.hint}\n   🧾 ${clip(er, 140)}`;
        }).join('\n');
      } else {
        const x = explain(e);
        body = `${x.emoji} ${x.title}\n💡 ${x.hint}\n🧾 ${clip(e, 200)}`;
      }
      important(name, { color: COLORS.error, title: `❌ ${name} - join fail${e.code === 'ALL_CYCLES_FAILED' ? ' (saare cycles khatam)' : ''}`,
        description: `\`${address}:${port}\`\n${body}\n🔁 Dobara try: \`/reconnect\` (same server + proxy, manual - ek try)`, once: true });
    }
  }

  // ── /sync helpers ────────────────────────────────────────────────────────────
  const chanOf = (name) => sessionOf(name)?.channelId;
  const syncPeers = (name) => (name ? sync.peers(name).filter((n) => bots.has(n)) : []);
  /** Is command ke synced saathi. `session` option diya ho ya channel kisi season ka na ho to koi nahi. */
  const peersFor = (i) => (i.options.getString('session') ? [] : syncPeers(store.sessionForChannel(data, i.channelId)));
  /** Saathi ke channel me chhoti line: command kahan se aaya. */
  const syncLine = (name, origin, what) => queueTo(chanOf(name), box({ color: ui.COLORS.sync, title: `🔗 SYNC — ${origin} se aaya`, description: what }));
  /** Origin ke reply ke neeche: kis par chala, kaun skip hua. */
  function syncNote(ran, skipped) {
    const parts = [];
    if (ran.length) parts.push(`${ran.join(', ')} par bhi chalaya`);
    if (skipped.length) parts.push(`skip: ${skipped.join(', ')}`);
    return parts.length ? `\n🔗 sync: ${parts.join(' · ')}` : '';
  }
  /** `run(peer)` har online saathi par (parallel, intezaar nahi). Offline wale skip. @returns note for the origin reply */
  function fanOut(origin, peers, what, run, busy) {
    const ran = []; const skipped = [];
    for (const n of peers) {
      if (!bots.get(n).isOnline()) { skipped.push(`${n} (offline)`); queueTo(chanOf(n), `🔗 sync: **${origin}** se ${what} - **skip**, bot offline hai.`); continue; }
      const why = busy?.(n);                                              // macro / /spawner chal raha: us bot par nahi chalega
      if (why) { skipped.push(`${n} (${why})`); queueTo(chanOf(n), `🔗 sync: **${origin}** se ${what} - **skip**, ${why}.`); continue; }
      ran.push(n);
      syncLine(n, origin, what);
      Promise.resolve().then(() => run(n)).catch((e) => {
        console.warn(`[Sync:${n}] ${what} failed: ${e.message}`);
        queueTo(chanOf(n), `❌ **${n}**: ${what} fail — ${clip(e)}`);
      });
    }
    return syncNote(ran, skipped);
  }

  /** Synced /join: har saathi apna saved proxy rakhta hai - sync se koi bot proxy se direct par nahi girta. */
  function syncJoin(origin, peers, address, port, chosen) {
    const ran = []; const skipped = [];
    for (const n of peers) {
      const saved = sessionOf(n)?.server?.proxy || null;
      const proxy = PROXIES.find((p) => p.id === saved) || chosen;
      if (saved && !proxy) {
        skipped.push(`${n} (saved proxy proxies.json me nahi)`);
        queueTo(chanOf(n), `🔗 sync: **${origin}** se /join - **skip**: saved proxy \`${saved}\` proxies.json me nahi (direct join se IP dikh jata). \`/join\` yahin se proxy chun ke chalao.`);
        continue;
      }
      ran.push(n);
      syncLine(n, origin, `\`/join ${address}:${port}\` ${proxy ? `via proxy **${proxyLabel(proxy)}**` : '(direct)'}`);
      cancelPendingJoin(n);
      pendingJoins.set(n, setTimeout(() => {
        if (!bots.has(n)) return;
        joinSession(n, address, port, proxy?.id || null).catch((e) => console.warn(`[Sync:${n}] join: ${e.message}`));
      }, ran.length * SYNC_JOIN_GAP_MS));
    }
    return syncNote(ran, skipped);
  }

  const RECONNECT_ONCE = { cycles: 1 };      // /reconnect = sirf ek try (RakNet + NetherNet ek-ek baar), apne aap dobara nahi
  /** /reconnect: bot ka saved server + saved proxy. @returns {{address,port,proxy}|{skip}} */
  function reconnectPlan(n) {
    const sv = sessionOf(n)?.server;
    if (!sv?.address) return { skip: 'koi saved server nahi - pehle `/join`' };
    if (bots.get(n).isOnline()) return { skip: 'already online' };
    const proxy = sv.proxy ? PROXIES.find((p) => p.id === sv.proxy) : null;
    if (sv.proxy && !proxy) return { skip: `saved proxy \`${sv.proxy}\` proxies.json me nahi (direct join se IP dikh jata) - \`/join\` se proxy chuno` };
    return { address: sv.address, port: sv.port, proxy };
  }
  const reconnectWhere = (pl) => `\`${pl.address}:${pl.port}\` ${pl.proxy ? `via proxy **${proxyLabel(pl.proxy)}**` : '(direct, bina proxy)'}`;
  /** Synced /reconnect: har saathi apne saved server + proxy par (ek-ek karke, gap ke saath). */
  function syncReconnect(origin, peers) {
    const ran = []; const skipped = [];
    for (const n of peers) {
      const pl = reconnectPlan(n);
      if (pl.skip) { skipped.push(`${n} (${pl.skip.replace(/`/g, '')})`); queueTo(chanOf(n), `🔗 sync: **${origin}** se /reconnect - **skip**: ${pl.skip}.`); continue; }
      ran.push(n);
      syncLine(n, origin, `\`/reconnect\` → ${reconnectWhere(pl)}`);
      cancelPendingJoin(n);
      pendingJoins.set(n, setTimeout(() => {
        if (!bots.has(n)) return;
        joinSession(n, pl.address, pl.port, pl.proxy?.id || null, RECONNECT_ONCE).catch((e) => console.warn(`[Sync:${n}] reconnect: ${e.message}`));
      }, ran.length * SYNC_JOIN_GAP_MS));
    }
    return syncNote(ran, skipped);
  }

  /** Sync ON ho to command-reply ke neeche chhota tag: kin bots par chalega (galti se dusre bot par na chale). */
  const SYNC_CMDS = new Set(['join', 'leave', 'reconnect', 'guiclick', 'refresh', 'sc', 'onjoin', 'macro', 'hit']);
  function syncTag(i) {
    const cmd = i.commandName || (String(i.customId || '').startsWith('macro:') ? 'macro' : null);
    if (!SYNC_CMDS.has(cmd)) return null;
    const name = store.sessionForChannel(data, i.channelId);
    const peers = syncPeers(name);
    if (!peers.length) return null;
    let only = null;
    try { only = i.options?.getString?.('session'); } catch { /* option nahi */ }
    return only ? `🔗 SYNC ON hai - par session: diya, isliye sirf ${only} par chala` : `🔗 SYNC ON · ${[name, ...peers].join(', ')} sab par chalega`;
  }
  const withTag = (payload, tag) => {
    if (!tag || !payload?.embeds?.length) return payload;
    const embeds = payload.embeds.map((e, k) => (k === payload.embeds.length - 1 && !e.footer ? { ...e, footer: { text: tag } } : e));
    return { ...payload, embeds };
  };

  const syncMembers = () => sync.list().map((n) => `${bots.get(n)?.isOnline() ? '🟢' : '⚪'} **${n}**`).join(', ');
  /** Jin channels se command nahi aaya unhe bhi batao. */
  const tellSync = (i, list, text) => { for (const n of list) if (chanOf(n) !== i.channelId) queueTo(chanOf(n), text); };
  function announceSyncOn(i, group) {
    tellSync(i, group, `🔗 Sync **ON**: ${group.join(', ')} - yahan ka command in sab par chalega.`);
    return '✅ Sync **ON** ho gaya.';
  }

  /** /sync panel: dropdown (tick = synced) + All bots / Sync OFF / Refresh. Message wahi update hota hai. */
  function syncPanel(notice) {
    const names = Object.keys(data.sessions);
    const group = sync.list();
    const on = group.length > 0;
    const lines = names.slice(0, 25).map((n) => `${group.includes(n) ? '🔗' : '▫️'} **${n}** — ${bots.get(n)?.isOnline() ? '🟢 online' : '⚪ offline'}`);
    const state = names.length < 2 ? '⚪ Sync ke liye kam se kam **2** seasons chahiye - `/newseason` se banao.'
      : on ? `🔗 **Sync ON** — ${group.length} bots: ${syncMembers()}`
      : '⛓️‍💥 **Sync OFF** — dropdown se 2 ya zyada bots chuno, ya **All bots** dabao.';
    const hint = on ? 'Inme se kisi ke channel me `/join` `/leave` `/reconnect` `/guiclick` `/refresh` `/sc` `/onjoin` `/macro` ya message likho to sab par chalega. Sirf ek bot ke liye `session:` option do. Restart par sync band ho jata hai.' : null;
    const embed = {
      title: '🔗 /sync',
      color: on ? ui.COLORS.sync : ui.COLORS.gone,
      description: [notice, state, names.length ? lines.join('\n') : null, hint, names.length > 25 ? '_Dropdown me sirf 25 bots aate hain - baaki ke liye **All bots** use karo._' : null].filter(Boolean).join('\n\n'),
    };
    const components = [];
    if (names.length >= 2) {
      const chosen = new Set(group);
      const shown = [...names].sort((a, b) => chosen.has(b) - chosen.has(a)).slice(0, 25);    // Discord: max 25
      components.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('sync:pick').setPlaceholder('Bots chuno (2 ya zyada) — tick karke menu band karo')
        .setMinValues(1).setMaxValues(shown.length)
        .addOptions(shown.map((n) => ({ label: n, value: n, description: bots.get(n)?.isOnline() ? '🟢 online' : '⚪ offline', default: chosen.has(n) })))));
    }
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('sync:all').setLabel('All bots').setEmoji('✅').setStyle(ButtonStyle.Success).setDisabled(names.length < 2),
      new ButtonBuilder().setCustomId('sync:off').setLabel('Sync OFF').setEmoji('⛓️‍💥').setStyle(ButtonStyle.Danger).setDisabled(!on),
      new ButtonBuilder().setCustomId('sync:show').setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
    ));
    return { embeds: [embed], components };
  }

  /** Panel ka jawab: dropdown (`sync:pick`) ya button (`sync:all|off|show`). */
  function handleSyncPanel(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const names = Object.keys(data.sessions);
    const act = String(i.customId).split(':')[1];
    let notice;
    if (act === 'pick') {
      const shown = i.component.options.map((o) => o.value);
      const r = sync.set(i.values, shown, names);
      if (r.error) notice = `${r.error} Dropdown se aur tick karo.`;                 // group wahi rehta hai
      else { tellSync(i, r.removed, `⛓️‍💥 Sync **OFF** (${r.removed.join(', ')}).`); notice = announceSyncOn(i, r.group); }
    } else if (act === 'all') {
      const r = sync.on('all', names);
      if (r.error) notice = r.error;
      else notice = announceSyncOn(i, r.group);
    } else if (act === 'off') {
      const r = sync.off('', names);
      if (!r.removed.length) notice = 'ℹ️ Sync pehle se OFF tha.';
      else { tellSync(i, r.removed, `⛓️‍💥 Sync **OFF** (${r.removed.join(', ')}).`); notice = '⛓️‍💥 Sync **OFF** ho gaya.'; }
    }
    return i.update(syncPanel(notice));
  }

  // ── /guiclick (ek bot par) ───────────────────────────────────────────────────
  const guiSig = (d) => (d && d.open ? JSON.stringify([d.windowId, (d.slots || []).map((x) => [x.slot, x.label || x.name])]) : 'closed');

  async function performClick(name, target, slot) {
    const bot = bots.get(name);
    const startedAt = Date.now();
    const before = guiSig(gui.dumpOpenContainer(bot));
    // Ek waqt me ek hi click (dusra /guiclick tab tak ruka rehta hai). GUI khula hai par content slow aa raha ho to wait.
    const result = await bot.runExclusive(async () => {
      if (target === 'inv') return gui.useInventorySlot(bot, slot);
      if (bot.getOpenContainer()) await gui.waitForGui(bot, { timeoutMs: WAIT_GUI_OPEN_MS });
      return gui.clickSlotOnce(bot, slot);
    });
    const lab = result.label ? `"${gui.cleanLabel(result.label) || result.label}"${result.count > 1 ? ` x${result.count}` : ''}` : '';
    let text;
    if (target === 'inv') {
      text = result.ok ? `✅ **${name}**: used inventory slot **${slot}** ${lab}${result.moved ? ` (moved to hotbar slot ${result.hotbarSlot} first)` : ''}.`
        : `❌ **${name}**: inventory use failed — ${result.error || 'unknown reason'}`;
    } else {
      text = result.ok ? `✅ **${name}**: clicked slot **${slot}**${lab ? ` (${lab})` : ''}.` : `❌ **${name}**: click failed — ${result.error || 'unknown reason'}`;
    }
    return { result, text, startedAt, before };
  }

  /** Click ke baad GUI kaisa dikhta hai - card sirf tab jab auto GUI-log ne wo already print nahi kiya, warna null. */
  async function cardAfterClick(name, target, { result, startedAt, before }) {
    if (target !== 'gui' && !result.ok) return null;
    await sleep(1200);
    if ((lastGuiAnnouncedAt.get(name) || 0) >= startedAt) return null;
    const dump = gui.dumpOpenContainer(bots.get(name));
    if (!dump.open) return null;
    if (target === 'gui' && guiSig(dump) === before) return null;      // wahi GUI - kuch naya nahi
    return guiBox(name, target === 'inv' ? 'GUI opened by item' : 'GUI after click', dump);
  }

  /** Synced saathi ka click: result uske apne channel me. */
  async function peerClick(name, target, slot) {
    const done = await performClick(name, target, slot);
    queueTo(chanOf(name), done.text);
    const card = await cardAfterClick(name, target, done);
    if (card) queueTo(guiOn() ? guiCfg().channelId : chanOf(name), card);
  }

  // ── GUI open hone par bot channel me slot-naam ke buttons (click = /guiclick jaisa) ─────────────────
  const GUI_PANEL_MAX = 100;                      // 25 buttons ya (zyada slots ho to) 25-25 ke select menus, max 4
  /** Blue "🪟 GUI" box + named slots ke buttons (ek hi message). @returns {{embed, components}|null}  (named slot nahi to null) */
  function guiPanel(name, dump, headline) {
    const named = dump?.open ? gui.namedSlots(dump.slots) : [];
    if (!named.length) return null;
    const wid = String(dump.windowId ?? '?');
    const pretty = (x) => `${x.slot}: ${x.text}${x.count > 1 ? ` x${x.count}` : ''}`;
    const rows = [];
    if (named.length <= 25) {
      for (let k = 0; k < named.length; k += 5) {
        rows.push(new ActionRowBuilder().addComponents(named.slice(k, k + 5).map((x) =>
          new ButtonBuilder().setCustomId(`gc:${name}:${wid}:${x.slot}`).setLabel(pretty(x).slice(0, 80)).setStyle(ButtonStyle.Secondary))));
      }
    } else {
      const list = named.slice(0, GUI_PANEL_MAX);
      for (let k = 0; k < list.length; k += 25) {
        rows.push(new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId(`gcs:${name}:${wid}:${k / 25}`)
          .setPlaceholder(`Slot chuno (${list[k].slot}-${list[Math.min(k + 24, list.length - 1)].slot})`)
          .addOptions(list.slice(k, k + 25).map((x) => ({ label: pretty(x).slice(0, 100), value: String(x.slot) })))));
      }
    }
    const [bx] = ui.boxes(`🪟 ${headline}\n👇 Slot ke naam par click karo (**${name}** us slot ko click karega):`);
    return { embed: bx.embed, components: rows };
  }

  /** Button / select se GUI slot click (customId `gc:<bot>:<windowId>:<slot>` ya `gcs:...` + value=slot). */
  async function handleGuiPanelClick(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const [, name, wid] = String(i.customId).split(':');
    const slot = i.isStringSelectMenu?.() ? Number.parseInt(i.values?.[0], 10) : Number.parseInt(String(i.customId).split(':')[3], 10);
    const bot = bots.get(name);
    if (!bot) return reply(i, `❌ Season **${name}** ab nahi hai.`);
    if (!Number.isInteger(slot) || slot < 0) return reply(i, '❌ Slot samajh nahi aaya.');
    const mname = macroRunner.status(name).task?.name;
    if (mname) return reply(i, `⛔ **${name}**: macro **${mname}** chal raha hai - pehle \`/macro stop\`, phir click karo.`);
    if (spawnerRunner.isRunning(name)) return reply(i, `⛔ **${name}**: \`/spawner\` chal raha hai - pehle \`/spawner off\`, phir click karo.`);
    if ((onjoinActive.get(name) || 0) > 0) return reply(i, `⏳ **${name}**: \`/onjoin\` chal raha hai - khatam hone ke baad click karo.`);
    if (!bot.isOnline()) return reply(i, `⚠️ **${name}** online nahi hai - pehle \`/join\`.`);
    const dump = gui.dumpOpenContainer(bot);
    if (!dump.open || String(dump.windowId ?? '?') !== wid) return reply(i, `⚠️ **${name}**: ye GUI ab khula nahi (band ya badal gaya). Naya GUI aaye to uske buttons use karo, ya \`/guiclick\`.`);
    await i.deferReply();
    const done = await performClick(name, 'gui', slot);
    await i.editReply(done.text);
    try {
      const card = await cardAfterClick(name, 'gui', done);                // GUI badla to naya card + naye buttons
      if (!card) return;
      const target = guiOn() ? guiCfg().channelId : i.channelId;
      queueTo(target, card);
      const next = guiPanel(name, gui.dumpOpenContainer(bot), `GUI badla — **${name}**`);
      if (next) queueTo(i.channelId, next);
    } catch (e) { console.warn(`[Discord] gui panel follow-up failed: ${e.message}`); }
    return null;
  }

  // ── /hit: auto left-click ───────────────────────────────────────────────────────
  /** Turn auto-hit on/off for one season: saved (survives restarts) and announced in the log channel. */
  function setHit(name, on) {
    const bot = bots.get(name);
    const was = !!bot.autoHit?.on;
    bot.setAutoHit(on);
    sessionOf(name).hit = on;
    persist();
    if (was === on) return;
    const s = bot.autoHit;
    sendLog(box(on
      ? { color: COLORS.ok, title: `🗡️ ${name} — Auto-hit ON`, description: `Har **${HIT.everyMs / 1000}s** left-click · **${HIT.reach}** block tak ka mob maarega${bot.isOnline() ? '' : '\n🟡 Bot abhi offline - join hote hi shuru'}`, footer: ctxLine(name) }
      : { color: COLORS.error, title: `⏹️ ${name} — Auto-hit OFF`, description: `Band. **${s.hits}** hits · **${s.swings}** swings · ${fmtDur(s.stoppedAt - s.since)} chala`, footer: ctxLine(name) }));
  }

  /** /status ke liye inventory: bhare/khali slots (36 = hotbar + bag), haath ka item, sabse zyada wale 5 items. 36 slots par ek loop - halka. */
  function inventoryLines(b, online) {
    const slots = b.inventory?.slots || [];
    if (!online || slots.length < 36) return ['🎒 **Inventory:** —'];
    let used = 0; const tot = new Map();
    for (let k = 0; k < 36; k++) {
      if (gui.isEmptySlot(slots[k])) continue;
      used++;
      const nm = gui.itemName(slots[k]);
      tot.set(nm, (tot.get(nm) || 0) + (gui.countOf(slots[k]) || 1));
    }
    const top = [...tot.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([nm, c]) => `\`${nm}\` ×${c}`).join(' · ');
    const held = gui.isEmptySlot(slots[b.inventory.heldSlot]) ? null : gui.itemName(slots[b.inventory.heldSlot]);
    return [
      `🎒 **Inventory:** **${used}/36** bhare · ${36 - used} khali${used === 36 ? ' · 🔴 **FULL**' : ''}`,
      `✋ **Haath me:** ${held ? `\`${held}\`` : 'khali'}`,
      `📦 **Items:** ${top || 'kuchh nahi'}`,
    ];
  }

  /** /status: ek bot ki poori jaankari + mods on/off (✅ / ❌). Sirf padhta hai, kuchh badalta nahi. */
  function statusCard(n) {
    const b = bots.get(n); const st = b.status(); const sv = sessionOf(n)?.server;
    const online = st.state === 'online'; const up = online ? uptimeOf(n) : null;
    const px = sv?.proxy ? PROXIES.find((p) => p.id === sv.proxy) : null;
    const ROMAN = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];
    const mmss = (ms) => { const t = Math.ceil(ms / 1000); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`; };
    const pots = online ? b.activeEffects() : [];
    const potion = !online ? '—' : pots.length
      ? pots.map((p) => `${p.name}${p.level > 1 ? ` ${ROMAN[p.level - 1] || p.level}` : ''}${p.leftMs === null ? ' (∞)' : ` (${mmss(p.leftMs)})`}`).join(' · ') : 'koi nahi';
    const life = !online ? '⚪ **Offline**' : b.dead ? '💀 **Dead** (mar gaya - `/refresh`)' : `🟢 **Alive**${b.health != null ? ` · ❤️ ${Math.round(b.health * 10) / 10}/20` : ''}`;
    const info = [
      `👤 **Username:** ${st.account ? `\`${st.account}\`` : '_login nahi_'}`,
      `🖥️ **Server:** ${sv ? `\`${sv.address}:${sv.port}\`` : '—'}${online && st.transport ? ` · ${st.transport}` : ''}`,
      `🛰️ **Proxy:** ${px ? `${px.location} · \`${px.id}\`` : sv?.proxy ? `\`${sv.proxy}\`` : 'Direct (no proxy)'}`,
      `⏱️ **Uptime:** ${up !== null ? `**${fmtDur(up)}**` : '—'}`,
      `🧪 **Potion:** ${potion}`,
      `❤️ **Life:** ${life}`,
      ...inventoryLines(b, online),
    ];
    const tick = (on) => (on ? '✅' : '❌');
    const hs = b.autoHit;
    const ms = macroRunner.status(n); const trig = ms.triggers.filter((g) => !g.paused);
    const saved = onjoin.forSeason(n).length; const steps = onjoin.activeSteps(n).length; const running = (onjoinActive.get(n) || 0) > 0;
    const ojMode = onjoin.getMode(n);
    const peers = syncPeers(n);
    const scN = scList.filter((x) => x.season === n).length;
    const mods = [
      `${tick(!!hs?.on)} **Auto-hit**${hs?.on ? ` — har ${HIT.everyMs / 1000}s · **${hs.hits}** hit${online ? '' : ' · 🟡 offline, join par shuru'}` : ''}`,
      `${tick(spawnerRunner.isRunning(n))} **Spawner**${spawnerRunner.isRunning(n) ? ` — **${spawnerRunner.status(n).ok}** deliver · ₹${Math.round(spawnerRunner.status(n).money).toLocaleString('en-IN')}${spawnerRunner.status(n).last ? ` · ${spawnerRunner.status(n).last}` : ''}` : ''}`,
      `${tick(!!ms.task || trig.length > 0)} **Macro**${ms.task ? ` — **${ms.task.name}** (round ${ms.task.round})` : trig.length ? ` — ${trig.length} chat trigger` : ''}`,
      `${tick(steps > 0)} **OnJoin**${steps ? ` — ${steps} step${ojMode === 'one' ? ` (chuna hua, ${saved} saved)` : ''}${running ? ' · ⏳ abhi chal raha' : ''}` : saved ? ` — OFF (${saved} saved)` : ''}`,
      `${tick(scN > 0)} **/sc**${scN ? ` — ${scN} saved` : ''}`,
      `${tick(guiOn())} **GUI log**`,
      `${tick(peers.length > 0)} **Sync**${peers.length ? ` — ${[n, ...peers].join(', ')}` : ''}`,
      `${tick(roleIds.length > 0)} **Role lock**${roleIds.length ? '' : ' (sabke liye khula)'}`,
    ];
    return {
      embeds: [{
        title: `📊 ${n} — Status`,
        color: !online ? COLORS.closed : b.dead ? COLORS.error : COLORS.ok,
        description: info.join('\n'),
        fields: [{ name: '⚙️ Mods', value: mods.join('\n') }],
        footer: { text: 'Live status • /status dobara chalao refresh ke liye' },
        timestamp: new Date().toISOString(),
      }],
    };
  }

  /** Status card: state, counters, last mob - with a Start/Stop and a Refresh button. */
  // ── /spawner card: Start / Stop / Once / Refresh (numbers = wahi jo log me aate hain) ──────────────────
  const spCardTimers = new Map();                    // season -> { timer, msg, until, sig } - sirf memory, ek season ka ek hi
  const spCardMs = () => { const v = process.env.SPAWNER_CARD_MS; return v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : 6000; };
  const inr = (n) => `₹${Math.round(n || 0).toLocaleString('en-IN')}`;
  const short = (n) => { const v = Number(n) || 0; for (const [d, u] of [[1e9, 'B'], [1e6, 'M'], [1e3, 'K']]) if (v >= d) return `${+(v / d).toFixed(2)}${u}`; return String(Math.round(v)); };
  function spawnerCard(name, notice) {
    const t = spawnerRunner.status(name);
    const s = t || spawnerLast.get(name) || null;      // chal raha ho to live, band ho to pichhla run
    const cfg = spawnerCfg(name);
    const online = !!bots.get(name)?.isOnline();
    const state = !t ? '🔴 **OFF**'
      : !online ? '🟡 **ON** — bot offline, join (aur /onjoin) ke baad shuru'
      : t.waiting ? '🟡 **ON** — ruka hai (sabse accha order min se sasta)'
      : t.phase === 'waiting' ? '⏳ **ON** — /onjoin ya macro khatam hone ka intezaar'
      : t.phase === 'sleeping' ? '😴 **ON** — agle round ka intezaar'
      : '🟢 **ON** — chal raha hai';
    const mins = (ms) => { const m = Math.max(0, Math.floor(ms / 60000)); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };   // minute tak - warna har 6s card badalta
    // ek hi line me sab numbers (horizontal) - wahi jo log me aate hain
    const strip = s ? [`🔁 **${s.rounds}** round`, `📦 **${s.ok}** deliver`, `🦴 **${s.items}** items`, `💰 **${inr(s.money)}** mila`, ...(s.fails ? [`⚠️ **${s.fails}** fail`] : [])].join('  ·  ') : '_Abhi tak koi run nahi._';
    const o = s?.order;                                // kiska order bhar raha hai, kitna bhara / baki (spawner ne order ke lore se padha)
    const orderLine = o ? `🏷️ ${t ? 'Order' : 'Aakhri order'}: **${o.who}** · ${o.priceText} each — **${short(o.filled)}** / **${short(o.total)}** bhara${o.total > 0 ? ` (${Math.floor((o.filled / o.total) * 100)}%)` : ''} · **${short(o.left)}** baki` : null;
    const errLine = s?.err ? `🚨 **Error** (\`${s.err.step}\`): ${s.err.msg.slice(0, 250)}${s.fails > 1 ? ` — lagatar **${s.fails}** fail` : ''}` : null;
    const embed = {
      title: `🦴 /spawner — ${name}`,
      color: !t ? COLORS.error : online && !t.waiting ? COLORS.ok : COLORS.warn,
      description: [notice, state, !t && s ? '_Pichhle run ke numbers:_' : null, strip, orderLine, errLine || (s?.last ? `📝 ${s.last.slice(0, 200)}` : null)].filter(Boolean).join('\n'),
      fields: [
        { name: '⌛ Chala', value: s ? mins((s.stoppedAt || Date.now()) - s.since) : '—', inline: true },
        { name: '🏷️ Item · min', value: `\`${cfg.item}\` · ₹${cfg.min || spawner.T.minPrice()}`, inline: true },
        { name: '📍 Spawner', value: cfg.pos ? `${cfg.pos.x} ${cfg.pos.y} ${cfg.pos.z}` : 'jahan bot dekh raha hai', inline: true },
      ],
      footer: { text: `${ctxLine(name) || name}${spCardMs() > 0 ? ` · auto ${spCardMs() / 1000}s` : ''}` },
    };
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`sp:on:${name}`).setLabel('Start').setEmoji('▶️').setStyle(ButtonStyle.Success).setDisabled(!!t),
      new ButtonBuilder().setCustomId(`sp:off:${name}`).setLabel('Stop').setEmoji('⏹️').setStyle(ButtonStyle.Danger).setDisabled(!t),
      new ButtonBuilder().setCustomId(`sp:once:${name}`).setLabel('Once').setEmoji('1️⃣').setStyle(ButtonStyle.Secondary).setDisabled(!!t),
      new ButtonBuilder().setCustomId(`sp:edit:${name}`).setLabel('Edit').setEmoji('✏️').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`sp:show:${name}`).setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row] };
  }

  /** Edit panel (sirf aapko dikhta hai): item / min / spawner position. Item-Min = pop-up, Clear spawner = position hata do. */
  function spawnerEditPanel(name, notice) {
    const cfg = spawnerCfg(name);
    const embed = {
      title: `✏️ /spawner edit — ${name}`,
      color: COLORS.info,
      description: [notice, 'Naya **item** ya **min ₹/each** likhne ke liye **Item / Min** dabao. Sirf min likhoge to wahi item rahega, sirf item likhoge to min wahi rahega. Agle round se lagu.'].filter(Boolean).join('\n'),
      fields: [
        { name: '🏷️ Item', value: `\`${cfg.item}\``, inline: true },
        { name: '💸 Min ₹/each', value: `₹${cfg.min || spawner.T.minPrice()}`, inline: true },
        { name: '📍 Spawner', value: cfg.pos ? `${cfg.pos.x} ${cfg.pos.y} ${cfg.pos.z}` : 'saved nahi - bot jahan dekh raha hai', inline: true },
      ],
      footer: { text: 'Spawner hatao = position clear; agli baar spawner chalne par bot jis block ko dekh raha ho use click karke position khud save kar leta hai.' },
    };
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`sp:eset:${name}`).setLabel('Item / Min').setEmoji('✏️').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`sp:eclear:${name}`).setLabel('Clear spawner').setEmoji('🧹').setStyle(ButtonStyle.Danger).setDisabled(!cfg.pos),
    );
    return { embeds: [embed], components: [row] };
  }

  function stopSpawnerCard(name) { const c = spCardTimers.get(name); if (c) { clearInterval(c.timer); spCardTimers.delete(name); } }
  /** Card apne aap refresh (har SPAWNER_CARD_MS, default 6s, 0 = band). Sirf chalte spawner par, max 30 min (click se phir badhta hai); edit fail / band = ruk jata hai. */
  function armSpawnerCard(name, msg) {
    stopSpawnerCard(name);
    const ms = spCardMs();
    if (!msg || typeof msg.edit !== 'function' || !(ms > 0) || !spawnerRunner.isRunning(name)) return;
    const c = { msg, until: Date.now() + 30 * 60 * 1000, sig: null };
    c.timer = setInterval(async () => {
      if (Date.now() > c.until || spCardTimers.get(name) !== c) return stopSpawnerCard(name);
      try {
        const card = spawnerCard(name);
        const sig = JSON.stringify(card.embeds[0]);
        if (sig !== c.sig) { c.sig = sig; await c.msg.edit(card); }          // kuchh badla hi nahi to edit nahi
      } catch { return stopSpawnerCard(name); }                              // message delete / permission - chup-chap ruk jao
      if (!spawnerRunner.isRunning(name)) stopSpawnerCard(name);
    }, ms);
    c.timer.unref?.();
    spCardTimers.set(name, c);
  }

  /** on / once / off - slash command aur card ke buttons dono yahi chalate hain. @returns {{error}|{notice}} */
  function spawnerApply(name, mode) {
    if (mode === 'off') {
      const t = spawnerRunner.stop(name);
      setSpawnerCfg(name, { on: false });
      if (t) spawnerLast.set(name, { ...t, stoppedAt: Date.now() });
      return { notice: t ? '⏹️ Band kiya.' : 'ℹ️ Chal hi nahi raha tha.' };
    }
    const m = macroRunner.status(name).task?.name;
    if (m) return { error: `⛔ **${name}**: macro **${m}** chal raha hai - pehle \`/macro stop\`, phir \`/spawner\`.` };
    const once = mode === 'once';
    if (!once) setSpawnerCfg(name, { on: true });
    if (spawnerRunner.isRunning(name)) return { notice: once ? 'ℹ️ Loop pehle se chal raha hai (once alag se nahi chalta).' : 'ℹ️ Pehle se ON.' };
    const r = spawnerRunner.start(name, { once });
    if (!r.ok) return { error: `❌ ${r.error}` };
    return { notice: once ? '1️⃣ Ek round shuru.' : '▶️ ON kiya.' };
  }

  async function handleSpawnerButton(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const [, act, ...rest] = String(i.customId).split(':');
    const name = rest.join(':');
    if (!bots.has(name)) return i.update({ content: `❌ Season **${name}** ab nahi hai.`, embeds: [], components: [] });
    if (act === 'edit') return i.reply({ ...spawnerEditPanel(name), flags: EPHEMERAL });
    if (act === 'eset') {
      const cfg = spawnerCfg(name);
      return i.showModal(new ModalBuilder().setCustomId(`sp:modal:${name}`).setTitle(`Spawner - ${name}`.slice(0, 45)).addComponents(
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('item').setLabel('Item (jo /orders me bechna hai)').setStyle(TextInputStyle.Short).setValue(cfg.item).setPlaceholder('bone').setRequired(false).setMaxLength(40)),
        new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('min').setLabel('Min ₹ per item (isse saste nahi bechega)').setStyle(TextInputStyle.Short).setValue(String(cfg.min || spawner.T.minPrice())).setPlaceholder('40').setRequired(false).setMaxLength(12))));
    }
    if (act === 'eclear') {
      clearSpawnerPos(name);
      return i.update(spawnerEditPanel(name, '🧹 Spawner position hata di. Ab `/spawner` chalte waqt bot jis block ko dekh raha hoga use click karega aur position **khud save** kar lega - bot ko spawner ki taraf dekhne do.'));
    }
    const r = act === 'on' || act === 'off' || act === 'once' ? spawnerApply(name, act) : {};
    await i.update(spawnerCard(name, r.error || r.notice));
    armSpawnerCard(name, i.message);
  }

  /** Item / Min pop-up submit. Khali = wahi rehta hai. */
  async function handleSpawnerModal(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const name = String(i.customId).split(':').slice(2).join(':');
    if (!bots.has(name)) return reply(i, `❌ Season **${name}** ab nahi hai.`);
    const item = String(i.fields.getTextInputValue('item') || '').trim().toLowerCase();
    const minRaw = String(i.fields.getTextInputValue('min') || '').replace(/[₹,\s]/g, '');
    if (item && (item.length > 40 || /[^a-z0-9 _-]/.test(item))) return reply(i, '❌ Item sirf naam, jaise `bone`.');
    if (minRaw && (!/^\d{1,10}$/.test(minRaw) || Number(minRaw) < 1 || Number(minRaw) > 1000000000)) return reply(i, '❌ Min sirf number, jaise `50` (1 se 1000000000).');
    const cfg = spawnerCfg(name);
    const patch = {};
    if (item && item !== cfg.item) patch.item = item;
    if (minRaw && Number(minRaw) !== (cfg.min || spawner.T.minPrice())) patch.min = Number(minRaw);
    if (Object.keys(patch).length) setSpawnerCfg(name, patch);
    const notice = Object.keys(patch).length
      ? `✅ ${[patch.item ? `item **${patch.item}**` : null, patch.min ? `min **₹${patch.min}**` : null].filter(Boolean).join(' · ')} set - agle round se lagu.`
      : 'ℹ️ Kuchh nahi badla.';
    const panel = spawnerEditPanel(name, notice);
    return (typeof i.isFromMessage === 'function' && !i.isFromMessage()) ? i.reply({ ...panel, flags: EPHEMERAL }) : i.update(panel);
  }

  function hitCard(name) {
    const bot = bots.get(name);
    const s = bot.autoHit || { on: false, hits: 0, swings: 0, last: null };
    const held = bot.isOnline() ? gui.itemName(bot._getHeldItem()) : null;
    const state = !s.on ? '🔴 **OFF**' : bot.isOnline() ? '🟢 **ON** — maar raha hai' : '🟡 **ON** — bot offline, join hote hi shuru';
    const embed = {
      title: `🗡️ Auto-hit — ${name}`,
      color: !s.on ? COLORS.error : bot.isOnline() ? COLORS.ok : COLORS.warn,
      description: state,
      fields: [
        { name: '⏱️ Har', value: `${HIT.everyMs / 1000}s`, inline: true },
        { name: '🎯 Reach', value: `${HIT.reach} blocks`, inline: true },
        { name: '⌛ Chala', value: s.since ? fmtDur((s.on ? Date.now() : s.stoppedAt) - s.since) : '—', inline: true },
        { name: '🗡️ Hits', value: `**${s.hits}** mob · ${s.swings} swing`, inline: true },
        { name: '👾 Last mob', value: s.last ? `\`${s.last}\`` : '—', inline: true },
        { name: '✋ Haath me', value: held ? `\`${held}\`` : '—', inline: true },
      ],
      footer: { text: ctxLine(name) || name },
      timestamp: new Date().toISOString(),
    };
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`hit:${s.on ? 'off' : 'on'}:${name}`).setLabel(s.on ? 'Stop' : 'Start').setEmoji(s.on ? '⏹️' : '▶️')
        .setStyle(s.on ? ButtonStyle.Danger : ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`hit:show:${name}`).setLabel('Refresh').setEmoji('🔄').setStyle(ButtonStyle.Secondary),
    );
    return { embeds: [embed], components: [row] };
  }

  /** Card buttons (customId `hit:on|off|show:<season>`). */
  async function handleHitButton(i) {
    if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');
    const [, act, name] = String(i.customId).split(':');
    if (!bots.has(name)) return i.update({ content: `❌ Season **${name}** ab nahi hai.`, embeds: [], components: [] });
    if (act === 'on' || act === 'off') setHit(name, act === 'on');
    return i.update(hitCard(name));
  }

  // ── Slash commands ───────────────────────────────────────────────────────────
  const reply = (i, content) => i.reply({ content, flags: EPHEMERAL });
  const seasonOf = (i) => i.options.getString('session') || store.sessionForChannel(data, i.channelId);

  client.on(Events.InteractionCreate, async (i) => {
    try {
      if (i.isAutocomplete()) {
        if (!hasRole(i)) { try { return await i.respond([]); } catch { return; } }   // bina role ke suggestions (inventory/GUI naam) bhi nahi
        const f = i.options.getFocused(true);
        if (i.commandName === 'guiclick' && f.name === 'slot') {
          let choices = [];
          try { choices = slotChoices(i, String(f.value ?? '').trim()); } catch (e) { console.warn(`[Discord] guiclick autocomplete: ${e.message}`); }
          try { return await i.respond(choices); } catch { return; }
        }
        if (i.commandName === 'onjoin') {
          const sn = seasonOfChannel(i.channelId);
          const bot = sn && bots.get(sn);
          const typed = String(f.value ?? '').trim();
          let choices = [];
          try {
            if (f.name === 'step') choices = sn ? onjoin.delChoices(sn, typed) : [];
            else if (bot && f.name === 'inv') choices = gui.invSlotChoices(bot, typed);
            else if (bot && f.name === 'gui') {
              const dump = gui.dumpOpenContainer(bot);
              choices = dump.open ? gui.guiSlotChoices(dump.slots, typed) : gui.guiSlotChoices(lastGui.get(sn)?.slots || [], typed, ' (last seen)');
            }
          } catch (e) { console.warn(`[Discord] onjoin autocomplete: ${e.message}`); }
          try { return await i.respond(choices); } catch { return; }
        }
        if (i.commandName === 'macro') {
          const sn = seasonOfChannel(i.channelId);
          const bot = sn && bots.get(sn);
          const typed = String(f.value ?? '').trim();
          let choices = [];
          try {
            if (f.name === 'name') choices = sn && i.options.getSubcommand() !== 'set' ? macro.nameChoices(sn, typed) : [];
            else if (f.name === 'step') choices = sn ? macro.delChoices(sn, i.options.getString('name') || '', typed) : [];
            else if (f.name === 'value' && bot) {
              const action = i.options.getString('action');
              if (action === 'gui') {
                const dump = gui.dumpOpenContainer(bot);
                choices = (dump.open ? gui.guiSlotChoices(dump.slots, typed) : gui.guiSlotChoices(lastGui.get(sn)?.slots || [], typed, ' (last seen)')).map((o) => ({ ...o, value: String(o.value) }));
                if (!choices.length) choices = /^\d{1,3}$/.test(typed) ? [{ name: `GUI slot ${typed}`, value: typed }] : [{ name: 'ℹ️ GUI khula nahi / slot nahi mile - slot number khud likho', value: '0' }];
              } else choices = macro.valueChoices(action, bot, typed);
            }
          } catch (e) { console.warn(`[Discord] macro autocomplete: ${e.message}`); }
          try { return await i.respond(choices); } catch { return; }
        }
        if (i.commandName === 'sc' && f.name === 'sc') {
          let choices = sc.delChoices(String(f.value ?? '').trim(), seasonOfChannel(i.channelId));
          const linked = syncPeers(store.sessionForChannel(data, i.channelId));
          if (linked.length) choices = choices.map((o) => (o.value === '*' ? { ...o, name: '🗑️ Sabhi sc delete karo - saare synced bots ke' } : o));
          try { return await i.respond(choices); } catch { return; }
        }
        if (i.commandName === 'sc' && f.name === 'block') {
          const sn = store.sessionForChannel(data, i.channelId) || (bots.size === 1 ? [...bots.keys()][0] : null);
          let choices = [];
          try { choices = sc.blockChoices(sn && bots.get(sn), String(f.value ?? '').trim()); } catch (e) { console.warn(`[Discord] sc autocomplete: ${e.message}`); }
          try { return await i.respond(choices); } catch { return; }
        }
        const typed = String(f.value || '').toLowerCase();
        const names = Object.keys(data.sessions).filter((n) => n.toLowerCase().includes(typed)).slice(0, 25);
        return i.respond(names.map((n) => ({ name: n, value: n })));
      }
      const isMacroUi = String(i.customId || '').startsWith('macro:');
      const isGuiPanel = /^gcs?:/.test(String(i.customId || ''));
      const isOnjoinUi = String(i.customId || '').startsWith('oj:');
      const isSpawnerUi = String(i.customId || '').startsWith('sp:');
      const label = i.commandName ? `/${i.commandName}` : isMacroUi ? '/macro' : isGuiPanel ? '/guiclick' : isOnjoinUi ? '/onjoin' : isSpawnerUi ? '/spawner' : '/sync';     // har reply rang wale box me
      for (const method of ['reply', 'editReply', 'followUp', 'update']) {
        const original = i[method]?.bind(i);
        if (original) i[method] = (payload) => original(withTag(ui.boxed(payload, label), syncTag(i)));
      }
      if ((i.isStringSelectMenu?.() && i.customId === 'sync:pick') || (i.isButton?.() && /^sync:(all|off|show)$/.test(String(i.customId)))) return await handleSyncPanel(i);
      if (isMacroUi && (i.isStringSelectMenu?.() || i.isModalSubmit?.())) return await handleMacroUi(i);
      if (i.isButton?.() && String(i.customId).startsWith('hit:')) return await handleHitButton(i);
      if (i.isButton?.() && String(i.customId).startsWith('sp:')) return await handleSpawnerButton(i);
      if (isSpawnerUi && i.isModalSubmit?.()) return await handleSpawnerModal(i);
      if (i.isButton?.() && isOnjoinUi) return await handleOnjoinPanel(i);
      if ((i.isButton?.() && String(i.customId).startsWith('gc:')) || (i.isStringSelectMenu?.() && String(i.customId).startsWith('gcs:'))) return await handleGuiPanelClick(i);
      if (!i.isChatInputCommand()) return;
      if (!hasRole(i)) return reply(i, '⛔ You need the control role to use this bot. (Control role chahiye - admin se role maango.)');

      switch (i.commandName) {
        case 'newseason': {
          const name = i.options.getString('name', true).trim();
          const err = createSeason(name, i.channelId);
          if (err) return reply(i, err);
          return i.reply(`✅ Season **${name}** created and bound to this channel.\n`
            + '1) `/login` (sirf Microsoft login) ya seedha `/join address port`\n'
            + '2) Everything typed here goes to Minecraft through this bot: `/command` = command, plain text = chat.');
        }

        case 'login': {
          let name = store.sessionForChannel(data, i.channelId);
          const given = (i.options.getString('name') || '').trim();
          let created = false;
          if (!name) {
            if (!given) return reply(i, '❌ Ye channel kisi season se linked nahi. `/login name:bot1` chalao - season ban ke is channel se link ho jayega.');
            const err = createSeason(given, i.channelId);
            if (err) return reply(i, err);
            name = given; created = true;
          } else if (given && given !== name) {
            return reply(i, `❌ Ye channel season **${name}** ka hai. Naya season banane ke liye doosre channel me \`/login name:${given}\` chalao.`);
          }
          const bot = bots.get(name);
          if (bot.isOnline()) return reply(i, `✅ **${name}** already online (${bot.profile?.name || '?'}) - login valid hai.`);
          await i.reply(`🔑 **${name}** ka Microsoft login shuru${created ? ' (season bana ke is channel se link kar diya)' : ''}. Link + code abhi yahan aayega - sign in karo, server join nahi hoga.`);
          runLogin(name);                                           // result channel me aata hai
          return;
        }

        case 'join': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No season here. Create one with `/newseason name` in this channel first.');
          let address = i.options.getString('address', true).trim();
          let port = i.options.getInteger('port');
          const m = /^([^:\s]+):(\d{1,5})$/.exec(address);          // "ip:port" typed in one go
          if (m && port == null) { address = m[1]; port = Number(m[2]); }
          port = port ?? 19132;
          const proxyId = i.options.getString('proxy');
          const proxy = proxyId ? PROXIES.find((p) => p.id === proxyId) : null;
          if (proxyId && !proxy) return reply(i, `❌ Proxy \`${proxyId}\` is not in proxies.json any more.`);
          const note = syncJoin(name, peersFor(i), address, port, proxy);
          await i.reply((proxy
            ? `⏳ **${name}** joining \`${address}:${port}\` via proxy **${proxyLabel(proxy)}** (NetherNet only - your IP stays hidden)…`
            : `⏳ **${name}** joining \`${address}:${port}\` (RakNet → NetherNet smart switch, up to 3 cycles)…`) + note);
          joinSession(name, address, port, proxy?.id);                         // result is posted to the channel; do not block the interaction
          return;
        }

        case 'leave': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No season here.');
          const peers = peersFor(i);
          await Promise.all([name, ...peers].map((n) => { cancelPendingJoin(n); cancelOnjoin(n); macroRunner.halt(n); sessionOf(n).online = false; return bots.get(n).leave(); }));
          persist();
          for (const n of peers) syncLine(n, name, '`/leave` - server chhod diya');
          return i.reply(`👋 **${name}** left the server.${syncNote(peers, [])}`);
        }

        case 'reconnect': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No season here.');
          const pl = reconnectPlan(name);
          if (pl.skip) return reply(i, `❌ **${name}**: ${pl.skip}.`);
          const note = syncReconnect(name, peersFor(i));
          await i.reply(`🔁 **${name}** reconnect → ${reconnectWhere(pl)} - sirf ek try, apne aap dobara nahi hoga…${note}`);
          joinSession(name, pl.address, pl.port, pl.proxy?.id || null, RECONNECT_ONCE);        // result channel me aata hai
          return;
        }

        case 'setlogchannel': {
          const ch = i.options.getChannel('channel') || i.channel;
          data.logChannelId = ch.id;
          persist();
          while (logBacklog.length) queueTo(ch.id, logBacklog.shift());
          return i.reply(`✅ Logs will be sent to <#${ch.id}>.`);
        }

        case 'setguilog': {
          const ch = i.options.getChannel('channel') || i.channel;
          const g = guiCfg();
          g.channelId = ch.id; delete g.enabled; delete g.seasons;       // purane on/off settings hata do
          persist();
          return i.reply(`✅ Saare seasons ke bots ki GUI info ab <#${ch.id}> me aayegi (sirf named slots, slot number ke saath).`);
        }

        case 'guiclick': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi. `/newseason name` pehle chalao.');
          const bot = bots.get(name);
          const target = i.options.getString('action') || 'gui';
          const slot = i.options.getInteger('slot', true);
          const macroOn = (n) => macroRunner.status(n).task?.name;           // macro chal raha ho to /guiclick nahi chalta
          if (macroOn(name)) return reply(i, `⛔ **${name}**: macro **${macroOn(name)}** chal raha hai - pehle \`/macro stop\`, phir \`/guiclick\`.`);
          if (spawnerRunner.isRunning(name)) return reply(i, `⛔ **${name}**: \`/spawner\` chal raha hai (GUI uske haath me) - pehle \`/spawner off\`, phir \`/guiclick\`.`);
          const spread = () => fanOut(name, peersFor(i), `\`/guiclick ${target} slot:${slot}\``, (n) => peerClick(n, target, slot), busyWhy);   // macro / /spawner wale saathi skip
          if (!bot.isOnline()) return reply(i, `⚠️ **${name}** online nahi hai - pehle \`/join\`.${spread()}`);
          await i.deferReply();

          const note = spread();                                        // saathi bots isi waqt click karte hain
          const done = await performClick(name, target, slot);
          await i.editReply(`${done.text}${note}`);

          try {
            const card = await cardAfterClick(name, target, done);
            if (!card) return;
            if (guiOn() && guiCfg().channelId !== i.channelId) {
              queueTo(guiCfg().channelId, card);
              await i.followUp({ content: `🪟 **${name}**: GUI info <#${guiCfg().channelId}> me bheji.`, flags: EPHEMERAL });
            } else {
              await i.followUp({ embeds: [card.embed] });
            }
          } catch (e) { console.warn(`[Discord] guiclick follow-up failed: ${e.message}`); }
          return;
        }

        case 'refresh': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi.');
          const refreshText = async (n) => {
            const r = await bots.get(n).refresh();
            const parts = [];
            if (r.respawned) parts.push('💀➡️🟢 bot mara hua tha - respawn bhej diya');
            if (r.closedGui) parts.push('🪟 khula GUI close kar diya');
            return parts.length ? `🔄 **${n}**: ${parts.join(' · ')}.` : `🔄 **${n}**: bot zinda hai aur koi GUI khula nahi - refresh karne ko kuch nahi tha.`;
          };
          const note = fanOut(name, peersFor(i), '`/refresh`', async (n) => queueTo(chanOf(n), await refreshText(n)));
          if (!bots.get(name).isOnline()) return reply(i, `⚠️ **${name}** online nahi hai - pehle \`/join\`.${note}`);
          return i.reply(`${await refreshText(name)}${note}`);
        }

        case 'status': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi.');
          return i.reply(statusCard(name));
        }

        case 'hit': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi.');
          const mode = i.options.getString('mode');
          const on = mode ? mode === 'on' : !bots.get(name).autoHit?.on;
          setHit(name, on);
          const note = fanOut(name, peersFor(i), `\`/hit ${on ? 'on' : 'off'}\``, async (n) => { setHit(n, on); queueTo(chanOf(n), { embed: hitCard(n).embeds[0] }); });
          const card = hitCard(name);
          if (note) card.embeds.push({ title: '🔗 SYNC', description: note.replace(/^\n🔗 sync: /, ''), color: ui.COLORS.sync });
          return i.reply(card);
        }

        case 'spawner': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ Is channel me koi season nahi.');
          await i.reply(spawnerCard(name));                                       // sab control card ke buttons se (Start / Stop / Once / Edit)
          let msg = null;
          try { msg = await i.fetchReply?.(); } catch { /* card bina auto-refresh ke bhi chalta hai */ }
          armSpawnerCard(name, msg);
          return;
        }

        case 'removeseason': {
          const name = seasonOf(i);
          if (!name || !bots.has(name)) return reply(i, '❌ No such season.');
          spawnerRunner.stop(name);
          stopSpawnerCard(name); spawnerLast.delete(name);
          cancelPendingJoin(name);
          cancelOnjoin(name);
          onjoin.remove(name, '*');
          onjoin.clearState(name);
          macroRunner.halt(name);
          macro.removeSeason(name);
          bots.get(name).setAutoHit(false);
          sync.remove(name);
          await bots.get(name).leave();
          bots.delete(name);
          delete data.sessions[name];
          persist();
          return i.reply(`🗑️ Season **${name}** removed. (Its Microsoft login stays cached in \`.auth_cache/${name}\`.)`);
        }

        case 'seasons': {
          const list = [...bots.values()];
          if (!list.length) return reply(i, 'No seasons yet - `/newseason name`.');
          const ICON = { online: '🟢', connecting: '🟡', reconnecting: '🟠', offline: '⚪' };
          const LABEL = { online: 'Online', connecting: 'Connecting', reconnecting: 'Reconnecting', offline: 'Offline' };
          let online = 0; let total = 0;
          const fields = list.slice(0, 25).map((b) => {
            const st = b.status(); const sess = sessionOf(st.name); const sv = sess?.server;
            const up = st.state === 'online' ? uptimeOf(st.name) : null;
            if (st.state === 'online') online++;
            if (up) total += up;
            const px = sv?.proxy ? PROXIES.find((p) => p.id === sv.proxy) : null;
            const lines = [
              `👤 **Account:** ${st.account ? `\`${st.account}\`` : '_login nahi_'}`,
              `🖥️ **Server:** ${sv ? `\`${sv.address}:${sv.port}\`` : '—'}${st.transport ? ` · ${st.transport}` : ''}${st.version && st.state === 'online' ? ` · v${st.version}` : ''}`,
              `🛰️ **Proxy:** ${px ? `${px.location} · \`${px.id}\`` : sv?.proxy ? `\`${sv.proxy}\`` : 'Direct (no proxy)'}`,
              `⏱️ **Uptime:** ${up !== null ? `**${fmtDur(up)}**` : '—'}`,
              sess?.channelId ? `💬 <#${sess.channelId}>` : null,
            ].filter(Boolean);
            return { name: `${ICON[st.state]} ${st.name} — ${LABEL[st.state]}`, value: lines.join('\n') };
          });
          const n = list.length;
          const color = online === n ? COLORS.ok : online ? COLORS.warn : COLORS.closed;
          const head = `**${n}** season${n > 1 ? 's' : ''} · 🟢 **${online}** online · ⚪ **${n - online}** offline\n⏱️ Combined uptime: **${online ? fmtDur(total) : '—'}**`;
          const more = n > 25 ? `\n… aur ${n - 25} seasons (Discord limit 25)` : '';
          return i.reply({ embeds: [box({ color, title: '🌐 Seasons Dashboard', description: head + more, fields, footer: 'Live status • /seasons dobara chalao refresh ke liye' }).embed] });
        }

        case 'sync': return i.reply(syncPanel());
        case 'onjoin': return handleOnjoin(i);
        case 'macro': return handleMacro(i);

        case 'sc': {
          const sub = i.options.getSubcommand();
          if (sub === 'del') {
            const sn = seasonOfChannel(i.channelId);
            if (!sn) return reply(i, '❌ `/sc del` kisi season ke channel me chalao - har season ke apne sc hote hain.');
            const r = sc.remove(i.options.getString('sc'), sn);
            if (r.ambiguous) return reply(i, `❌ ${r.left.length} sc saved hain - \`sc\` option me suggestion se chuno (ya "Sabhi").`);
            if (r.notFound) return reply(i, '❌ Ye sc nahi mila - `sc` option ke suggestions me se chuno.');
            // synced: "Sabhi" = har synced bot ke sab; warna wahi user+cmd jo yahan se hata
            const every = String(i.options.getString('sc') ?? '').trim() === '*';
            const cleared = [];
            for (const n of peersFor(i)) {
              const gone = every ? sc.remove('*', n).removed : sc.removeSame(r.removed, n);
              if (!gone.length) continue;
              cleared.push(n);
              syncLine(n, sn, `\`/sc del\` - ${gone.map((c) => `**${c.name}** → \`${c.cmd}\``).join(', ')} delete`);
            }
            const note = cleared.length ? `\n🔗 sync: ${cleared.join(', ')} se bhi delete kiya` : '';
            scList = sc.loadAll();
            if (!r.removed.length) return reply(i, `${r.junk ? '🗑️ Purani/kharab `/sc` file hata di. Ab `/sc set` se naya banao.' : `ℹ️ **${sn}** me koi \`/sc\` saved nahi hai - delete karne ko kuch nahi.${r.others && !cleared.length ? ` (Doosre seasons me ${r.others} saved hain, unhe chhua nahi.)` : ''}`}${note}`);
            const old = r.removed.map((c) => `**${c.name}** → \`${c.cmd}\` · ${c.action}`).join(', ');
            return i.reply(`🗑️ **${sn}**: \`/sc\` delete ho gaya (${old}).${r.left.length ? ` Is season me baaki ${r.left.length} saved.` : ' Is season me ab koi chat command action nahi chalayega.'}${note}`);
          }
          if (sub === 'run') {
            const v = sc.validateRun({ action: i.options.getString('action', true), x: i.options.getInteger('x'), y: i.options.getInteger('y'), z: i.options.getInteger('z'), block: i.options.getString('block') });
            if (!v.ok) return reply(i, v.error);
            const sn = seasonOfChannel(i.channelId);
            const bot = sn && bots.get(sn);
            if (!bot) return reply(i, '❌ `/sc run` kisi season ke channel me chalao (ya sirf ek season rakho).');
            const note = fanOut(sn, peersFor(i), `\`/sc run\` ${sc.describe(v.cfg)}`, async (n) => {
              const peer = bots.get(n);
              const r = await peer.runExclusive(() => sc.runAction(peer, v.cfg));
              await reportSc(n, '/sc run', `**/sc run** (sync: ${sn})`, v.cfg, r, 'sync run');
            });
            if (!bot.connected) return reply(i, `❌ **${sn}** abhi online nahi hai - pehle \`/join\`.${note}`);
            await i.reply(`▶️ **${sn}** — ${sc.describe(v.cfg)} (ek baar, save nahi hoga)…${note}`);
            bot.runExclusive(() => sc.runAction(bot, v.cfg))
              .then((r) => reportSc(sn, '/sc run', '**/sc run**', v.cfg, r, 'run'))
              .catch((e) => console.warn(`[SC:${sn}] run error: ${e.message}`));
            return;
          }
          const v = sc.validate({
            season: seasonOfChannel(i.channelId), user: i.options.getString('user', true), cmd: i.options.getString('cmd', true), action: i.options.getString('action', true),
            x: i.options.getInteger('x'), y: i.options.getInteger('y'), z: i.options.getInteger('z'), block: i.options.getString('block'),
          });
          if (!v.ok) return reply(i, v.error);
          const r = sc.add(v.cfg);
          if (!r.ok) return reply(i, '❌ Config file save nahi hui (disk write fail) - console log dekho.');
          // synced: har saathi ke liye uski apni copy (offline ho tab bhi - ye sirf save hai)
          const copied = []; const notSaved = [];
          for (const n of peersFor(i)) {
            if (!sc.add({ ...v.cfg, season: n }).ok) { notSaved.push(`${n} (save fail)`); continue; }
            copied.push(n);
            syncLine(n, v.cfg.season, `\`/sc set\` **${v.cfg.name}** → \`${v.cfg.cmd}\` → ${sc.describe(v.cfg)} (saved)`);
          }
          scList = sc.loadAll();
          const owners = [v.cfg.season, ...copied];
          return i.reply(`✅ \`/sc\` ${r.replaced ? 'updated' : 'saved'} (season **${v.cfg.season}**): **${v.cfg.name}** → \`${v.cfg.cmd}\` → ${sc.describe(v.cfg)}\nJab **${v.cfg.name}** game chat me exactly \`${v.cfg.cmd}\` bhejega, bot turant ye karega. Sirf **${owners.join(', ')}** ${owners.length > 1 ? 'bots' : 'bot'} ye karega. Restart ke baad bhi yaad rahega. (Is season ke saved: ${r.list.filter((c) => c.season === v.cfg.season).length})${syncNote(copied, notSaved)}`);
        }
        default:
      }
    } catch (e) {
      console.warn(`[Discord] interaction error: ${e.stack || e.message}`);
      const msg = `❌ ${clip(e)}`;
      try { (i.replied || i.deferred) ? await i.followUp({ content: msg, flags: EPHEMERAL }) : await i.reply({ content: msg, flags: EPHEMERAL }); } catch { /* interaction expired */ }
    }
  });

  // ── Discord → Minecraft: anything typed in a season's channel ──────────────────
  client.on(Events.MessageCreate, async (msg) => {
    if (msg.author.bot || !msg.content?.trim()) return;
    const name = store.sessionForChannel(data, msg.channelId);
    if (!name || !bots.has(name)) return;
    if (roleIds.length && !msg.member && msg.guild) { try { await msg.guild.members.fetch(msg.author.id); } catch { /* member nahi mila -> role nahi maana jayega */ } }
    if (!hasRole(msg)) { try { await msg.react('⛔'); } catch { /* no permission */ } return; }

    const targets = [name, ...syncPeers(name)];                 // synced ho to message sab saathiyon se bhi jata hai
    const ready = targets.filter((n) => bots.get(n).isOnline());
    const offline = targets.filter((n) => !ready.includes(n));
    if (!ready.length) {
      const who = targets.length > 1 ? `Koi bhi synced bot (${targets.join(', ')}) online nahi hai.` : `**${name}** is not online.`;
      try { await msg.react('❌'); await msg.reply(ui.boxed({ content: `⚠️ ${who} Use \`/join\` first.`, allowedMentions: { repliedUser: false } })); } catch { /* ignore */ }
      return;
    }
    const failed = new Set();
    for (const line of msg.content.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 5)) {
      for (const n of ready) {
        if (failed.has(n)) continue;
        if (n !== name) syncLine(n, name, `\`${line.slice(0, 200).replace(/`/g, "'")}\``);
        try {
          bots.get(n).send(line.slice(0, 500));                   // raw, exactly as typed - no Discord name is added
        } catch (e) {
          failed.add(n);
          console.warn(`[Discord] bridge (${n}) failed: ${e.message}`);
        }
      }
      await sleep(350);
    }
    const problems = [...offline.map((n) => `${n} (offline)`), ...[...failed].map((n) => `${n} (send fail)`)];
    try {
      await msg.react(failed.size === ready.length ? '❌' : problems.length ? '⚠️' : '✅');
      if (targets.length > 1) await msg.react('🔗');                   // sync ON: ye message sab synced bots par gaya
      if (targets.length > 1 && problems.length) await msg.reply(ui.boxed({ content: `🔗 sync skip: ${problems.join(', ')}`, allowedMentions: { repliedUser: false } }));
    } catch { /* no permission */ }
  });

  // ── Slash-command registration (Missing Access = galat guild id / bot us server me nahi / scope missing) ──
  async function registerCommands() {
    const rest = new REST({ version: '10' }).setToken(token);
    const body = buildCommands();
    const appId = client.application.id;
    const guilds = [...(client.guilds?.cache?.values?.() || [])];
    console.log(`[Discord] bot in servers me hai: ${guilds.length ? guilds.map((g) => `${g.name} (${g.id})`).join(', ') : 'KOI NAHI - invite link se bot ko server me add karo'}`);

    const tryPut = async (route, label) => {
      const res = await rest.put(route, { body });
      console.log(`[Discord] slash commands registered ${label}`);
      if (Array.isArray(res)) {                                 // Discord ne jo wapas bheja: confirm ki sab commands pahunchi
        const got = new Set(res.map((c) => c.name));
        console.log(`[Discord] ${res.length} commands live: ${res.map((c) => `/${c.name}`).join(' ')}`);
        const missing = body.map((c) => c.name).filter((n) => !got.has(n));
        if (missing.length) console.warn(`[Discord] ⚠️ ye commands Discord ne accept nahi ki: ${missing.join(', ')}`);
      }
    };

    let target = guildId;
    if (target && guilds.length && !guilds.some((g) => g.id === target)) {
      console.warn(`[Discord] ⚠️ DISCORD_GUILD_ID=${target} bot ke servers me nahi hai (upar list dekho) - ye galat ID ya doosre server ki ID hai.`);
      if (guilds.length === 1) {
        target = guilds[0].id;
        console.warn(`[Discord]    bot ka ek hi server hai, isliye ${guilds[0].name} (${target}) me register kar raha hoon. .env me DISCORD_GUILD_ID=${target} kar do.`);
      } else {
        target = null;
      }
    }

    if (target) {
      try {
        await tryPut(Routes.applicationGuildCommands(appId, target), `to guild ${target} (instant)`);
        return;
      } catch (e) {
        console.warn(`[Discord] guild ${target} me register nahi hua: ${e.message}`);
        if (/Missing Access|50001/i.test(e.message)) {
          console.warn('[Discord]    Is server me bot ke paas applications.commands scope nahi hai (ya ye alag bot/application ka invite tha).\n'
            + `[Discord]    Fix: Developer Portal > OAuth2 > URL Generator > scopes: bot + applications.commands, "Client ID" ${appId} wala link banao, usi link se bot ko is server me dobara add karo.`);
        }
        console.warn('[Discord]    Fallback: global registration try kar raha hoon (1 ghante tak lag sakta hai dikhne me).');
      }
    }
    try {
      await tryPut(Routes.applicationCommands(appId), 'globally (up to ~1h to show up)');
    } catch (e) {
      console.error(`[Discord] could not register slash commands: ${e.message}`);
    }
  }

  // ── Boot ───────────────────────────────────────────────────────────────────────
  client.once(Events.ClientReady, async () => {
    console.log(`[Discord] logged in as ${client.user.tag}`);
    await registerCommands();

    // Restore seasons; bots that were online rejoin one by one (spaced out, so logins don't pile up).
    let delay = 0;
    for (const name of Object.keys(data.sessions)) {
      const bot = spawnBot(name);
      const s = data.sessions[name];
      if (s.online && s.server) {
        setTimeout(() => {
          sendLog(box({ color: COLORS.info, title: `♻️ ${name}`, description: `Restoring → \`${s.server.address}:${s.server.port}\`` }));
          joinSession(name, s.server.address, s.server.port, s.server.proxy);
        }, delay);
        delay += 3000;
      }
      void bot;
    }
  });

  client.on(Events.Error, (e) => console.warn(`[Discord] client error: ${e.message}`));
  await client.login(token);
}

module.exports = { startDiscord, buildCommands };
