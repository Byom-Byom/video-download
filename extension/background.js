const HOST = 'com.byombyom.video_download';
const LATEST = 'https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest';
const HOUR = 3600_000;
const ports = new Map();
let jobs = [];
let updateState = ''; // '' | 'ready' | 'running' | 'failed'

// 일꾼이 잠들면 변수가 사라져 목록은 저장소에 둔다. 연결이 없는 '받는 중'은 크롬이 일꾼을 강제로 끈 흔적이다
const ready = chrome.storage.session.get({ jobs: [], updateState: '' }).then((saved) => {
  updateState = saved.updateState === 'running' ? 'failed' : saved.updateState;
  jobs = saved.jobs.map((job) => (job.state === 'run' ? { ...job, state: 'error', error: 'stopped', ended: Date.now() } : job));
});

function badge(text, color = '#2f6fed') {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
}

function save() {
  chrome.storage.session.set({ jobs, updateState });
  const running = jobs.find((job) => job.state === 'run');
  if (running) badge(`${running.percent}%`);
  else if (jobs.some((job) => job.state === 'error' && !job.seen)) badge('!', '#c5352b');
  else if (jobs.some((job) => job.state === 'done' && !job.seen)) badge('✓');
  else if (updateState === 'running') badge('…');
  else badge(updateState ? '↑' : '', '#1f8a4c');
}

function ask(message, onMessage = () => {}, id) {
  return new Promise((resolve) => {
    const port = chrome.runtime.connectNative(HOST);
    if (id) ports.set(id, port);
    port.onMessage.addListener((reply) => {
      if (reply.type === 'done' || reply.type === 'error') resolve(reply);
      else onMessage(reply);
    });
    port.onDisconnect.addListener(() => {
      // 다시 시도하면 같은 id에 새 연결이 먼저 들어와 있다
      if (ports.get(id) === port) ports.delete(id);
      resolve({ type: 'error', value: chrome.runtime.lastError?.message ?? 'stopped' });
    });
    port.postMessage(message);
  });
}

function setUpdate(state, title, enabled) {
  updateState = state;
  save();
  return chrome.contextMenus.update('update', { title, enabled });
}

async function checkUpdate() {
  await ready;
  const [installed, latest] = await Promise.all([
    ask({ cmd: 'version' }),
    fetch(LATEST).then((r) => r.json()).then((r) => r.tag_name).catch(() => undefined),
  ]);
  if (installed.type === 'error' || !latest) return setUpdate('', '업데이트', true);
  chrome.storage.session.set({ checked: Date.now() });
  // 버전이 2026.12.06 같은 날짜라 글자 순서로 견준다
  return latest > installed.value ? setUpdate('ready', `업데이트 (${latest})`, true) : setUpdate('', '업데이트 (최신 버전입니다)', false);
}

let updating;

async function runUpdate() {
  await setUpdate('running', '업데이트하는 중', false);
  const { type } = await ask({ cmd: 'update' });
  return type === 'error' ? setUpdate('failed', '업데이트 (실패, 다시 하기)', true) : checkUpdate();
}

function update() {
  return updating ??= runUpdate().finally(() => { updating = undefined; });
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'update', title: '업데이트', contexts: ['action'] }, checkUpdate);
  });
});
chrome.runtime.onStartup.addListener(checkUpdate);
chrome.contextMenus.onClicked.addListener(() => ready.then(update));

async function cookieFile(urls) {
  const found = await Promise.all(urls.filter(Boolean).map((url) => chrome.cookies.getAll({ url })));
  const lines = found.flat().map((c) =>
    [c.domain, c.hostOnly ? 'FALSE' : 'TRUE', c.path, c.secure ? 'TRUE' : 'FALSE', Math.floor(c.expirationDate ?? 0), c.name, c.value].join('\t'));
  return ['# Netscape HTTP Cookie File', ...new Set(lines), ''].join('\n');
}

async function download(job) {
  Object.assign(job, { state: 'run', percent: 0, error: '', seen: false });
  save();
  const { folder } = await chrome.storage.local.get('folder');
  if (job.state !== 'run') return;
  const attempt = (extra) => ask({ cmd: 'download', folder, started: job.started, ...job.request, ...extra }, ({ type, value }) => {
    if (type === 'percent') job.percent = parseInt(value, 10) || 0;
    else if (type === 'seconds') job.seconds ||= Number(value);
    else job.title = value;
    save();
  }, job.id);

  let result = await attempt();
  // 유튜브는 로그인 쿠키를 다른 프로그램이 쓰면 계정을 제한할 수 있어 쓰지 않는다
  if (result.type === 'error' && job.state === 'run' && !/(^|\.)youtube\.com$/.test(new URL(job.request.url).hostname)) {
    const cookies = await cookieFile([job.request.url, job.request.referer]);
    if (job.state === 'run') result = await attempt({ cookies });
  }
  if (job.state !== 'run') return;
  job.state = result.type;
  job.ended = Date.now();
  job[result.type === 'done' ? 'file' : 'error'] = result.value;
  save();
}

const commands = {
  update,
  start({ title, size, seconds, thumbs, request }) {
    const job = { id: crypto.randomUUID(), started: Date.now(), title, size, seconds, thumbs, request };
    jobs = [job, ...jobs];
    download(job);
  },
  async retry({ id }) {
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    Object.assign(job, { state: 'run', percent: 0, error: '' });
    save();
    await update();
    if (job.state === 'run') download(job);
  },
  remove({ id }) {
    const job = jobs.find((j) => j.id === id);
    if (job) job.state = 'removed';
    ports.get(id)?.disconnect();
    ports.delete(id);
    jobs = jobs.filter((j) => j.id !== id);
    save();
  },
  clear() {
    jobs = jobs.filter((job) => job.state !== 'done');
    save();
  },
  async open({ file, play }) {
    const { folder } = await chrome.storage.local.get('folder');
    ask({ cmd: 'open', folder, file, play });
  },
  async choose() {
    const { type, value } = await ask({ cmd: 'choose' });
    if (type === 'done' && value) chrome.storage.local.set({ folder: value });
  },
  async opened() {
    const recent = jobs.filter((job) => job.state !== 'run' && Date.now() - job.ended < HOUR).slice(0, 10);
    jobs = jobs.filter((job) => job.state === 'run' || recent.includes(job));
    for (const job of recent) job.seen = true;
    save();
    const { checked } = await chrome.storage.session.get({ checked: 0 });
    if (!updating && Date.now() - checked > HOUR) checkUpdate();
  },
};

chrome.runtime.onMessage.addListener((message) => {
  ready.then(() => commands[message.type](message));
});
