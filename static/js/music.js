import { api } from './api.js';
import { formatTime } from './clock.js';
import { openModal } from './modal.js';

function gramophoneSvg(thumbUrl) {
  const labelArt = thumbUrl
    ? `<image href="${escapeAttr(thumbUrl)}" x="94" y="94" width="60" height="60" clip-path="url(#label-clip)" preserveAspectRatio="xMidYMid slice" />`
    : '';

  return `
    <svg class="gramophone-svg" viewBox="0 0 260 260" role="img" aria-label="Animated gramophone">
      <defs>
        <clipPath id="label-clip">
          <circle cx="124" cy="124" r="28" />
        </clipPath>
        <linearGradient id="wood-grad" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stop-color="#8b5a34" />
          <stop offset="100%" stop-color="#5e3a1f" />
        </linearGradient>
        <linearGradient id="brass-grad" x1="0" x2="1" y1="0" y2="1">
          <stop offset="0%" stop-color="#dfb168" />
          <stop offset="100%" stop-color="#9e6d2c" />
        </linearGradient>
      </defs>

      <!-- Wooden base -->
      <rect x="28" y="198" width="204" height="36" rx="8" fill="url(#wood-grad)" />
      <rect x="36" y="192" width="188" height="8" rx="4" fill="#a87346" />

      <!-- Brass horn + sound wave rings -->
      <path d="M188 184 C194 140, 198 118, 214 98" stroke="url(#brass-grad)" stroke-width="10" stroke-linecap="round" fill="none" />
      <path d="M150 64 Q198 24 234 54 Q244 96 198 112 Q166 102 150 64 Z" fill="url(#brass-grad)" />
      <ellipse cx="215" cy="79" rx="20" ry="30" transform="rotate(-24 215 79)" fill="#6a4618" opacity="0.55" />
      <circle class="gramo-wave w1" cx="222" cy="70" r="18" fill="none" stroke="var(--accent)" stroke-width="2" />
      <circle class="gramo-wave w2" cx="222" cy="70" r="26" fill="none" stroke="var(--accent)" stroke-width="1.6" />
      <circle class="gramo-wave w3" cx="222" cy="70" r="34" fill="none" stroke="var(--accent)" stroke-width="1.2" />

      <!-- Platter & spinning vinyl -->
      <g class="gramo-platter">
        <circle cx="124" cy="124" r="82" fill="#b49c74" />
        <circle cx="124" cy="124" r="76" fill="#1b1916" />
        <circle cx="124" cy="124" r="68" fill="none" stroke="#312d27" stroke-width="1.2" />
        <circle cx="124" cy="124" r="59" fill="none" stroke="#2c2823" stroke-width="1" />
        <circle cx="124" cy="124" r="50" fill="none" stroke="#312d27" stroke-width="1.2" />
        <circle cx="124" cy="124" r="41" fill="none" stroke="#2c2823" stroke-width="1" />
        <circle cx="124" cy="124" r="28" fill="var(--accent)" />
        ${labelArt}
        <circle cx="124" cy="124" r="4.5" fill="#e9e1d2" />
      </g>

      <!-- Tonearm on pivot -->
      <g class="gramo-arm">
        <circle cx="72" cy="76" r="10" fill="url(#brass-grad)" />
        <path d="M72 76 L58 142 L74 156" fill="none" stroke="#d1bc93" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round" />
        <rect x="68" y="150" width="12" height="8" rx="2" fill="#463a2e" />
      </g>
    </svg>`;
}

export function initMusic() {
  const root = document.querySelector('#music-root');
  const modal = document.querySelector('#music-modal');
  const miniPlayer = document.querySelector('#sidebar-mini-player');
  if (!root || !modal) return;

  root.innerHTML = `
    <div class="bento-grid music-bento">
      <div class="music-tab-card" data-resize-tab="music-gramophone">
        <div class="gramophone" id="gramophone-host">${gramophoneSvg('')}</div>
      </div>
      <div class="music-tab-card" data-resize-tab="music-details">
        <div class="music-details">
          <p class="eyebrow" id="music-status">Search YouTube Music</p>
          <h3 id="music-track-title">Choose a song</h3>
          <p id="music-track-artist">Search the YouTube Music catalogue</p>
          <div class="music-controls">
            <button type="button" class="keycap primary" data-music="toggle" id="music-toggle">Play</button>
            <button type="button" class="keycap" data-music="previous">Previous</button>
            <button type="button" class="keycap" data-music="next">Next</button>
            <input type="range" min="0" max="100" value="70" data-music-volume aria-label="Volume">
          </div>
          <div class="music-progress-row">
            <small id="music-elapsed">00:00</small>
            <input class="music-progress" type="range" min="0" max="0" value="0" data-music-seek aria-label="Track progress">
            <small id="music-total">00:00</small>
          </div>
          <div class="music-search">
            <input id="music-query" placeholder="Song or artist" autocomplete="off" aria-label="Search YouTube Music">
            <button type="button" class="keycap" data-music="search">Search</button>
          </div>
          <div class="music-results" id="music-results" aria-live="polite"><p>No tracks yet.</p></div>
        </div>
      </div>
      <div class="music-tab-card" data-resize-tab="music-queue">
        <div class="queue" id="music-queue"></div>
      </div>
    </div>
  `;

  const gramoHost = root.querySelector('#gramophone-host');
  const statusEl = root.querySelector('#music-status');
  const titleEl = root.querySelector('#music-track-title');
  const artistEl = root.querySelector('#music-track-artist');
  const toggleBtn = root.querySelector('#music-toggle');
  const seekEl = root.querySelector('[data-music-seek]');
  const elapsedEl = root.querySelector('#music-elapsed');
  const totalEl = root.querySelector('#music-total');
  const queryInput = root.querySelector('#music-query');
  const resultsEl = root.querySelector('#music-results');
  const queueEl = root.querySelector('#music-queue');

  let player = null;
  let queue = [];
  let index = -1;
  let searchToken = 0;
  let debounceTimer = 0;
  let autoplayGuard = 0;
  let pollTimer = 0;
  let errorStreak = 0;
  const state = { status: 'Search YouTube Music', playing: false, progress: 0, volume: 70 };

  const updateNowPlaying = () => {
    const current = queue[index];
    modal.classList.toggle('is-playing', state.playing);
    statusEl.textContent = state.status;
    titleEl.textContent = current?.title || 'Choose a song';
    artistEl.textContent = current?.artist || 'Search the YouTube Music catalogue';
    toggleBtn.textContent = state.playing ? 'Pause' : 'Play';
    seekEl.max = String(current?.seconds || 0);
    seekEl.value = String(state.progress);
    elapsedEl.textContent = formatTime(state.progress * 1000, false);
    totalEl.textContent = current?.duration || formatTime((current?.seconds || 0) * 1000, false);
    gramoHost.innerHTML = gramophoneSvg(current?.thumb || '');
    renderMiniPlayer(current);
    document.dispatchEvent(
      new CustomEvent('routine:music-updated', {
        detail: { playing: state.playing, track: current || null, status: state.status },
      })
    );
  };

  const renderMiniPlayer = current => {
    if (!miniPlayer) return;
    if (!current) {
      miniPlayer.hidden = true;
      return;
    }
    miniPlayer.hidden = false;
    miniPlayer.innerHTML = `
      <button type="button" class="mini-player-track" data-open-music>
        <img src="${escapeAttr(current.thumb)}" alt="">
        <span class="mini-player-meta">
          <strong>${escapeHtml(current.title)}</strong>
          <small>${escapeHtml(current.artist)}</small>
        </span>
      </button>
      <div class="mini-player-actions">
        <button type="button" class="keycap" data-mini-toggle>${state.playing ? 'Pause' : 'Play'}</button>
        <button type="button" class="keycap" data-mini-next>Next</button>
      </div>
    `;
  };

  const renderLists = () => {
    const renderTrack = (track, idx) => `
      <button type="button" class="track ${idx === index ? 'is-current' : ''}" data-track="${escapeAttr(track.id)}">
        <img src="${escapeAttr(track.thumb)}" alt="">
        <span>
          <strong>${escapeHtml(track.title)}</strong>
          <small>${escapeHtml(track.artist)}</small>
        </span>
        <small>${escapeHtml(track.duration || '')}</small>
      </button>`;

    resultsEl.innerHTML = queue.length
      ? queue.map(renderTrack).join('')
      : '<p>No matching songs found.</p>';
    queueEl.innerHTML = queue.length
      ? `<p class="eyebrow">QUEUE</p>${queue.map(renderTrack).join('')}`
      : '';
  };

  const startPoll = () => {
    clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      state.progress = player?.getCurrentTime?.() || 0;
      seekEl.value = String(state.progress);
      elapsedEl.textContent = formatTime(state.progress * 1000, false);
    }, 250);
  };

  const stopPoll = () => clearInterval(pollTimer);

  const choose = track => {
    clearTimeout(autoplayGuard);
    index = queue.findIndex(item => item.id === track.id);
    state.progress = 0;
    state.playing = false;
    state.status = 'Loading track…';
    updateNowPlaying();
    renderLists();

    if (player?.loadVideoById) {
      player.loadVideoById(track.id);
      autoplayGuard = setTimeout(() => {
        if (!state.playing && state.status === 'Loading track…') {
          state.status = 'Ready — tap Play';
          updateNowPlaying();
        }
      }, 2600);
    } else {
      state.status = 'Player unavailable — tap Play';
      updateNowPlaying();
    }

    if ('mediaSession' in navigator) {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album,
        artwork: track.thumb ? [{ src: track.thumb }] : [],
      });
    }
  };

  const next = () => {
    if (queue.length) choose(queue[(index + 1) % queue.length]);
  };

  const previous = () => {
    if (queue.length) choose(queue[(index - 1 + queue.length) % queue.length]);
  };

  const onState = event => {
    clearTimeout(autoplayGuard);
    const code = event.data;
    const YTState = window.YT?.PlayerState || {};
    state.playing = code === YTState.PLAYING;
    if (state.playing) errorStreak = 0;
    state.status =
      code === YTState.PLAYING
        ? 'Now playing'
        : code === YTState.BUFFERING
        ? 'Buffering…'
        : code === YTState.PAUSED
        ? 'Paused'
        : code === YTState.ENDED
        ? 'Finished'
        : code === YTState.CUED
        ? 'Ready — tap Play'
        : 'Ready';

    if (state.playing) startPoll();
    else stopPoll();
    updateNowPlaying();
    if (code === YTState.ENDED) next();
  };

  const onError = () => {
    clearTimeout(autoplayGuard);
    errorStreak += 1;
    state.status = "This track can't be played here";
    state.playing = false;
    stopPoll();
    updateNowPlaying();
    if (queue.length > 1 && errorStreak < queue.length) {
      setTimeout(next, 700);
    }
  };

  const preparePlayer = () => {
    if (window.YT?.Player) {
      player = new window.YT.Player('youtube-host', {
        width: 200,
        height: 200,
        playerVars: { controls: 0, playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onReady: () => player.setVolume?.(state.volume),
          onStateChange: onState,
          onError,
        },
      });
    }
  };

  window.onYouTubeIframeAPIReady = preparePlayer;
  if (window.YT?.Player) {
    preparePlayer();
  } else if (!document.querySelector('script[src*="youtube.com/iframe_api"]')) {
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.async = true;
    document.head.append(script);
  }

  const runSearch = async () => {
    const query = queryInput.value.trim();
    if (!query) return;
    const req = ++searchToken;
    state.status = 'Searching…';
    updateNowPlaying();
    resultsEl.innerHTML = '<div class="music-skeleton"></div><div class="music-skeleton"></div><div class="music-skeleton"></div>';
    try {
      const data = await api(`/api/music/search?q=${encodeURIComponent(query)}`);
      if (req !== searchToken) return;
      queue = data.results || [];
      index = -1;
      errorStreak = 0;
      state.status = queue.length ? 'Choose a result' : 'No songs found';
      updateNowPlaying();
      renderLists();
    } catch (error) {
      if (req !== searchToken) return;
      state.status = error.message || 'Search failed';
      resultsEl.innerHTML = `<p>${escapeHtml(state.status)}</p>`;
      updateNowPlaying();
    }
  };

  const togglePlayPause = () => {
    if (!player) return;
    const YTState = window.YT?.PlayerState || {};
    if (player.getPlayerState?.() === YTState.PLAYING) {
      player.pauseVideo?.();
    } else if (queue[index]) {
      player.playVideo?.();
    } else if (queue[0]) {
      choose(queue[0]);
    }
  };

  root.addEventListener('click', event => {
    const action = event.target.closest('[data-music]')?.dataset.music;
    if (action === 'search') runSearch();
    else if (action === 'toggle') togglePlayPause();
    else if (action === 'next') next();
    else if (action === 'previous') previous();

    const trackBtn = event.target.closest('[data-track]');
    if (trackBtn) {
      const track = queue.find(item => item.id === trackBtn.dataset.track);
      if (track) choose(track);
    }
  });

  queryInput.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    if (!queryInput.value.trim()) return;
    debounceTimer = setTimeout(runSearch, 350);
  });

  queryInput.addEventListener('keydown', event => {
    if (event.key === 'Enter') {
      event.preventDefault();
      clearTimeout(debounceTimer);
      runSearch();
    }
  });

  root.addEventListener('input', event => {
    if (event.target.matches('[data-music-volume]')) {
      state.volume = Number(event.target.value);
      player?.setVolume?.(state.volume);
    } else if (event.target.matches('[data-music-seek]')) {
      const targetSec = Number(event.target.value);
      state.progress = targetSec;
      player?.seekTo?.(targetSec, true);
    }
  });

  miniPlayer?.addEventListener('click', event => {
    if (event.target.closest('[data-open-music]')) openModal('music-modal');
    else if (event.target.closest('[data-mini-toggle]')) togglePlayPause();
    else if (event.target.closest('[data-mini-next]')) next();
  });

  if ('mediaSession' in navigator) {
    navigator.mediaSession.setActionHandler('play', () => player?.playVideo?.());
    navigator.mediaSession.setActionHandler('pause', () => player?.pauseVideo?.());
    navigator.mediaSession.setActionHandler('nexttrack', next);
    navigator.mediaSession.setActionHandler('previoustrack', previous);
  }
}

function escapeHtml(value) {
  const span = document.createElement('span');
  span.textContent = value;
  return span.innerHTML;
}

function escapeAttr(value) {
  return String(value || '').replace(/"/g, '&quot;');
}
