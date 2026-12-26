// SPDX-License-Identifier: AGPL-3.0-only
// Adapted from sogud/mygo-cloudmusic (originally egoist/mygo-cloudmusic).
// See THIRD_PARTY_NOTICES.md for the source revision and scope of the port.
// MyGo Music supplies host and fetch; this module has no Node dependencies.

const SITE = "https://music.163.com";
const EAPI = "https://interfacepc.music.163.com";
// Protocol key shared by the upstream client, not a user's credential.
const EAPI_KEY = "e82ckenh8dichen8";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
// Keep the HTTP User-Agent paired with the Windows desktop EAPI header and
// interfacepc host to avoid NetEase -460 risk-control rejections on playback.
const EAPI_CLIENT = {
  osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
  os: "pc",
  appver: "3.1.17.204416",
  versioncode: "140",
  resolution: "1920x1080",
  channel: "netease",
};
const EAPI_UA = `Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/91.0.4472.164 NeteaseMusicDesktop/${EAPI_CLIENT.appver}`;
const PAGE_SIZE = 30;
const PLAYLIST_LIMIT = 1000;
const PRIVATE_RADAR = "3136952023";
const COOKIE_NAMES = ["MUSIC_U", "__csrf", "NMTID"];

// MyGo 0.1.6 loads a module while holding the storage mutex. Host calls must
// happen inside an exported action, never during module initialization.
let session = null;
let epoch = 0;
let profileCheckedAt = 0;
let likedCache = null;
let likedRevision = 0;
const pendingStreams = new Map();
let discoveryCovers = null;
let heartState = null;
let pendingHeart = null;
let commentSnapshot = null;

// LX 音源实例缓存（id -> Promise<instance>）与曲目元数据缓存（供播放回退
// 组装 LX musicInfo，避免回退时再发一次详情请求）。二者均在模块内存储，
// 不涉及任何宿主调用，可在模块初始化阶段安全创建。
const lxInstances = new Map();
const trackMetaCache = new Map();
const TRACK_META_LIMIT = 2000;

function currentSession() {
  if (!session) session = host.storage.get("session") || { cookies: {}, profile: null };
  return session;
}

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function idOf(value) {
  const id = String(value);
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) {
    throw new Error("无效的网易云音乐 ID");
  }
  return id;
}

function pageOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function secureURL(value) {
  return typeof value === "string" ? value.replace(/^http:\/\//, "https://") : "";
}

// MyGo Music 0.1.20+ replaces {size} (including URL-encoded braces) with the
// pixels needed by each view. Ask NetEase's image CDN to resize before the
// download, instead of fetching and decoding an original for a small row.
function artworkURL(value) {
  const picture = secureURL(value);
  if (!picture) return "";
  try {
    const url = new URL(picture);
    if (url.protocol !== "https:" || !/^p\d+\.music\.126\.net$/.test(url.hostname) ||
        url.port || url.username || url.password) return picture;
    // Set just the resize parameter, preserving other query values and the
    // fragment. Audio and external image services keep their original URLs.
    url.searchParams.set("param", "{size}y{size}");
    return url.toString();
  } catch {
    return picture;
  }
}

function deviceID() {
  let id = host.storage.get("deviceId");
  if (!id) {
    // This is an install identifier, never a credential or encryption key.
    id = Array.from({ length: 52 }, () => Math.floor(Math.random() * 16).toString(16)).join("").toUpperCase();
    host.storage.set("deviceId", id);
  }
  return id;
}

function cookieHeader(cookies) {
  return COOKIE_NAMES.filter((key) => cookies[key]).map((key) => `${key}=${cookies[key]}`).join("; ");
}

function acceptCookies(response, cookies) {
  // moejs supplies getSetCookie(): do not split a combined header on commas,
  // because an Expires attribute itself contains a comma.
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(";", 1)[0];
    const separator = pair.indexOf("=");
    const name = pair.slice(0, separator).trim();
    if (separator < 1 || !COOKIE_NAMES.includes(name)) continue;
    const value = pair.slice(separator + 1);
    const maxAge = /;\s*max-age\s*=\s*(-?\d+)/i.exec(line);
    const expires = /;\s*expires\s*=\s*([^;]+)/i.exec(line);
    const expired = maxAge ? Number(maxAge[1]) <= 0 : expires && Date.parse(expires[1]) <= Date.now();
    if (!value || expired) delete cookies[name];
    else cookies[name] = value;
  }
}

function persistSession() {
  if (session.cookies.MUSIC_U) host.storage.set("session", session);
  else host.storage.remove("session");
}

function clearSession() {
  epoch++;
  session = { cookies: {}, profile: null };
  profileCheckedAt = 0;
  likedCache = null;
  pendingStreams.clear();
  heartState = null;
  pendingHeart = null;
  host.storage.remove("session");
}

function acceptResponseCookies(response, activeSession) {
  const wasSignedIn = !!activeSession.cookies.MUSIC_U;
  acceptCookies(response, activeSession.cookies);
  if (activeSession === session) {
    if (wasSignedIn && !activeSession.cookies.MUSIC_U) {
      clearSession();
      throw fail("signIn", "网易云登录状态已失效，请重新登录");
    }
    persistSession();
  }
}

async function request(path, params = {}, options = {}) {
  const activeSession = options.session || currentSession();
  const startedEpoch = epoch;
  let url;
  const headers = { "User-Agent": UA, Referer: `${SITE}/` };
  const init = { headers, redirect: "error" };
  if (options.eapi) {
    const now = Date.now();
    const header = {
      ...EAPI_CLIENT,
      deviceId: deviceID(),
      mobilename: "",
      buildver: String(Math.floor(now / 1000)),
      requestId: `${now}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`,
      __csrf: "",
      ...activeSession.cookies,
    };
    const text = JSON.stringify({ ...params, header, e_r: false });
    const digest = host.crypto.md5(`nobody${path}use${text}md5forencrypt`);
    const encrypted = host.crypto.aesEcbEncrypt(EAPI_KEY, `${path}-36cd479b6b5-${text}-36cd479b6b5-${digest}`);
    url = EAPI + path.replace(/^\/api\//, "/eapi/");
    init.method = "POST";
    init.body = `params=${encrypted.toUpperCase()}`;
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    headers["User-Agent"] = EAPI_UA;
    headers.Cookie = Object.keys(header).map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(header[key])}`).join("; ");
  } else {
    url = SITE + path;
    if (options.form !== undefined) {
      init.method = "POST";
      init.body = options.form;
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    } else {
      const query = new URLSearchParams(params).toString();
      if (query) url += `?${query}`;
    }
    const cookie = cookieHeader(activeSession.cookies);
    if (cookie) headers.Cookie = cookie;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  init.signal = controller.signal;
  let response, body;
  try {
    response = await fetch(url, init);
    if (!response.ok) {
      const error = new Error(`网易云请求失败（HTTP ${response.status}）`);
      error.httpStatus = response.status;
      throw error;
    }
    body = await response.json();
  } catch (error) {
    if (controller.signal.aborted) throw new Error("网易云请求超时，请稍后重试");
    // Never put response bodies, request headers or login cookies in errors.
    if (response && !response.ok) throw error;
    if (response) throw new Error("网易云返回的响应无法解析，请稍后重试");
    throw new Error("无法读取网易云音乐，请检查网络及系统代理后重试");
  } finally {
    clearTimeout(timer);
  }
  if (startedEpoch !== epoch) throw new Error("账号状态已改变，请重试");
  if (!body || typeof body !== "object") throw new Error("网易云返回了无效数据");
  const code = Number(body.code);
  const allowed = options.codes || [200];
  if (!allowed.includes(code)) {
    // Content access can be forbidden while the account is still signed in.
    if (code === 401 && options.keepSession) {
      acceptResponseCookies(response, activeSession);
      throw fail("unavailable", "当前账号无权访问该内容");
    }
    if ([301, 302, 401].includes(code)) {
      if (activeSession === session) clearSession();
      throw fail("signIn", "请重新登录网易云音乐");
    }
    if (code === 460 || code === -460) {
      // A refused response can still renew NMTID. Keep the server's cookie
      // update for the same device/account retry, including session expiry.
      acceptResponseCookies(response, activeSession);
      const error = new Error(`网易云暂时拒绝了请求（${code}），请稍后重试`);
      error.neteaseCode = code;
      throw error;
    }
    if (code === 405) throw new Error("网易云暂时限制了请求，请稍后再试");
    throw new Error(`网易云接口返回错误（${Number.isFinite(code) ? code : "未知"}）`);
  }
  acceptResponseCookies(response, activeSession);
  return body;
}

const eapi = (path, params, options = {}) => request(path, params, { ...options, eapi: true });

function toArtist(artist = {}) {
  return { id: String(artist.id || ""), name: artist.name || "", imageUrl: artworkURL(artist.img1v1Url || artist.picUrl) };
}

function toAlbum(album = {}) {
  const date = Number(album.publishTime);
  return {
    id: String(album.id || ""), name: album.name || "", imageUrl: artworkURL(album.picUrl),
    artists: (album.artists || (album.artist ? [album.artist] : [])).map(toArtist),
    released: date > 0 ? new Date(date).toISOString().slice(0, 10) : "",
  };
}

function toTrack(track) {
  const privilege = track.privilege;
  const restricted = privilege ? privilege.st < 0 || privilege.pl <= 0 : track.fee === 1 || track.fee === 4;
  const record = {
    id: String(track.id), name: track.name || "",
    artists: (track.ar || track.artists || []).map(toArtist),
    album: toAlbum(track.al || track.album), duration: track.dt || track.duration || 0,
    url: `${SITE}/song?id=${track.id}`,
    // 配了 LX 回退时受限歌曲仍然可点：网易云拒绝播放后再交给 LX 音源。
    unavailable: restricted && !lxFallbackActive(),
  };
  cacheTrackMeta(record);
  return record;
}

function rememberTrackMeta(meta) {
  if (!meta || !/^\d+$/.test(String(meta.id))) return;
  trackMetaCache.set(String(meta.id), meta);
  while (trackMetaCache.size > TRACK_META_LIMIT) {
    trackMetaCache.delete(trackMetaCache.keys().next().value);
  }
}

function cacheTrackMeta(track) {
  const artists = (track.artists || []).map((artist) => artist.name).filter(Boolean);
  rememberTrackMeta({
    id: String(track.id),
    name: track.name || "",
    singer: artists.join("、"),
    artist: artists.join("/"),
    albumName: track.album?.name || "",
    albumId: Number(track.album?.id) || 0,
    duration: Number(track.duration) || 0,
    img: track.album?.imageUrl || "",
  });
}

function toPlaylist(playlist) {
  return {
    id: String(playlist.id), name: playlist.name || "",
    imageUrl: artworkURL(playlist.coverImgUrl || playlist.picUrl),
    description: playlist.description || "", owner: playlist.creator?.nickname || "",
    trackCount: playlist.trackCount || 0, saved: !!playlist.subscribed,
    fixed: Number(playlist.specialType) === 5,
    mine: !!session?.profile && String(playlist.creator?.userId) === session.profile.id,
  };
}

function toShow(show) {
  return {
    id: String(show.id), name: show.name || "", imageUrl: artworkURL(show.picUrl),
    description: show.desc || "", publisher: show.dj?.nickname || "",
    episodeCount: show.programCount || 0, subscribed: !!show.subed,
  };
}

function toEpisode(program, show) {
  const programID = idOf(program.id);
  const audioID = program.mainSong?.id ? idOf(program.mainSong.id) : null;
  const published = new Date(Number(program.createTime));
  return {
    // Keep the program ID for comments and the audio ID for playback. Missing
    // audio stays visible so the host's next offset still counts this episode.
    id: `program:${programID}${audioID ? ":" + audioID : ""}`,
    name: program.name || "", showId: String(show.id),
    artists: show.dj?.nickname ? [{ id: "", name: show.dj.nickname }] : [],
    album: { id: "", name: show.name || "", imageUrl: artworkURL(program.coverUrl || show.picUrl) },
    duration: program.duration || program.mainSong?.duration || 0,
    description: program.description || "",
    published: published.getTime() > 0 ? published.toISOString().slice(0, 10) : "",
    url: `${SITE}/program?id=${programID}`, unavailable: !audioID,
  };
}

function trackIdentity(value) {
  const match = /^program:(\d+)(?::(\d+))?$/.exec(String(value));
  if (match) {
    const program = idOf(match[1]);
    return { program, audio: match[2] ? idOf(match[2]) : null, thread: `A_DJ_1_${program}` };
  }
  const audio = idOf(value);
  return { audio, thread: `R_SO_4_${audio}` };
}

function toComment(comment) {
  const quote = (comment.beReplied || []).map(reply =>
    `${reply.user?.nickname || ""}：${reply.content || ""}`).join("\n");
  return {
    id: String(comment.commentId), author: comment.user?.nickname || "",
    avatarUrl: artworkURL(comment.user?.avatarUrl),
    text: (comment.content || "") + (quote ? `\n\n回复：${quote}` : ""),
    time: comment.time || 0, likes: comment.likedCount || 0, liked: !!comment.liked,
  };
}

async function songDetails(ids, originals = [], options = {}) {
  if (!ids.length) return [];
  const batches = [];
  for (let offset = 0; offset < ids.length; offset += 400) {
    batches.push(ids.slice(offset, offset + 400));
  }
  const results = await Promise.all(batches.map(async (batch) => {
    const data = await eapi("/api/v3/song/detail", { c: JSON.stringify(batch.map((id) => ({ id: Number(idOf(id)) }))) }, options);
    const privileges = new Map((data.privileges || []).map((p) => [String(p.id), p]));
    return (data.songs || []).map((song) => ({ ...song, privilege: privileges.get(String(song.id)) || song.privilege }));
  }));
  const byID = new Map(results.flat().map((song) => [String(song.id), song]));
  const fallback = new Map(originals.map((song) => [String(song.id), song]));
  // MyGo advances offset by the number of returned tracks. Keep a slot for
  // every requested ID, including songs removed from the detail response.
  return ids.map((id) => byID.get(String(id)) || {
    ...(fallback.get(String(id)) || { id, name: "歌曲暂不可用" }),
    privilege: { st: -1, pl: 0 },
  });
}

async function profileFor(activeSession) {
  const data = await request("/api/nuser/account/get", {}, { session: activeSession });
  const profile = activeSession.cookies.MUSIC_U ? data.profile : null;
  return profile ? { id: String(profile.userId), name: profile.nickname, imageUrl: artworkURL(profile.avatarUrl) } : null;
}

export async function account() {
  const activeSession = currentSession();
  if (!activeSession.cookies.MUSIC_U) return null;
  if (activeSession.profile && Date.now() - profileCheckedAt < 60000) return activeSession.profile;
  try {
    const profile = await profileFor(activeSession);
    // A QR login can finish without another epoch change. Do not apply the
    // previous account's profile or sign-out to that newly accepted session.
    if (activeSession !== session) throw new Error("账号状态已改变，请重试");
    if (!profile) { clearSession(); return null; }
    activeSession.profile = profile;
    profileCheckedAt = Date.now();
    persistSession();
    return profile;
  } catch (error) {
    if (error.code === "signIn") return null;
    throw error;
  }
}

async function requireAccount() {
  const profile = await account();
  if (!profile) throw fail("signIn", "请先扫码登录网易云音乐");
  return profile;
}

export async function signIn() {
  const startedEpoch = ++epoch;
  const pending = { cookies: {}, profile: null };
  host.signInPrompt({ text: "正在生成网易云音乐登录二维码…" });
  const key = await eapi("/api/login/qrcode/unikey", { type: 3 }, { session: pending });
  if (!key.unikey) throw new Error("网易云未返回登录二维码，请稍后重试");
  const qr = `${SITE}/login?codekey=${encodeURIComponent(key.unikey)}`;
  host.signInPrompt({ qr, text: "请用网易云音乐手机 App 扫码，并在手机上确认登录" });
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline && startedEpoch === epoch) {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    if (startedEpoch !== epoch) break;
    const result = await eapi("/api/login/qrcode/client/login", { key: key.unikey, type: 3 }, {
      session: pending, codes: [800, 801, 802, 803],
    });
    if (result.code === 800) throw new Error("二维码已过期，请重新点击登录");
    if (result.code === 802) host.signInPrompt({ qr, text: "已扫码，请在手机上确认登录" });
    if (result.code === 803) {
      if (!pending.cookies.MUSIC_U) throw new Error("网易云未返回有效会话，请重新扫码登录");
      pending.profile = await profileFor(pending);
      if (!pending.profile) throw new Error("无法读取已登录账号，请重新扫码");
      if (startedEpoch !== epoch) break;
      session = pending;
      // Reject requests started against the previous account during QR login.
      epoch++;
      pendingStreams.clear();
      heartState = null;
      pendingHeart = null;
      profileCheckedAt = Date.now();
      likedCache = null;
      persistSession();
      host.signInPrompt({ text: "登录成功" });
      return pending.profile;
    }
  }
  throw new Error("登录已取消或超时，请重新点击登录");
}

export function signOut() {
  // Forget this plugin's session. Do not affect other NetEase clients.
  clearSession();
}

export async function search({ query, kind = "tracks", offset = 0 }) {
  const types = {
    tracks: [1, "songs", "songCount", toTrack], albums: [10, "albums", "albumCount", toAlbum],
    artists: [100, "artists", "artistCount", toArtist], playlists: [1000, "playlists", "playlistCount", toPlaylist],
    shows: [1009, "djRadios", "djRadiosCount", toShow],
  };
  const type = types[kind];
  if (!type) throw fail("unsupported", "支持歌曲、专辑、歌手、歌单和播客搜索");
  const text = String(query || "").trim();
  if (!text) return { [kind]: [], more: false };
  offset = pageOffset(offset);
  const data = await request("/api/cloudsearch/pc", { s: text, type: type[0], limit: PAGE_SIZE, offset, total: "true" });
  const result = data.result || {};
  const items = result[type[1]] || [];
  const records = kind === "tracks" ? await songDetails(items.map((song) => song.id), items) : items;
  return { [kind]: records.map(type[3]), more: items.length > 0 && offset + items.length < (result[type[2]] || 0) };
}

async function discoveryPlaylists() {
  const data = await request("/api/personalized/playlist", { limit: 24 });
  const playlists = (data.result || []).map(toPlaylist);
  // Decorative artwork for navigation, not a preview of private recommendations.
  discoveryCovers = playlists.map(item => item.imageUrl).filter(Boolean);
  return playlists;
}

function discoveryCover(index) {
  return discoveryCovers?.length ? discoveryCovers[index % discoveryCovers.length] : "";
}

async function discoverySection() {
  try {
    return { title: "推荐歌单", playlists: await discoveryPlaylists() };
  } catch (error) {
    // Authentication failures still reach the host's sign-in flow. Optional
    // recommendations and cover art must not hide the navigation or radio.
    if (error.code === "signIn") throw error;
    return {
      title: "推荐歌单", empty: "推荐歌单暂时无法加载，点击「查看全部」重试；其他入口仍可使用。",
      morePage: "discovery",
    };
  }
}

export async function home() {
  const recommendations = await discoverySection();
  const sections = [
    { title: "我的音乐", links: [
      { title: "最近一周", subtitle: "听歌排行", page: "record:week" },
      { title: "所有时间", subtitle: "听歌排行", page: "record:all" },
      { title: "音乐云盘", subtitle: "我的云盘歌曲", page: "cloud:0" },
    ] },
    { title: "为你推荐", links: [
      { title: "每日推荐", subtitle: "每天更新，为你推荐好音乐", page: "daily", imageUrl: discoveryCover(0) },
      { title: "私人雷达", subtitle: "发现属于你的音乐", page: "radar", imageUrl: discoveryCover(1) },
      { title: "个性化歌单", subtitle: "网易云为你推荐的歌单", page: "recommendations", imageUrl: discoveryCover(2) },
    ] },
    { title: "私人漫游", stations: stationList() },
    recommendations,
  ];
  // 只有用户配置或导入过 LX 音源时才在首页展示入口，避免干扰普通用户。
  // 设置里有链接但还没导入时，这里顺手补导入并刷新首页卡片。
  await lxEnsureSynced();
  const lxSection = lxHomeSection();
  if (lxSection) sections.push(lxSection);
  return { title: "发现音乐", subtitle: "网易云音乐 · 发现喜欢的音乐", sections };
}

export async function browse({ page }) {
  if (page === "lx") {
    await lxEnsureSynced();
    return lxPage();
  }
  if (typeof page === "string") {
    const detail = /^lx:(attempt|source|error):(\d+)$/.exec(page);
    if (detail) {
      const index = Number(detail[2]);
      if (detail[1] === "attempt") return lxAttemptPage(index);
      if (detail[1] === "source") return lxSourcePage(index);
      return lxErrorPage(index);
    }
  }
  if (/^cloud:\d+$/.test(page)) {
    await requireAccount();
    const offset = pageOffset(Number(page.slice(6)));
    const data = await request("/api/v1/cloud/get", { limit: PAGE_SIZE, offset }, { keepSession: true });
    if (!Array.isArray(data.data)) throw new Error("网易云未返回有效的云盘列表");
    const tracks = data.data.map(item => {
      // Private cloud songs may not exist in the public detail catalogue.
      const song = item.simpleSong || {};
      const track = toTrack({ ...song, id: item.songId, name: item.songName || song.name });
      if (!song.privilege) track.unavailable = false; // Stream still enforces access/trial checks.
      return track;
    });
    if (data.hasMore && !tracks.length) throw new Error("网易云未返回完整的云盘列表");
    return { title: "音乐云盘", sections: [{ tracks, empty: "云盘暂无歌曲", morePage: data.hasMore ? `cloud:${offset + tracks.length}` : "" }] };
  }
  if (page === "record:week" || page === "record:all") {
    const profile = await requireAccount();
    const week = page === "record:week";
    const data = await request("/api/v1/play/record", { uid: profile.id, type: week ? 1 : 0 }, { keepSession: true });
    const entries = data[week ? "weekData" : "allData"];
    if (!Array.isArray(entries)) throw new Error("网易云未返回有效的听歌排行");
    return { title: week ? "最近一周 · 听歌排行" : "所有时间 · 听歌排行", sections: [{ tracks: entries.filter(item => item.song?.id).map(item => toTrack(item.song)), empty: "暂无听歌记录" }] };
  }
  if (page === "discovery") {
    return { title: "推荐歌单", sections: [{ playlists: await discoveryPlaylists(), empty: "暂时没有推荐歌单" }] };
  }
  if (page === "radar") {
    // NetEase's dynamic playlist is selected for the signed-in listener.
    // Never label its anonymous response as someone's personal radar.
    await requireAccount();
    const radar = await playlist({ id: PRIVATE_RADAR });
    return { title: "私人雷达", subtitle: radar.name, sections: [{ tracks: radar.tracks }] };
  }
  if (page === "daily") {
    await requireAccount();
    const data = await request("/api/v3/discovery/recommend/songs");
    const songs = data.data?.dailySongs || [];
    return { title: "每日推荐", sections: [{ tracks: (await songDetails(songs.map(song => song.id), songs)).map(toTrack) }] };
  }
  if (page === "recommendations") {
    await requireAccount();
    const data = await request("/api/v1/discovery/recommend/resource");
    return { title: "个性化歌单", sections: [{ playlists: (data.recommend || []).map(toPlaylist) }] };
  }
  if (page !== "charts") throw fail("unsupported", "没有这个页面");
  const data = await request("/api/toplist/detail");
  return { title: "排行榜", sections: [{ playlists: (data.list || []).map(toPlaylist) }] };
}

export async function playlists() {
  const activeSession = currentSession();
  const generation = epoch;
  const profile = await account();
  if (!profile) return [];
  checkAccountSession(activeSession, generation);
  // Return all pages instead of silently dropping subscriptions after 200.
  const result = [];
  for (let offset = 0; ; offset += 200) {
    const data = await request("/api/user/playlist", { uid: profile.id, limit: 200, offset }, {
      session: activeSession, keepSession: true,
    });
    checkAccountSession(activeSession, generation);
    const items = data.playlist || [];
    result.push(...items.map(toPlaylist));
    if (!data.more || items.length < 200) return result;
    if (offset >= 1800) throw new Error("账号歌单超过首版支持的 2000 个，暂时无法完整加载");
  }
}

export async function playlist({ id }) {
  const data = await request("/api/v6/playlist/detail", { id: idOf(id), n: PLAYLIST_LIMIT });
  if (!data.playlist) throw fail("unavailable", "歌单不存在或当前账号无权访问");
  const source = data.playlist;
  const ids = (source.trackIds || source.tracks || []).slice(0, PLAYLIST_LIMIT).map((track) => track.id);
  const result = toPlaylist(source);
  result.tracks = (await songDetails(ids, source.tracks || [])).map(toTrack);
  if (source.trackCount > PLAYLIST_LIMIT) {
    result.description += `\n本版本载入前 ${PLAYLIST_LIMIT} 首（歌单共 ${source.trackCount} 首）。`;
  }
  return result;
}

// Some subscription responses ignore offset. Recover via a larger prefix,
// but only claim completeness when the server explicitly ends the list.
async function completeShowPrefix(previousSize, limit) {
  for (;;) {
    const data = await request("/api/djradio/get/subed", { limit, offset: 0, total: "true" }, { keepSession: true });
    if (!Array.isArray(data.djRadios)) throw new Error("网易云未返回有效的播客订阅列表");
    const unique = new Map(data.djRadios.map(item => [String(item.id), { ...toShow(item), subscribed: true }]));
    if (data.hasMore === false) return [...unique.values()];
    if (unique.size <= previousSize || limit >= 2000) throw new Error("网易云未返回完整的播客订阅列表，请稍后重试");
    previousSize = unique.size;
    limit = Math.min(2000, limit * 2);
  }
}

export async function shows() {
  await requireAccount();
  const result = new Map();
  let duplicatePages = 0;
  for (let offset = 0; offset < 2000;) {
    const data = await request("/api/djradio/get/subed", { limit: 100, offset, total: "true" }, { keepSession: true });
    const items = data.djRadios || [];
    const previousSize = result.size;
    for (const item of items) result.set(String(item.id), { ...toShow(item), subscribed: true });
    if (!data.hasMore) return [...result.values()];
    // A changing subscription list can overlap a page. Advance by the raw
    // count once, then recover via a bounded prefix if offset stays stuck.
    duplicatePages = result.size === previousSize ? duplicatePages + 1 : 0;
    if (!items.length || duplicatePages > 1) {
      return completeShowPrefix(result.size, Math.min(2000, Math.max(200, offset * 2)));
    }
    offset += items.length;
  }
  throw new Error("播客订阅超过本版本支持的 2000 个，暂时无法完整加载");
}

export async function show({ id, offset = 0 }) {
  id = idOf(id);
  offset = pageOffset(offset);
  const [detail, programs] = await Promise.all([
    request("/api/djradio/v2/get", { id }, { keepSession: true }),
    request("/api/dj/program/byradio", { radioId: id, limit: PAGE_SIZE, offset, asc: "false" }, { keepSession: true }),
  ]);
  if (!detail.data || String(detail.data.id) !== id) throw fail("unavailable", "播客不存在或当前账号无权访问");
  return {
    show: toShow(detail.data),
    episodes: (programs.programs || []).map(program => toEpisode(program, detail.data)),
    more: !!programs.more,
  };
}

export async function album({ id }) {
  const data = await request(`/api/v1/album/${idOf(id)}`);
  if (!data.album) throw fail("unavailable", "专辑不可用");
  return { album: toAlbum(data.album), tracks: (await songDetails((data.songs || []).map((song) => song.id), data.songs || [])).map(toTrack) };
}

async function artistAlbums(id) {
  // The host has no artist-album pagination action. Collect every page here,
  // advancing by raw page length so overlapping albums do not shift offsets.
  const albums = new Map();
  for (let offset = 0; offset < 10000;) {
    const data = await request(`/api/artist/albums/${id}`, { limit: PAGE_SIZE, offset });
    const items = data.hotAlbums || [];
    const previousSize = albums.size;
    for (const item of items) albums.set(String(item.id), toAlbum(item));
    if (!data.more) return [...albums.values()];
    if (!items.length || albums.size === previousSize) {
      throw new Error("网易云未返回完整的歌手专辑列表，请稍后重试");
    }
    offset += items.length;
  }
  throw new Error("歌手专辑过多，暂时无法完整加载");
}

export async function artist({ id }) {
  id = idOf(id);
  const [detail, albums] = await Promise.all([
    request(`/api/v1/artist/${id}`), artistAlbums(id),
  ]);
  if (!detail.artist) throw fail("unavailable", "歌手不可用");
  return {
    artist: toArtist(detail.artist), albums,
    tracks: (await songDetails((detail.hotSongs || []).map((song) => song.id), detail.hotSongs || [])).map(toTrack),
  };
}

async function likedIDs() {
  const activeSession = currentSession();
  const generation = epoch;
  const profile = await requireAccount();
  checkAccountSession(activeSession, generation);
  if (likedCache && likedCache.uid === profile.id && Date.now() - likedCache.at < 60000) return likedCache.ids;
  const revision = likedRevision;
  const data = await eapi("/api/song/like/get", { uid: profile.id }, { session: activeSession, keepSession: true });
  checkAccountSession(activeSession, generation);
  if (revision !== likedRevision) throw new Error("喜欢状态已更新，请重试");
  const ids = (data.ids || []).map(String);
  likedCache = { uid: profile.id, ids, at: Date.now() };
  return ids;
}

export async function liked({ offset = 0 }) {
  offset = pageOffset(offset);
  const ids = await likedIDs();
  return { tracks: (await songDetails(ids.slice(offset, offset + PAGE_SIZE))).map(toTrack), more: offset + PAGE_SIZE < ids.length };
}

export async function isLiked({ ids }) {
  const identities = ids.map(id => ({ id, ...trackIdentity(id) }));
  const songs = identities.filter(item => !item.program);
  const result = Object.fromEntries(ids.map(id => [id, false]));
  // The host also asks about episode IDs. This read-only podcast integration
  // does not export likeEpisode and must not query song likes for episodes.
  if (!songs.length) return result;
  currentSession();
  if (!session.cookies.MUSIC_U) return result;
  const liked = new Set(await likedIDs());
  for (const item of songs) result[item.id] = liked.has(item.audio);
  return result;
}

export async function like({ id, on }) {
  const identity = trackIdentity(id);
  if (identity.program) throw fail("unsupported", "暂不支持喜欢或取消喜欢播客节目");
  const activeSession = currentSession();
  const generation = epoch;
  await requireAccount();
  checkAccountSession(activeSession, generation);
  await eapi("/api/radio/like", { alg: "itembased", trackId: identity.audio, like: String(!!on), time: "3" }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  likedRevision++;
  likedCache = null;
}

function checkAccountSession(activeSession, generation) {
  if (generation !== epoch || activeSession !== session) {
    throw new Error("账号状态已改变，请重试");
  }
}

async function submitPlaylistTracks(op, id, ids, activeSession, generation) {
  checkAccountSession(activeSession, generation);
  const form = new URLSearchParams({ op, pid: id, imme: "true", trackIds: JSON.stringify(ids.map(Number)) });
  if (activeSession.cookies.__csrf) form.set("csrf_token", activeSession.cookies.__csrf);
  try {
    const data = await request("/api/playlist/manipulate/tracks", {}, {
      session: activeSession, form: form.toString(), keepSession: true, codes: [200, 502],
    });
    checkAccountSession(activeSession, generation);
    return data;
  } catch (error) {
    // Preserve signIn so the host can offer login; a content 401 keeps session.
    error.message = `${op === "add" ? "添加到歌单" : "移出歌单"}失败：${error.message}`;
    throw error;
  }
}

async function playlistTrackIDs(id, activeSession, generation) {
  checkAccountSession(activeSession, generation);
  const data = await request("/api/v6/playlist/detail", { id, n: PLAYLIST_LIMIT }, {
    session: activeSession, keepSession: true,
  });
  checkAccountSession(activeSession, generation);
  const source = data.playlist;
  if (String(source?.id) !== id || !Array.isArray(source.trackIds) || source.trackIds.length < source.trackCount) {
    throw new Error("无法确认歌单的完整歌曲列表，请刷新后重试");
  }
  return new Set(source.trackIds.map(track => String(track.id)));
}

async function manipulatePlaylistTracks(op, id, trackIds) {
  const pid = String(Number(idOf(id)));
  if (trackIds == null) trackIds = [];
  if (!Array.isArray(trackIds)) throw new Error("无效的歌曲列表");
  const ids = [...new Set(trackIds.map(value => {
    const identity = trackIdentity(value);
    if (identity.program) throw fail("unsupported", "暂不支持将播客节目添加到歌曲歌单或从中移除");
    return String(Number(identity.audio));
  }))];
  if (!ids.length) return;
  const activeSession = currentSession();
  const generation = epoch;
  await requireAccount();
  checkAccountSession(activeSession, generation);
  let data = await submitPlaylistTracks(op, pid, ids, activeSession, generation);
  if (op === "add" && Number(data.code) === 502) {
    // A duplicate rejects the whole batch. Only retry songs proved absent;
    // never treat an unexplained 502 or a concurrent edit as successful.
    const present = await playlistTrackIDs(pid, activeSession, generation);
    const missing = ids.filter(trackID => !present.has(trackID));
    if (!missing.length) {
      throw fail("duplicate", ids.length === 1 ? "这首歌已经在这个歌单里了" : "这些歌曲已经在这个歌单里了");
    }
    if (missing.length < ids.length) {
      data = await submitPlaylistTracks(op, pid, missing, activeSession, generation);
    }
  }
  if (Number(data.code) !== 200) {
    throw new Error(`${op === "add" ? "添加到歌单" : "移出歌单"}未完成（${data.code}），请刷新歌单后重试`);
  }
  likedCache = null;
}

export async function addToPlaylist({ id, trackIds }) {
  await manipulatePlaylistTracks("add", id, trackIds);
}

export async function removeFromPlaylist({ id, trackIds }) {
  await manipulatePlaylistTracks("del", id, trackIds);
}

export async function comments({ trackId, offset = 0 }) {
  const identity = trackIdentity(trackId);
  offset = pageOffset(offset);
  const activeSession = currentSession();
  if (!commentSnapshot || commentSnapshot.thread !== identity.thread ||
      commentSnapshot.session !== activeSession || commentSnapshot.epoch !== epoch || offset === 0) {
    const capturedEpoch = epoch;
    let hot;
    try {
      hot = await request(`/api/v1/resource/hotcomments/${identity.thread}`, {
        rid: identity.program || identity.audio, limit: 20, offset: 0, beforeTime: 0,
      }, { session: activeSession, keepSession: true });
    } catch (error) {
      // The optional hot block must not hide chronological comments during an outage.
      // Keep auth errors and rate limits visible.
      if (capturedEpoch !== epoch || activeSession !== session ||
          !(error.httpStatus >= 500 && error.httpStatus < 600)) throw error;
      hot = {};
    }
    if (capturedEpoch !== epoch || activeSession !== session) throw new Error("账号状态已改变，请重试");
    const items = (hot.hotComments || []).slice().sort((a, b) => (b.likedCount || 0) - (a.likedCount || 0)).slice(0, 20);
    const unique = new Map(items.map(item => [String(item.commentId), item]));
    commentSnapshot = { thread: identity.thread, session: activeSession, epoch, items: [...unique.values()], seen: new Set(unique.keys()), cursor: 0, more: true, total: 0 };
  }
  const state = commentSnapshot;
  // Host offsets count displayed comments, not raw chronological records.
  // Retain both cursors so overlap with hot comments never skips a record.
  const pending = (state.pending || Promise.resolve()).catch(() => {}).then(async () => {
    let stagnantPages = 0;
    for (let pages = 0; state.items.length < offset + PAGE_SIZE && state.more; pages++) {
      if (pages >= 50) throw new Error("评论分页过多，请重新打开评论后重试");
      const data = await request(`/api/v1/resource/comments/${identity.thread}`, {
        limit: PAGE_SIZE, offset: state.cursor,
      }, { session: activeSession, keepSession: true });
      if (!Array.isArray(data.comments) || (data.more && !data.comments.length)) throw new Error("网易云未返回完整的评论列表");
      const previousSize = state.items.length;
      for (const item of data.comments) {
        const id = String(item.commentId);
        if (!state.seen.has(id)) { state.seen.add(id); state.items.push(item); }
      }
      stagnantPages = state.items.length === previousSize ? stagnantPages + 1 : 0;
      if (data.more && stagnantPages >= 2) throw new Error("网易云未返回完整的评论列表，请稍后重试");
      state.cursor += data.comments.length;
      state.more = !!data.more;
      state.total = data.total || state.items.length;
    }
  });
  state.pending = pending;
  try { await pending; }
  finally { if (state.pending === pending) state.pending = null; }
  if (state.session !== session || state.epoch !== epoch) throw new Error("账号状态已改变，请重试");
  return { comments: state.items.slice(offset, offset + PAGE_SIZE).map(toComment), total: state.total, more: offset + PAGE_SIZE < state.items.length || state.more };
}

// Word-timed lyrics (yrc) are served only by the desktop endpoint, and only
// to a signed-in listener: each line carries the span it is sung over, and
// each word, a character for CJK, its own. The web endpoint never carries
// them. A yrc row reads [start, length](start, length, 0)word…, times in
// milliseconds.
function parseYRC(text) {
  const lines = [];
  for (const row of String(text || "").split(/\r?\n/)) {
    const line = /^\[(\d+),(\d+)\](.*)$/.exec(row);
    if (!line) continue;
    const marks = [];
    const pattern = /\((\d+),(\d+),[^)]*\)/g;
    for (let mark; (mark = pattern.exec(line[3])); ) {
      marks.push({ at: mark.index, after: pattern.lastIndex, start: Number(mark[1]), end: Number(mark[1]) + Number(mark[2]) });
    }
    const words = marks
      .map((mark, i) => ({ start: mark.start, end: mark.end, text: line[3].slice(mark.after, marks[i + 1]?.at) }))
      .filter((word) => word.text);
    if (words.length) {
      lines.push({ start: Number(line[1]), end: Number(line[1]) + Number(line[2]), text: words.map((word) => word.text).join(""), words });
    }
  }
  return lines;
}

// A word-timed translation arrives as plain timed lines of its own; the one
// nearest to a line's start, within half a second, is that line's translation.
function alignTranslations(lines, timed) {
  const byTime = [];
  for (const row of String(timed || "").split(/\r?\n/)) {
    const text = row.replace(/\[\d+:\d+(?:\.\d+)?\]/g, "").trim();
    const pattern = /\[(\d+):(\d+)(?:\.(\d+))?\]/g;
    for (let match; (match = pattern.exec(row)); ) {
      byTime.push({ start: Number(match[1]) * 60000 + Number(match[2]) * 1000 + Number((match[3] || "").padEnd(3, "0").slice(0, 3)), text });
    }
  }
  for (const line of lines) {
    const nearest = byTime
      .filter((item) => Math.abs(item.start - line.start) <= 500)
      .sort((a, b) => Math.abs(a.start - line.start) - Math.abs(b.start - line.start))[0];
    if (nearest?.text) line.translation = nearest.text;
  }
  return lines;
}

// What a desktop lyric answer becomes: word-timed lines when it has yrc, with
// the word-timed translation preferred and the line-wise one as the stand-in,
// and plain LRC otherwise.
function lyricAnswer(desktop, translation) {
  const lrc = desktop.lrc?.lyric || "";
  const lines = parseYRC(desktop.yrc?.lyric);
  if (!lines.length) return { lrc, translation };
  return { lines: alignTranslations(lines, desktop.ytlrc?.lyric || translation), lrc, translation };
}

export async function lyrics({ id }) {
  const identity = trackIdentity(id);
  if (identity.program) return { lrc: "", translation: "" };
  const activeSession = currentSession();
  const generation = epoch;
  const params = { id: identity.audio, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0 };
  const options = { session: activeSession, keepSession: true };
  const checkSession = () => {
    if (activeSession !== session || generation !== epoch) throw new Error("账号状态已改变，请重试");
  };
  const fromDesktop = async (translation = "") => {
    const desktop = await eapi("/api/song/lyric/v1", params, options);
    checkSession();
    return lyricAnswer(desktop, desktop.tlyric?.lyric || translation);
  };
  // Prefer word timing when signed in, but retain web lyrics if the desktop
  // service fails. Authentication and account changes must still propagate.
  let desktopAnswer, desktopError;
  if (activeSession.cookies.MUSIC_U) {
    try {
      desktopAnswer = await fromDesktop();
      if (desktopAnswer.lines || desktopAnswer.lrc.trim()) return desktopAnswer;
    } catch (error) {
      if (error.code === "signIn") throw error;
      checkSession();
      desktopError = error;
    }
  }
  const data = await request("/api/song/lyric", { id: identity.audio, lv: 1, tv: -1 }, options);
  checkSession();
  const lrc = data.lrc?.lyric || "";
  const translation = data.tlyric?.lyric || desktopAnswer?.translation || "";
  if (lrc.trim()) return { lrc, translation };
  // Carry the web translation into the desktop fallback, even when the web
  // response has no original lyrics. Do not retry a failed desktop lookup.
  if (desktopError) throw desktopError;
  if (!desktopAnswer) return fromDesktop(translation);
  return { lrc: "", translation };
}

export async function stream({ id, quality = "high" }) {
  id = trackIdentity(id).audio;
  if (!id) throw fail("unavailable", "该播客节目没有可播放的音频");
  const generation = epoch;
  const key = `${generation}:${id}:${quality}`;
  const pending = pendingStreams.get(key) || loadStream(id, quality, generation);
  pendingStreams.set(key, pending);
  try {
    const result = await pending;
    // Every waiter must recheck after resuming, including shared requests.
    if (generation !== epoch) throw new Error("账号状态已改变，请重试");
    return result;
  }
  finally { if (pendingStreams.get(key) === pending) pendingStreams.delete(key); }
}

async function loadStream(id, quality, generation) {
  const startedAt = Date.now();
  try {
    return await nativeStream(id, quality, generation);
  } catch (error) {
    // Only permission/region refusals and NetEase's own playback refusals may
    // fall back. Network failures, sign-in errors and unsupported formats keep
    // their own diagnostics. When no LX source is configured the original
    // error is rethrown unchanged.
    if (!lxFallbackAllowed(error)) throw error;
    const fallback = await lxTryFallback(id, quality, error, startedAt);
    if (!fallback) throw error;
    return fallback;
  }
}

function lxFallbackAllowed(error) {
  if (!error) return false;
  if (error.code === "unavailable") return true;
  return [460, -460].includes(error.neteaseCode);
}

async function nativeStream(id, quality, generation) {
  const level = { standard: "standard", high: "exhigh", lossless: "lossless" }[quality] || "exhigh";
  let data;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (generation !== epoch) throw new Error("账号状态已改变，请重试");
    try {
      data = await eapi("/api/song/enhance/player/url/v1", {
        ids: JSON.stringify([Number(id)]), level, encodeType: level === "lossless" ? "flac" : "mp3",
      });
      break;
    } catch (error) {
      if (![460, -460].includes(error.neteaseCode)) throw error;
      if (attempt === 1) {
        const refused = new Error(`[${error.neteaseCode}] 网易云仍拒绝播放请求，请稍后再试，并在官方客户端确认该歌曲可正常播放`);
        refused.neteaseCode = error.neteaseCode;
        throw refused;
      }
      // One delayed retry of this read only, with the same device/account and
      // quality. Never retry account mutations or turn permission failures
      // into a different source, a preview, or a lower-quality success.
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  const audio = (data.data || []).find((item) => String(item.id) === id);
  if (!audio || !audio.url || (audio.code !== undefined && audio.code !== 200) || audio.freeTrialInfo != null) {
    throw fail("unavailable", "当前账号无完整播放权限，或歌曲在当前地区不可用");
  }
  const url = new URL(secureURL(audio.url));
  if (url.protocol !== "https:" || !/^(?:[a-z0-9-]+\.)*music\.126\.net$/i.test(url.hostname)) {
    throw fail("unavailable", "网易云返回了不支持的音频地址");
  }
  const type = String(audio.type || "mp3").toLowerCase();
  if (!["mp3", "flac", "ogg", "m4a", "mp4", "aac"].includes(type)) throw fail("unavailable", "该歌曲的音频格式暂不支持");
  return {
    url: url.toString(), type, size: audio.size || 0, bitRate: audio.br || 0,
    quality: ["lossless", "hires"].includes(audio.level) ? "lossless" : audio.level === "standard" ? "standard" : "high",
    gain: audio.gain || 0, peak: audio.peak || 0,
    headers: { "User-Agent": UA, Referer: `${SITE}/` },
  };
}

// ---------------------------------------------------------------------------
// LX 音源（LX Music 自定义音源）导入与播放回退
//
// 用户在插件设置中粘贴脚本链接或脚本全文后，插件在本地沙箱里执行脚本、
// 读取它声明的 sources，并在网易云拿不到可用播放地址时改用该音源获取
// 播放地址。网易云正常取流路径完全不经过这里。
// ---------------------------------------------------------------------------

const LX_STATE_KEY = "lxSourceState";
const LX_SCRIPT_LIMIT = 2 * 1024 * 1024;
const LX_FETCH_TIMEOUT = 15000;
const LX_SYNC_BUDGET = 25000;
const LX_INIT_TIMEOUT = 10000;
const LX_ATTEMPT_TIMEOUT = 20000;
const LX_FALLBACK_BUDGET = 25000;
const LX_STREAM_DEADLINE = 28000;
const LX_ATTEMPT_HISTORY = 12;
const LX_QUALITY_ORDER = ["flac24bit", "flac", "320k", "128k"];
// 自动补同步（首页、LX 页面、首次回退）的等待上限，比宿主 30 秒的调用上限短。
const LX_ENSURE_BUDGET = 12000;
// 最近一次自动补同步的链接列表与时间：同一组链接一分钟内只尝试一次，
// 避免链接一直失败时每次打开页面都要等下载超时。
let lxEnsureAttempt = { key: "", at: 0 };

// 宿主在部分版本里没有设置读写接口，缺省时一律按空字符串处理。
function settingValue(key) {
  try {
    if (typeof host.setting === "function") {
      const value = host.setting(key);
      return value === undefined || value === null ? "" : String(value);
    }
  } catch {
    // 读取设置失败不影响网易云本身的播放与浏览。
  }
  return "";
}

function lxSplitUrls(value) {
  const seen = new Set();
  const urls = [];
  for (const piece of String(value || "").split(/[\s,，;；]+/)) {
    const url = piece.trim();
    if (!url || seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

function lxSettings() {
  const urls = lxSplitUrls(settingValue("lxSourceUrls"));
  const quality = settingValue("lxQuality");
  return {
    urls,
    hasCode: !!settingValue("lxSourceCode").trim(),
    enabled: settingValue("lxFallbackMode") !== "off",
    quality: ["standard", "high", "lossless"].includes(quality) ? quality : "",
  };
}

function lxAttemptsOf(state) {
  if (!Array.isArray(state.attempts)) return [];
  return state.attempts.filter((entry) => entry && typeof entry === "object" && Number(entry.at) > 0).map((entry) => ({
    at: Number(entry.at) || 0,
    trackId: String(entry.trackId || ""),
    trackName: String(entry.trackName || ""),
    quality: String(entry.quality || ""),
    ok: !!entry.ok,
    usedSource: String(entry.usedSource || ""),
    usedQuality: String(entry.usedQuality || ""),
    nativeReason: String(entry.nativeReason || ""),
    failures: Array.isArray(entry.failures)
      ? entry.failures.filter((item) => item && typeof item === "object").map((item) => ({
        name: String(item.name || ""), reason: String(item.reason || ""),
      }))
      : [],
  }));
}

function lxState() {
  const stored = host.storage.get(LX_STATE_KEY);
  const state = stored && typeof stored === "object" ? stored : {};
  const items = Array.isArray(state.items)
    ? state.items.filter((item) => item && typeof item === "object" && typeof item.script === "string" &&
        typeof item.id === "string" && item.id)
    : [];
  const errors = Array.isArray(state.errors)
    ? state.errors.filter((entry) => entry && typeof entry === "object").map((entry) => ({
      url: String(entry.url || ""), at: Number(entry.at) || 0, message: String(entry.message || ""),
    }))
    : [];
  return { version: 1, items, errors, attempts: lxAttemptsOf(state) };
}

function lxSaveState(state) {
  // 回退按导入顺序尝试音源；每次保存都按导入时间排序，链接列表增删后顺序仍然稳定。
  const items = state.items.slice().sort((left, right) =>
    (Number(left.importedAt) || 0) - (Number(right.importedAt) || 0));
  host.storage.set(LX_STATE_KEY, {
    version: 1,
    items,
    errors: state.errors,
    attempts: (state.attempts || []).slice(0, LX_ATTEMPT_HISTORY),
  });
}

// 记录一次回退结果（成功或失败），供「发现音乐 → LX 音源」页面查看。
// 写存储失败不能影响播放本身。
function lxRememberAttempt(entry) {
  try {
    const state = lxState();
    state.attempts = [entry, ...state.attempts].slice(0, LX_ATTEMPT_HISTORY);
    lxSaveState(state);
  } catch (error) {
    console.warn(`[lx] 记录回退结果失败：${lxRedact(error?.message || "未知错误")}`);
  }
}

// 是否启用了 LX 回退（开着回退且至少配置或导入了一个音源）。受限歌曲在
// 启用回退时不再标记为不可播放，否则宿主根本不会调用 stream，也就没有回退
// 的机会。结果缓存两秒，避免列表里每首歌都去读一遍设置和存储。
let lxActiveCache = { at: 0, value: false };
function lxFallbackActive() {
  if (Date.now() - lxActiveCache.at < 2000) return lxActiveCache.value;
  const settings = lxSettings();
  const value = settings.enabled &&
    (settings.urls.length > 0 || settings.hasCode || lxState().items.length > 0);
  lxActiveCache = { at: Date.now(), value };
  return value;
}

// 日志里永远只保留主机名，脚本地址与播放地址都可能带有一次性凭据。
function lxRedact(text) {
  return String(text ?? "").replace(/https?:\/\/[^\s"'<>）)，。；]+/g, (matched) => {
    try {
      return `${new URL(matched).origin}/…`;
    } catch {
      return "[link]";
    }
  });
}

function lxParseScriptInfo(script) {
  const head = String(script || "").slice(0, 8192);
  const block = /\/\*[\s\S]*?\*\//.exec(head);
  const header = block ? block[0] : "";
  const read = (tag) => {
    const match = new RegExp(`@${tag}[ \\t]+([^\\r\\n*]*)`).exec(header);
    return match ? match[1].trim() : "";
  };
  return {
    name: read("name"),
    description: read("description"),
    version: read("version"),
    author: read("author"),
    homepage: read("homepage"),
  };
}

// --- 与宿主无关的字节/编码工具：LX 脚本的 utils.buffer 依赖它们 --------------

function lxUtf8Encode(text) {
  const bytes = [];
  const value = String(text ?? "");
  for (let index = 0; index < value.length; index++) {
    let code = value.codePointAt(index);
    if (code > 0xffff) index++;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

function lxUtf8Decode(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length;) {
    const first = bytes[index];
    let code, size;
    if (first < 0x80) { code = first; size = 1; }
    else if ((first & 0xe0) === 0xc0) { code = first & 0x1f; size = 2; }
    else if ((first & 0xf0) === 0xe0) { code = first & 0x0f; size = 3; }
    else if ((first & 0xf8) === 0xf0) { code = first & 0x07; size = 4; }
    else { out += "\ufffd"; index++; continue; }
    if (index + size > bytes.length) { out += "\ufffd"; break; }
    let valid = true;
    for (let offset = 1; offset < size; offset++) {
      const next = bytes[index + offset];
      if ((next & 0xc0) !== 0x80) { valid = false; break; }
      code = (code << 6) | (next & 0x3f);
    }
    if (!valid || code > 0x10ffff) { out += "\ufffd"; index++; continue; }
    out += String.fromCodePoint(code);
    index += size;
  }
  return out;
}

const LX_BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function lxBase64Encode(bytes) {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index];
    const second = index + 1 < bytes.length ? bytes[index + 1] : undefined;
    const third = index + 2 < bytes.length ? bytes[index + 2] : undefined;
    out += LX_BASE64[first >> 2];
    out += LX_BASE64[((first & 0x03) << 4) | ((second || 0) >> 4)];
    out += second === undefined ? "=" : LX_BASE64[((second & 0x0f) << 2) | ((third || 0) >> 6)];
    out += third === undefined ? "=" : LX_BASE64[third & 0x3f];
  }
  return out;
}

function lxBase64Decode(text) {
  const clean = String(text || "").replace(/[^A-Za-z0-9+/]/g, "");
  const bytes = [];
  let buffer = 0;
  let bits = 0;
  for (const character of clean) {
    buffer = (buffer << 6) | LX_BASE64.indexOf(character);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
      buffer &= (1 << bits) - 1;
    }
  }
  return Uint8Array.from(bytes);
}

function lxBytesToHex(bytes) {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

function lxHexToBytes(text) {
  const clean = String(text || "").replace(/[^0-9a-fA-F]/g, "");
  const bytes = new Uint8Array(Math.floor(clean.length / 2));
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = parseInt(clean.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function lxBinaryString(bytes) {
  let out = "";
  for (const byte of bytes) out += String.fromCharCode(byte);
  return out;
}

function lxNormalizeEncoding(encoding) {
  const name = String(encoding || "utf8").toLowerCase();
  if (["utf8", "utf-8"].includes(name)) return "utf8";
  if (name === "base64") return "base64";
  if (name === "hex") return "hex";
  if (["binary", "latin1"].includes(name)) return "binary";
  throw new Error(`不支持的编码：${encoding}`);
}

function lxBytesOf(value) {
  if (value && typeof value === "object") {
    if (value.bytes instanceof Uint8Array) return value.bytes;
    if (value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return Uint8Array.from(value, (byte) => Number(byte) & 0xff);
    if (typeof value.length === "number") {
      const bytes = new Uint8Array(Number(value.length) || 0);
      for (let index = 0; index < bytes.length; index++) bytes[index] = Number(value[index]) & 0xff;
      return bytes;
    }
  }
  return lxUtf8Encode(typeof value === "string" ? value : String(value ?? ""));
}

function lxBytesToString(bytes, encoding) {
  switch (lxNormalizeEncoding(encoding)) {
    case "utf8": return lxUtf8Decode(bytes);
    case "base64": return lxBase64Encode(bytes);
    case "hex": return lxBytesToHex(bytes);
    default: return lxBinaryString(bytes);
  }
}

function lxMakeBuffer(bytes) {
  return {
    bytes,
    length: bytes.length,
    byteLength: bytes.length,
    toString(encoding) { return lxBytesToString(bytes, encoding); },
  };
}

function lxBufferFrom(value, encoding) {
  const format = lxNormalizeEncoding(encoding);
  if (format === "base64") return lxMakeBuffer(lxBase64Decode(typeof value === "string" ? value : lxBinaryString(lxBytesOf(value))));
  if (format === "hex") return lxMakeBuffer(lxHexToBytes(typeof value === "string" ? value : lxBinaryString(lxBytesOf(value))));
  if (format === "binary") {
    const text = typeof value === "string" ? value : lxBinaryString(lxBytesOf(value));
    return lxMakeBuffer(Uint8Array.from(text, (character) => character.charCodeAt(0) & 0xff));
  }
  return lxMakeBuffer(typeof value === "string" ? lxUtf8Encode(value) : lxBytesOf(value));
}

function lxBufToString(value, format) {
  return lxBytesToString(lxBytesOf(value), format);
}

function lxMd5(value) {
  const text = typeof value === "string" ? value : lxUtf8Decode(lxBytesOf(value));
  return host.crypto.md5(text);
}

function lxRandomBytes(size) {
  const length = Number.isFinite(Number(size)) && Number(size) > 0 ? Math.floor(Number(size)) : 0;
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index++) bytes[index] = Math.floor(Math.random() * 256);
  return lxMakeBuffer(bytes);
}

function lxAesEncrypt(buffer, mode, key, iv) {
  const normalized = String(mode || "").toLowerCase();
  if (!/^aes-(128|192|256)-(cb-)?ecb$/.test(normalized)) {
    throw new Error(`LX 音源调用了不支持的加密模式（${mode || "未知"}），本插件仅支持 AES-ECB`);
  }
  if (!host.crypto || typeof host.crypto.aesEcbEncrypt !== "function") {
    throw new Error("当前宿主不支持 AES 加密，无法执行该 LX 音源");
  }
  const raw = host.crypto.aesEcbEncrypt(String(key), lxBytesToString(lxBytesOf(buffer), "utf8"));
  const bytes = /^[0-9a-fA-F]+$/.test(raw) ? lxHexToBytes(raw) : lxBase64Decode(raw);
  if (!bytes.length) throw new Error("宿主返回的加密结果为空");
  return lxMakeBuffer(bytes);
}

const lxUtils = {
  buffer: { from: lxBufferFrom },
  crypto: {
    md5: lxMd5, randomBytes: lxRandomBytes, aesEncrypt: lxAesEncrypt,
    rsaEncrypt() { throw new Error("本插件不支持 RSA 加密（LX 音源调用了 crypto.rsaEncrypt）"); },
  },
  zlib: {
    inflate() { throw new Error("本插件不支持 zlib（LX 音源调用了 zlib.inflate）"); },
    deflate() { throw new Error("本插件不支持 zlib（LX 音源调用了 zlib.deflate）"); },
  },
};

// --- lx.request ------------------------------------------------------------

function lxHeadersOf(response) {
  const result = {};
  const headers = response && response.headers;
  if (!headers) return result;
  try {
    if (typeof headers.forEach === "function") {
      headers.forEach((value, key) => { result[String(key).toLowerCase()] = value; });
    }
  } catch {
    // 无法遍历的响应头按空对象处理，脚本仍可通过 statusCode/body 判断结果。
  }
  try {
    if (typeof headers.getSetCookie === "function") {
      const cookies = headers.getSetCookie();
      if (Array.isArray(cookies) && cookies.length) result["set-cookie"] = cookies;
    }
  } catch {
    // 同上。
  }
  return result;
}

function lxRequest(rawUrl, options, callback) {
  const opts = options && typeof options === "object" ? options : {};
  const done = typeof callback === "function" ? callback : () => {};
  let settled = false;
  let timer;
  const controller = new AbortController();
  const finish = (error, response) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    try {
      done(error, response);
    } catch (thrown) {
      console.warn(`[lx] 音源回调执行出错：${lxRedact(thrown?.message || "未知错误")}`);
    }
  };
  const cancel = () => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    controller.abort();
  };
  const requested = Number(opts.timeout);
  const timeout = Math.min(Number.isFinite(requested) && requested > 0 ? requested : 60000, 60000);
  timer = setTimeout(() => {
    controller.abort();
    finish(new Error("LX 音源请求超时"));
  }, timeout);
  let target;
  try {
    target = new URL(String(rawUrl));
  } catch {
    finish(new Error("LX 音源请求的地址无效"));
    return cancel;
  }
  if (!/^https?:$/.test(target.protocol)) {
    finish(new Error("LX 音源只能请求 http 或 https 地址"));
    return cancel;
  }
  const init = {
    method: String(opts.method || "GET").toUpperCase(),
    headers: { ...(opts.headers && typeof opts.headers === "object" ? opts.headers : {}) },
    signal: controller.signal,
    redirect: "follow",
  };
  const headerKey = (name) => Object.keys(init.headers).find((key) => key.toLowerCase() === name.toLowerCase());
  if (opts.form !== undefined && opts.form !== null && typeof opts.form === "object") {
    const form = new URLSearchParams();
    for (const [key, value] of Object.entries(opts.form)) {
      if (value !== undefined && value !== null) form.set(key, String(value));
    }
    init.body = form.toString();
    if (!headerKey("content-type")) init.headers["Content-Type"] = "application/x-www-form-urlencoded";
    if (!opts.method) init.method = "POST";
  } else if (opts.formData !== undefined && opts.formData !== null && typeof opts.formData === "object") {
    if (typeof FormData !== "function") {
      finish(new Error("当前环境不支持 formData 请求"));
      return cancel;
    }
    const form = new FormData();
    for (const [key, value] of Object.entries(opts.formData)) {
      if (value === undefined || value === null) continue;
      form.append(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    }
    init.body = form;
  } else if (opts.body !== undefined && opts.body !== null) {
    init.body = typeof opts.body === "string" ? opts.body : lxBytesToString(lxBytesOf(opts.body), "utf8");
    if (/^\s*[[{]/.test(init.body) && !headerKey("content-type")) init.headers["Content-Type"] = "application/json";
  }
  fetch(target.toString(), init).then(async (response) => {
    let text = "";
    try {
      if (typeof response.text === "function") text = await response.text();
      else text = JSON.stringify(await response.json());
    } catch {
      text = "";
    }
    if (settled) return;
    let body = text;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    finish(null, {
      statusCode: Number(response.status) || 0,
      statusMessage: String(response.statusText || ""),
      headers: lxHeadersOf(response),
      bytes: lxUtf8Encode(text).length,
      raw: { toString: () => text },
      body,
    });
  }).catch((error) => {
    finish(new Error(lxRedact(`LX 音源网络请求失败：${error?.message || "未知错误"}`)));
  });
  return cancel;
}

// --- 沙箱 ----------------------------------------------------------------

function lxScriptConsole() {
  const write = (warn) => (...args) => {
    // 只打印字符串与简单值，避免把脚本手里的完整响应或凭据打进日志。
    const text = args.map((arg) => {
      if (typeof arg === "string") return arg;
      if (arg === null || arg === undefined) return String(arg);
      if (typeof arg === "object") return "[object]";
      return String(arg);
    }).join(" ");
    const line = `[lx] ${lxRedact(text)}`;
    if (warn) console.warn(line);
    else console.log(line);
  };
  const log = write(false);
  const warn = write(true);
  const group = (...args) => { if (args.length) log(...args); };
  return {
    log, info: log, debug: log, warn, error: warn,
    // 有些脚本会调用浏览器控制台的其它方法（如 console.group 包一段日志），
    // 这里给出同名方法，避免脚本因为方法不存在而直接报错。
    group, groupCollapsed: group, groupEnd: () => {},
    table: log, dir: log, trace: warn,
    assert: (condition, ...args) => { if (!condition) warn("Assertion failed", ...args); },
    count: () => {}, countReset: () => {}, time: () => {}, timeLog: () => {}, timeEnd: () => {},
  };
}

function lxHostGlobals() {
  const read = (name) => (typeof globalThis[name] === "function" ? globalThis[name] : undefined);
  return {
    fetch: read("fetch"),
    setTimeout: read("setTimeout") || setTimeout,
    clearTimeout: read("clearTimeout") || clearTimeout,
    setInterval: read("setInterval") || setInterval,
    clearInterval: read("clearInterval") || clearInterval,
    URL: read("URL") || URL,
    URLSearchParams: read("URLSearchParams") || URLSearchParams,
    TextEncoder: read("TextEncoder"),
    TextDecoder: read("TextDecoder"),
    atob: read("atob") || ((text) => lxBinaryString(lxBase64Decode(text))),
    btoa: read("btoa") || ((text) => lxBase64Encode(lxBytesOf(String(text)))),
  };
}

function lxWaitInited(ready, ms) {
  let timer;
  return Promise.race([
    ready,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`LX 音源脚本在 ${Math.round(ms / 1000)} 秒内没有发送 inited 事件，可能不是 LX Music 自定义音源`));
      }, ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function lxNormalizeSources(rawSources) {
  const sources = {};
  if (!rawSources || typeof rawSources !== "object") return sources;
  for (const [key, value] of Object.entries(rawSources)) {
    if (!value || typeof value !== "object") continue;
    const id = String(key).toLowerCase();
    const actions = Array.isArray(value.actions) ? value.actions.map(String) : [];
    const qualitys = Array.isArray(value.qualitys) ? value.qualitys.map(String)
      : Array.isArray(value.qualities) ? value.qualities.map(String) : [];
    sources[id] = {
      name: String(value.name || id),
      type: String(value.type || "music"),
      actions,
      qualitys,
    };
  }
  return sources;
}

// 在独立沙箱里执行脚本并等待它发送 inited 事件。脚本拿不到真实的全局对象，
// 也无法通过 require 引入宿主模块。
const LX_SCRIPT_PARAMS = ["globalThis", "window", "self", "global", "lx", "module", "exports", "require",
  "console", "fetch", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "URL", "URLSearchParams",
  "TextEncoder", "TextDecoder", "atob", "btoa"];

async function lxBuildInstance(rawScript) {
  const script = String(rawScript ?? "");
  if (!script.trim()) throw new Error("LX 音源脚本内容为空");
  const info = lxParseScriptInfo(script);
  const handlers = { request: null };
  let inited = null;
  let markInited;
  const ready = new Promise((resolve) => { markInited = resolve; });
  const lx = {
    version: "2.0.0",
    env: "desktop",
    currentScriptInfo: { ...info, rawScript: script },
    EVENT_NAMES: { request: "request", inited: "inited", updateAlert: "updateAlert" },
    on(eventName, handler) {
      if (eventName === "request" && typeof handler === "function") handlers.request = handler;
      return Promise.resolve();
    },
    send(eventName, data) {
      if (eventName === "inited" && !inited) {
        inited = data && typeof data === "object" ? data : {};
        markInited(inited);
      }
      return Promise.resolve();
    },
    request: lxRequest,
    utils: lxUtils,
  };
  const globals = lxHostGlobals();
  const scriptConsole = lxScriptConsole();
  const scriptFetch = globals.fetch || ((...args) => fetch(...args));
  const sandbox = { lx, console: scriptConsole, fetch: scriptFetch };
  Object.assign(sandbox, { globalThis: sandbox, window: sandbox, self: sandbox, global: sandbox });
  const moduleObject = { exports: {} };
  const requireFn = (name) => {
    if (name === "lx") return lx;
    throw new Error(`LX 音源脚本不支持 require("${String(name)}")`);
  };
  const values = {
    globalThis: sandbox, window: sandbox, self: sandbox, global: sandbox, lx,
    module: moduleObject, exports: moduleObject.exports, require: requireFn, console: scriptConsole,
    fetch: scriptFetch, setTimeout: globals.setTimeout, clearTimeout: globals.clearTimeout,
    setInterval: globals.setInterval, clearInterval: globals.clearInterval,
    URL: globals.URL, URLSearchParams: globals.URLSearchParams,
    TextEncoder: globals.TextEncoder, TextDecoder: globals.TextDecoder,
    atob: globals.atob, btoa: globals.btoa,
  };
  // LX 音源脚本习惯用 `const { ... } = globalThis.lx`，但也有脚本直接
  // `const lx = globalThis.lx`：后者会与注入的 lx 形参重名而报语法错误。
  // 第一次按完整形参编译，失败后再去掉 lx 形参重试（脚本自己声明的 lx 仍然可用）。
  let factory, args, syntaxError;
  for (const skipLx of [false, true]) {
    const params = LX_SCRIPT_PARAMS.filter((name) => !skipLx || name !== "lx");
    try {
      factory = new Function(...params, script);
      args = params.map((name) => values[name]);
      break;
    } catch (error) {
      syntaxError = error;
    }
  }
  if (!factory) throw new Error(`LX 音源脚本语法错误：${syntaxError?.message || "未知错误"}`);
  try {
    factory.apply(sandbox, args);
  } catch (error) {
    throw new Error(`LX 音源脚本执行失败：${lxRedact(error?.message || "未知错误")}`);
  }
  await lxWaitInited(ready, LX_INIT_TIMEOUT);
  const sources = lxNormalizeSources(inited.sources);
  const keys = Object.keys(sources);
  if (!keys.length) throw new Error("LX 音源脚本没有声明任何音源（inited 事件的 sources 为空）");
  if (!keys.some((key) => sources[key].actions.includes("musicUrl"))) {
    throw new Error("LX 音源脚本没有声明音乐播放能力（缺少 musicUrl 动作）");
  }
  return {
    info,
    sources,
    async callMusicUrl(musicInfo, lyricQuality, source = "wy") {
      if (!handlers.request) throw new Error("LX 音源脚本没有注册 request 处理器");
      const result = await handlers.request({
        source: source || "wy",
        action: "musicUrl",
        info: { type: lyricQuality ?? null, musicInfo },
      });
      return lxUnwrapUrl(result);
    },
  };
}

function lxUnwrapUrl(value) {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && typeof value.url === "string") return value.url.trim();
  return "";
}

function lxInstanceFor(record) {
  const cached = lxInstances.get(record.id);
  if (cached) return cached;
  const pending = lxBuildInstance(record.script).catch((error) => {
    lxInstances.delete(record.id);
    throw error;
  });
  lxInstances.set(record.id, pending);
  return pending;
}

// --- 导入 ----------------------------------------------------------------

function lxNameFromUrl(url) {
  try {
    const parsed = new URL(url);
    const last = parsed.pathname.split("/").filter(Boolean).pop() || parsed.hostname;
    return last.replace(/\.js$/i, "") || parsed.hostname;
  } catch {
    return "未命名音源";
  }
}

async function lxDownloadScript(url, deadline) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("不是有效的脚本链接");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("只支持 http 或 https 链接");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("导入等待超时");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(LX_FETCH_TIMEOUT, remaining));
  let response, text;
  try {
    response = await fetch(parsed.toString(), {
      signal: controller.signal, redirect: "follow", headers: { "User-Agent": UA, Accept: "*/*" },
    });
    if (!response || !response.ok) throw new Error(`下载失败（HTTP ${response?.status ?? "未知"}）`);
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > LX_SCRIPT_LIMIT) throw new Error("脚本文件过大（超过 2MB）");
    text = typeof response.text === "function" ? await response.text() : JSON.stringify(await response.json());
  } catch (error) {
    if (controller.signal.aborted) throw new Error("下载脚本超时");
    // 不把脚本地址写进日志或错误信息，链接里可能带有一次性凭据。
    throw new Error(lxRedact(error?.message || "下载失败"));
  } finally {
    clearTimeout(timer);
  }
  const script = String(text ?? "");
  if (script.length > LX_SCRIPT_LIMIT) throw new Error("脚本文件过大（超过 2MB）");
  const type = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (type.includes("text/html") || /^\s*<(!doctype|html)/i.test(script)) {
    throw new Error("链接返回的是网页而不是音源脚本");
  }
  if (!script.trim()) throw new Error("下载到的脚本为空");
  return script;
}

async function lxCreateRecord({ id, origin, url, script }) {
  const instance = await lxBuildInstance(script);
  console.log(`[lx] 已导入音源 ${instance.info.name || lxNameFromUrl(url || "")}` +
    `${lxVersionText(instance.info.version)}（支持：${Object.keys(instance.sources).join("、")}）`);
  // 导入时已经跑过一次脚本，直接复用这个实例，播放回退时不再重复执行。
  lxInstances.set(id, Promise.resolve(instance));
  return {
    id,
    origin,
    url: url || "",
    name: instance.info.name || (url ? lxNameFromUrl(url) : "内联音源"),
    description: instance.info.description || "",
    version: instance.info.version || "",
    author: instance.info.author || "",
    homepage: instance.info.homepage || "",
    script,
    sources: instance.sources,
    importedAt: Date.now(),
  };
}

// 按链接列表同步 URL 音源记录：已在库中的链接直接复用，新链接下载并导入，
// 不再列出的链接记录被移除。失败的链接记入 state.errors 并汇总抛出。
async function lxSyncUrls(value, budget = LX_SYNC_BUDGET) {
  const urls = lxSplitUrls(value);
  const state = lxState();
  const existing = new Map(state.items.filter((item) => item.origin === "url").map((item) => [item.url, item]));
  const items = state.items.filter((item) => item.origin !== "url");
  const errors = state.errors.filter((entry) => entry.url === "inline");
  const deadline = Date.now() + budget;
  for (const url of urls) {
    const previous = existing.get(url);
    if (previous) {
      items.push(previous);
      continue;
    }
    const id = `url:${url}`;
    try {
      const script = await lxDownloadScript(url, deadline);
      lxInstances.delete(id);
      items.push(await lxCreateRecord({ id, origin: "url", url, script }));
    } catch (error) {
      errors.push({ url, at: Date.now(), message: String(error?.message || "导入失败") });
      console.warn(`[lx] 音源脚本导入失败：${lxRedact(error?.message || "未知错误")}`);
    }
  }
  state.items = items;
  state.errors = errors;
  lxSaveState(state);
  if (errors.some((entry) => entry.url !== "inline")) {
    const failed = errors.filter((entry) => entry.url !== "inline");
    throw new Error(`LX 音源导入失败（${failed.length} 个）：` +
      failed.map((entry) => `${entry.url}（${entry.message}）`).join("；"));
  }
}

async function lxImportInline(value) {
  const script = String(value ?? "");
  if (script.length > LX_SCRIPT_LIMIT) throw new Error("脚本文件过大（超过 2MB）");
  const state = lxState();
  const items = state.items.filter((item) => item.origin !== "inline");
  const errors = state.errors.filter((entry) => entry.url !== "inline");
  if (!script.trim()) {
    lxInstances.delete("inline");
    state.items = items;
    state.errors = errors;
    lxSaveState(state);
    return;
  }
  try {
    lxInstances.delete("inline");
    items.push(await lxCreateRecord({ id: "inline", origin: "inline", url: "", script }));
  } catch (error) {
    errors.push({ url: "inline", at: Date.now(), message: String(error?.message || "导入失败") });
    state.items = items;
    state.errors = errors;
    lxSaveState(state);
    throw new Error(`LX 音源脚本导入失败：${error?.message || "未知错误"}`);
  }
  state.items = items;
  state.errors = errors;
  lxSaveState(state);
}

// 设置里配置了链接但对应的音源还没导入时（宿主保存设置时不一定调用插件的
// setSetting，例如应用刚启动、插件还没跑起来），在这里补做一次导入。
// 首页、LX 页面和首次回退都会调用，同一组链接一分钟内只尝试一次。
async function lxEnsureSynced() {
  const urls = lxSplitUrls(settingValue("lxSourceUrls"));
  if (!urls.length) return;
  const have = new Set(lxState().items.filter((item) => item.origin === "url").map((item) => item.url));
  if (urls.every((url) => have.has(url))) return;
  const key = urls.join("\n");
  if (lxEnsureAttempt.key === key && Date.now() - lxEnsureAttempt.at < 60000) return;
  lxEnsureAttempt = { key, at: Date.now() };
  try {
    await lxSyncUrls(key, LX_ENSURE_BUDGET);
  } catch (error) {
    console.warn(`[lx] 自动同步音源失败：${lxRedact(error?.message || "未知错误")}`);
  }
  lxActiveCache = { at: 0, value: false };
}

export async function setSetting({ key, value } = {}) {
  // 设置一改，受限歌曲是否可点的判断也要跟着变。
  lxActiveCache = { at: 0, value: false };
  if (key === "lxSourceUrls") {
    // 下一次保存或改链接后允许立刻重新同步。
    lxEnsureAttempt = { key: "", at: 0 };
    return lxSyncUrls(value);
  }
  if (key === "lxSourceCode") return lxImportInline(value);
  // lxFallbackMode 与 lxQuality 只影响回退时的选择，保存后立即生效，无需额外处理。
  return undefined;
}

// --- 回退 ----------------------------------------------------------------

function lxUsableSource(record) {
  const sources = record.sources && typeof record.sources === "object" ? record.sources : {};
  const usable = (entry) => !!entry && Array.isArray(entry.actions) && entry.actions.includes("musicUrl") &&
    (!entry.type || entry.type === "music");
  if (usable(sources.wy)) return "wy";
  if (usable(sources.local)) return "local";
  return "";
}

function lxQualityChain(recordSource, source, requested) {
  const declared = (recordSource?.qualitys || []).map(String).filter(Boolean);
  // local 音源和没有声明音质的脚本由脚本自己决定返回什么，不指定 info.type。
  if (source === "local" || !declared.length) return [null];
  const preferred = {
    standard: ["128k"],
    high: ["320k", "128k"],
    lossless: ["flac", "flac24bit", "320k", "128k"],
  }[requested] || ["320k", "128k"];
  const chain = preferred.filter((quality) => declared.includes(quality));
  if (chain.length) return chain;
  const ordered = LX_QUALITY_ORDER.filter((quality) => declared.includes(quality));
  return ordered.length ? [ordered[0]] : [null];
}

function lxValidateUrl(value) {
  const text = String(value || "").trim();
  if (!text) throw new Error("没有返回播放地址");
  if (text.length > 2048) throw new Error("返回的播放地址过长");
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new Error("返回的播放地址无效");
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error("返回了不支持的播放协议");
  return parsed.toString();
}

function lxAudioType(url) {
  try {
    const match = /\.(flac|m4a|mp4|aac|ogg|mp3)$/i.exec(new URL(url).pathname);
    return match ? match[1].toLowerCase() : "mp3";
  } catch {
    return "mp3";
  }
}

function lxQualityLabel(lxQuality, requested) {
  const map = {
    "128k": "standard", standard: "standard",
    "320k": "high", high: "high",
    flac: "lossless", flac24bit: "lossless", lossless: "lossless",
  };
  return map[String(lxQuality || "").toLowerCase()] || requested || "high";
}

function lxWithTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("音源响应超时")), Math.max(1, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

function lxPlainImage(value) {
  const url = secureURL(value);
  if (!url) return "";
  try {
    const parsed = new URL(url);
    // 去掉主程序的 {size} 缩略图参数，第三方接口不认识这个模板。
    if (parsed.searchParams.get("param") === "{size}y{size}") {
      parsed.searchParams.delete("param");
      return parsed.toString();
    }
  } catch {
    // 保持原样即可。
  }
  return url;
}

function lxInterval(duration) {
  const total = Math.max(0, Math.round(Number(duration) / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function lxMetaFromSong(song) {
  if (!song || !song.id) return null;
  const artists = song.ar || song.artists || [];
  const album = song.al || song.album || {};
  // songDetails 为找不到的歌曲填占位记录，不能当作真实元数据。
  if (!artists.length && !album.name) return null;
  const names = artists.map((artist) => artist?.name).filter(Boolean);
  return {
    id: String(song.id),
    name: song.name || "",
    singer: names.join("、"),
    artist: names.join("/"),
    albumName: album.name || "",
    albumId: Number(album.id) || 0,
    duration: Number(song.dt || song.duration) || 0,
    img: secureURL(album.picUrl || ""),
  };
}

async function lxTrackMeta(id) {
  const cached = trackMetaCache.get(id);
  if (cached) return cached;
  try {
    const [song] = await songDetails([id]);
    const meta = lxMetaFromSong(song);
    if (meta) rememberTrackMeta(meta);
    return meta;
  } catch (error) {
    console.warn(`[lx] 读取歌曲信息失败：${id}：${lxRedact(error?.message || "未知错误")}`);
    return null;
  }
}

function lxBuildMusicInfo(id, meta) {
  const numeric = Number(id);
  const base = {
    source: "wy",
    songmid: numeric, id: numeric, musicId: numeric,
    name: "", singer: "", artist: "",
    albumName: "", albumId: 0,
    interval: "00:00", duration: 0, img: "",
    lrc: null, types: [], _types: {}, typeUrl: {},
  };
  if (!meta) return base;
  const duration = Number(meta.duration) || 0;
  return {
    ...base,
    name: meta.name || "",
    singer: meta.singer || "",
    artist: meta.artist || meta.singer || "",
    albumName: meta.albumName || "",
    albumId: Number(meta.albumId) || 0,
    interval: lxInterval(duration),
    duration,
    img: lxPlainImage(meta.img),
  };
}

async function lxRecordAttempt(record, source, chain, musicInfo, deadline) {
  const instance = await lxInstanceFor(record);
  const failures = [];
  for (const lxQuality of chain) {
    const remaining = deadline - Date.now();
    if (remaining <= 500) {
      failures.push("超过回退等待时限");
      break;
    }
    try {
      const value = await lxWithTimeout(instance.callMusicUrl(musicInfo, lxQuality, source),
        Math.min(LX_ATTEMPT_TIMEOUT, remaining));
      return { url: lxValidateUrl(value), lxQuality };
    } catch (error) {
      failures.push(`${lxQuality || "默认音质"} ${lxRedact(error?.message || "未知错误")}`);
    }
  }
  throw new Error(failures.join("；") || "没有可用音质");
}

// 网易云取流失败后改用 LX 音源。返回 null 表示本次没有任何可用音源，
// 调用方应原样抛出网易云的错误，而不是把配置问题伪装成播放失败。
async function lxTryFallback(id, quality, nativeError, startedAt) {
  const settings = lxSettings();
  if (!settings.enabled) return null;
  // 设置里有链接但还没导入过（宿主未触发 setSetting）时补一次同步。
  await lxEnsureSynced();
  const records = lxState().items;
  if (!records.length) return null;
  const deadline = Math.min(Date.now() + LX_FALLBACK_BUDGET, startedAt + LX_STREAM_DEADLINE);
  const meta = await lxTrackMeta(id);
  const musicInfo = lxBuildMusicInfo(id, meta);
  console.log(`[lx] 回退开始：${id}${meta?.name ? `「${meta.name}」` : ""}（网易云：${nativeError.message}）`);
  const requested = settings.quality || (["standard", "high", "lossless"].includes(quality) ? quality : "high");
  const failures = [];
  const attempt = {
    at: Date.now(), trackId: id, trackName: meta?.name || "", quality: requested,
    ok: false, usedSource: "", usedQuality: "", nativeReason: nativeError.message, failures,
  };
  for (const record of records) {
    const label = record.name || record.id;
    const source = lxUsableSource(record);
    if (!source) {
      const reason = "没有支持网易云音乐（wy/local）的 musicUrl 动作";
      failures.push({ name: label, reason });
      console.warn(`[lx] 跳过音源「${label}」：${reason}`);
      continue;
    }
    try {
      const chain = lxQualityChain(record.sources[source], source, requested);
      const picked = await lxRecordAttempt(record, source, chain, musicInfo, deadline);
      const type = lxAudioType(picked.url);
      attempt.ok = true;
      attempt.usedSource = label;
      attempt.usedQuality = picked.lxQuality || "";
      lxRememberAttempt(attempt);
      console.log(`[lx] 回退成功：${id} 使用音源「${label}」（${source} / ${picked.lxQuality || "自动"}）`);
      return {
        url: picked.url, type, size: 0, bitRate: 0,
        quality: lxQualityLabel(picked.lxQuality, requested),
        gain: 0, peak: 0, headers: {},
      };
    } catch (error) {
      const reason = lxRedact(error?.message || "未知错误");
      failures.push({ name: label, reason });
      console.warn(`[lx] 回退失败：${id} 音源「${label}」：${reason}`);
    }
  }
  lxRememberAttempt(attempt);
  const summary = failures.map((item) => `${item.name}：${item.reason}`).join("；");
  throw new Error(`LX 回退失败：${summary}。网易云：${nativeError.message}。` +
    "播放队列和进度未改变，可重试或更换音源；详情见「发现音乐 → LX 音源」。");
}

// --- 页面 ----------------------------------------------------------------

// 脚本的 @version 有的带 v 前缀（如 v5），统一成「 v5」的样子。
function lxVersionText(version) {
  const text = String(version || "").trim();
  if (!text) return "";
  return /^v/i.test(text) ? ` ${text}` : ` v${text}`;
}

function lxTimeText(at) {
  const date = new Date(Number(at) || 0);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function lxAttemptTitle(entry) {
  const track = entry.trackName || entry.trackId || "未知歌曲";
  if (entry.ok) {
    return `成功 · ${track}（${entry.usedSource}${entry.usedQuality ? ` · ${entry.usedQuality}` : ""}）`;
  }
  return `失败 · ${track}`;
}

function lxAttemptSubtitle(entry) {
  if (entry.ok) return `${lxTimeText(entry.at)} · 由 ${entry.usedSource} 提供播放地址`;
  // 卡片上只放第一条原因的头一段，完整内容在详情页里。
  const first = entry.failures[0];
  if (!first) return `${lxTimeText(entry.at)} · 没有可用音源`;
  const segments = String(first.reason).split("；").filter(Boolean);
  const more = entry.failures.length > 1 || segments.length > 1 ? "…" : "";
  return `${lxTimeText(entry.at)} · ${first.name}：${segments[0] || first.reason}${more}`;
}

function lxHomeSection() {
  const settings = lxSettings();
  const state = lxState();
  if (!settings.urls.length && !settings.hasCode && !state.items.length && !state.errors.length && !state.attempts.length) return null;
  const names = state.items.map((item) => item.name || item.id).join(" / ");
  const links = [{
    title: state.items.length ? `已导入 ${state.items.length} 个音源` : "尚未导入音源",
    subtitle: state.items.length ? names : (state.errors.length ? `${state.errors.length} 个音源导入失败` : "在插件设置中导入 LX 音源脚本"),
    page: "lx",
  }];
  // 首页直接显示最近一次回退的结果，成功或失败都不用进二级页就能看到。
  const last = state.attempts[0];
  if (last) {
    links.push({
      title: last.ok ? `上次回退成功：${last.trackName || last.trackId}` : `上次回退失败：${last.trackName || last.trackId}`,
      subtitle: lxAttemptSubtitle(last),
      page: "lx:attempt:0",
    });
  }
  return { title: "LX 音源", links };
}

function lxDescribeSource(record) {
  const parts = [];
  if (record.author) parts.push(record.author);
  const sources = Object.entries(record.sources || {}).map(([key, value]) => {
    const actions = Array.isArray(value.actions) ? value.actions : [];
    const name = value.name || key;
    return actions.includes("musicUrl") ? name : `${name}（不支持播放）`;
  });
  if (sources.length) parts.push(`支持：${sources.join("、")}`);
  parts.push(record.origin === "url" ? "来源：在线链接" : "来源：脚本全文");
  return parts.join(" · ");
}

function lxPage() {
  const state = lxState();
  const sections = [];
  if (!state.items.length && !state.errors.length) {
    sections.push({ title: "尚未导入音源" });
  }
  // 宿主只渲染 section 的标题和卡片，所以所有文字都放进链接卡片的
  // 标题/副标题，完整信息在各自的详情页里用 description 展示。
  if (state.items.length) {
    sections.push({
      title: `已导入音源（${state.items.length} 个）`,
      links: state.items.map((record, index) => ({
        title: `${record.name || record.id}${record.version ? ` · ${lxVersionText(record.version).trim()}` : ""}`,
        subtitle: lxDescribeSource(record),
        page: `lx:source:${index}`,
      })),
    });
  }
  if (state.errors.length) {
    sections.push({
      title: `导入失败（${state.errors.length} 个）`,
      links: state.errors.map((entry, index) => ({
        title: entry.url === "inline" ? "脚本全文" : entry.url,
        subtitle: `${lxTimeText(entry.at)} · ${entry.message}`,
        page: `lx:error:${index}`,
      })),
    });
  }
  if (state.attempts.length) {
    sections.push({
      title: `最近回退（${state.attempts.length} 条）`,
      links: state.attempts.map((entry, index) => ({
        title: lxAttemptTitle(entry),
        subtitle: lxAttemptSubtitle(entry),
        page: `lx:attempt:${index}`,
      })),
    });
  }
  const description = [
    "部分歌曲在网易云拿不到可用播放地址时，自动回退到已导入的 LX 音源。",
    "每次回退的结果记在「最近回退」，点开任意一条可看网易云和各个音源各自的失败原因。",
    "导入或更换音源：设置 → 插件 → 网易云音乐 → LX 音源脚本链接。",
  ];
  return {
    title: "LX 音源",
    subtitle: "自动回退与回退记录",
    description: description.join("\n"),
    sections,
  };
}

// 详情页只放文字：宿主对没有 section 的页面照样显示标题、副标题和 description。
function lxTextPage(title, subtitle, lines) {
  const description = lines.filter(Boolean).join("\n");
  return description
    ? { title, subtitle, description, sections: [] }
    : { title, subtitle, sections: [] };
}

function lxSourcePage(index) {
  const state = lxState();
  const record = state.items[index];
  if (!record) return lxTextPage("音源详情", "这条记录已不存在", []);
  const lines = [
    `名称：${record.name || record.id}`,
    record.version ? `版本：${record.version}` : "",
    record.author ? `作者：${record.author}` : "",
    record.homepage ? `主页：${record.homepage}` : "",
    record.description ? `说明：${record.description}` : "",
    `来源：${record.origin === "url" ? (record.url || "在线链接") : "脚本全文"}`,
  ];
  for (const [key, value] of Object.entries(record.sources || {})) {
    const actions = Array.isArray(value.actions) ? value.actions : [];
    const qualitys = Array.isArray(value.qualitys) ? value.qualitys : [];
    lines.push(`${key}（${value.name || key}）：动作 ${actions.join("、") || "无"}；音质 ${qualitys.join("、") || "未声明"}`);
  }
  return lxTextPage(
    `${record.name || record.id}${record.version ? ` · ${lxVersionText(record.version).trim()}` : ""}`,
    "LX 音源详情",
    lines,
  );
}

function lxErrorPage(index) {
  const state = lxState();
  const entry = state.errors[index];
  if (!entry) return lxTextPage("导入失败", "这条记录已不存在", []);
  return lxTextPage("导入失败", lxTimeText(entry.at), [
    `地址：${entry.url === "inline" ? "脚本全文" : entry.url}`,
    `原因：${entry.message}`,
  ]);
}

function lxAttemptPage(index) {
  const state = lxState();
  const entry = state.attempts[index];
  if (!entry) return lxTextPage("回退详情", "这条记录已不存在", []);
  const lines = [
    `歌曲：${entry.trackName || "未知"}（ID ${entry.trackId}）`,
    `时间：${lxTimeText(entry.at)} · 请求音质：${entry.quality}`,
    entry.ok
      ? `结果：成功，由 ${entry.usedSource} 提供${entry.usedQuality ? `（${entry.usedQuality}）` : ""}`
      : "结果：失败，没有音源能提供播放地址",
    `网易云：${entry.nativeReason}`,
  ];
  for (const failure of entry.failures) {
    // 失败原因常是多段用「；」连起来的，拆成一行一段，免得被截断。
    const parts = String(failure.reason).split("；").map((part) => part.trim()).filter(Boolean);
    if (!parts.length) {
      lines.push(`${failure.name}：未知错误`);
      continue;
    }
    lines.push(`${failure.name}：${parts[0]}`);
    for (const part of parts.slice(1)) lines.push(`　${part}`);
  }
  return lxTextPage("回退详情", `${entry.trackName || entry.trackId} · ${lxTimeText(entry.at)}`, lines);
}

// The host asks stationNext again as the queue runs out. These modes are
// NetEase's own recommendations, not a shuffle of the current local list.
function stationList() {
  return [
    { id: "DEFAULT", name: "私人漫游", description: "随心听，持续推荐你可能喜欢的歌曲" },
    { id: "FAMILIAR", name: "熟悉的歌", description: "回到熟悉的旋律" },
    { id: "EXPLORE", name: "新发现", description: "探索还没听过的音乐" },
  ].map((station, index) => ({
    ...station,
    // Older hosts replace source errors with a generic toast, so keep the
    // prerequisite visible on the station card as well.
    description: `${station.description}。需在网易云 App 中开启「个性化服务」。`,
    imageUrl: discoveryCover(index + 3),
  }));
}

export async function stations() {
  if (discoveryCovers === null) await discoverySection();
  return stationList();
}

// Candidate only: HEART is deliberately absent from stationList until live
// account and continuation checks pass. This uses NetEase's intelligence API,
// never the FAMILIAR radio or a local shuffle as a substitute.
function checkHeartAccount(activeSession, generation) {
  if (activeSession !== session || generation !== epoch) {
    throw new Error("账号状态已改变，请重试");
  }
}

async function startHeart(activeSession, generation, profile) {
  let likedPlaylist;
  for (let offset = 0; offset < 2000; offset += 200) {
    const data = await request("/api/user/playlist", { uid: profile.id, limit: 200, offset }, {
      session: activeSession, keepSession: true,
    });
    checkHeartAccount(activeSession, generation);
    if (!Array.isArray(data.playlist)) throw new Error("无法读取喜欢的音乐歌单");
    likedPlaylist = data.playlist.find(item => item && Number(item.specialType) === 5 &&
      String(item.creator?.userId) === profile.id);
    if (likedPlaylist) break;
    if (!data.more || data.playlist.length < 200) break;
  }
  if (!likedPlaylist) throw fail("unavailable", "未找到当前账号的喜欢歌单，暂时无法开启心动模式");
  const playlistID = idOf(likedPlaylist.id);
  const data = await request("/api/v6/playlist/detail", { id: playlistID, n: 1 }, {
    session: activeSession, keepSession: true,
  });
  checkHeartAccount(activeSession, generation);
  const playlist = data.playlist;
  if (!playlist || String(playlist.id) !== playlistID || Number(playlist.specialType) !== 5 ||
      String(playlist.creator?.userId) !== profile.id) {
    throw fail("unavailable", "无法确认当前账号的喜欢歌单");
  }
  const tracks = playlist.trackIds || playlist.tracks;
  if (!Array.isArray(tracks)) throw new Error("网易云未返回喜欢歌单的歌曲列表");
  if (!tracks.length) throw fail("unavailable", "喜欢歌单为空，请先在网易云喜欢一首歌曲");
  const seedTrack = tracks.find(track => track && /^\d+$/.test(String(track.id)) &&
    Number.isSafeInteger(Number(track.id)) && Number(track.id) > 0);
  if (!seedTrack) throw fail("unavailable", "喜欢歌单没有可用的种子歌曲");
  const seed = idOf(seedTrack.id);
  return { uid: profile.id, generation, playlistID, seed, last: seed, seen: [] };
}

async function loadHeart(activeSession, generation) {
  const profile = await requireAccount();
  checkHeartAccount(activeSession, generation);
  const state = heartState?.generation === generation && heartState.uid === profile.id
    ? heartState : await startHeart(activeSession, generation, profile);
  checkHeartAccount(activeSession, generation);
  const seen = new Set(state.seen);
  let cursor = state.last;
  // Advance over repeated batches, but do not loop indefinitely if the
  // service cannot supply a new recommendation or stops advancing its cursor.
  for (let attempt = 0; attempt < 3; attempt++) {
    const data = await eapi("/api/playmode/intelligence/list", {
      songId: cursor, startMusicId: state.seed, playlistId: state.playlistID,
      type: "fromPlayOne", count: 1,
    }, { session: activeSession, keepSession: true });
    checkHeartAccount(activeSession, generation);
    if (!Array.isArray(data.data)) throw new Error("网易云未返回有效的心动推荐列表");
    const songs = [];
    let nextCursor = cursor;
    for (const item of data.data) {
      // Removed songs can leave null entries or empty songInfo records.
      if (item == null) continue;
      if (typeof item !== "object") throw new Error("网易云返回了无效的心动推荐歌曲");
      if (item.songInfo == null) continue;
      const id = idOf(item.songInfo.id);
      nextCursor = id;
      if (!seen.has(id)) { seen.add(id); songs.push(item.songInfo); }
    }
    if (songs.length) {
      const ids = songs.map(song => idOf(song.id));
      const tracks = (await songDetails(ids, songs, { session: activeSession, keepSession: true })).map(toTrack);
      checkHeartAccount(activeSession, generation);
      heartState = { ...state, last: nextCursor, seen: [...seen].slice(-200) };
      return tracks;
    }
    // No new tracks need resolving; retain the service's cursor so the next
    // invocation does not restart at the original repeated batch.
    heartState = { ...state, last: nextCursor };
    if (nextCursor === cursor) break;
    cursor = nextCursor;
  }
  throw fail("unavailable", "网易云暂未返回新的心动推荐，请稍后重试");
}

async function heartNext() {
  const activeSession = currentSession();
  const generation = epoch;
  if (pendingHeart?.session === activeSession && pendingHeart.generation === generation) {
    return pendingHeart.promise;
  }
  const pending = { session: activeSession, generation, promise: loadHeart(activeSession, generation) };
  pendingHeart = pending;
  try { return await pending.promise; }
  finally { if (pendingHeart === pending) pendingHeart = null; }
}

export async function stationNext({ id }) {
  if (id === "HEART") return heartNext();
  if (!["DEFAULT", "FAMILIAR", "EXPLORE"].includes(id)) throw fail("unsupported", "没有这个漫游模式");
  await requireAccount();
  const data = await eapi("/api/v1/radio/get", { mode: id, limit: 3 });
  const songs = data.data || [];
  if (songs.length === 0) {
    let personalizationDisabled = false;
    try {
      const preferences = await request("/api/user/setting", {}, { keepSession: true });
      personalizationDisabled = preferences.setting?.personalServiceSetting === 2;
    } catch (error) {
      // A diagnostic lookup must not turn a transient empty batch into a new
      // failure, but an expired session still needs the normal sign-in flow.
      if (error.code === "signIn") throw error;
    }
    if (personalizationDisabled) {
      throw fail("unavailable", "网易云的「个性化服务」已关闭。请在官方 App 的「设置 → 消息和隐私 → 个性化服务」中开启后重试。");
    }
  }
  return (await songDetails(songs.map(song => song.id), songs)).map(toTrack);
}
