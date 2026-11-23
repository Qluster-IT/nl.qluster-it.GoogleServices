'use strict';

const SpeakerPlayback = require('./speaker-playback');
const AnnouncementPower = require('./announcement-power');
const googleTTS = require('google-tts-api');
const fetch = require('node-fetch');
const TtsServer = require('./tts-server');
const { listGroups } = require('./speaker-groups');

const playback = new WeakMap();
const power = new WeakMap();
// Switch-off steps for selections whose announcement has not started yet.
const leases = new WeakMap();

function getPlayback(homey) {
  let speakers = playback.get(homey);
  if (!speakers) {
    speakers = new SpeakerPlayback((...args) => homey.app?.error(...args),
      typeof homey.__ === 'function' ? key => homey.__(`speech.speaker_${key}`) : undefined,
      error => {
        homey.app.error('Restoring an announcement failed', error);
        homey.notifications.createNotification({ excerpt: `Restoring speaker playback failed: ${error.message}` })
          .catch(notificationError => homey.app.error('Reporting speaker restoration failed', notificationError));
      }, () => listGroups(homey.settings), homey.settings);
    playback.set(homey, speakers);
  }
  return speakers;
}

const defaultSpeakerKey = 'announcement_speaker';

function getPower(homey) {
  let manager = power.get(homey);
  if (!manager) {
    manager = new AnnouncementPower({ settings: homey.settings, playback: getPlayback(homey),
      log: (...args) => homey.app?.error(...args),
      sleep: ms => new Promise(resolve => (homey.setTimeout ?? setTimeout)(resolve, ms)) });
    power.set(homey, manager);
  }
  return manager;
}

function takeLease(speaker) {
  const list = speaker && leases.get(speaker);
  const release = list?.shift();
  if (list && !list.length) leases.delete(speaker);
  return release;
}

// Switches off TVs selected for an announcement that never started; a started announcement does this when it ends.
async function releaseSpeaker(speaker) {
  await takeLease(speaker)?.();
}

function validateVolume(volume) {
  if (volume !== undefined && (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 100)) {
    throw new Error('Announcement volume must be between 0 and 100%.');
  }
}

async function selectSpeaker(homey, device, explicit, preferKnownSonos = false) {
  const choice = explicit ?? device.getStoreValue?.(defaultSpeakerKey);
  if (!choice) return null;
  // An off TV is not discoverable, so automatic power runs before target discovery.
  const release = homey.settings ? await getPower(homey).prepare(choice) : null;
  let speaker;
  try { speaker = await getPlayback(homey).select(choice, preferKnownSonos); }
  catch (error) {
    await release?.();
    throw error;
  }
  if (release) {
    if (!leases.has(speaker)) leases.set(speaker, []);
    leases.get(speaker).push(release);
  }
  return speaker;
}

function resolveSonosMode(flow, device, app) {
  for (const mode of [flow, device, app]) {
    if (mode === undefined || mode === null || mode === '' || mode === 'default') continue;
    if (mode === 'selected' || mode === 'sync') return mode;
    throw new Error('Invalid Sonos announcement mode.');
  }
  return 'selected';
}

async function playAnnouncement(homey, device, speaker, media, triggerWhenCards, volume, completion, mode) {
  const release = takeLease(speaker);
  let queued = false;
  try {
    const sonosMode = resolveSonosMode(mode, device.getSetting('announcement_sonos_mode'),
      homey.settings?.get?.('sonosAnnouncementMode'));
    const options = {
      group: SpeakerPlayback.isSpeakerGroup(speaker.id) &&
        (sonosMode === 'sync' || (device.getSetting('announcement_group_sonos') ?? true) === true),
      resume: (device.getSetting('announcement_resume') ?? true) === true,
      delay: device.getSetting('delay') ?? 0,
      volume
    };
    if (sonosMode === 'selected') options.sonosClip = true;
    validateVolume(volume);
    let done;
    if (completion === 'wait') {
      done = new Promise((resolve, reject) => { options.finished = error => error ? reject(error) : resolve(); });
      // Starting can fail before the completion promise is awaited.
      done.catch(() => {});
    }
    if (release) {
      const finish = options.finished;
      options.queued = () => { queued = true; };
      options.finished = error => {
        finish?.(error);
        void release(media.url);
      };
    }
    if (!Number.isFinite(media.duration) || media.duration < 0) media.duration = await TtsServer.hostedDuration(media.url);
    await getPlayback(homey).play(speaker, media, options);
    if (triggerWhenCards && device.getSetting('trigger_when_announcing') === true) {
      await triggerWhenCards(device, media);
    }
    await done;
  } catch (error) {
    if (release && !queued) await release(media.url);
    throw error;
  }
}

function registerAnnouncement(homey, id, makeMedia, triggerWhenCards) {
  const speakers = getPlayback(homey);
  const card = homey.flow.getActionCard(id);
  card.getArgument('speaker').registerAutocompleteListener(query => speakers.autocomplete(query, 'live'));
  card.registerRunListener(async args => {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('Enter text to announce.');
    validateVolume(args.volume);
    const mode = resolveSonosMode(args.sonos_mode, args.device?.getSetting?.('announcement_sonos_mode'),
      homey.settings?.get?.('sonosAnnouncementMode'));
    const speaker = await selectSpeaker(homey, args.device, args.speaker, mode === 'selected');
    if (!speaker) throw new Error('Select a speaker or configure a default speaker in Pair or Repair.');
    try {
      const media = await makeMedia(args);
      await playAnnouncement(homey, args.device, speaker, media, triggerWhenCards, args.volume, args.completion, args.sonos_mode);
    } finally {
      await releaseSpeaker(speaker);
    }
    return true;
  });
  return card;
}

async function basicSpeech(homey, text, lang, slow = false) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Enter text to announce.');
  if (text.length > 200) throw new Error('Google TTS announcements support up to 200 characters.');
  const source = googleTTS.getAudioUrl(text, { lang, slow });
  let audio;
  try {
    const response = await fetch(source, { timeout: 5000, redirect: 'error', size: 512 * 1024 });
    if (!response.ok || !/^audio\/mpeg\b/i.test(response.headers.get('content-type') || '')) {
      response.body?.destroy();
      throw new Error('Unexpected speech response.');
    }
    audio = await response.buffer();
  } catch {
    // Transport errors can include the Google URL with the announcement text.
    throw new Error('Google TTS could not generate audio for this text and language.');
  }
  return { url: await TtsServer.hostMp3(homey, audio), type: 'audio/mpeg' };
}

module.exports = { registerAnnouncement, basicSpeech, getPlayback, getPower, selectSpeaker, releaseSpeaker, playAnnouncement, defaultSpeakerKey, resolveSonosMode };
