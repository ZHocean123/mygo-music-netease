import test from "node:test";
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash } from "node:crypto";
import { readFileSync } from "node:fs";

let sequence = 0;
const response = (body, cookies = []) => ({
  ok: true, status: 200, json: async () => body, headers: { getSetCookie: () => cookies },
});

// `settings` backs host.setting(key); it is optional so every pre-existing
// call site keeps the previous behavior of having no plugin settings.
async function setup(handler, savedSession, settings) {
  const storage = new Map(savedSession ? [["session", structuredClone(savedSession)]] : []);
  const settingStore = new Map(Object.entries(settings || {}));
  const prompts = [];
  const storageReads = [];
  globalThis.host = {
    storage: { get: (k) => { storageReads.push(k); return storage.get(k); }, set: (k, v) => storage.set(k, structuredClone(v)), remove: (k) => storage.delete(k) },
    crypto: {
      md5: (text) => createHash("md5").update(text).digest("hex"),
      aesEcbEncrypt: (key, text) => {
        const c = createCipheriv("aes-128-ecb", key, null);
        return Buffer.concat([c.update(text, "utf8"), c.final()]).toString("hex");
      },
    },
    setting: (key) => settingStore.get(key),
    signInPrompt: (prompt) => prompts.push(prompt),
  };
  globalThis.fetch = handler;
  const plugin = await import(`./index.js?test=${++sequence}`);
  return { plugin, storage, prompts, storageReads, settings: settingStore };
}

function decode(body) {
  const encrypted = new URLSearchParams(body).get("params");
  const c = createDecipheriv("aes-128-ecb", "e82ckenh8dichen8", null);
  const text = Buffer.concat([c.update(Buffer.from(encrypted, "hex")), c.final()]).toString();
  const [path, json, digest] = text.split("-36cd479b6b5-");
  assert.equal(digest, createHash("md5").update(`nobody${path}use${json}md5forencrypt`).digest("hex"));
  return { path, data: JSON.parse(json) };
}

const song = (id) => ({ id, name: `Song ${id}`, ar: [{ id: 5, name: "Artist" }], al: { id: 6, name: "Album" }, dt: 180000, fee: 1 });

// Each public search mapping must expose a template, not the full original or
// a fixed small picture that would also be used in Now Playing.
test("search provides sized artwork for tracks, albums, artists, playlists and shows", async () => {
  const picture = "http://p1.music.126.net/fixture.jpg";
  const track = { ...song(1), al: { id: 6, picUrl: picture }, ar: [{ id: 5, img1v1Url: picture }] };
  for (const [kind, key, item] of [
    ["tracks", "songs", track], ["albums", "albums", { id: 6, picUrl: picture }],
    ["artists", "artists", { id: 5, img1v1Url: picture }],
    ["playlists", "playlists", { id: 9, coverImgUrl: picture }],
    ["shows", "djRadios", { id: 8, picUrl: picture }],
  ]) {
    const { plugin } = await setup(async (url) => url.includes("cloudsearch")
      ? response({ code: 200, result: { [key]: [item] } })
      : response({ code: 200, songs: [track], privileges: [] }));
    const record = (await plugin.search({ query: "fixture", kind }))[kind][0];
    const images = kind === "tracks" ? [record.album.imageUrl, record.artists[0].imageUrl] : [record.imageUrl];
    for (const image of images) {
      const url = new URL(image);
      assert.equal(url.protocol, "https:", kind);
      assert.equal(url.searchParams.get("param"), "{size}y{size}", kind);
    }
  }
});

// Only the image CDN understands param; existing query values, fragments and
// non-CDN URLs must survive without redirecting their requests to another host.
test("artwork templates preserve query values and leave other URLs alone", async () => {
  const source = "https://p12.music.126.net/cover.jpg?quality=90&param=200y200&version=v2&param=800y800&label=a%20b&token=a%2Fb#cover";
  const unchanged = [
    "https://images.example/cover.jpg?param=200y200",
    "https://p1.music.126.net.example/cover.jpg",
    "https://m1.music.126.net/cover.jpg",
    "https://p1.music.126.net:8443/cover.jpg",
    "https://user:password@p1.music.126.net/cover.jpg",
    "file:///tmp/cover.jpg", "data:image/png;base64,fixture", "not a URL",
  ];
  const { plugin } = await setup(async () => response({ code: 200, result: {
    albums: [source, ...unchanged, "http://images.example/cover.jpg", "", null].map((picUrl, id) => ({ id, picUrl })),
  } }));
  const albums = (await plugin.search({ query: "fixture", kind: "albums" })).albums;
  const url = new URL(albums[0].imageUrl);
  assert.deepEqual(url.searchParams.getAll("param"), ["{size}y{size}"]);
  assert.equal(url.searchParams.get("quality"), "90");
  assert.equal(url.searchParams.get("version"), "v2");
  assert.equal(url.searchParams.get("label"), "a b");
  assert.equal(url.searchParams.get("token"), "a/b");
  assert.equal(url.hash, "#cover");
  assert.deepEqual(albums.slice(1, 1 + unchanged.length).map(album => album.imageUrl), unchanged);
  assert.deepEqual(albums.slice(-3).map(album => album.imageUrl), ["https://images.example/cover.jpg", "", ""]);
});

// Podcast episodes can have their own cover or fall back to their show; both
// routes need the same size contract as albums and playlist artwork.
test("podcast covers and episode fallbacks use sized artwork", async () => {
  const showPicture = "https://p2.music.126.net/show.jpg";
  const episodePicture = "https://p3.music.126.net/episode.jpg";
  const { plugin } = await setup(async (url) => url.includes("djradio/v2/get")
    ? response({ code: 200, data: { id: 8, picUrl: showPicture } })
    : response({ code: 200, programs: [
      { id: 1, coverUrl: episodePicture, mainSong: { id: 11 } },
      { id: 2, mainSong: { id: 12 } },
    ] }));
  const page = await plugin.show({ id: "8" });
  const covers = [page.show.imageUrl, ...page.episodes.map(episode => episode.album.imageUrl)];
  assert.deepEqual(covers.map(cover => new URL(cover).pathname), ["/show.jpg", "/episode.jpg", "/show.jpg"]);
  assert.ok(covers.every(cover => new URL(cover).searchParams.get("param") === "{size}y{size}"));
});

// Account and comment avatars pass through the host's image loader too.
test("account and comment avatars use the same artwork size contract", async () => {
  const picture = "https://p4.music.126.net/avatar.jpg";
  const { plugin } = await setup(async (url) => url.includes("account/get")
    ? response({ code: 200, profile: { userId: 8, nickname: "Fixture", avatarUrl: picture } })
    : response({ code: 200, comments: [{ commentId: 9, user: { nickname: "Fixture", avatarUrl: picture } }] }),
  { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const account = await plugin.account();
  const page = await plugin.comments({ trackId: "1" });
  assert.equal(new URL(account.imageUrl).searchParams.get("param"), "{size}y{size}");
  assert.equal(new URL(page.comments[0].avatarUrl).searchParams.get("param"), "{size}y{size}");
});

// MyGo 0.1.6 holds its mutex while importing: top-level storage calls deadlock.
test("module initialization defers host storage until an action", async () => {
  const { plugin, storageReads } = await setup(async () => response({ code: 200 }));
  assert.deepEqual(storageReads, []);
  assert.equal(await plugin.account(), null);
  assert.deepEqual(storageReads, ["session"]);
});

// Details may return IDs in another order and correct search's stale privileges.
test("search preserves order, pages, and uses the account's detail privileges", async () => {
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("cloudsearch")) {
      assert.equal(new URL(url).searchParams.get("offset"), "30");
      return response({ code: 200, result: { songs: [song(1), song(2)], songCount: 90 } });
    }
    const { path, data } = decode(init.body);
    assert.equal(path, "/api/v3/song/detail");
    assert.deepEqual(JSON.parse(data.c), [{ id: 1 }, { id: 2 }]);
    return response({ code: 200, songs: [song(2), song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 0 }] });
  });
  const result = await plugin.search({ query: "song", offset: 30 });
  assert.deepEqual(result.tracks.map((t) => [t.id, t.unavailable]), [["1", false], ["2", true]]);
  assert.equal(result.more, true);
});

// A playlist can contain only a preview of the actual track list.
test("playlist resolves trackIds beyond the preview and retains their order", async () => {
  const { plugin } = await setup(async (url) => url.includes("playlist/detail")
    ? response({ code: 200, playlist: { id: 9, name: "List", trackCount: 3, tracks: [song(3)], trackIds: [{ id: 3 }, { id: 2 }, { id: 1 }] } })
    : response({ code: 200, songs: [song(1), song(2), song(3)], privileges: [] }));
  assert.deepEqual((await plugin.playlist({ id: "9" })).tracks.map((t) => t.id), ["3", "2", "1"]);
});

// Previews and missing authorization must not be represented as full playback.
test("stream rejects previews, unavailable tracks and unexpected download hosts", async () => {
  for (const audio of [
    { id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } },
    { id: 1, url: null, code: 404 },
    { id: 1, url: "https://unexpected.example/song.mp3" },
  ]) {
    const { plugin } = await setup(async () => response({ code: 200, data: [audio] }));
    await assert.rejects(plugin.stream({ id: "1" }), { code: "unavailable" });
  }
});

// Host quality names differ from NetEase's; CDN requests must never get cookies.
test("stream maps quality and keeps the session away from the CDN", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { data } = decode(init.body);
    assert.equal(data.level, "exhigh");
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    return response({ code: 200, data: [{ id: 1, code: 200, url: "http://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123", type: "mp3", level: "exhigh", size: 100, freeTrialInfo: null }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://m1.music.126.net/song.mp3?token=audio%2Ftoken&expires=123");
  assert.equal(audio.quality, "high");
  assert.equal(audio.headers.Cookie, undefined);
});

// A late account response after sign-out must not resurrect persisted credentials.
test("sign-out wins over an in-flight account request", async () => {
  let finish;
  const { plugin, storage } = await setup(() => new Promise((resolve) => { finish = resolve; }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  const pending = plugin.account();
  plugin.signOut();
  finish(response({ code: 200, profile: { userId: 8, nickname: "Fixture" } }));
  await assert.rejects(pending);
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// A QR confirmation persists only accepted session cookies, not response metadata.
test("QR sign-in stores an approved session, restores it, then removes it on sign-out", async () => {
  const { plugin, storage, prompts } = await setup(async (url, init) => {
    if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
    if (url.includes("qrcode/client/login")) return response({ code: 803 }, [
      "MUSIC_U=synthetic-session; Expires=Wed, 09 Jun 2027 10:18:14 GMT; Path=/; HttpOnly",
      "__csrf=synthetic-csrf; Path=/", "unrelated=ignored; Path=/",
    ]);
    assert.equal(init.headers.Cookie, "MUSIC_U=synthetic-session; __csrf=synthetic-csrf");
    return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
  });
  assert.equal((await plugin.signIn()).id, "8");
  assert.equal(prompts.some((p) => !!p.qr), true);
  assert.deepEqual(Object.keys(storage.get("session").cookies).sort(), ["MUSIC_U", "__csrf"]);
  assert.equal((await plugin.account()).name, "Fixture");
  plugin.signOut();
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
});

// Expired credentials must lead to a sign-in prompt instead of endless retries.
test("expired session is cleared; guest private actions require sign-in", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 301 }), {
    cookies: { MUSIC_U: "synthetic-session" }, profile: null,
  });
  assert.equal(await plugin.account(), null);
  assert.equal(storage.has("session"), false);
  await assert.rejects(plugin.like({ id: "1", on: true }), { code: "signIn" });
  await assert.rejects(plugin.liked({ offset: 0 }), { code: "signIn" });
  assert.deepEqual(await plugin.playlists(), []);
});

// Missing details must still consume a slot in the host's offset-based pages.
test("search and liked keep missing IDs across partial and empty detail pages", async () => {
  const all = Array.from({ length: 60 }, (_, i) => i + 1);
  for (const kind of ["search", "liked"]) {
    for (const missingAll of [false, true]) {
      const offsets = [];
      const { plugin } = await setup(async (url, init) => {
        if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
        if (url.includes("cloudsearch")) {
          const offset = Number(new URL(url).searchParams.get("offset"));
          offsets.push(offset);
          return response({ code: 200, result: { songs: all.slice(offset, offset + 30).map(song), songCount: 60 } });
        }
        const { path, data } = decode(init.body);
        if (path === "/api/song/like/get") return response({ code: 200, ids: all });
        assert.equal(path, "/api/v3/song/detail");
        const ids = JSON.parse(data.c).map(x => x.id);
        const present = ids.filter(id => missingAll ? id > 30 : id !== 1);
        return response({ code: 200, songs: present.map(song), privileges: present.map(id => ({ id, st: 0, pl: 320000 })) });
      }, kind === "liked" ? { cookies: { MUSIC_U: "synthetic-session" }, profile: null } : undefined);
      const page = offset => kind === "search" ? plugin.search({ query: "song", offset }) : plugin.liked({ offset });
      const first = await page(0);
      assert.equal(first.tracks.length, 30);
      assert.equal(first.more, true);
      assert.equal(first.tracks[0].id, "1");
      assert.equal(first.tracks[0].unavailable, true);
      if (kind === "search") assert.equal(first.tracks[0].name, "Song 1");
      if (missingAll) assert.ok(first.tracks.every(track => track.unavailable));
      const second = await page(first.tracks.length);
      assert.equal(second.more, false);
      assert.deepEqual([...first.tracks, ...second.tracks].map(track => track.id), all.map(String));
      if (kind === "search") assert.deepEqual(offsets, [0, 30]);
    }
  }
});

// A successful response can revoke a session through Set-Cookie, not only code 301.
test("server cookie deletion clears persisted state and cannot return after reload", async () => {
  for (const cookie of [
    "MUSIC_U=deleted; Max-Age=0; Path=/",
    "MUSIC_U=deleted; Max-Age=-1; Path=/",
    "MUSIC_U=; Path=/",
    "MUSIC_U=deleted; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]) {
    const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }, [cookie]), {
      cookies: { MUSIC_U: "synthetic-old-session" }, profile: { id: "8", name: "Fixture" },
    });
    await assert.rejects(plugin.home(), { code: "signIn" });
    assert.equal(storage.has("session"), false);
    assert.equal(await plugin.account(), null);
    const restored = await setup(async (_url, init) => {
      assert.equal(init.headers.Cookie, undefined);
      return response({ code: 200, result: [] });
    }, storage.get("session"));
    await restored.plugin.home();
    assert.equal(await restored.plugin.account(), null);
  }
});

// A positive Max-Age overrides Expires and must persist the replacement cookie.
test("normal cookie renewal remains persisted", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }, [
    "MUSIC_U=synthetic-renewed; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/",
  ]), { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
  await plugin.home();
  assert.equal(storage.get("session").cookies.MUSIC_U, "synthetic-renewed");
});

// Concurrent requests share a single retry, using the same identity and quality.
test("stream recovers from one 460 without duplicating concurrent requests", async () => {
  for (const code of [460, -460]) {
    const requests = [];
    const { plugin } = await setup(async (_url, init) => {
      requests.push(decode(init.body).data);
      if (requests.length === 1) return response({ code });
      return response({ code: 200, data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", freeTrialInfo: null }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    const [a, b] = await Promise.all([plugin.stream({ id: "1" }), plugin.stream({ id: "1" })]);
    assert.deepEqual(a, b);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].header.deviceId, requests[1].header.deviceId);
    assert.equal(requests[0].header.MUSIC_U, requests[1].header.MUSIC_U);
    assert.equal(requests[0].level, requests[1].level);
  }
});

// Persistent rejection stops after two attempts, and the failed promise isn't cached.
test("stream bounds persistent 460 retries and releases the in-flight entry", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => {
    calls++;
    if (calls <= 2) return response({ code: -460 });
    return response({ code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: null }] });
  });
  await assert.rejects(plugin.stream({ id: "1" }), { neteaseCode: -460 });
  assert.equal(calls, 2);
  assert.equal((await plugin.stream({ id: "1" })).type, "mp3");
  assert.equal(calls, 3);
});

// Signing out during backoff must prevent the retry from using another session.
test("sign-out cancels a scheduled playback retry", async (t) => {
  const timer = globalThis.setTimeout;
  let wake;
  let scheduled;
  const queued = new Promise(resolve => { scheduled = resolve; });
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (ms === 1000) { wake = fn; scheduled(); return 0; }
    return timer(fn, ms, ...args);
  });
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: -460 }); });
  const playing = plugin.stream({ id: "1" });
  await queued;
  plugin.signOut();
  wake();
  await assert.rejects(playing, /账号状态已改变/);
  assert.equal(calls, 1);
});

// The retry must not turn permission errors or previews into playback successes.
test("stream does not retry expired authentication or trial audio", async () => {
  for (const body of [
    { code: 301 },
    { code: 200, data: [{ id: 1, url: "https://m1.music.126.net/song.mp3", freeTrialInfo: { start: 0, end: 30 } }] },
  ]) {
    let calls = 0;
    const { plugin } = await setup(async () => { calls++; return response(body); });
    await assert.rejects(plugin.stream({ id: "1" }));
    assert.equal(calls, 1);
  }
});

// Personal recommendations require a real session before making their requests.
test("guests can discover entries but private recommendations ask for sign-in", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; return response({ code: 200, result: [] }); });
  const home = await plugin.home();
  assert.ok(home.sections.some(section => section.links?.some(link => link.page === "daily")));
  const stations = await plugin.stations();
  assert.equal(stations.length, 3);
  assert.ok(stations.every(station => station.description.includes("个性化服务")));
  for (const page of ["daily", "radar", "recommendations"]) await assert.rejects(plugin.browse({ page }), { code: "signIn" });
  await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
  assert.equal(calls, 1);
});

// Daily songs and each FM mode use their own endpoint and account-aware details.
test("daily, radar, personalized playlists and continuous FM map to host capabilities", async () => {
  const modes = [];
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
    if (url.includes("playlist/detail")) {
      assert.equal(new URL(url).searchParams.get("id"), "3136952023");
      assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
      return response({ code: 200, playlist: { id: 3136952023, name: "Fixture Radar", trackCount: 2, trackIds: [{ id: 2 }, { id: 1 }] } });
    }
    if (url.includes("recommend/songs")) return response({ code: 200, data: { dailySongs: [song(2), song(1)] } });
    if (url.includes("recommend/resource")) return response({ code: 200, recommend: [{ id: 9, name: "Fixture Radar", trackCount: 2 }] });
    const { path, data } = decode(init.body);
    assert.equal(data.header.MUSIC_U, "synthetic-session");
    if (path === "/api/v1/radio/get") {
      modes.push(data.mode);
      assert.equal(data.limit, 3);
      return response({ code: 200, data: [song(2), song(1)] });
    }
    assert.equal(path, "/api/v3/song/detail");
    return response({ code: 200, songs: [song(1), song(2)], privileges: [{ id: 1, st: 0, pl: 320000 }, { id: 2, st: 0, pl: 320000 }] });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const daily = await plugin.browse({ page: "daily" });
  assert.deepEqual(daily.sections[0].tracks.map(track => track.id), ["2", "1"]);
  assert.ok(daily.sections[0].tracks.every(track => !track.unavailable));
  const radar = await plugin.browse({ page: "radar" });
  assert.deepEqual(radar.sections[0].tracks.map(track => track.id), ["2", "1"]);
  const lists = await plugin.browse({ page: "recommendations" });
  assert.equal(lists.sections[0].playlists[0].id, "9");
  for (const id of ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]) {
    assert.deepEqual((await plugin.stationNext({ id })).map(track => track.id), ["2", "1"]);
  }
  assert.deepEqual(modes, ["DEFAULT", "FAMILIAR", "EXPLORE", "DEFAULT"]);
  await assert.rejects(plugin.stationNext({ id: "unknown" }), { code: "unsupported" });
});

test("disabled personalization explains an empty radio batch and permits recovery", async () => {
  for (const mode of ["DEFAULT", "FAMILIAR", "EXPLORE"]) {
    let radioCalls = 0;
    let detailCalls = 0;
    let settingsCalls = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) {
        settingsCalls++;
        assert.match(init.headers.Cookie, /MUSIC_U=synthetic-session/);
        return response({ code: 200, setting: { personalServiceSetting: 2 } });
      }
      const { path, data } = decode(init.body);
      if (path === "/api/v1/radio/get") {
        assert.equal(data.mode, mode);
        radioCalls++;
        return response({ code: 200, data: radioCalls === 1 ? [] : [song(1)] });
      }
      assert.equal(path, "/api/v3/song/detail");
      detailCalls++;
      return response({ code: 200, songs: [song(1)], privileges: [{ id: 1, st: 0, pl: 320000 }] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: mode }), error => {
      assert.equal(error.code, "unavailable");
      assert.match(error.message, /个性化服务/);
      return true;
    });
    assert.equal(radioCalls, 1);
    assert.equal(detailCalls, 0);
    assert.equal(settingsCalls, 1);
    assert.notEqual(await plugin.account(), null);
    assert.deepEqual((await plugin.stationNext({ id: mode })).map(track => track.id), ["1"]);
    assert.equal(radioCalls, 2);
    assert.equal(detailCalls, 1);
    assert.equal(settingsCalls, 1);
  }
});

test("other empty radio batches remain retryable when the setting is enabled or unknown", async () => {
  for (const preferences of [
    { code: 200, setting: { personalServiceSetting: 0 } },
    { code: 200, setting: {} },
    { code: 500 },
  ]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response(preferences);
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response({ code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.stationNext({ id: "DEFAULT" }), []);
    assert.notEqual(await plugin.account(), null);
  }
});

test("radio and diagnostic authentication failures keep their sign-in error", async () => {
  for (const failingEndpoint of ["radio", "settings"]) {
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: 8, nickname: "Fixture" } });
      if (url.includes("/user/setting")) return response({ code: 301 });
      assert.equal(decode(init.body).path, "/api/v1/radio/get");
      return response(failingEndpoint === "radio" ? { code: 301 } : { code: 200, data: [] });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });

    await assert.rejects(plugin.stationNext({ id: "DEFAULT" }), { code: "signIn" });
    assert.equal(await plugin.account(), null);
  }
});

// The host must recognize NetEase's built-in liked playlist without losing ownership.
test("fixed playlist mapping preserves ownership across lists and detail", async () => {
  const fixtures = [
    { id: 21, specialType: 5, creator: { userId: 7 }, expectedFixed: true, expectedMine: true },
    { id: 22, specialType: "5", creator: { userId: 8 }, subscribed: true, expectedFixed: true, expectedMine: false },
    { id: 23, specialType: 0, creator: { userId: 7 }, expectedFixed: false, expectedMine: true },
    { id: 24, creator: { userId: 8 }, subscribed: true, expectedFixed: false, expectedMine: false },
  ];
  const { plugin } = await setup(async (url) => {
    if (url.includes("nuser/account/get")) return response({ code: 200, profile: { userId: 7, nickname: "Fixture" } });
    if (url.includes("user/playlist")) return response({ code: 200, playlist: fixtures, more: false });
    if (url.includes("playlist/detail")) {
      const id = Number(new URL(url).searchParams.get("id"));
      return response({ code: 200, playlist: { ...fixtures.find(p => p.id === id), trackIds: [] } });
    }
    throw new Error(`Unexpected request: ${url}`);
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: { id: "7", name: "Fixture" } });
  const lists = await plugin.playlists();
  assert.equal(lists.length, fixtures.length);
  for (const [i, source] of fixtures.entries()) {
    for (const mapped of [lists[i], await plugin.playlist({ id: String(source.id) })]) {
      assert.equal(mapped.fixed, source.expectedFixed, `fixed for ${source.id}`);
      assert.equal(mapped.mine, source.expectedMine, `mine for ${source.id}`);
      assert.equal(mapped.saved, !!source.subscribed, `saved for ${source.id}`);
    }
  }
});

// Word-timed lyrics come only from the desktop endpoint, and only signed in.
test("lyrics return word-timed lines for a signed-in listener without touching the web endpoint", async () => {
  let sawWeb = false;
  const { plugin } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, "synthetic-session");
      return response({
        code: 200,
        lrc: { lyric: "[00:01.00]hello world" },
        tlyric: { lyric: "[00:01.00]你好世界" },
        yrc: { lyric: "[1000,3000](1000,500,0)he(1500,500,0)llo(2000,1000,0) world" },
        ytlrc: { lyric: "[00:01.000]你好，世界" },
      });
    }
    sawWeb = true;
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(sawWeb, false);
  const [line] = result.lines;
  assert.equal(line.start, 1000);
  assert.equal(line.end, 4000);
  assert.equal(line.text, "hello world");
  assert.equal(line.translation, "你好，世界");
  assert.deepEqual(line.words.map((word) => [word.start, word.end, word.text]), [
    [1000, 1500, "he"], [1500, 2000, "llo"], [2000, 3000, " world"],
  ]);
});

// No yrc in the answer, plain LRC stands, still without the web round trip.
test("lyrics fall back to the desktop endpoint's plain LRC when it has no yrc", async () => {
  const { plugin } = await setup(async (_url, init) => {
    const { path } = decode(init.body);
    assert.equal(path, "/api/song/lyric/v1");
    return response({ code: 200, lrc: { lyric: "[00:01.00]plain" }, tlyric: { lyric: "[00:01.00]纯文本" } });
  }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lines, undefined);
  assert.equal(result.lrc, "[00:01.00]plain");
  assert.equal(result.translation, "[00:01.00]纯文本");
});

// Signed out, the web endpoint answers and the desktop one stays fallback.
test("lyrics ask the web endpoint first when signed out, then the desktop endpoint if empty", async () => {
  const web = { lrc: { lyric: "[00:01.00]web line" }, tlyric: { lyric: "[00:01.00]网页歌词" } };
  const { plugin } = await setup(async (url) => {
    assert.ok(!url.includes("/eapi/"));
    return response({ code: 200, ...web });
  });
  const result = await plugin.lyrics({ id: "1" });
  assert.equal(result.lrc, "[00:01.00]web line");
  assert.equal(result.translation, "[00:01.00]网页歌词");

  const { plugin: fallback } = await setup(async (url, init) => {
    if (url.includes("/eapi/")) {
      const { path, data } = decode(init.body);
      assert.equal(path, "/api/song/lyric/v1");
      assert.equal(data.header.MUSIC_U, undefined);
      return response({ code: 200, lrc: { lyric: "[00:02.00]desktop line" }, tlyric: { lyric: "[00:02.00]桌面歌词" } });
    }
    return response({ code: 200, lrc: { lyric: "" }, tlyric: { lyric: "" } });
  });
  const empty = await fallback.lyrics({ id: "1" });
  assert.equal(empty.lrc, "[00:02.00]desktop line");
});

// A desktop service failure must not hide usable web lyrics.
test("lyrics regression: desktop non-auth failure falls back to web", async () => {
  for (const failure of ["network", "business"]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      calls.push(url.includes("/eapi/") ? "desktop" : "web");
      if (url.includes("/eapi/")) {
        if (failure === "network") throw new Error("synthetic transport failure");
        return response({ code: 500 });
      }
      return response({ code: 200, lrc: { lyric: "[00:01.00]web original" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    assert.deepEqual(await plugin.lyrics({ id: "1" }), { lrc: "[00:01.00]web original", translation: "[00:01.00]网页翻译" });
    assert.deepEqual(calls, ["desktop", "web"]);
  }
});

// Web translation can be present even when only desktop has original lyrics.
test("lyrics regression: preserves web translation with desktop original", async () => {
  for (const yrc of [undefined, { lyric: "[1000,1000](1000,1000,0)original" }]) {
    const calls = [];
    const { plugin } = await setup(async (url) => {
      const desktop = url.includes("/eapi/");
      calls.push(desktop ? "desktop" : "web");
      return response(desktop
        ? { code: 200, lrc: { lyric: "[00:01.00]original" }, yrc }
        : { code: 200, lrc: { lyric: "" }, tlyric: { lyric: "[00:01.00]网页翻译" } });
    });
    const answer = await plugin.lyrics({ id: "1" });
    assert.equal(answer.lrc, "[00:01.00]original");
    assert.equal(answer.translation, "[00:01.00]网页翻译");
    if (yrc) assert.equal(answer.lines[0].translation, "网页翻译");
    assert.deepEqual(calls, ["web", "desktop"]);
  }
});

test("lyrics fallback never hides expired authentication or retries failed desktop", async () => {
  for (const code of [301, 500]) {
    let calls = 0;
    const { plugin } = await setup(async (url) => {
      calls++;
      return response(url.includes("/eapi/") ? { code } : { code: 200, lrc: { lyric: "" } });
    }, { cookies: { MUSIC_U: "synthetic-session" }, profile: null });
    await assert.rejects(plugin.lyrics({ id: "1" }), code === 301 ? { code: "signIn" } : /500/);
    assert.equal(calls, code === 301 ? 1 : 2);
  }
});

// One overlapping page must not discard later subscriptions; repeated nonprogress stays bounded.
test("podcast pagination advances past one duplicate page but rejects a stalled feed", async () => {
  for (const stalled of [false, true]) {
    const offsets = [];
    const { plugin } = await setup(async (url) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      offsets.push(Number(new URL(url).searchParams.get('offset')));
      const i = offsets.length - 1;
      return response({ code: 200, djRadios: [{ id: !stalled && i === 2 ? 2 : 1 }], hasMore: stalled || i < 2 });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    if (stalled) {
      await assert.rejects(plugin.shows(), /完整的播客订阅列表/);
      assert.deepEqual(offsets, [0, 1, 2, 0]);
    } else {
      assert.deepEqual((await plugin.shows()).map(x => x.id), ['1', '2']);
      assert.deepEqual(offsets, [0, 1, 2]);
    }
  }
});

// A response started before a successful like/unlike must not restore the old cache.
test("late liked-list reads cannot overwrite a successful like or unlike", async () => {
  for (const on of [true, false]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    let reads = 0;
    const { plugin } = await setup(async (url, init) => {
      if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
      const { path } = decode(init.body);
      if (path === '/api/radio/like') return response({ code: 200 });
      assert.equal(path, '/api/song/like/get');
      reads++;
      if (reads === 1) {
        started();
        return new Promise(resolve => { release = () => resolve(response({ code: 200, ids: on ? [] : [1] })); });
      }
      return response({ code: 200, ids: on ? [1] : [] });
    }, { cookies: { MUSIC_U: 'synthetic-session' }, profile: null });
    const pending = plugin.isLiked({ ids: ['1'] });
    await ready;
    await plugin.like({ id: '1', on });
    release();
    await assert.rejects(pending, /喜欢状态已更新/);
    assert.deepEqual(await plugin.isLiked({ ids: ['1'] }), { '1': on });
    assert.equal(reads, 2);
  }
});

test("cloud pages preserve private tracks without public detail lookup", async () => {
  const offsets = [];
  const { plugin } = await setup(async (url) => {
    if (url.includes('account/get')) return response({ code: 200, profile: { userId: 8, nickname: 'Fixture' } });
    assert.ok(url.includes('/api/v1/cloud/get'));
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,data:[{songId:101+offset,songName:'Private',simpleSong:{id:101+offset,fee:1,ar:[],al:{}}}],hasMore:offset===0});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  const first=await plugin.browse({page:'cloud:0'});
  assert.equal(first.sections[0].tracks[0].id,'101');
  assert.equal(first.sections[0].tracks[0].unavailable,false);
  assert.equal(first.sections[0].morePage,'cloud:1');
  assert.equal((await plugin.browse({page:'cloud:1'})).sections[0].morePage,'');
  assert.deepEqual(offsets,[0,1]);
});

test("weekly and all-time records use distinct server types and retain rank order", async () => {
  const types=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('account/get'))return response({code:200,profile:{userId:8,nickname:'Fixture'}});
    const type=Number(new URL(url).searchParams.get('type'));types.push(type);
    return response({code:200,[type===1?'weekData':'allData']:[{song:song(2)},{song:song(1)}]});
  },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
  for(const page of ['record:week','record:all'])assert.deepEqual((await plugin.browse({page})).sections[0].tracks.map(t=>t.id),['2','1']);
  assert.deepEqual(types,[1,0]);
});

test("hot comments and chronological pagination never skip or duplicate comments", async () => {
  const item=id=>({commentId:id,content:`C${id}`,likedCount:id,user:{}});
  const offsets=[];
  const {plugin}=await setup(async url=>{
    if(url.includes('/hotcomments/'))return response({code:200,hotComments:Array.from({length:20},(_,i)=>item(i+1))});
    const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
    return response({code:200,comments:Array.from({length:Math.min(30,65-offset)},(_,i)=>item(offset+i+1)),total:65,more:offset+30<65});
  });
  const a=await plugin.comments({trackId:'1'});
  const [b,again]=await Promise.all([plugin.comments({trackId:'1',offset:30}),plugin.comments({trackId:'1',offset:30})]);
  const c=await plugin.comments({trackId:'1',offset:60});
  assert.deepEqual(a.comments.slice(0,20).map(x=>x.id),Array.from({length:20},(_,i)=>String(20-i)));
  assert.deepEqual(b.comments,again.comments);
  const ids=[...a.comments,...b.comments,...c.comments].map(x=>x.id);
  assert.equal(ids.length,65);assert.equal(new Set(ids).size,65);
  assert.deepEqual(offsets,[0,30,60]);assert.equal(c.more,false);
});

test("stream accepts supported AAC containers but still rejects trials", async () => {
  for(const type of ['m4a','mp4','aac']){
    const {plugin}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:null}]}));
    assert.equal((await plugin.stream({id:'1'})).type,type);
    const {plugin:trial}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:`https://m1.music.126.net/song.${type}`,type,freeTrialInfo:{start:0,end:30}}]}));
    await assert.rejects(trial.stream({id:'1'}),{code:'unavailable'});
  }
});

test("cloud and records require login and reject missing list payloads", async()=>{
 const {plugin:guest}=await setup(async()=>{throw Error('unexpected guest request');});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(guest.browse({page}),{code:'signIn'});
 const {plugin}=await setup(async url=>response(url.includes('account/get')?{code:200,profile:{userId:8,nickname:'Fixture'}}:{code:200}),{cookies:{MUSIC_U:'synthetic-session'},profile:null});
 for(const page of ['cloud:0','record:week','record:all'])await assert.rejects(plugin.browse({page}),/未返回有效/);
});

// A non-JSON server response is different from failure to connect; neither may expose its contents.
test("request diagnostics distinguish unreadable responses from network errors without leaking data", async()=>{
 const secret='synthetic-private-response';
 const {plugin}=await setup(async()=>({ok:true,status:200,json:async()=>{throw new SyntaxError(secret);},headers:{getSetCookie:()=>[]}}));
 await assert.rejects(plugin.search({query:'fixture'}),e=>e.message.includes('响应无法解析')&&!e.message.includes(secret)&&!e.message.includes('代理'));
 const {plugin:network}=await setup(async()=>{throw new Error(secret);});
 await assert.rejects(network.search({query:'fixture'}),e=>e.message.includes('网络')&&!e.message.includes(secret));
 const {plugin:http}=await setup(async()=>({ok:false,status:503}));
 await assert.rejects(http.search({query:'fixture'}),/HTTP 503/);
});

// The final retry must retain the exact refusal code for safe diagnostics.
test("persistent 460 diagnostics retain the sign of the service code", async()=>{
 const {plugin}=await setup(async()=>response({code:-460}));
 await assert.rejects(plugin.stream({id:'1'}),e=>e.neteaseCode===-460&&e.message.startsWith('[-460]'));
});

test("comment retry keeps its server cursor and a repeated page is bounded", async()=>{
 const item=id=>({commentId:id,content:`C${id}`,user:{}});
 let failed=false;const offsets=[];
 const {plugin}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  const offset=Number(new URL(url).searchParams.get('offset'));offsets.push(offset);
  if(offset===30&&!failed){failed=true;throw Error('synthetic transport failure');}
  return response({code:200,comments:Array.from({length:30},(_,i)=>item(offset+i+1)),total:60,more:offset===0});
 });
 const first=await plugin.comments({trackId:'1'});
 await assert.rejects(plugin.comments({trackId:'1',offset:30}));
 const second=await plugin.comments({trackId:'1',offset:30});
 assert.equal(new Set([...first.comments,...second.comments].map(c=>c.id)).size,60);
 assert.deepEqual(offsets,[0,30,30]);
 let calls=0;
 const {plugin:stalled}=await setup(async url=>{
  if(url.includes('/hotcomments/'))return response({code:200,hotComments:[]});
  calls++;return response({code:200,comments:[item(1)],total:100,more:true});
 });
 await assert.rejects(stalled.comments({trackId:'1'}),/完整的评论列表/);
 assert.equal(calls,3);
});

// Requests started while a QR login is pending still belong to the old account.
test("QR account switch rejects old likes and playlists still in flight", async () => {
  for (const kind of ["likes", "playlists"]) {
    let release, started;
    const ready = new Promise(resolve => { started = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const { plugin } = await setup(async (url, init) => {
      if (url.includes("unikey")) return response({ code: 200, unikey: "synthetic-qr" });
      if (url.includes("qrcode/client/login")) return response({ code: 803 }, ["MUSIC_U=synthetic-new; Path=/"]);
      if (url.includes("account/get")) return response({ code: 200, profile: { userId: init.headers.Cookie.includes("synthetic-new") ? 9 : 8, nickname: "Fixture" } });
      started();
      await gate;
      return response(kind === "likes" ? { code: 200, ids: [1] } : { code: 200, playlist: [{ id: 1, name: "Old account" }], more: false });
    }, { cookies: { MUSIC_U: "synthetic-old" }, profile: null });
    await plugin.account();
    const login = plugin.signIn();
    const oldRequest = kind === "likes" ? plugin.isLiked({ ids: ["1"] }) : plugin.playlists();
    await ready;
    assert.equal((await login).id, "9");
    const rejected = assert.rejects(oldRequest, /账号状态已改变/);
    release();
    await rejected;
    assert.equal((await plugin.account()).id, "9");
  }
});

// The live endpoint can accept offset while repeating the same first page.
test("podcast repeated offsets recover only with a complete bounded prefix", async () => {
  for (const capped of [false, true]) {
    const calls=[];
    const all=Array.from({length:250},(_,i)=>({id:i+1,name:`Show ${i+1}`}));
    const {plugin}=await setup(async url=>{
      if(url.includes('account/get'))return response({code:200,profile:{userId:8}});
      const q=new URL(url).searchParams;
      const limit=Number(q.get('limit'));calls.push(limit);
      const items=all.slice(0,capped?100:limit);
      return response({code:200,djRadios:items,hasMore:items.length<all.length});
    },{cookies:{MUSIC_U:'synthetic-session'},profile:null});
    if(capped)await assert.rejects(plugin.shows(),/完整的播客订阅列表/);
    else assert.deepEqual((await plugin.shows()).map(s=>s.id),all.map(s=>String(s.id)));
    assert.ok(calls.length<=8);
    assert.ok(calls.every(limit=>limit<=2000));
  }
});

// The session can change after request() validates it but before its caller resumes.
test("stream completion rejects a sign-out queued while persisting its response", async () => {
  const {plugin,storage}=await setup(async()=>response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]}),{cookies:{MUSIC_U:'synthetic'},profile:null});
  const persist=host.storage.set;
  host.storage.set=(key,value)=>{persist(key,value);if(key==='session')queueMicrotask(()=>plugin.signOut());};
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  for(const outcome of await Promise.allSettled(pending)){
    assert.equal(outcome.status,'rejected');
    assert.match(outcome.reason.message,/账号状态已改变/);
  }
  assert.equal(storage.has('session'),false);
});

test("concurrent stream failures are shared and a later request starts fresh", async()=>{
  let calls=0,release;
  const gate=new Promise(resolve=>{release=resolve;});
  const {plugin}=await setup(async()=>{
    calls++;
    if(calls===1){await gate;throw Error('synthetic transport failure');}
    return response({code:200,data:[{id:1,code:200,url:'https://m1.music.126.net/song.mp3',type:'mp3'}]});
  });
  const pending=[plugin.stream({id:'1'}),plugin.stream({id:'1'})];
  release();
  const outcomes=await Promise.allSettled(pending);
  assert.equal(calls,1);
  assert.ok(outcomes.every(x=>x.status==='rejected'));
  assert.equal(outcomes[0].reason,outcomes[1].reason);
  assert.ok((await plugin.stream({id:'1'})).url);
  assert.equal(calls,2);
});

test("eapi requests pair the desktop User-Agent with the PC payload and host", async () => {
  let seenUrl = "";
  let seenHeaders = {};
  let seenPayload = null;
  const { plugin } = await setup(async (url, init) => {
    seenUrl = url;
    seenHeaders = init.headers;
    seenPayload = decode(init.body);
    return response({
      code: 200,
      data: [{ id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", level: "exhigh" }],
    });
  });
  await plugin.stream({ id: "1" });
  assert.ok(seenUrl.startsWith("https://interfacepc.music.163.com/eapi/"));
  assert.equal(seenPayload.data.header.os, "pc");
  assert.ok(seenHeaders["User-Agent"].includes("Windows NT 10.0"));
  assert.ok(seenHeaders["User-Agent"].includes(`NeteaseMusicDesktop/${seenPayload.data.header.appver}`));
  assert.ok(!seenHeaders["User-Agent"].includes("iPhone"));
});

test("hot comment HTTP 503 degrades to chronological results, unlike HTTP 429", async () => {
  for (const status of [503, 429]) {
    let ordinary = 0;
    const { plugin } = await setup(async (url) => {
      if (url.includes("/hotcomments/")) return { ok: false, status };
      ordinary++;
      return response({ code: 200, comments: [{ commentId: 17, user: { nickname: "Public" } }], total: 1 });
    });
    if (status === 503) {
      const page = await plugin.comments({ trackId: "1" });
      assert.deepEqual(page.comments.map(c => c.id), ["17"]);
      assert.equal(ordinary, 1);
    } else {
      await assert.rejects(plugin.comments({ trackId: "1" }), /HTTP 429/);
      assert.equal(ordinary, 0);
    }
  }
});

// ---------------------------------------------------------------------------
// LX 音源（LX Music 自定义音源）导入与播放回退
// ---------------------------------------------------------------------------

const LX_HEADER = `/**
 * @name 测试音源
 * @description 仅用于自动化测试的 LX 音源
 * @version 1.2.3
 * @author Fixture
 * @homepage https://example.invalid/source
 */`;

// 用 require("lx") 的老写法读取歌曲信息，并把请求到的音质写进播放地址。
const LX_SCRIPT_REQUIRE = `${LX_HEADER}
const { EVENT_NAMES, on, send } = require("lx")

on(EVENT_NAMES.request, (data) => {
  if (data.action !== "musicUrl" || data.source !== "wy") return Promise.reject(new Error("只支持 wy 的 musicUrl"))
  const song = data.info.musicInfo
  const url = "https://cdn.example/song.flac"
    + "?name=" + encodeURIComponent(song.name)
    + "&singer=" + encodeURIComponent(song.singer)
    + "&songmid=" + song.songmid
    + "&type=" + encodeURIComponent(data.info.type || "auto")
  return Promise.resolve(url)
})

send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ["128k", "320k", "flac"] } },
})
`;

// 新写法：从 globalThis.lx 解构出 API。
const LX_SCRIPT_GLOBAL = `${LX_HEADER}
const { EVENT_NAMES, on, send } = globalThis.lx

on(EVENT_NAMES.request, (data) => Promise.resolve(
  "https://cdn.example/global.mp3?songmid=" + data.info.musicInfo.songmid + "&type=" + (data.info.type || "auto")))

send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ["128k", "320k"] } },
})
`;

// 所有请求都失败的音源。
const LX_SCRIPT_FAIL = `${LX_HEADER}
const { EVENT_NAMES, on, send } = require("lx")

on(EVENT_NAMES.request, () => Promise.reject(new Error("音源解析失败")))

send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ["128k", "320k"] } },
})
`;

// 走一遍 lx.request 与 utils：把歌曲信息做 md5 和 base64 后请求外部接口取地址。
const LX_SCRIPT_REQUEST = `${LX_HEADER}
const { EVENT_NAMES, on, request, send, utils } = require("lx")

on(EVENT_NAMES.request, (data) => new Promise((resolve, reject) => {
  const song = data.info.musicInfo
  const token = utils.crypto.md5(song.name + song.songmid)
  const payload = utils.buffer.from(JSON.stringify({ name: song.name, token: token }), "utf8").toString("base64")
  request("https://api.example/play", {
    method: "POST",
    headers: { "X-Token": token },
    body: JSON.stringify({ payload: payload, songmid: song.songmid }),
    timeout: 5000,
  }, (err, resp) => {
    if (err) return reject(err)
    if (resp.statusCode !== 200) return reject(new Error("接口返回 " + resp.body.code))
    if (resp.raw.toString().indexOf("cdn.example") < 0) return reject(new Error("响应缺少播放地址"))
    resolve(resp.body.data.url)
  })
}))

send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ["320k"] } },
})
`;

// 只声明指定音质的音源，返回的地址带上脚本真正收到的 info.type。
const lxQualityScript = (qualitys) => `${LX_HEADER}
const { EVENT_NAMES, on, send } = require("lx")

on(EVENT_NAMES.request, (data) => Promise.resolve(
  "https://cdn.example/song.mp3?type=" + (data.info.type || "none")))

send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ${JSON.stringify(qualitys)} } },
})
`;

const scriptResponse = (body, contentType = "application/javascript") => ({
  ok: true, status: 200,
  headers: { get: (name) => (name.toLowerCase() === "content-type" ? contentType : null) },
  text: async () => body,
});

// 网易云的取流请求按需失败，其余宿主请求由上游的歌曲详情接口回答。
function lxRouter({ audio = { id: 1, url: null, code: 404 }, songs = [song(1)], extra } = {}) {
  const paths = [];
  const handler = async (url, init, ...rest) => {
    if (extra) {
      const intercepted = await extra(url, init, paths, ...rest);
      if (intercepted !== undefined) return intercepted;
    }
    assert.ok(url.startsWith("https://interfacepc.music.163.com/eapi/"), `意外请求：${url}`);
    const { path } = decode(init.body);
    paths.push(path);
    if (path === "/api/song/enhance/player/url/v1") return response({ code: 200, data: [audio] });
    assert.equal(path, "/api/v3/song/detail");
    return response({
      code: 200, songs, privileges: songs.map((item) => ({ id: item.id, st: 0, pl: 320000 })),
    });
  };
  return { handler, paths };
}

test("LX: a working NetEase stream never asks an imported LX source", async () => {
  const { handler, paths } = lxRouter({ audio: { id: 1, code: 200, url: "https://m1.music.126.net/song.mp3", type: "mp3", freeTrialInfo: null } });
  const { plugin } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://m1.music.126.net/song.mp3");
  assert.equal(audio.quality, "high");
  // 只有一次网易云取流，没有为回退去查歌曲详情，也没有使用 LX 返回的地址。
  assert.deepEqual(paths, ["/api/song/enhance/player/url/v1"]);
});

test("LX: an inline source takes over when NetEase refuses playback", async () => {
  const songs = [{
    id: 1, name: "夜曲", ar: [{ id: 5, name: "周杰伦" }],
    al: { id: 6, name: "十一月的萧邦", picUrl: "https://p1.music.126.net/cover.jpg" }, dt: 225000,
  }];
  const { handler, paths } = lxRouter({ songs });
  const { plugin, storage } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  const inlineRecord = storage.get("lxSourceState").items[0];
  assert.equal(inlineRecord.id, "inline");
  assert.equal(inlineRecord.origin, "inline");
  assert.equal(inlineRecord.name, "测试音源");
  assert.equal(inlineRecord.version, "1.2.3");
  assert.deepEqual(inlineRecord.sources.wy.actions, ["musicUrl"]);
  assert.deepEqual(inlineRecord.sources.wy.qualitys, ["128k", "320k", "flac"]);

  const audio = await plugin.stream({ id: "1", quality: "lossless" });
  const url = new URL(audio.url);
  assert.equal(url.origin + url.pathname, "https://cdn.example/song.flac");
  assert.equal(url.searchParams.get("name"), "夜曲");
  assert.equal(url.searchParams.get("singer"), "周杰伦");
  assert.equal(url.searchParams.get("songmid"), "1");
  assert.equal(url.searchParams.get("type"), "flac");
  assert.equal(audio.type, "flac");
  assert.equal(audio.quality, "lossless");
  assert.deepEqual(paths, ["/api/song/enhance/player/url/v1", "/api/v3/song/detail"]);
});

test("LX: a script imported from a URL link can serve the fallback", async () => {
  let downloads = 0;
  const scriptUrl = "https://example.invalid/lx-source.js";
  const { plugin, storage } = await setup(lxRouter({
    extra: (url) => {
      if (url !== scriptUrl) return undefined;
      downloads++;
      return scriptResponse(LX_SCRIPT_REQUIRE);
    },
  }).handler);
  await plugin.setSetting({ key: "lxSourceUrls", value: `\n ${scriptUrl} ,\n` });
  assert.equal(downloads, 1);
  const state = storage.get("lxSourceState");
  assert.equal(state.version, 1);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].id, `url:${scriptUrl}`);
  assert.equal(state.items[0].origin, "url");
  assert.equal(state.items[0].url, scriptUrl);
  assert.equal(state.items[0].script, LX_SCRIPT_REQUIRE);
  assert.equal(state.items[0].importedAt > 0, true);
  assert.deepEqual(state.errors, []);

  // 保存同一链接不会重新下载，已有的音源记录保持不变。
  await plugin.setSetting({ key: "lxSourceUrls", value: scriptUrl });
  assert.equal(downloads, 1);
  assert.equal(storage.get("lxSourceState").items[0].importedAt, state.items[0].importedAt);

  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(new URL(audio.url).searchParams.get("type"), "320k");
  assert.equal(audio.quality, "high");

  // 不再列出的链接会被移除。
  await plugin.setSetting({ key: "lxSourceUrls", value: "" });
  assert.equal(storage.get("lxSourceState").items.length, 0);
});

test("LX: a failing source link is reported by URL and does not hide the good one", async () => {
  const good = "https://example.invalid/good.js";
  const bad = "https://example.invalid/missing.js";
  const { plugin, storage } = await setup(lxRouter({
    extra: (url) => {
      if (url === good) return scriptResponse(LX_SCRIPT_REQUIRE);
      if (url === bad) return { ok: false, status: 404, headers: { get: () => null } };
      return undefined;
    },
  }).handler);
  await assert.rejects(plugin.setSetting({ key: "lxSourceUrls", value: `${good}\n${bad}` }), (error) => {
    assert.match(error.message, /LX 音源导入失败/);
    assert.ok(error.message.includes(bad));
    assert.ok(!error.message.includes(good));
    return true;
  });
  const state = storage.get("lxSourceState");
  assert.deepEqual(state.items.map((item) => item.url), [good]);
  assert.equal(state.errors.length, 1);
  assert.equal(state.errors[0].url, bad);
  assert.match(state.errors[0].message, /404/);
  assert.equal(state.errors[0].at > 0, true);
  assert.equal((await plugin.stream({ id: "1" })).quality, "high");
});

test("LX: an HTML page is rejected instead of being executed as a script", async () => {
  const { plugin, storage } = await setup(async () => scriptResponse("<!DOCTYPE html><html></html>", "text/html"));
  await assert.rejects(plugin.setSetting({ key: "lxSourceUrls", value: "https://example.invalid/page.js" }), /网页/);
  assert.equal(storage.get("lxSourceState").items.length, 0);
});

test("LX: when every source fails the message keeps both reasons and no unavailable code", async () => {
  const { handler } = lxRouter();
  const { plugin, storage } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_FAIL });
  await assert.rejects(plugin.stream({ id: "1" }), (error) => {
    assert.equal(error.code, undefined);
    assert.match(error.message, /LX 回退失败/);
    assert.match(error.message, /测试音源：/);
    assert.match(error.message, /无完整播放权限/);
    assert.match(error.message, /音源解析失败/);
    assert.match(error.message, /播放队列和进度未改变/);
    assert.match(error.message, /LX 音源/);
    return true;
  });
  // 失败结果被记下来，LX 页面能看到这次回退。
  const attempts = storage.get("lxSourceState").attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].ok, false);
  assert.equal(attempts[0].trackId, "1");
  assert.equal(attempts[0].failures[0].name, "测试音源");
  assert.match(attempts[0].failures[0].reason, /音源解析失败/);
});

test("LX: the off switch keeps NetEase's own unavailable error", async () => {
  const { handler, paths } = lxRouter();
  const { plugin } = await setup(handler, undefined, { lxFallbackMode: "off" });
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  await assert.rejects(plugin.stream({ id: "1" }), { code: "unavailable" });
  // 关闭回退后连歌曲详情都不会为 LX 再查一次。
  assert.deepEqual(paths, ["/api/song/enhance/player/url/v1"]);
});

test("LX: importing an invalid script reports a clear error and stores nothing usable", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 200 }));
  await assert.rejects(plugin.setSetting({ key: "lxSourceCode", value: "const = ;" }), /LX 音源脚本语法错误/);
  assert.equal(storage.get("lxSourceState").items.length, 0);
  assert.equal(storage.get("lxSourceState").errors.length, 1);
  assert.match(storage.get("lxSourceState").errors[0].message, /语法错误/);

  const noSources = "const lx = globalThis.lx; lx.send(lx.EVENT_NAMES.inited, { sources: {} });";
  await assert.rejects(plugin.setSetting({ key: "lxSourceCode", value: noSources }), /没有声明任何音源/);

  // 有效脚本导入成功后清掉之前的失败记录。
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  assert.equal(storage.get("lxSourceState").items.length, 1);
  assert.deepEqual(storage.get("lxSourceState").errors, []);

  // 清空设置即移除内联音源。
  await plugin.setSetting({ key: "lxSourceCode", value: "" });
  assert.equal(storage.get("lxSourceState").items.length, 0);
});

test("LX: fallback quality follows the playback quality, the setting and the declared qualities", async () => {
  const cases = [
    { quality: "standard", setting: "", declared: ["128k", "320k", "flac"], type: "128k", label: "standard" },
    { quality: "lossless", setting: "", declared: ["128k", "320k", "flac"], type: "flac", label: "lossless" },
    // 音源没有声明 flac 时，无损回退改用它能提供的最高音质。
    { quality: "lossless", setting: "", declared: ["128k", "320k"], type: "320k", label: "high" },
    { quality: "high", setting: "lossless", declared: ["128k", "320k", "flac"], type: "flac", label: "lossless" },
    { quality: "high", setting: "standard", declared: ["128k", "320k", "flac"], type: "128k", label: "standard" },
  ];
  for (const item of cases) {
    const { handler } = lxRouter();
    const { plugin } = await setup(handler, undefined, { lxQuality: item.setting });
    await plugin.setSetting({ key: "lxSourceCode", value: lxQualityScript(item.declared) });
    const audio = await plugin.stream({ id: "1", quality: item.quality });
    const label = `${item.quality}/${item.setting || "跟随"}/${item.declared.join("+")}`;
    assert.equal(new URL(audio.url).searchParams.get("type"), item.type, label);
    assert.equal(audio.quality, item.label, label);
    assert.equal(audio.type, "mp3", label);
  }
});

test("LX: ordinary transport failures never fall back to an LX source", async () => {
  let calls = 0;
  const { plugin } = await setup(async () => { calls++; throw new Error("synthetic transport failure"); });
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  await assert.rejects(plugin.stream({ id: "1" }), /网络/);
  assert.equal(calls, 1);
});

test("LX: a script destructuring globalThis.lx works as well as require('lx')", async () => {
  const { handler } = lxRouter();
  const { plugin } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_GLOBAL });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  const url = new URL(audio.url);
  assert.equal(url.origin + url.pathname, "https://cdn.example/global.mp3");
  assert.equal(url.searchParams.get("songmid"), "1");
  assert.equal(url.searchParams.get("type"), "320k");
});

test("LX: the home page and the LX page list imported sources and import errors", async () => {
  const { plugin } = await setup(async () => response({ code: 200, result: [] }));
  const before = await plugin.home();
  assert.equal(before.sections.some((section) => section.title === "LX 音源"), false);

  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  const after = await plugin.home();
  const section = after.sections.find((item) => item.title === "LX 音源");
  assert.equal(section.links.length, 1);
  assert.equal(section.links[0].title, "已导入 1 个音源");
  assert.equal(section.links[0].subtitle, "测试音源");
  assert.equal(section.links[0].page, "lx");

  const page = await plugin.browse({ page: "lx" });
  assert.equal(page.title, "LX 音源");
  assert.match(page.description, /自动回退/);
  assert.equal(page.sections.length, 1);
  assert.equal(page.sections[0].title, "已导入音源（1 个）");
  const sourceCard = page.sections[0].links[0];
  assert.equal(sourceCard.title, "测试音源 · v1.2.3");
  assert.match(sourceCard.subtitle, /Fixture/);
  assert.equal(sourceCard.page, "lx:source:0");
  const sourcePage = await plugin.browse({ page: sourceCard.page });
  assert.equal(sourcePage.title, "测试音源 · v1.2.3");
  assert.match(sourcePage.description, /名称：测试音源/);
  assert.match(sourcePage.description, /作者：Fixture/);
  assert.match(sourcePage.description, /wy（测试音源）：动作 musicUrl；音质 128k、320k、flac/);

  // 只粘贴了脚本、尚未成功导入时，首页仍给出入口。
  const { plugin: pending } = await setup(async () => response({ code: 200, result: [] }), undefined, { lxSourceCode: "script" });
  const home = await pending.home();
  const pendingSection = home.sections.find((item) => item.title === "LX 音源");
  assert.equal(pendingSection.links[0].title, "尚未导入音源");
  const emptyPage = await pending.browse({ page: "lx" });
  assert.equal(emptyPage.sections[0].title, "尚未导入音源");
  assert.match(emptyPage.description, /设置 → 插件 → 网易云音乐/);
});

test("LX: a lazily configured source link is synced on the first refused playback", async () => {
  const scriptUrl = "https://example.invalid/lazy.js";
  let downloads = 0;
  const { plugin, storage } = await setup(lxRouter({
    extra: (url) => {
      if (url !== scriptUrl) return undefined;
      downloads++;
      return scriptResponse(LX_SCRIPT_REQUIRE);
    },
  }).handler, undefined, { lxSourceUrls: scriptUrl });
  assert.equal(storage.has("lxSourceState"), false);
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(downloads, 1);
  assert.equal(storage.get("lxSourceState").items[0].id, `url:${scriptUrl}`);
  assert.equal(audio.url.startsWith("https://cdn.example/song.flac"), true);
});

test("LX: lx.request, buffer and md5 in the sandbox support a normal source script", async () => {
  const seen = [];
  const jsonResponse = (body, status = 200) => ({
    ok: status >= 200 && status < 300, status, statusText: "OK",
    headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    text: async () => JSON.stringify(body),
  });
  const { plugin } = await setup(lxRouter({
    extra: (url, init) => {
      if (url !== "https://api.example/play") return undefined;
      seen.push({ method: init.method, headers: init.headers, body: JSON.parse(init.body) });
      return jsonResponse({ code: 200, data: { url: "https://cdn.example/api.flac" } });
    },
  }).handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUEST });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://cdn.example/api.flac");
  assert.equal(audio.type, "flac");
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "POST");
  const expected = createHash("md5").update("Song 1" + "1").digest("hex");
  assert.equal(seen[0].headers["X-Token"], expected);
  const payload = JSON.parse(Buffer.from(seen[0].body.payload, "base64").toString("utf8"));
  assert.deepEqual(payload, { name: "Song 1", token: expected });
  // musicInfo.songmid 与 LX 协议一致，是数字。
  assert.equal(seen[0].body.songmid, 1);
  assert.equal(seen[0].headers["Content-Type"], "application/json");
});

test("LX: a script whose request fails reports the failure and never leaks the source URL", async () => {
  const { plugin } = await setup(lxRouter({
    extra: (url) => {
      if (url !== "https://api.example/play") return undefined;
      throw new Error("synthetic transport failure");
    },
  }).handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUEST });
  await assert.rejects(plugin.stream({ id: "1" }), (error) => {
    assert.match(error.message, /LX 回退失败/);
    assert.match(error.message, /网络请求失败/);
    assert.ok(!error.message.includes("api.example"));
    return true;
  });
});

test("LX: unknown pages and imported record ids never break the LX page", async () => {
  const { plugin, storage } = await setup(async () => response({ code: 200, result: [] }));
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  const imported = storage.get("lxSourceState").items[0];
  storage.set("lxSourceState", {
    version: 1,
    items: [
      { id: "weird-id", origin: "inline", url: "", name: "无来源信息的音源", script: "", sources: {}, importedAt: 0 },
      imported,
    ],
    errors: [{ url: "https://example.invalid/bad.js", at: 1, message: "下载失败（HTTP 500）" }],
  });
  const page = await plugin.browse({ page: "lx" });
  assert.equal(page.sections[0].title, "已导入音源（2 个）");
  assert.equal(page.sections[0].links[0].title, "无来源信息的音源");
  assert.equal(page.sections[0].links[1].title, "测试音源 · v1.2.3");
  assert.equal(page.sections[1].title, "导入失败（1 个）");
  assert.match(page.sections[1].links[0].subtitle, /下载失败（HTTP 500）/);
  const errorPage = await plugin.browse({ page: page.sections[1].links[0].page });
  assert.equal(errorPage.title, "导入失败");
  assert.match(errorPage.description, /https:\/\/example\.invalid\/bad\.js/);
  assert.match(errorPage.description, /下载失败（HTTP 500）/);
  await assert.rejects(plugin.browse({ page: "lx:missing" }), { code: "unsupported" });
  await assert.rejects(plugin.browse({ page: "lx:attempt:abc" }), { code: "unsupported" });
});

test("LX: the plugin declares its own id and an LX sidebar page that the host can open", async () => {
  const manifest = JSON.parse(readFileSync(new URL("./plugin.json", import.meta.url), "utf8"));
  // 不能用官方插件的 id，否则安装时会互相覆盖。
  assert.equal(manifest.id, "netease-lx");
  const nav = manifest.navigation.find((item) => item.page === "lx");
  assert.ok(nav, "navigation should include the LX page");
  assert.equal(nav.title, "LX 音源");
  assert.equal(manifest.permissions.network.includes("*"), true);
  // 设置项与页面说明不直白提 VIP。
  assert.ok(!JSON.stringify(manifest).includes("VIP"));
});

test("LX: VIP songs stay clickable once a fallback source is configured", async () => {
  // 网易云把这首歌标为无播放权限（pl: 0），取流也返回无地址。
  const restrictedSong = { ...song(1), name: "夜曲" };
  const handler = async (url, init) => {
    if (url.startsWith("https://music.163.com/api/cloudsearch/pc")) {
      return response({ code: 200, result: { songs: [restrictedSong], songCount: 1 } });
    }
    assert.ok(url.startsWith("https://interfacepc.music.163.com/eapi/"), `意外请求：${url}`);
    const { path } = decode(init.body);
    if (path === "/api/v3/song/detail") {
      return response({ code: 200, songs: [restrictedSong], privileges: [{ id: 1, st: 0, pl: 0 }] });
    }
    assert.equal(path, "/api/song/enhance/player/url/v1");
    return response({ code: 200, data: [{ id: 1, url: null, code: 404 }] });
  };

  // 没有 LX 音源时保持原样：受限歌曲标灰、不可点。
  const { plugin } = await setup(handler);
  assert.equal((await plugin.search({ query: "夜曲" })).tracks[0].unavailable, true);

  // 导入 LX 音源后，同一首歌不再标灰，点击能走到回退并成功播放。
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  const track = (await plugin.search({ query: "夜曲" })).tracks[0];
  assert.equal(track.unavailable, false);
  const audio = await plugin.stream({ id: track.id, quality: "high" });
  assert.equal(new URL(audio.url).searchParams.get("name"), "夜曲");

  // 关闭回退后恢复标灰，不会假装能播。
  const { plugin: off } = await setup(handler, undefined, { lxFallbackMode: "off" });
  await off.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  assert.equal((await off.search({ query: "夜曲" })).tracks[0].unavailable, true);
});

test("LX: fallback results are recorded and visible on the home page and LX pages", async () => {
  const { handler } = lxRouter();
  const { plugin, storage } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_REQUIRE });
  await plugin.stream({ id: "1", quality: "high" });

  const attempts = storage.get("lxSourceState").attempts;
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].ok, true);
  assert.equal(attempts[0].trackId, "1");
  assert.equal(attempts[0].usedSource, "测试音源");
  assert.equal(attempts[0].usedQuality, "320k");
  assert.match(attempts[0].nativeReason, /无完整播放权限/);

  const home = await plugin.home();
  const section = home.sections.find((item) => item.title === "LX 音源");
  assert.equal(section.links.length, 2);
  assert.equal(section.links[1].title, "上次回退成功：Song 1");
  assert.equal(section.links[1].page, "lx:attempt:0");
  assert.match(section.links[1].subtitle, /测试音源/);

  const page = await plugin.browse({ page: "lx" });
  const history = page.sections.find((item) => /^最近回退/.test(item.title));
  assert.equal(history.links.length, 1);
  assert.match(history.links[0].title, /^成功 · Song 1/);
  assert.equal(history.links[0].page, "lx:attempt:0");

  const detail = await plugin.browse({ page: history.links[0].page });
  assert.equal(detail.title, "回退详情");
  assert.match(detail.description, /结果：成功，由 测试音源 提供（320k）/);
  assert.match(detail.description, /网易云：/);
  assert.deepEqual(detail.sections, []);

  // 换成一个必然失败的音源，最新一条记录变成失败，首页和详情同步更新。
  await plugin.setSetting({ key: "lxSourceCode", value: LX_SCRIPT_FAIL });
  await assert.rejects(plugin.stream({ id: "1" }));
  const after = (await plugin.home()).sections.find((item) => item.title === "LX 音源");
  assert.equal(after.links[1].title, "上次回退失败：Song 1");
  assert.match(after.links[1].subtitle, /测试音源：.*音源解析失败/);
  const failed = await plugin.browse({ page: "lx:attempt:0" });
  assert.match(failed.description, /结果：失败/);
  assert.match(failed.description, /测试音源：.*音源解析失败/);

  // 失效的记录编号给出空页面而不是报错。
  const gone = await plugin.browse({ page: "lx:attempt:99" });
  assert.equal(gone.title, "回退详情");
  assert.equal(gone.description, undefined);
  assert.deepEqual(gone.sections, []);
});

test("LX: a script that logs with console.group and friends still works", async () => {
  const script = `${LX_HEADER}
const { EVENT_NAMES, on, send } = require("lx")
on(EVENT_NAMES.request, (data) => {
  console.group("fetching")
  console.log("song", data.info.musicInfo.name)
  console.table([data.info.type])
  console.time("t"); console.timeEnd("t"); console.count("x")
  console.groupEnd()
  return Promise.resolve("https://cdn.example/grouped.mp3")
})
send(EVENT_NAMES.inited, {
  sources: { wy: { name: "测试音源", type: "music", actions: ["musicUrl"], qualitys: ["128k"] } },
})
`;
  const { handler } = lxRouter();
  const { plugin } = await setup(handler);
  await plugin.setSetting({ key: "lxSourceCode", value: script });
  const audio = await plugin.stream({ id: "1", quality: "high" });
  assert.equal(audio.url, "https://cdn.example/grouped.mp3");
});

test("LX: scripts up to 2MB are accepted and larger ones are refused", async () => {
  const { plugin } = await setup(async () => response({ code: 200 }));
  // 现有音源里 fish 的脚本约 600KB，之前 512KB 的上限会把它挡住。
  const padding = "// " + "x".repeat(600 * 1024) + "\n";
  await plugin.setSetting({ key: "lxSourceCode", value: padding + LX_SCRIPT_REQUIRE });
  assert.equal(JSON.parse(JSON.stringify(await plugin.home())).sections.some((s) => s.title === "LX 音源"), true);
  await assert.rejects(plugin.setSetting({ key: "lxSourceCode", value: padding + padding + padding + padding + LX_SCRIPT_REQUIRE }), /脚本文件过大/);
});

test("LX: configured links are imported when the LX page or home opens, without setSetting", async () => {
  // 宿主保存设置时插件不一定收到 setSetting（应用刚启动、插件还没跑起来），
  // 此时只设置了 lxSourceUrls、存储里没有任何音源记录。
  const scriptUrl = "https://example.invalid/auto.js";
  let downloads = 0;
  const { plugin, storage } = await setup(lxRouter({
    extra: (url) => {
      if (url !== scriptUrl) return undefined;
      downloads++;
      return scriptResponse(LX_SCRIPT_REQUIRE);
    },
  }).handler, undefined, { lxSourceUrls: scriptUrl });
  const page = await plugin.browse({ page: "lx" });
  assert.equal(downloads, 1);
  assert.equal(storage.get("lxSourceState").items.length, 1);
  assert.equal(page.sections[0].title, "已导入音源（1 个）");
  assert.equal(page.sections[0].links[0].title, "测试音源 · v1.2.3");

  // 再次打开不会重复下载。
  await plugin.browse({ page: "lx" });
  await plugin.home();
  assert.equal(downloads, 1);
});

test("LX: home imports pending links and a broken link is recorded once without breaking the page", async () => {
  const bad = "https://example.invalid/broken.js";
  let fetches = 0;
  const { plugin, storage } = await setup(lxRouter({
    extra: (url) => {
      if (url !== bad) return undefined;
      fetches++;
      return { ok: false, status: 404, headers: { get: () => null } };
    },
  }).handler, undefined, { lxSourceUrls: bad });
  const first = await plugin.home();
  assert.equal(fetches, 1);
  const section = first.sections.find((item) => item.title === "LX 音源");
  assert.ok(section, "home should still show the LX section");
  assert.equal(section.links[0].title, "尚未导入音源");
  assert.match(section.links[0].subtitle, /1 个音源导入失败/);
  assert.equal(storage.get("lxSourceState").errors.length, 1);
  assert.match(storage.get("lxSourceState").errors[0].message, /404/);

  // 失败链接一分钟内不会因为再次打开首页而反复下载。
  await plugin.home();
  await plugin.browse({ page: "lx" });
  assert.equal(fetches, 1);
  const page = await plugin.browse({ page: "lx" });
  assert.equal(page.sections.find((item) => item.title === "导入失败（1 个）").links.length, 1);
});
