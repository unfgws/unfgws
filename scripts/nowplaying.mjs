// Builds the ListenBrainz card as build/nowplaying.svg, renders it to
// build/nowplaying.png, and encodes it as assets/nowplaying.webp with headless
// Chrome. Also writes build/nowplaying.json so CI can append lightweight track
// history to history/nowplaying.jsonl instead of archiving image binaries.
// GitHub serves repo SVGs with a policy that blocks the embedded cover and font.
// Layout follows the listening card on the personal site home page.
//
// Env: LISTENBRAINZ_USER (default "unfgws"), CHROME (browser path).
// Offline testing: FIXTURE (saved API response), FIXTURE_COVER (local image file).
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const user = process.env.LISTENBRAINZ_USER || "unfgws";
const svgOut = fileURLToPath(new URL("../build/nowplaying.svg", import.meta.url));
const pngOut = fileURLToPath(new URL("../build/nowplaying.png", import.meta.url));
const webpOut = fileURLToPath(new URL("../assets/nowplaying.webp", import.meta.url));
const metaOut = fileURLToPath(new URL("../build/nowplaying.json", import.meta.url));
const webpHtmlOut = fileURLToPath(new URL("../build/encode-webp.html", import.meta.url));

const widths = JSON.parse(await readFile(new URL("./inter-widths.json", import.meta.url), "utf8"));
const fontB64 = (await readFile(new URL("./fonts/inter-latin.woff2", import.meta.url))).toString("base64");

const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Text width in px from Inter advance widths (small safety margin included).
function measure(s, size, kind) {
  let units = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0);
    units += widths[kind][c] ?? (c >= 0x2e80 ? 1000 : 620);
  }
  return (units / 1000) * size * 1.02;
}

function fit(s, size, kind, max) {
  if (measure(s, size, kind) <= max) return s;
  let t = s;
  while (t.length > 1 && measure(t + "…", size, kind) > max) t = t.slice(0, -1);
  return t.trimEnd() + "…";
}

async function fetchWithRetry(url, options, label) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url, options);
      if (attempt < 3 && (response.status === 429 || response.status >= 500)) {
        console.warn(label + ": HTTP " + response.status + ", retrying (" + attempt + "/3)");
      } else {
        return response;
      }
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(label + ": " + error.message + ", retrying (" + attempt + "/3)");
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** (attempt - 1)));
  }
  throw new Error(label + ": request failed after 3 attempts");
}

async function latest() {
  if (process.env.FIXTURE) return JSON.parse(await readFile(process.env.FIXTURE, "utf8"));

  const headers = {
    "User-Agent": "unfgws-github-profile-card/2.2 (https://github.com/unfgws/unfgws)",
    Accept: "application/json",
  };
  const root = "https://api.listenbrainz.org/1/user/" + encodeURIComponent(user);
  const nowRes = await fetchWithRetry(root + "/playing-now", { headers }, "ListenBrainz playing-now");
  let playing = null;
  if (nowRes.ok) {
    const nowData = await nowRes.json();
    playing = nowData?.payload?.listens?.[0] || null;
  } else if (nowRes.status !== 404) {
    throw new Error("ListenBrainz playing-now responded " + nowRes.status);
  }

  // The playing-now response is not guaranteed to include server-side MBID
  // enrichment. Recent listens do, so find the same recording and borrow its
  // resolved mapping for artwork.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const res = await fetchWithRetry(root + "/listens?count=10", { headers }, "ListenBrainz listens");
  if (!res.ok) throw new Error("ListenBrainz listens responded " + res.status);
  const data = await res.json();
  const listens = data?.payload?.listens || [];

  const norm = (value) => String(value || "").normalize("NFKC").trim().toLocaleLowerCase();
  if (playing) {
    const liveMeta = playing.track_metadata || {};
    const match = listens.find((listen) => {
      const meta = listen.track_metadata || {};
      return norm(meta.track_name) === norm(liveMeta.track_name) &&
        norm(meta.artist_name) === norm(liveMeta.artist_name) &&
        (!liveMeta.release_name || !meta.release_name || norm(meta.release_name) === norm(liveMeta.release_name));
    });
    if (match?.track_metadata?.mbid_mapping && !liveMeta.mbid_mapping) {
      playing.track_metadata = {
        ...liveMeta,
        mbid_mapping: match.track_metadata.mbid_mapping,
      };
    }
    return { track: playing, playing_now: true };
  }
  return { track: listens[0] || null, playing_now: false };
}

async function coverData(track) {
  if (process.env.FIXTURE_COVER) {
    const buf = await readFile(process.env.FIXTURE_COVER);
    return "data:image/png;base64," + buf.toString("base64");
  }

  const metadata = track?.track_metadata || {};
  const mapping = metadata.mbid_mapping || {};
  const info = metadata.additional_info || {};
  const artist = metadata.artist_name || "";
  const album = metadata.release_name || "";
  const title = metadata.track_name || "";
  const norm = (value) => String(value || "").normalize("NFKC").trim().toLocaleLowerCase();

  const release = mapping.caa_release_mbid || mapping.release_mbid ||
    info.caa_release_mbid || info.release_mbid;
  const imageId = mapping.caa_id || info.caa_id;
  const releaseGroup = mapping.release_group_mbid || info.release_group_mbid;
  const candidates = [];

  // Submitted artwork URLs first.
  for (const value of [
    info.artwork_url, info.cover_art_url, info.album_art_url, info.image_url,
    mapping.artwork_url, mapping.cover_art_url,
  ]) {
    if (typeof value === "string" && /^https:\/\//i.test(value)) candidates.push(value);
  }

  // Try the mapped CAA image, then the release's front cover at both sizes.
  if (release) {
    if (imageId) {
      candidates.push(
        "https://coverartarchive.org/release/" + encodeURIComponent(release) +
        "/" + encodeURIComponent(imageId) + "-500.jpg"
      );
    }
    candidates.push(
      "https://coverartarchive.org/release/" + encodeURIComponent(release) + "/front-500",
      "https://coverartarchive.org/release/" + encodeURIComponent(release) + "/front-250"
    );
  }

  // Then try release-group artwork.
  if (releaseGroup) {
    candidates.push(
      "https://coverartarchive.org/release-group/" + encodeURIComponent(releaseGroup) + "/front-500",
      "https://coverartarchive.org/release-group/" + encodeURIComponent(releaseGroup) + "/front-250"
    );
  }

  // Last source: Apple/iTunes catalogue, checking exact album and track matches first.
  const searches = [
    ...(album ? [{ term: artist + " " + album, entity: "album", match: album }] : []),
    { term: artist + " " + title, entity: "song", match: title },
  ];
  for (const search of searches) {
    try {
      const endpoint = "https://itunes.apple.com/search?limit=12&entity=" +
        search.entity + "&term=" + encodeURIComponent(search.term);
      const response = await fetch(endpoint, {
        headers: { "User-Agent": "unfgws-github-profile-card/2.2" },
      });
      if (!response.ok) {
        console.log("iTunes artwork search: HTTP " + response.status);
        continue;
      }
      const results = (await response.json()).results || [];
      const exact = results.filter((item) =>
        norm(item.artistName) === norm(artist) &&
        norm(search.entity === "album" ? item.collectionName : item.trackName) === norm(search.match)
      );
      const sameArtist = results.filter((item) =>
        norm(item.artistName) === norm(artist) && !exact.includes(item)
      );
      for (const item of [...exact, ...sameArtist]) {
        if (item.artworkUrl100) {
          candidates.push(item.artworkUrl100.replace(/\d+x\d+bb\./, "600x600bb."));
        }
      }
    } catch (err) {
      console.log("iTunes artwork search:", err.message);
    }
  }

  // Static PNGs cannot run browser onerror handlers. This is the equivalent:
  // fetch each candidate in order and use the first real image response.
  const uniqueCandidates = [...new Set(candidates)];
  for (const url of uniqueCandidates) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "unfgws-github-profile-card/2.2 (https://github.com/unfgws/unfgws)" },
        redirect: "follow",
      });
      if (!res.ok) {
        console.log("cover: " + res.status + " for " + url);
        continue;
      }
      const type = res.headers.get("content-type") || "";
      if (!type.startsWith("image/")) {
        console.log("cover: skipped non-image response (" + type + ") from " + url);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) continue;
      console.log("cover: " + type + ", " + buf.length + " bytes from " + res.url);
      return "data:" + type + ";base64," + buf.toString("base64");
    } catch (err) {
      console.log("cover: " + err.message + " for " + url);
    }
  }

  console.log("cover: no usable artwork candidate found");
  return null;
}
function card({ status, title, artist, album, cover, live }) {
  // Geometry, in px, taken from the site's 26rem card.
  const W = 416;
  const trackX = 17;
  const trackW = W - 34;
  const trackY = 17 + 44.8;
  const artSize = 192;
  const edge = trackX + trackW - 1 - 12.8; // right edge of track content
  const artX = edge - artSize;
  const artY = trackY + 1 + 16;
  const maxText = 352;
  const padX = 6.08;
  const padY = 1.28;

  const chips = [
    { text: title, size: 23.2, weight: 600, kind: "semi", lh: 1.2, cls: "t" },
    { text: artist, size: 16, weight: 650, kind: "semi", lh: 1.35, cls: "a" },
    album && { text: album, size: 13.44, weight: 450, kind: "album", lh: 1.35, cls: "b" },
  ].filter(Boolean);

  let y = artY + artSize + 16;
  const chipSvg = chips
    .map((c) => {
      const text = fit(c.text, c.size, c.kind, maxText - padX * 2);
      const w = measure(text, c.size, c.kind) + padX * 2;
      const h = c.size * c.lh + padY * 2;
      const svg = `<rect x="${(edge - w).toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="4.8" fill="rgba(255,255,255,.46)"/>
<text class="${c.cls}" x="${(edge - padX).toFixed(1)}" y="${(y + h / 2).toFixed(1)}" text-anchor="end" dominant-baseline="central">${esc(text)}</text>`;
      y += h + 5.6;
      return svg;
    })
    .join("\n");
  const stackBottom = y - 5.6;
  const trackH = stackBottom + 16 + 1 - trackY;
  const H = Math.round((trackY + trackH + 16 + 1) * 10) / 10;
  const cx = trackX + trackW / 2;
  const cy = trackY + trackH / 2;

  // Glow: the artwork, scaled to cover 1.24x the track box, blurred.
  const glowScale = (Math.max(trackW * 1.24, trackH * 1.24) / 300) * 1.12;
  const glowSize = 300 * glowScale;

  const bars = [6.4, 12.48, 16, 12.48, 6.4]
    .map(
      (h, i) =>
        `<rect class="${live ? "eq e" + (i % 3) : ""}" x="${25 + i * 4}" y="${(39.4 - h / 2).toFixed(2)}" width="2" height="${h}" rx="1" fill="#656a6e"/>`,
    )
    .join("");

  const artBlock = cover
    ? `<g clip-path="url(#artclip)"><use href="#art" transform="translate(${artX + 1} ${artY + 1}) scale(${(artSize - 2) / 300})"/></g>`
    : `<path d="M${artX + 86} ${artY + 118}V${artY + 76}l30 -6v42" fill="none" stroke="#858b91" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><ellipse cx="${artX + 80}" cy="${artY + 118}" rx="8" ry="6" fill="#858b91"/><ellipse cx="${artX + 110}" cy="${artY + 112}" rx="8" ry="6" fill="#858b91"/>`;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(status)}: ${esc(title)} by ${esc(artist)}">
<style>
@font-face{font-family:"Inter";font-weight:100 900;src:url(data:font/woff2;base64,${fontB64}) format("woff2")}
text{font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",Helvetica,Arial,sans-serif}
.s{font-size:12.8px;font-weight:650;letter-spacing:.576px;fill:#656a6e}
.l{font-size:11.84px;font-weight:500;fill:#656a6e}
.t{font-size:23.2px;font-weight:600;fill:${cover ? "#fff" : "#202122"}}
.a{font-size:16px;font-weight:650;fill:${cover ? "#fff" : "#202122"}}
.b{font-size:13.44px;font-weight:450;fill:${cover ? "#fff" : "#54595d"}}
.eq{transform-box:fill-box;transform-origin:center;animation:eq 1.2s ease-in-out infinite}
.e1{animation-delay:-.4s}.e2{animation-delay:-.8s}
@keyframes eq{0%,100%{transform:scaleY(.45)}50%{transform:scaleY(1)}}
@media (prefers-reduced-motion:reduce){.eq{animation:none}}
</style>
<defs>
${cover ? `<image id="art" width="300" height="300" href="${cover}"/>` : ""}
<clipPath id="box"><rect x="${trackX}" y="${trackY}" width="${trackW}" height="${trackH.toFixed(1)}" rx="16"/></clipPath>
<clipPath id="artclip"><rect x="${artX + 1}" y="${artY + 1}" width="${artSize - 2}" height="${artSize - 2}" rx="11"/></clipPath>
<filter id="blur" x="-10%" y="-10%" width="120%" height="120%"><feGaussianBlur stdDeviation="18"/><feColorMatrix type="saturate" values="1.35"/></filter>
<filter id="s1" x="-50%" y="-40%" width="200%" height="190%"><feDropShadow dx="0" dy="14.4" stdDeviation="15" flood-color="#000" flood-opacity=".58"/></filter>
<filter id="s2" x="-50%" y="-40%" width="200%" height="190%"><feDropShadow dx="0" dy="3.8" stdDeviation="4.4" flood-color="#000" flood-opacity=".38"/></filter>
</defs>
<rect width="${W}" height="${H}" rx="22.4" fill="#aeb3b8"/>
<rect x="1" y="1" width="${W - 2}" height="${H - 2}" rx="21.4" fill="#242629"/>
<rect x="5" y="5" width="${W - 10}" height="${H - 10}" rx="17.4" fill="#555a5f"/>
<rect x="6" y="6" width="${W - 12}" height="${H - 12}" rx="16.4" fill="#e4e6e8"/>
${bars}
<text class="s" x="54.2" y="39.4" dominant-baseline="central">${esc(status)}</text>
<text class="l" x="${W - 25}" y="39.4" text-anchor="end" dominant-baseline="central">ListenBrainz</text>
<g clip-path="url(#box)">
${cover ? `<use href="#art" opacity=".85" filter="url(#blur)" transform="translate(${(cx - glowSize / 2).toFixed(1)} ${(cy - glowSize / 2).toFixed(1)}) scale(${glowScale.toFixed(3)})"/>` : ""}
<rect x="${artX}" y="${artY}" width="${artSize}" height="${artSize}" rx="12" fill="#eaecf0" filter="url(#s1)"/>
<rect x="${artX}" y="${artY}" width="${artSize}" height="${artSize}" rx="12" fill="#eaecf0" filter="url(#s2)"/>
<rect x="${artX + .5}" y="${artY + .5}" width="${artSize - 1}" height="${artSize - 1}" rx="11.5" fill="#eaecf0" stroke="#d8dadd"/>
${artBlock}
${chipSvg}
</g>
<rect x="${trackX + .5}" y="${trackY + .5}" width="${trackW - 1}" height="${(trackH - 1).toFixed(1)}" rx="15.5" fill="none" stroke="rgba(30,34,38,.14)"/>
</svg>
`;
}

let data;
try {
  data = await latest();
} catch (error) {
  try {
    await readFile(webpOut);
    console.warn("ListenBrainz unavailable; keeping the existing card unchanged:", error.message);
    process.exit(0);
  } catch (fileError) {
    if (fileError.code !== "ENOENT") throw fileError;
    throw error;
  }
}
const track = data?.track;
const metadata = track?.track_metadata;
const trackName = metadata?.track_name || "Unknown track";
const artistName = metadata?.artist_name || "Unknown artist";
const albumName = metadata?.release_name || "";
if (metadata) console.log("track:", trackName, "—", artistName);

const cover = metadata ? await coverData(track) : null;
let svg;
if (!metadata) {
  svg = card({ status: "LISTENBRAINZ", title: "No listens found yet", artist: user, album: "", cover: null, live: false });
} else {
  svg = card({
    status: "LATEST TRACK",
    title: trackName,
    artist: artistName,
    album: albumName,
    cover,
    live: false,
  });
}

await mkdir(new URL("../build/", import.meta.url), { recursive: true });
await writeFile(svgOut, svg);

const height = Math.ceil(Number(svg.match(/viewBox="0 0 416 ([\d.]+)"/)[1]));
const chrome = process.env.CHROME || "google-chrome";
execFileSync(
  chrome,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--hide-scrollbars",
    "--default-background-color=00000000",
    "--force-device-scale-factor=2",
    "--virtual-time-budget=3000",
    `--window-size=416,${height}`,
    `--screenshot=${pngOut}`,
    `file://${svgOut}`,
  ],
  { stdio: "ignore" },
);

// Encode the 2x PNG screenshot to lossy WebP with alpha via Chrome's canvas API
// so CI needs no extra apt/npm image dependencies.
const pngB64 = (await readFile(pngOut)).toString("base64");
const encoderHtml = `<!doctype html><meta charset="utf-8"><script>
const img = new Image();
img.onload = () => {
  const c = document.createElement("canvas");
  c.width = img.naturalWidth;
  c.height = img.naturalHeight;
  c.getContext("2d").drawImage(img, 0, 0);
  const el = document.createElement("pre");
  el.textContent = c.toDataURL("image/webp", 0.86);
  document.body.appendChild(el);
};
img.src = "data:image/png;base64,${pngB64}";
</script><body></body>`;
await writeFile(webpHtmlOut, encoderHtml);
const dom = execFileSync(
  chrome,
  [
    "--headless=new",
    "--no-sandbox",
    "--disable-gpu",
    "--virtual-time-budget=3000",
    "--dump-dom",
    `file://${webpHtmlOut}`,
  ],
  { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 10 * 1024 * 1024 },
);
const webpMatch = dom.match(/data:image\/webp;base64,([A-Za-z0-9+/=]+)/);
if (!webpMatch) throw new Error("Failed to encode WebP via headless Chrome");
const webpBuf = Buffer.from(webpMatch[1], "base64");
await writeFile(webpOut, webpBuf);

await writeFile(
  metaOut,
  JSON.stringify(
    {
      track: metadata ? trackName : null,
      artist: metadata ? artistName : null,
      album: metadata ? albumName : null,
      playing_now: Boolean(data?.playing_now),
      listened_at: typeof track?.listened_at === "number" ? track.listened_at : null,
      has_cover: Boolean(cover),
      updated_at: new Date().toISOString(),
    },
    null,
    2,
  ) + "\n",
);

console.log(`wrote ${webpOut} (${webpBuf.length} bytes) and ${metaOut}`);
