/* SnapVol frontend controller.
 *
 * No framework and no build step. The UI keeps an authoritative server state
 * (`state.base`) plus a queue of optimistic actions. What you see is always
 * `state.base` with the pending actions applied on top, so rapid clicks feel
 * instant while the server stays the single source of truth.
 */

const STEP_KEY = 'snapvol.step';
const STEP_OPTIONS = [1, 5, 10];
const DEFAULT_STEP = 5;
const RESTORE_VOLUME_KEY = 'snapvol.restoreVolume';
const RESTORE_SECONDS_KEY = 'snapvol.restoreSeconds';
const DEFAULT_RESTORE_VOLUME = 50;
const DEFAULT_RESTORE_SECONDS = 3;
const MAX_RESTORE_VOLUME = 100;
const MAX_RESTORE_SECONDS = 60;
const POLL_INTERVAL_MS = 2500;
const EVENT_SOURCE_CLOSED = 2;

const byId = (id) => document.getElementById(id);

const els = {
  bootView: byId('boot-view'),
  bootTitle: byId('boot-title'),
  bootDetail: byId('boot-detail'),
  retryBtn: byId('retry-btn'),
  loginView: byId('login-view'),
  loginCard: byId('login-card'),
  loginForm: byId('login-form'),
  passwordInput: byId('password'),
  togglePassword: byId('toggle-password'),
  loginError: byId('login-error'),
  loginSubmit: byId('login-submit'),
  appView: byId('app-view'),
  syncPill: byId('sync-pill'),
  syncText: byId('sync-text'),
  logoutBtn: byId('logout-btn'),
  ringWrap: byId('ring-wrap'),
  ringValue: byId('ring-value'),
  speakerUse: byId('speaker-use'),
  volumeValue: byId('volume-value'),
  muteBadge: byId('mute-badge'),
  deviceName: byId('device-name'),
  volumeSlider: byId('volume-slider'),
  downBtn: byId('down-btn'),
  muteBtn: byId('mute-btn'),
  muteUse: byId('mute-use'),
  upBtn: byId('up-btn'),
  stepButtons: Array.from(document.querySelectorAll('.step-option')),
  restoreVolumeInput: byId('restore-volume'),
  restoreSecondsInput: byId('restore-seconds'),
  restoreBtn: byId('restore-btn'),
  restoreBtnText: byId('restore-btn-text'),
  appVersion: byId('app-version'),
  toast: byId('toast'),
};

class ApiClientError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
  }
}

const state = {
  view: 'boot',
  authRequired: false,
  authenticated: false,
  base: null,
  queue: [],
  processing: false,
  step: readStoredStep(),
  restoreVolume: readStoredRestoreVolume(),
  restoreSeconds: readStoredRestoreSeconds(),
  eventSource: null,
  pollTimer: null,
  syncStatus: 'connecting',
  toastTimer: null,
};

// ------------------------------------------------------------------ helpers

function clampVolume(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return 0;
  return Math.max(0, Math.min(100, Math.round(numeric)));
}

function readStoredStep() {
  try {
    const value = Number(localStorage.getItem(STEP_KEY));
    if (STEP_OPTIONS.includes(value)) return value;
  } catch {
    // localStorage can be unavailable in private mode; fall back to default.
  }
  return DEFAULT_STEP;
}

function roundRestoreSeconds(value) {
  return Math.round(value * 10) / 10;
}

function readStoredRestoreVolume() {
  try {
    const raw = localStorage.getItem(RESTORE_VOLUME_KEY);
    if (raw !== null) {
      const value = Number(raw);
      if (Number.isFinite(value)) {
        return Math.max(0, Math.min(MAX_RESTORE_VOLUME, Math.round(value)));
      }
    }
  } catch {
    // Ignore storage failures; fall back to the default target.
  }
  return DEFAULT_RESTORE_VOLUME;
}

function readStoredRestoreSeconds() {
  try {
    const raw = localStorage.getItem(RESTORE_SECONDS_KEY);
    if (raw !== null) {
      const value = Number(raw);
      if (Number.isFinite(value)) {
        return roundRestoreSeconds(Math.max(0, Math.min(MAX_RESTORE_SECONDS, value)));
      }
    }
  } catch {
    // Ignore storage failures; fall back to the default duration.
  }
  return DEFAULT_RESTORE_SECONDS;
}

function formatRestoreSeconds(value) {
  return String(roundRestoreSeconds(value));
}

function haptic(ms) {
  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(ms);
    } catch {
      // Haptics are best effort.
    }
  }
}

function parseEventData(event) {
  try {
    return JSON.parse(event.data);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- API layer

async function apiRequest(path, { method = 'GET', body, skipAuthHandling = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD') headers['X-SnapVol-Request'] = '1';

  let response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiClientError(0, 'network_error', '无法连接到 SnapVol 服务，请检查网络。');
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // Non-JSON error bodies are handled below.
  }

  if (!response.ok) {
    const details = payload && payload.error ? payload.error : {};
    const error = new ApiClientError(
      response.status,
      details.code || 'http_error',
      details.message || `请求失败（HTTP ${response.status}）。`,
    );
    if (response.status === 401 && !skipAuthHandling) handleUnauthorized();
    throw error;
  }
  return payload;
}

const api = {
  session: () => apiRequest('/api/session', { skipAuthHandling: true }),
  login: (password) =>
    apiRequest('/api/login', {
      method: 'POST',
      body: { password },
      skipAuthHandling: true,
    }),
  logout: () =>
    apiRequest('/api/logout', { method: 'POST', body: {}, skipAuthHandling: true }),
  state: () => apiRequest('/api/state'),
  setVolume: (volume) => apiRequest('/api/volume', { method: 'PUT', body: { volume } }),
  stepVolume: (delta) =>
    apiRequest('/api/volume/step', { method: 'POST', body: { delta } }),
  restoreVolume: (volume, seconds) =>
    apiRequest('/api/volume/restore', { method: 'POST', body: { volume, seconds } }),
  cancelRestore: () =>
    apiRequest('/api/volume/restore/cancel', { method: 'POST', body: {} }),
  setMuted: (muted) => apiRequest('/api/mute', { method: 'POST', body: { muted } }),
};

// ----------------------------------------------------------- optimistic state

function makeSetVolumeAction(volume) {
  return {
    type: 'setVolume',
    volume,
    optimistic(view) {
      return {
        ...view,
        volume: this.volume,
        muted: this.volume > 0 ? false : view.muted,
      };
    },
    run() {
      return api.setVolume(this.volume);
    },
  };
}

function makeStepAction(delta) {
  return {
    type: 'step',
    delta,
    optimistic(view) {
      const volume = clampVolume(view.volume + this.delta);
      return {
        ...view,
        volume,
        muted: this.delta > 0 && volume > 0 ? false : view.muted,
      };
    },
    run() {
      return api.stepVolume(this.delta);
    },
  };
}

function makeMuteAction(muted) {
  return {
    type: 'mute',
    muted,
    optimistic(view) {
      return { ...view, muted: this.muted };
    },
    run() {
      return api.setMuted(this.muted);
    },
  };
}

function makeRestoreAction(volume, seconds) {
  return {
    type: 'restore',
    volume,
    seconds,
    // The fade progress comes from SSE/polling; never jump the UI to the target.
    optimistic(view) {
      return view;
    },
    run() {
      return api.restoreVolume(this.volume, this.seconds);
    },
  };
}

function displayState() {
  if (!state.base) return null;
  let view = {
    volume: state.base.volume,
    muted: state.base.muted,
    device: state.base.device,
  };
  for (const action of state.queue) view = action.optimistic(view);
  return view;
}

function applyServerState(incoming) {
  if (!incoming || !Number.isFinite(incoming.revision)) return false;
  if (state.base && incoming.revision < state.base.revision) return false;
  state.base = incoming;
  return true;
}

function enqueueAction(action) {
  state.queue.push(action);
  render();
  void processQueue();
}

function enqueueSetVolume(volume) {
  const target = clampVolume(volume);
  const lastIndex = state.queue.length - 1;
  if (lastIndex >= 0) {
    const last = state.queue[lastIndex];
    const isInFlight = state.processing && state.queue.length === 1;
    // Coalesce slider drags into the last queued (not yet started) setVolume.
    if (last.type === 'setVolume' && !isInFlight) {
      last.volume = target;
      render();
      return;
    }
  }
  enqueueAction(makeSetVolumeAction(target));
}

async function processQueue() {
  if (state.processing) return;
  state.processing = true;
  try {
    while (state.queue.length > 0) {
      const action = state.queue[0];
      let snapshot;
      try {
        snapshot = await action.run();
      } catch (error) {
        state.queue.length = 0;
        handleActionError(error);
        render();
        if (error?.status !== 401) void refreshState({ silent: true });
        break;
      }
      state.queue.shift();
      applyServerState(snapshot);
      render();
    }
  } finally {
    state.processing = false;
    if (state.queue.length > 0) void processQueue();
  }
}

function handleActionError(error) {
  if (error?.status === 401) return;
  if (error?.status === 503) {
    showToast(error.message || '音频服务暂时不可用。', { error: true, duration: 4500 });
    return;
  }
  if (error?.status === 0) {
    showToast('网络连接中断，无法发送操作。', { error: true });
    return;
  }
  showToast(error?.message || '操作失败，请稍后重试。', { error: true });
}

async function refreshState({ silent = false } = {}) {
  if (state.view !== 'app' && state.view !== 'boot') return;
  try {
    const snapshot = await api.state();
    if (applyServerState(snapshot)) render();
  } catch (error) {
    if (!silent && error?.status !== 401) {
      showToast(error?.message || '同步状态失败。', { error: true });
    }
  }
}

// ------------------------------------------------------------------ rendering

function renderSteps() {
  for (const button of els.stepButtons) {
    const active = Number(button.dataset.step) === state.step;
    button.setAttribute('aria-pressed', String(active));
  }
}

function render() {
  renderSteps();
  updateRestoreButton();
  const view = displayState();
  if (!view) return;

  const volume = clampVolume(view.volume);
  const muted = Boolean(view.muted);

  els.appView.classList.toggle('is-muted', muted);
  els.volumeValue.textContent = String(volume);
  els.ringValue.style.strokeDashoffset = String(100 - volume);
  els.ringWrap.classList.toggle('is-zero', volume === 0);

  els.volumeSlider.value = String(volume);
  els.volumeSlider.style.setProperty('--fill', `${volume}%`);
  els.volumeSlider.setAttribute('aria-valuenow', String(volume));
  els.volumeSlider.setAttribute(
    'aria-valuetext',
    muted ? `${volume}%，已静音` : `${volume}%`,
  );

  const icon = muted ? '#icon-mute' : '#icon-volume';
  els.speakerUse.setAttribute('href', icon);
  els.muteUse.setAttribute('href', icon);
  els.muteBadge.hidden = !muted;

  const device = view.device || '未知输出设备';
  if (els.deviceName.textContent !== device) els.deviceName.textContent = device;
  els.deviceName.title = device;

  const muteLabel = muted ? '取消静音' : '静音';
  els.muteBtn.setAttribute('aria-pressed', String(muted));
  els.muteBtn.setAttribute('aria-label', muteLabel);
  els.muteBtn.title = muteLabel;

  els.downBtn.setAttribute('aria-label', `降低音量 ${state.step}%`);
  els.downBtn.title = `降低 ${state.step}%`;
  els.upBtn.setAttribute('aria-label', `提高音量 ${state.step}%`);
  els.upBtn.title = `提高 ${state.step}%`;
}

function setStep(step) {
  if (!STEP_OPTIONS.includes(step)) return;
  state.step = step;
  try {
    localStorage.setItem(STEP_KEY, String(step));
  } catch {
    // Ignore storage failures; the in-memory step still works.
  }
  render();
}

// ------------------------------------------------------------- restore setup

function restoreInQueue() {
  return state.queue.some((action) => action.type === 'restore');
}

function restoreInFlight() {
  return state.processing && state.queue[0]?.type === 'restore';
}

function updateRestoreButton() {
  const busy = restoreInQueue();
  els.restoreBtn.disabled = busy;
  els.restoreBtn.classList.toggle('is-busy', busy);
  els.restoreBtnText.textContent = busy ? '恢复中' : '恢复';

  if (busy) {
    els.restoreBtn.setAttribute('aria-label', '正在恢复音量，使用其他控制可立即停止');
    els.restoreBtn.title = '正在平滑恢复；使用其他控制可立即停止';
  } else {
    const seconds = formatRestoreSeconds(state.restoreSeconds);
    els.restoreBtn.setAttribute(
      'aria-label',
      `一键恢复到 ${state.restoreVolume}%，过渡 ${seconds} 秒`,
    );
    els.restoreBtn.title = `一键恢复到 ${state.restoreVolume}%，${seconds} 秒平滑过渡`;
  }
}

function syncRestoreInputs() {
  els.restoreVolumeInput.value = String(state.restoreVolume);
  els.restoreSecondsInput.value = formatRestoreSeconds(state.restoreSeconds);
}

function readRestoreInputs() {
  const volumeText = els.restoreVolumeInput.value.trim();
  let volume = state.restoreVolume;
  if (volumeText !== '') {
    const numeric = Number(volumeText);
    if (Number.isFinite(numeric)) {
      volume = Math.max(0, Math.min(MAX_RESTORE_VOLUME, Math.round(numeric)));
    }
  }

  const secondsText = els.restoreSecondsInput.value.trim();
  let seconds = state.restoreSeconds;
  if (secondsText !== '') {
    const numeric = Number(secondsText);
    if (Number.isFinite(numeric)) {
      seconds = roundRestoreSeconds(Math.max(0, Math.min(MAX_RESTORE_SECONDS, numeric)));
    }
  }
  return { volume, seconds };
}

function commitRestoreInputs() {
  const { volume, seconds } = readRestoreInputs();
  state.restoreVolume = volume;
  state.restoreSeconds = seconds;
  try {
    localStorage.setItem(RESTORE_VOLUME_KEY, String(volume));
    localStorage.setItem(RESTORE_SECONDS_KEY, String(seconds));
  } catch {
    // Ignore storage failures; the in-memory settings still work.
  }
  syncRestoreInputs();
  updateRestoreButton();
}

function setSyncStatus(status, label) {
  state.syncStatus = status;
  els.syncPill.dataset.status = status;
  els.syncText.textContent = label;
}

function showToast(message, { error = false, duration = 2600 } = {}) {
  if (state.toastTimer) clearTimeout(state.toastTimer);
  els.toast.textContent = message;
  els.toast.classList.toggle('is-error', Boolean(error));
  els.toast.hidden = false;
  state.toastTimer = setTimeout(() => {
    els.toast.hidden = true;
    state.toastTimer = null;
  }, duration);
}

// -------------------------------------------------------------- realtime sync

function stopPolling() {
  if (state.pollTimer !== null) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function teardownRealtime() {
  if (state.eventSource) {
    const source = state.eventSource;
    state.eventSource = null;
    source.onopen = null;
    source.onerror = null;
    source.close();
  }
  stopPolling();
}

function startPolling() {
  if (state.pollTimer !== null) return;

  const poll = async () => {
    if (state.view !== 'app') return;
    try {
      const snapshot = await api.state();
      if (state.view !== 'app') return;
      if (applyServerState(snapshot)) render();
      if (state.syncStatus === 'offline') setSyncStatus('reconnecting', '重连中');
    } catch (error) {
      if (error?.status === 401) return;
      if (state.view === 'app') setSyncStatus('offline', '离线');
    }
  };

  state.pollTimer = setInterval(() => {
    void poll();
  }, POLL_INTERVAL_MS);
  void poll();
}

function startRealtime() {
  teardownRealtime();

  if (typeof EventSource === 'undefined') {
    setSyncStatus('reconnecting', '轮询同步');
    startPolling();
    return;
  }

  const source = new EventSource('/api/events', { withCredentials: true });
  state.eventSource = source;
  setSyncStatus('connecting', '连接中');

  source.onopen = () => {
    if (state.eventSource !== source) return;
    setSyncStatus('connected', '实时同步');
    stopPolling();
  };

  source.addEventListener('state', (event) => {
    if (state.eventSource !== source) return;
    const snapshot = parseEventData(event);
    if (snapshot && applyServerState(snapshot)) render();
  });

  source.addEventListener('unavailable', (event) => {
    if (state.eventSource !== source) return;
    const data = parseEventData(event);
    showToast(data?.message || '音频服务暂时不可用。', { error: true, duration: 4500 });
  });

  source.onerror = () => {
    if (state.eventSource !== source || state.view !== 'app') return;
    setSyncStatus('reconnecting', '重连中');
    startPolling();
  };
}

// --------------------------------------------------------------- views & auth

function setView(view) {
  state.view = view;
  document.body.dataset.view = view;
  els.bootView.hidden = view !== 'boot';
  els.loginView.hidden = view !== 'login';
  els.appView.hidden = view !== 'app';
}

function showBootLoading() {
  els.bootView.classList.remove('is-error');
  els.bootTitle.textContent = '正在连接电脑…';
  els.bootDetail.textContent = '读取系统音量状态';
  els.retryBtn.hidden = true;
}

function showBootError(message) {
  els.bootView.classList.add('is-error');
  els.bootTitle.textContent = '暂时无法连接电脑';
  els.bootDetail.textContent = message || '请确认 SnapVol 正在运行，然后重试。';
  els.retryBtn.hidden = false;
  setView('boot');
}

function hideLoginError() {
  els.loginError.hidden = true;
  els.loginError.textContent = '';
}

function showLoginError(message) {
  els.loginError.textContent = message;
  els.loginError.hidden = false;
  els.loginCard.classList.remove('is-shaking');
  void els.loginCard.offsetWidth;
  els.loginCard.classList.add('is-shaking');
}

function setLoginBusy(busy) {
  els.loginSubmit.disabled = busy;
  els.loginSubmit.textContent = busy ? '正在验证…' : '进入控制台';
  els.passwordInput.disabled = busy;
  els.togglePassword.disabled = busy;
}

function showLogin() {
  teardownRealtime();
  state.base = null;
  state.queue = [];
  hideLoginError();
  els.passwordInput.value = '';
  els.passwordInput.type = 'password';
  els.togglePassword.textContent = '显示';
  els.togglePassword.setAttribute('aria-label', '显示密码');
  els.loginCard.classList.remove('is-shaking');
  setLoginBusy(false);
  setView('login');
  window.setTimeout(() => {
    if (state.view === 'login') els.passwordInput.focus();
  }, 40);
}

function handleUnauthorized() {
  if (state.view === 'login') return;
  showLogin();
}

async function enterApp() {
  let initial;
  try {
    initial = await api.state();
  } catch (error) {
    if (error?.status === 401) return;
    showBootError(error?.message || '无法读取系统音量。');
    return;
  }
  state.base = initial;
  render();
  setView('app');
  startRealtime();
}

async function boot() {
  teardownRealtime();
  state.base = null;
  state.queue = [];
  setView('boot');
  showBootLoading();

  let session;
  try {
    session = await api.session();
  } catch (error) {
    showBootError(error?.message || '无法连接 SnapVol 服务。');
    return;
  }

  if (session.version) els.appVersion.textContent = `v${session.version}`;
  state.authRequired = Boolean(session.auth_required);
  state.authenticated = Boolean(session.authenticated);
  els.logoutBtn.hidden = !state.authRequired;

  if (state.authRequired && !state.authenticated) {
    showLogin();
    return;
  }
  await enterApp();
}

async function handleLoginSubmit(event) {
  event.preventDefault();
  if (els.loginSubmit.disabled) return;

  const password = els.passwordInput.value;
  if (!password) {
    showLoginError('请输入访问密码。');
    els.passwordInput.focus();
    return;
  }

  hideLoginError();
  setLoginBusy(true);
  try {
    await api.login(password);
    state.authenticated = true;
    els.passwordInput.value = '';
    await boot();
  } catch (error) {
    if (error?.status === 401) {
      showLoginError('访问密码不正确，请重试。');
    } else {
      showLoginError(error?.message || '登录失败，请稍后重试。');
    }
    els.passwordInput.select();
  } finally {
    setLoginBusy(false);
  }
}

async function handleLogout() {
  if (els.logoutBtn.disabled) return;
  els.logoutBtn.disabled = true;
  cancelRestoreIfInFlight();
  try {
    await api.logout();
    state.authenticated = false;
    showLogin();
  } catch (error) {
    if (error?.status === 401) {
      showLogin();
    } else {
      showToast(error?.message || '退出登录失败。', { error: true });
    }
  } finally {
    els.logoutBtn.disabled = false;
  }
}

// -------------------------------------------------------------------- actions

function cancelRestoreIfInFlight() {
  if (!restoreInFlight()) return;
  // Fire and forget: the restore request resolves early once the server cancels
  // the fade, which then lets the queued user action run immediately.
  void api.cancelRestore().catch(() => {});
}

function triggerStep(delta) {
  if (state.view !== 'app' || !state.base) return;
  cancelRestoreIfInFlight();
  enqueueAction(makeStepAction(delta));
  haptic(8);
}

function triggerMute() {
  if (state.view !== 'app') return;
  const view = displayState();
  if (!view) return;
  cancelRestoreIfInFlight();
  enqueueAction(makeMuteAction(!view.muted));
  haptic(10);
}

function triggerRestore() {
  if (state.view !== 'app' || !state.base || restoreInQueue()) return;
  commitRestoreInputs();
  enqueueAction(makeRestoreAction(state.restoreVolume, state.restoreSeconds));
  haptic(10);
}

function bindEvents() {
  els.retryBtn.addEventListener('click', () => {
    void boot();
  });

  els.loginForm.addEventListener('submit', (event) => {
    void handleLoginSubmit(event);
  });

  els.passwordInput.addEventListener('input', hideLoginError);

  els.togglePassword.addEventListener('click', () => {
    const show = els.passwordInput.type === 'password';
    els.passwordInput.type = show ? 'text' : 'password';
    els.togglePassword.textContent = show ? '隐藏' : '显示';
    els.togglePassword.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    els.passwordInput.focus();
  });

  els.logoutBtn.addEventListener('click', () => {
    void handleLogout();
  });

  els.downBtn.addEventListener('click', () => {
    triggerStep(-state.step);
  });

  els.upBtn.addEventListener('click', () => {
    triggerStep(state.step);
  });

  els.muteBtn.addEventListener('click', triggerMute);

  els.volumeSlider.addEventListener('input', () => {
    if (state.view !== 'app' || !state.base) return;
    cancelRestoreIfInFlight();
    enqueueSetVolume(Number(els.volumeSlider.value));
  });

  els.restoreBtn.addEventListener('click', triggerRestore);

  for (const input of [els.restoreVolumeInput, els.restoreSecondsInput]) {
    input.addEventListener('change', commitRestoreInputs);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        triggerRestore();
      }
    });
  }

  for (const button of els.stepButtons) {
    button.addEventListener('click', () => {
      const value = Number(button.dataset.step);
      if (value === state.step) return;
      setStep(value);
      haptic(6);
    });
  }

  window.addEventListener('keydown', (event) => {
    if (state.view !== 'app') return;
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;

    const target = event.target;
    const tag = target && target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
      return;
    }

    if (event.key === 'ArrowUp' || event.key === 'ArrowRight') {
      event.preventDefault();
      triggerStep(state.step);
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowLeft') {
      event.preventDefault();
      triggerStep(-state.step);
    } else if (event.key === 'm' || event.key === 'M') {
      event.preventDefault();
      triggerMute();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || state.view !== 'app') return;
    if (
      !state.eventSource ||
      (typeof EventSource !== 'undefined' && state.eventSource.readyState === EVENT_SOURCE_CLOSED)
    ) {
      startRealtime();
    } else if (state.syncStatus !== 'connected') {
      void refreshState({ silent: true });
    }
  });

  window.addEventListener('offline', () => {
    if (state.view === 'app') setSyncStatus('offline', '离线');
  });

  window.addEventListener('online', () => {
    if (state.view !== 'app') return;
    void refreshState({ silent: true });
    if (!state.eventSource || state.eventSource.readyState === EVENT_SOURCE_CLOSED) {
      startRealtime();
    }
  });
}

function init() {
  bindEvents();
  syncRestoreInputs();
  render();
  void boot();
}

init();
