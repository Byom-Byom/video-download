const $ = (id) => document.getElementById(id);
const send = (type, data) => chrome.runtime.sendMessage({ type, ...data });
const MAX = 8;

const ERRORS = [
  [/no subtitles/i, '이 영상에는 스크립트가 없습니다.'],
  [/native messaging host/i, '컴퓨터 쪽 프로그램과 연결되지 않았습니다. VideoDownload.exe를 실행해 주세요.'],
  [/HTTP Error 403/, '사이트가 다운로드를 막았습니다.'],
  [/DRM/, '복제 방지가 걸린 영상이라 받을 수 없습니다.'],
  [/unsupported url|no video|unable to extract|there's no/i, '영상을 찾지 못했습니다.'],
  [/log ?in|sign in|logged|private|authenti|cookies/i, '로그인이나 권한이 필요한 영상입니다.'],
  [/stopped|native host has exited/i, '받는 중에 멈췄습니다.'],
];

// 페이지 안에서 실행된다. 바깥 변수를 쓸 수 없다
function scan() {
  const VIDEO = /\.(m3u8|mpd|mp4|webm|mov|m4v)$/i;
  const LIST = /\.(m3u8|mpd)$/i;
  const POST = { 'x.com': /^\/\w+\/status\/\d+/, 'www.instagram.com': /^\/([\w.]+\/)?(p|reel)\/[\w-]+/ }[location.hostname];
  const path = (url) => (URL.canParse(url) ? new URL(url).pathname : '');
  const area = (el) => {
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  };
  // 다른 사이트에서 온 영상은 브라우저가 화면 복사를 막는다
  const still = (video) => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 192;
      canvas.height = Math.round((192 * video.videoHeight) / video.videoWidth);
      canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.7);
    } catch {
      return '';
    }
  };
  const videos = [...document.querySelectorAll('video')].sort((a, b) => area(b) - area(a)).slice(0, 20)
    .map((el) => ({ el, src: el.currentSrc || el.src || el.querySelector('source')?.src || '', thumbs: [el.poster, el.readyState > 1 ? still(el) : ''].filter(Boolean) }));

  const posts = [];
  for (const { el, thumbs } of POST ? videos : []) {
    const box = el.closest('article, [role="dialog"]');
    const link = [...(box?.querySelectorAll('a[href]') ?? [])].find((a) => a.hostname === location.hostname && POST.test(a.pathname));
    const url = link && location.origin + link.pathname.match(POST)[0];
    if (url && !posts.some((post) => post.url === url)) posts.push({ url, thumbs, text: box.querySelector('[lang], h1')?.textContent ?? '' });
  }

  // 한계: 크롬은 페이지마다 요청을 250개까지만 기억해 늦게 튼 영상은 빠질 수 있다. 모자라면 content script에서 setResourceTimingBufferSize를 늘린다
  const loaded = performance.getEntriesByType('resource').map((e) => e.name).filter((url) => VIDEO.test(path(url)));
  const lists = loaded.filter((url) => LIST.test(path(url)));
  return {
    posts,
    tags: videos.filter((v) => /^https?:/.test(v.src)).map(({ el, src, thumbs }) => ({ url: src, thumbs, seconds: el.duration })),
    lists,
    // 재생 목록이 있으면 나머지 파일은 그 영상을 잘게 나눈 조각이다
    files: lists.length ? [] : loaded,
    seconds: videos[0]?.el.duration,
    thumbs: [...(videos[0]?.thumbs ?? []), document.querySelector('meta[property="og:image"]')?.content].filter(Boolean),
    frame: location.href,
  };
}

// 화질별 재생 목록은 그것을 묶은 목록이 있으면 빼고, 묶은 목록에 적힌 화질별 전송량을 함께 돌려준다
async function masters(lists) {
  const parts = new Set();
  const rates = new Map();
  await Promise.all(lists.map(async (url) => {
    const text = await fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.text()).catch(() => '');
    if (!text.includes('#EXT-X-STREAM-INF')) return;
    rates.set(url, [...text.matchAll(/^#EXT-X-STREAM-INF:(.+)$/gm)].map(([, info]) => ({
      bits: Number((info.match(/AVERAGE-BANDWIDTH=(\d+)/) ?? info.match(/BANDWIDTH=(\d+)/))?.[1]),
      height: Math.min(...(info.match(/RESOLUTION=(\d+)x(\d+)/)?.slice(1) ?? [0])),
    })).sort((a, b) => b.height - a.height || b.bits - a.bits));
    for (const [, quoted, line] of text.matchAll(/URI="([^"]+)"|^([^#\s].*)$/gm)) {
      const part = (quoted ?? line).trim();
      if (URL.canParse(part, url)) parts.add(key(new URL(part, url)));
    }
  }));
  return lists.filter((url) => !parts.has(key(url))).map((url) => ({ url, rates: rates.get(url) ?? [] }));
}

function key(url) {
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

function fileName(url) {
  const { pathname, hostname } = new URL(url);
  const name = pathname.split('/').pop() || hostname;
  try { return decodeURIComponent(name); } catch { return name; }
}

function youtubeId(url) {
  const { hostname, pathname, searchParams } = new URL(url);
  if (!/(^|\.)youtube\.com$/.test(hostname)) return undefined;
  return searchParams.get('v') ?? pathname.match(/^\/(?:shorts|live)\/([\w-]+)/)?.[1];
}

// 그림을 차례로 시도하고, 다 안 되면 영상 파일의 첫 장면을 보여 준다
function thumbnail(thumbs = [], video) {
  const box = document.createElement('span');
  box.className = 'thumb';
  box.dataset.time = '';
  const next = (i) => {
    const el = document.createElement(i < thumbs.length ? 'img' : 'video');
    if (i < thumbs.length) {
      el.alt = '';
      el.src = thumbs[i];
      el.onerror = () => next(i + 1);
    } else if (video) {
      el.muted = true;
      el.preload = 'metadata';
      el.src = `${video}#t=1`;
    } else return box.replaceChildren();
    box.replaceChildren(el);
  };
  next(0);
  return box;
}

// 「받기」를 두 번 누르면 둘째 클릭이 그 자리에 새로 생긴 「취소」에 닿는다
const once = (run) => (event) => event.detail < 2 && run();

// buttons: [글자, 누르면 할 일, 풀어 쓴 설명]
function row(thumb, name, note, ...buttons) {
  const li = document.createElement('li');
  const text = document.createElement('div');
  for (const [className, value] of [['name', name], ['note', note]]) {
    const line = document.createElement('div');
    line.className = className;
    line.textContent = value;
    text.append(line);
  }
  li.append(thumb, text, ...buttons.map(([label, onClick, help = '']) => {
    const button = document.createElement('button');
    button.textContent = label;
    button.title = help;
    button.addEventListener('click', onClick);
    return button;
  }));
  return li;
}

// 받을 영상

function offer({ name, note, thumbs, request, rates, seconds }) {
  const item = { request, rates, seconds, size: '' };
  const thumb = thumbnail(thumbs, request.referer && request.url);
  // 「스크립트」를 누르면 그 단추가 「취소」로 바뀌고, 「받기」가 스크립트를 받는다
  let asking = false;
  let sizeNote = '';
  const draw = () => {
    item.li.querySelector('.note').textContent = asking ? '스크립트를 받을까요?' : [note, sizeNote].filter(Boolean).join(' · ');
    item.li.classList.toggle('asking', asking);
    if (asks.length) item.li.querySelector('button').textContent = asking ? '취소' : '스크립트';
  };
  const toggle = once(() => {
    asking = !asking;
    draw();
  });
  const start = once(() => {
    send('start', {
      title: (item.name ?? name) + (asking ? ' 스크립트' : ''),
      size: asking ? '' : item.size,
      seconds: item.shown,
      thumbs,
      request: { ...request, name: item.name, format: $('format').value, ...(asking && { cmd: 'subtitles' }) },
    });
    asking = false;
    draw();
  });
  const asks = youtubeId(request.url) ? [['스크립트', toggle]] : [];
  item.li = row(thumb, name, note, ...asks, ['받기', start]);

  const label = item.li.querySelector('.name');
  label.contentEditable = 'plaintext-only';
  label.spellcheck = false;
  label.title = '눌러서 저장할 이름 고치기';
  label.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    label.blur();
  });
  let before;
  label.addEventListener('focus', () => { before = label.textContent; });
  label.addEventListener('blur', () => {
    if (label.textContent !== before) item.name = label.textContent.replace(/\s+/g, ' ').trim() || undefined;
    label.textContent = item.name ?? name;
  });
  // 사이트가 알려 준 제목으로 바꾼다. 사용자가 고쳤거나 고치는 중이면 두고, 지우면 이 제목으로 돌아간다
  item.setName = (title) => {
    name = title;
    if (!item.name && document.activeElement !== label) label.textContent = title;
  };
  item.setSize = (size, text) => {
    item.size = size;
    sizeNote = text;
    draw();
  };
  item.setTime = (value) => {
    item.shown = value;
    thumb.dataset.time = timeText(value);
  };
  return item;
}

async function findVideos() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!/^https?:/.test(tab.url)) return { items: [], hint: '영상이 있는 웹 페이지에서 눌러 주세요.' };
  const results = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, injectImmediately: true, func: scan }).catch(() => []);
  const frames = results.map((r) => r.result).filter(Boolean);

  const posts = frames.flatMap((f) => f.posts).slice(0, MAX);
  if (posts.length) {
    const items = posts.map(({ url, text, thumbs }) => {
      const [, user] = new URL(url).pathname.split('/');
      return offer({ name: text || '글의 영상', note: /^(p|reel)$/.test(user) ? '' : `@${user}`, thumbs, request: { url, all: true } });
    });
    return { items, hint: '' };
  }

  const found = new Map();
  for (const { tags, lists, files, thumbs, seconds, frame } of frames) {
    const main = await masters(lists);
    const extra = main.length === 1 ? { thumbs, seconds } : {};
    const media = [...tags, ...main.map((list) => ({ ...list, ...extra })), ...files.map((url) => ({ url }))];
    for (const item of media) if (!found.has(key(item.url))) found.set(key(item.url), { ...item, frame });
  }
  const id = youtubeId(tab.url);
  const pageThumbs = [...(id ? [`https://i.ytimg.com/vi/${id}/mqdefault.jpg`] : []), ...frames.flatMap((f) => f.thumbs)].slice(0, 4);
  const page = offer({ name: tab.title, note: '이 페이지의 영상', thumbs: pageThumbs, request: { url: tab.url } });
  const files = [...found.values()].slice(0, MAX).map(({ url, thumbs, rates, seconds, frame }) => offer({
    name: tab.title,
    note: `찾은 파일 ${fileName(url)}`,
    thumbs,
    request: { url, title: tab.title, referer: /^https?:/.test(frame) ? frame : tab.url, agent: navigator.userAgent },
    rates,
    seconds,
  }));
  return {
    items: [page, ...files],
    hint: files.length ? '맨 위 것이 안 되면 아래 파일을 받아 보세요.' : '받아지지 않으면 영상을 재생한 다음 새로고침을 눌러 주세요.',
  };
}

let items = [];

async function showVideos() {
  $('refresh').disabled = true;
  try {
    const found = await findVideos();
    items = found.items;
    $('videos').replaceChildren(...items.map((item) => item.li));
    $('hint').textContent = found.hint;
    for (const item of items.filter((i) => i.request.referer)) {
      item.length = fileSeconds(item);
      item.length.then(item.setTime);
    }
    showSizes();
  } finally {
    $('refresh').disabled = false;
  }
}

// 영상 시간. 생방송은 Infinity, 모르면 0

function timeText(seconds) {
  if (seconds === Infinity) return '생방송';
  if (!seconds) return '';
  const total = Math.max(1, Math.round(seconds));
  const two = (n) => String(n).padStart(2, '0');
  const minutes = Math.floor(total / 60) % 60;
  return total < 3600 ? `${minutes}:${two(total % 60)}` : `${Math.floor(total / 3600)}:${two(minutes)}:${two(total % 60)}`;
}

async function listSeconds(url, follow = true) {
  const text = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.text()).catch(() => '');
  if (text.includes('#EXT-X-STREAM-INF')) {
    const first = text.match(/^[^#\s].*$/m)?.[0].trim();
    return follow && first && URL.canParse(first, url) ? listSeconds(new URL(first, url).href, false) : 0;
  }
  const pieces = [...text.matchAll(/^#EXTINF:([\d.]+)/gm)];
  if (pieces.length && !text.includes('#EXT-X-ENDLIST')) return Infinity;
  return pieces.reduce((total, [, seconds]) => total + Number(seconds), 0);
}

function probeSeconds(url) {
  return new Promise((resolve) => {
    const video = document.createElement('video');
    const finish = () => {
      resolve(video.duration || 0);
      video.removeAttribute('src');
      video.load();
    };
    video.preload = 'metadata';
    video.onloadedmetadata = video.onerror = finish;
    setTimeout(finish, 5000);
    video.src = url;
  });
}

async function fileSeconds({ request, rates, seconds }) {
  return (rates && await listSeconds(request.url)) || seconds || (rates ? 0 : probeSeconds(request.url));
}

// 유튜브는 광고가 나오는 동안 화면의 시간이 광고 시간이라 yt-dlp가 알려 준 것으로 잰다
function pageSeconds({ duration, live_status: live }, { protocol, url }) {
  if (live === 'is_live') return Infinity;
  return duration || (/^m3u8/.test(protocol) ? listSeconds(url) : /^https?$/.test(protocol) ? probeSeconds(url) : 0);
}

// 용량

const UNKNOWN = { bytes: 0 };

function sizeText({ bytes, about }) {
  if (!bytes) return '';
  const mb = bytes / 1024 ** 2;
  return `${about ? '약 ' : ''}${mb >= 1024 ? `${(mb / 1024).toFixed(1)}GB` : mb >= 10 ? `${Math.round(mb)}MB` : `${mb.toFixed(1)}MB`}`;
}

async function fileSize(url) {
  const reply = await fetch(url, { method: 'HEAD', credentials: 'include', signal: AbortSignal.timeout(5000) }).catch(() => null);
  return reply?.ok && !/^text|mpegurl/i.test(reply.headers.get('content-type')) ? Number(reply.headers.get('content-length')) : 0;
}

async function pieceSize(url) {
  const text = await fetch(url, { signal: AbortSignal.timeout(5000) }).then((r) => r.text()).catch(() => '');
  if (!text.includes('#EXT-X-ENDLIST')) return 0; // 생방송 목록에는 최근 조각만 있다
  const pieces = [...new Set(text.match(/^[^#\s].*$/gm))].filter((piece) => URL.canParse(piece.trim(), url));
  const count = Math.min(8, pieces.length);
  const sizes = await Promise.all(Array.from({ length: count }, (_, i) => fileSize(new URL(pieces[Math.floor(((i + 0.5) * pieces.length) / count)].trim(), url))));
  return sizes.every(Boolean) ? (sizes.reduce((a, b) => a + b, 0) / count) * pieces.length || 0 : 0;
}

// X처럼 전송량을 실제보다 크게 적는 사이트가 있어, 파일이 하나면 어림값보다 서버가 알려 주는 크기를 먼저 쓴다
async function partSize({ filesize, filesize_approx: guess, protocol, url }) {
  const bytes = filesize || (/^https?$/.test(protocol) && await fileSize(url));
  if (bytes) return { bytes };
  return { bytes: (/^m3u8/.test(protocol) && await pieceSize(url)) || guess || 0, about: true };
}

function sum(sizes) {
  if (!sizes.length || sizes.some((size) => !size.bytes)) return UNKNOWN;
  return { bytes: sizes.reduce((total, size) => total + size.bytes, 0), about: sizes.some((size) => size.about) };
}

function listSize(rates, seconds, format) {
  const rate = format === 'best' ? rates[0] : rates.find((r) => r.height <= format) ?? rates.at(-1);
  return rate?.bits && Number.isFinite(seconds) ? { bytes: (rate.bits * seconds) / 8, about: true } : UNKNOWN;
}

let sizePort;

async function showSizes() {
  sizePort?.disconnect();
  sizePort = null;
  const shown = items;
  const format = $('format').value;
  const show = (item, size) => {
    if (items === shown && $('format').value === format) item.setSize(sizeText(size), sizeText(size) || '용량 모름');
  };
  for (const item of shown) item.setSize('', '용량 확인 중');

  // 페이지에서 찾은 파일
  for (const item of shown.filter((i) => i.request.referer)) {
    if (format === 'audio') show(item, UNKNOWN);
    else if (item.rates) item.length.then((seconds) => show(item, listSize(item.rates, seconds, format)));
    else fileSize(item.request.url).then((bytes) => show(item, { bytes }));
  }

  // 페이지나 글 주소는 yt-dlp에 묻는다. 창을 닫으면 연결이 끊겨 yt-dlp도 꺼진다
  // 창을 열 때마다 다시 물으면 X가 요청을 막을 수 있어 알아낸 용량은 크롬을 끌 때까지 기억한다
  const { sizes: known } = await chrome.storage.session.get({ sizes: {} });
  if (items !== shown || $('format').value !== format) return;
  const pages = shown.filter((item) => {
    const size = known[`${format} ${item.request.url}`];
    if (size) {
      show(item, size);
      item.setTime(size.seconds);
      if (size.title) item.setName(size.title);
    }
    return !size && !item.request.referer;
  });
  if (!pages.length) return;
  const answers = new Map(pages.map((item) => [item, []]));
  const port = sizePort = chrome.runtime.connectNative('com.byombyom.video_download');
  const showTotal = async (item) => {
    const sizes = await Promise.all(answers.get(item));
    const title = item.request.all ? undefined : sizes[0]?.title;
    const size = { ...sum(sizes), seconds: sizes.reduce((total, { seconds }) => total + seconds, 0), title };
    show(item, size);
    item.setTime(size.seconds);
    if (title) item.setName(title);
    return size;
  };
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    for (const item of pages) if (!answers.get(item).length) show(item, UNKNOWN);
  });
  port.onMessage.addListener(async ({ type, value }) => {
    if (type === 'size') {
      const { page, one, parts: several } = JSON.parse(value);
      const parts = several?.length ? several : [one];
      const item = pages.length === 1 ? pages[0] : pages.find((i) => i.request.url === page);
      if (!item) return;
      answers.get(item).push(Promise.all([pageSeconds(one, parts[0]), ...parts.map(partSize)])
        .then(([seconds, ...sizes]) => ({ ...sum(sizes), seconds, title: one.title })));
      await showTotal(item);
      return;
    }
    // 영상이 여럿인 글은 다 물어본 뒤의 합계만 기억한다
    for (const item of pages) {
      const size = await showTotal(item);
      if (size.bytes) known[`${format} ${item.request.url}`] = size;
    }
    chrome.storage.session.set({ sizes: known });
  });
  port.postMessage({ cmd: 'sizes', urls: pages.map((i) => i.request.url), all: pages[0].request.all, format });
}

// 받는 중인 영상과 기록

// 목록을 새로 그릴 때 그림이 깜박이지 않게 한 번 만든 것을 다시 쓴다
const jobThumbs = {};

function jobRow({ id, file, title, seconds, thumbs, request, state, error }) {
  const thumb = jobThumbs[id] ??= thumbnail(thumbs, request.referer && request.url);
  thumb.dataset.time = timeText(seconds);
  const remove = () => send('remove', { id });
  if (state === 'done') {
    return row(thumb, title, '',
      ['보기', () => send('open', { file, play: true }), '파일 열기'],
      ['폴더', () => send('open', { file }), '파일이 있는 폴더 열기'],
      ['✕', remove, '기록에서 지우기']);
  }
  if (state === 'error') {
    const note = ERRORS.find(([pattern]) => pattern.test(error))?.[1] ?? error;
    const li = row(thumb, title, note,
      ['다시 받기', () => send('retry', { id }), 'yt-dlp를 업데이트하고 다시 받기'],
      ['✕', remove, '지우기']);
    li.title = error;
    li.querySelector('.note').classList.add('bad');
    return li;
  }
  const li = row(thumb, title, '', ['취소', once(remove)]);
  const bar = document.createElement('progress');
  bar.max = 100;
  li.children[1].append(bar);
  return li;
}

let drawn;

// 누르는 사이에 단추가 새로 그려지면 클릭이 사라져, 진행률은 글자와 막대만 바꾼다
function showJobs(jobs) {
  const active = jobs.filter((job) => job.state !== 'done');
  const done = jobs.filter((job) => job.state === 'done');
  const list = JSON.stringify(jobs.map(({ id, state, title, seconds }) => [id, state, title, seconds]));
  if (list !== drawn) {
    $('jobs').replaceChildren(...active.map(jobRow));
    $('done').replaceChildren(...done.map(jobRow));
    $('history').hidden = !done.length;
  }
  drawn = list;
  active.forEach(({ state, percent, size }, i) => {
    if (state !== 'run') return;
    const li = $('jobs').children[i];
    li.querySelector('.note').textContent = [percent ? `${percent}%` : '준비하는 중', size].filter(Boolean).join(' · ');
    li.querySelector('progress').value = percent;
  });
}

function showFolder(folder) {
  $('folder').textContent = folder ? folder.split('\\').filter(Boolean).pop() : '다운로드';
  $('folder').title = folder ?? '';
}

function showUpdate(state) {
  $('update').hidden = !state;
  $('update').disabled = state === 'running';
  $('update').textContent = { running: '업데이트 중', failed: '다시 업데이트' }[state] ?? '업데이트';
}

async function open() {
  const { jobs, updateState } = await chrome.storage.session.get({ jobs: [], updateState: '' });
  // 폴더의 파일이 새 버전으로 바뀌었으면 확장을 다시 불러온다. 받는 중에 하면 다운로드가 끊긴다
  const { version } = await fetch('manifest.json').then((r) => r.json());
  if (version !== chrome.runtime.getManifest().version && !jobs.some((job) => job.state === 'run')) return chrome.runtime.reload();

  showJobs(jobs);
  showFolder((await chrome.storage.local.get('folder')).folder);
  showUpdate(updateState);
  chrome.storage.session.onChanged.addListener((changed) => {
    if (changed.jobs) showJobs(changed.jobs.newValue);
    if (changed.updateState) showUpdate(changed.updateState.newValue);
  });
  chrome.storage.local.onChanged.addListener(({ folder }) => folder && showFolder(folder.newValue));
  send('opened');
  showVideos();
}

$('refresh').addEventListener('click', showVideos);
$('format').addEventListener('change', showSizes);
$('update').addEventListener('click', () => send('update'));
$('choose').addEventListener('click', () => send('choose'));
$('clear').addEventListener('click', () => send('clear'));
$('open').addEventListener('click', () => send('open'));
open();
