'use strict';

const samsung = require('./samsung-tv');
const { isSavedGroup } = require('./speaker-groups');

const tvsKey = 'AnnouncementTvPower';
const tokensKey = 'AnnouncementTvPowerTokens';
const allKey = 'announcementAutoPower';
const readyMs = 45000;
const pollMs = 3000;
const wakeAttempts = 10;
const wakePollMs = 4000;
const standbyPollsBeforeKey = 2;
const rendererId = /^dlna:uuid:[^\s]{1,200}$/;
const remoteId = /^uuid:[\w-]{1,100}$/i;
const mac = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;
const idleStates = new Set(['STOPPED', 'NO_MEDIA_PRESENT']);
const decodeXml = value => value.replace(/&(lt|gt|quot|apos|amp);/g, (_, key) =>
  ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[key]);

const validRecord = record => rendererId.test(record?.id) && remoteId.test(record.remoteId) &&
  typeof record.host === 'string' && mac.test(record.mac);

async function readTransport(speaker) {
  const { soap } = require('./speaker-controls');
  const media = await soap(speaker, 'GetMediaInfo');
  const transport = await soap(speaker, 'GetTransportInfo');
  return { uri: decodeXml(String(media.CurrentURI || '')), state: transport.CurrentTransportState };
}

// Automatic Samsung TV power for announcements only. Every opt-in is off by default: a direct target and All speakers
// use the TVs ticked in the app settings (All also needs its own setting), a saved group its per-member flag.
class AnnouncementPower {
  constructor({ settings, playback, log = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    tv = samsung, transport = readTransport }) {
    Object.assign(this, { settings, playback, log, sleep, tv, transport });
    this.active = new Map();
    this.busy = new Set();
  }

  tvs() {
    const value = this.settings?.get?.(tvsKey);
    return Array.isArray(value) ? value.filter(validRecord) : [];
  }

  tokens() {
    const value = this.settings?.get?.(tokensKey);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  async saveTvs(tvs) {
    await this.settings.set(tvsKey, tvs);
  }

  async saveToken(id, token) {
    if (!token || this.tokens()[id] === token) return;
    await this.settings.set(tokensKey, { ...this.tokens(), [id]: token });
  }

  candidates(selection) {
    const id = selection?.id;
    const tvs = this.tvs();
    if (!tvs.length || typeof id !== 'string') return [];
    if (isSavedGroup(id)) {
      const group = (this.playback.groups?.() ?? []).find(item => item.id === id);
      const members = new Set((group?.members ?? []).filter(member => member.autoPower === true).map(member => member.id));
      return tvs.filter(tv => members.has(tv.id));
    }
    if (id === 'all') return this.settings.get(allKey) === true ? tvs.filter(tv => tv.auto === true) : [];
    return tvs.filter(tv => tv.id === id && tv.auto === true);
  }

  liveSpeaker(record) {
    return (this.playback.speakers ?? []).find(speaker => speaker.id === record.id || speaker.aliases?.includes(record.id));
  }

  async describe(record) {
    for (const host of new Set([this.liveSpeaker(record)?.host, record.host].filter(Boolean))) {
      const tv = await this.tv.describe(host, { id: record.remoteId });
      if (!tv) continue;
      if (tv.host !== record.host || (tv.mac && tv.mac !== record.mac)) {
        await this.saveTvs(this.tvs().map(item => item.id === record.id ? { ...item, host: tv.host, mac: tv.mac || item.mac } : item))
          .catch(error => this.log('Could not save the TV address:', error.message));
      }
      return tv;
    }
    return null;
  }

  // On, off, or null when unknown. An unreachable TV or an unreadable Frame art status is never treated as confirmed off.
  async readPower(record) {
    const tv = await this.describe(record);
    if (!tv) return { tv, on: null };
    if (tv.power !== 'on') return { tv, on: false };
    if (!tv.frame) return { tv, on: true };
    const token = this.tokens()[record.remoteId];
    const art = token ? await this.tv.artMode(tv.host, token).catch(() => null) : null;
    return { tv, on: art === null ? null : !art };
  }

  async pressPower(record, host) {
    const token = this.tokens()[record.remoteId];
    await this.saveToken(record.remoteId, await this.tv.sendKey(host, token, 'KEY_POWER'));
  }

  // Returns 'claimed' when this announcement switched the TV on, 'woken' when an unreachable TV came back already on
  // (it is never switched off afterwards), or null. Wake-on-LAN cannot switch a running TV off, so an unreachable TV is
  // still woken, but only claimed after it was seen in standby. A TV that switches on late is still switched off.
  async powerOn(record) {
    if (this.busy.has(record.id)) return null;
    this.busy.add(record.id);
    let standby = false;
    try {
      const { tv, on } = await this.readPower(record);
      if (on === true || (tv && on === null)) return null;
      if (tv?.power === 'on') {
        standby = true;
        await this.pressPower(record, tv.host);
        return 'claimed';
      }
      standby = Boolean(tv);
      const host = tv?.host ?? record.host;
      // A TV in standby first wakes its network; repeating the packet usually turns the screen on. Some TVs stay in
      // standby however often they are woken, so a standby confirmed on consecutive polls gets one power key press.
      let standbyPolls = 0;
      let pressed = false;
      for (let attempt = 0; attempt < wakeAttempts; attempt++) {
        if (!pressed && standbyPolls >= standbyPollsBeforeKey) {
          pressed = true;
          await this.pressPower(record, host)
            .catch(error => this.log('Could not send the power key to the TV:', error.message));
        } else {
          await this.tv.wake(host, record.mac);
        }
        await this.sleep(wakePollMs);
        const state = await this.tv.describe(host, { id: record.remoteId });
        if (state?.power === 'on') return standby ? 'claimed' : 'woken';
        if (state) standby = true;
        standbyPolls = state?.power === 'standby' ? standbyPolls + 1 : 0;
      }
      throw new Error('The TV did not switch on.');
    } catch (error) {
      this.log('Automatic TV power-on failed:', error.message);
      return standby ? 'claimed' : null;
    } finally {
      this.busy.delete(record.id);
    }
  }

  // Another source on the TV means someone is using it; an unreadable state leaves it on.
  async idle(record, url) {
    const speaker = this.liveSpeaker(record);
    if (speaker?.protocol !== 'dlna' || !speaker.endpoint) return false;
    try {
      const { uri, state } = await this.transport(speaker);
      return idleStates.has(state) || (Boolean(url) && uri === url);
    } catch {
      return false;
    }
  }

  async powerOff(record, url) {
    if (this.busy.has(record.id)) return;
    this.busy.add(record.id);
    try {
      if (!await this.idle(record, url)) return;
      const { tv, on } = await this.readPower(record);
      if (on === true) await this.pressPower(record, tv.host);
    } finally {
      this.busy.delete(record.id);
    }
  }

  // A TV's renderer is discoverable some time after its screen reports on.
  async waitForSpeakers(ids) {
    const until = Date.now() + readyMs;
    for (let attempt = 0; attempt < readyMs / pollMs && Date.now() < until; attempt++) {
      const speakers = await this.playback.refresh().catch(() => []);
      if (ids.every(id => speakers.some(speaker => speaker.id === id || speaker.aliases?.includes(id)))) return;
      await this.sleep(pollMs);
    }
    this.log('A TV switched on for an announcement was not discovered in time.');
  }

  // Runs before target discovery. Returns the step that switches off what this announcement switched on, or null.
  async prepare(selection) {
    const records = this.candidates(selection);
    if (!records.length) return null;
    const entries = records.map(record => {
      let entry = this.active.get(record.id);
      if (!entry) this.active.set(record.id, entry = { count: 0, switched: false });
      entry.count++;
      return [record, entry];
    });
    const results = await Promise.all(entries.map(async ([record, entry]) => {
      const result = await this.powerOn(record);
      if (result === 'claimed') entry.switched = true;
      return result ? record.id : null;
    }));
    const ids = results.filter(Boolean);
    if (ids.length) await this.waitForSpeakers(ids);
    let released = false;
    return async url => {
      if (released) return;
      released = true;
      await Promise.all(entries.map(async ([record, entry]) => {
        // An overlapping announcement on the same TV takes over the switch-off.
        if (--entry.count > 0) return;
        this.active.delete(record.id);
        if (!entry.switched) return;
        await this.powerOff(record, url).catch(error => this.log('Automatic TV power-off failed:', error.message));
      }));
    };
  }

  async list() {
    const linked = new Map(this.tvs().map(tv => [tv.id, tv]));
    const tvs = new Map();
    for (const speaker of this.playback.catalog?.() ?? []) {
      if (speaker.samsung === true && rendererId.test(speaker.id)) {
        tvs.set(speaker.id, { id: speaker.id, name: speaker.name, linked: false, auto: false });
      }
    }
    for (const tv of linked.values()) {
      tvs.set(tv.id, { id: tv.id, name: tvs.get(tv.id)?.name ?? tv.name, linked: true, auto: tv.auto === true });
    }
    return { all: this.settings.get(allKey) === true, tvs: [...tvs.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  // Linking needs the TV on: it stores the remote ID and network address, and asks the TV for permission.
  async link(id) {
    const speaker = (await this.playback.refresh()).find(item => item.id === id);
    if (speaker?.protocol !== 'dlna' || !speaker.samsung || !speaker.samsungModel) {
      throw new Error('Switch the TV on, then try again.');
    }
    const tv = await this.tv.describe(speaker.host, { model: speaker.samsungModel });
    if (tv?.power !== 'on') throw new Error('Switch the TV on, then try again.');
    if (!tv.mac) throw new Error('The TV did not report the network address needed to switch it on.');
    let token;
    try { token = await this.tv.pair(tv.host, this.tokens()[tv.id]); }
    catch (error) {
      if (error instanceof samsung.PermissionError) throw new Error('Allow Google Services on the TV, then try again.');
      throw error;
    }
    await this.saveToken(tv.id, token);
    return { id, name: speaker.name, remoteId: tv.id, host: tv.host, mac: tv.mac, frame: tv.frame };
  }

  async setTv(id, enabled) {
    if (typeof id !== 'string' || !rendererId.test(id) || typeof enabled !== 'boolean') throw new Error('Select a Samsung TV.');
    const existing = this.tvs().find(tv => tv.id === id);
    const record = existing ?? (enabled ? await this.link(id) : null);
    if (!record) return this.list();
    const next = { ...record, auto: enabled };
    await this.saveTvs([...this.tvs().filter(tv => tv.id !== id), next].sort((a, b) => a.id.localeCompare(b.id)));
    return this.list();
  }

  async setAll(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Choose on or off.');
    await this.settings.set(allKey, enabled);
    return this.list();
  }
}

module.exports = AnnouncementPower;
