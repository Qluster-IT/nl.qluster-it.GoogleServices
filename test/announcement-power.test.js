'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AnnouncementPower = require('../lib/announcement-power');
const { writeGroup } = require('../lib/speaker-groups');

const tvId = 'dlna:uuid:lounge-tv';
const record = { id: tvId, name: 'Lounge TV', remoteId: 'uuid:remote-1', host: '10.0.0.5', mac: 'aa:bb:cc:dd:ee:ff', auto: true };

function setup({ tvs = [record], all = false, groups = [], power: initial = 'standby', frame = false, art = null, state = 'STOPPED', uri = '' } = {}) {
  const values = new Map([['AnnouncementTvPower', tvs], ['announcementAutoPower', all], ['AnnouncementTvPowerTokens', { [record.remoteId]: 'token' }]]);
  const commands = [];
  const tv = {
    power: initial,
    describe: async () => tv.power === null ? null : { id: record.remoteId, host: record.host, mac: record.mac, power: tv.power, frame },
    artMode: async () => { if (art === null) throw new Error('unreadable'); return art; },
    sendKey: async (host, token, key) => { commands.push(key); tv.power = tv.power === 'on' && !frame ? 'standby' : 'on'; return token; },
    wake: async () => { commands.push('WOL'); tv.power = 'on'; }
  };
  const speaker = { id: tvId, protocol: 'dlna', endpoint: 'http://10.0.0.5/control' };
  const playback = { groups: () => groups, speakers: [speaker], refresh: async () => [speaker] };
  const power = new AnnouncementPower({
    settings: { get: key => values.get(key), set: async (key, value) => values.set(key, value) },
    playback, tv, sleep: async () => {}, transport: async () => ({ state, uri })
  });
  return { power, tv, commands };
}

test('automatic TV power only applies to opted-in targets', async () => {
  const group = { id: 'group:00000000-0000-4000-8000-000000000001', members: [{ id: tvId, autoPower: true }] };
  for (const [options, selection, expected] of [
    [{}, { id: tvId }, 1],
    [{ tvs: [{ ...record, auto: false }] }, { id: tvId }, 0],
    [{}, { id: 'all' }, 0],
    [{ all: true }, { id: 'all' }, 1],
    [{ all: true }, { id: 'all_no_tvs' }, 0],
    [{ all: true }, { id: 'all_no_tv_speakers' }, 0],
    [{ groups: [group] }, { id: group.id }, 1],
    [{ groups: [{ ...group, members: [{ id: tvId }] }] }, { id: group.id }, 0]
  ]) {
    const { power } = setup(options);
    assert.equal(power.candidates(selection).length, expected, JSON.stringify([options, selection]));
  }
});

test('automatic TV power never presses a key on an unknown power state', async () => {
  const { power, tv, commands } = setup({ power: 'on', frame: true, art: null });
  const release = await power.prepare({ id: tvId });
  tv.power = 'on';
  await release('http://homey/clip.mp3');
  assert.deepEqual(commands, []);
});

test('an unreachable TV is woken but only claimed after it was seen in standby', async () => {
  for (const [states, expected] of [
    [['on'], ['WOL']],
    [['standby', 'on'], ['WOL', 'WOL', 'KEY_POWER']]
  ]) {
    const { power, tv, commands } = setup({ power: null });
    tv.wake = async () => { commands.push('WOL'); tv.power = states.shift(); };
    await (await power.prepare({ id: tvId }))('http://homey/clip.mp3');
    assert.deepEqual(commands, expected);
  }
});

test('a TV that stays in standby after waking gets one power key press', async () => {
  const { power, tv, commands } = setup({ power: null });
  tv.wake = async () => { commands.push('WOL'); tv.power = 'standby'; };
  await (await power.prepare({ id: tvId }))('http://homey/clip.mp3');
  assert.deepEqual(commands, ['WOL', 'WOL', 'KEY_POWER', 'KEY_POWER']);
});

test('a TV switched on for an announcement is switched off only when idle and confirmed on', async () => {
  const { power, commands } = setup();
  const release = await power.prepare({ id: tvId });
  assert.deepEqual(commands, ['WOL']);
  await release('http://homey/clip.mp3');
  await release('http://homey/clip.mp3');
  assert.deepEqual(commands, ['WOL', 'KEY_POWER']);

  const busy = setup({ state: 'PLAYING', uri: 'http://other/movie.mp4' });
  await (await busy.power.prepare({ id: tvId }))('http://homey/clip.mp3');
  assert.deepEqual(busy.commands, ['WOL'], 'another source keeps the TV on');

  const finished = setup({ state: 'PLAYING', uri: 'http://homey/clip.mp3' });
  await (await finished.power.prepare({ id: tvId }))('http://homey/clip.mp3');
  assert.deepEqual(finished.commands, ['WOL', 'KEY_POWER']);
});

test('a TV that was already on stays on, and a Frame in art mode gets the power key', async () => {
  const on = setup({ power: 'on' });
  await (await on.power.prepare({ id: tvId }))('http://homey/clip.mp3');
  assert.deepEqual(on.commands, []);

  const art = setup({ power: 'on', frame: true, art: true });
  const release = await art.power.prepare({ id: tvId });
  assert.deepEqual(art.commands, ['KEY_POWER']);
  assert.equal(art.power.active.size, 1);
  await release('http://homey/clip.mp3');
  assert.equal(art.power.active.size, 0);
});

test('an intermittent Frame art status is read again on every announcement', async () => {
  const { power, tv, commands } = setup({ power: 'on', frame: true });
  const answers = [null, false, true];
  tv.artMode = async () => { const answer = answers.shift(); if (answer === null) throw new Error('no answer'); return answer; };
  for (let run = 0; run < 2; run++) await (await power.prepare({ id: tvId }))('http://homey/clip.mp3');
  assert.deepEqual(commands, []);
  await power.prepare({ id: tvId });
  assert.deepEqual(commands, ['KEY_POWER']);
});

test('overlapping announcements switch the TV off after the last one', async () => {
  const { power, commands } = setup();
  const first = await power.prepare({ id: tvId });
  const second = await power.prepare({ id: tvId });
  await first('http://homey/a.mp3');
  assert.deepEqual(commands, ['WOL']);
  await second('http://homey/b.mp3');
  assert.deepEqual(commands, ['WOL', 'KEY_POWER']);
});

test('announcements release automatic power when they end or never start', async () => {
  const { getPlayback, getPower, selectSpeaker, playAnnouncement, releaseSpeaker } = require('../lib/speaker-announcements');
  const homey = { settings: { get: () => null, set: async () => {} }, app: { error() {} } };
  const device = { getSetting: () => null };
  const releases = [];
  getPower(homey).prepare = async () => url => { releases.push(url ?? 'unused'); };
  const playback = getPlayback(homey);
  playback.select = async () => ({ id: tvId, protocol: 'dlna' });
  let finish;
  playback.play = async (speaker, media, options) => {
    if (media.url.includes('reject')) throw new Error('No speakers are currently available.');
    options.queued();
    finish = options.finished;
  };
  const media = url => ({ url, duration: 1 });

  const speaker = await selectSpeaker(homey, device, { id: tvId });
  await assert.rejects(() => playAnnouncement(homey, device, speaker, media('http://homey/reject.mp3')));
  assert.deepEqual(releases, ['http://homey/reject.mp3']);

  await playAnnouncement(homey, device, await selectSpeaker(homey, device, { id: tvId }), media('http://homey/clip.mp3'));
  assert.equal(releases.length, 1, 'a queued announcement keeps the TV on until it finishes');
  finish();
  assert.deepEqual(releases, ['http://homey/reject.mp3', 'http://homey/clip.mp3']);

  await releaseSpeaker(await selectSpeaker(homey, device, { id: tvId }));
  assert.equal(releases[2], 'unused');
});

test('saved groups store automatic power only when enabled', async () => {
  const speakers = [{ id: tvId, name: 'Lounge TV' }, { id: 'cast:kitchen', name: 'Kitchen' }];
  const settings = { get: () => [], set: async () => {} };
  const group = await writeGroup(settings, { name: 'Living', members: [{ id: tvId, autoPower: true }, { id: 'cast:kitchen', autoPower: false }] }, speakers);
  assert.equal(group.members[0].autoPower, true);
  assert.equal('autoPower' in group.members[1], false);
  await assert.rejects(() => writeGroup(settings, { name: 'Bad', members: [{ id: tvId, autoPower: 'yes' }] }, speakers), /Automatic power/);
});
