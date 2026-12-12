// lamp sync: follow the Mac screen's colour while it runs, put the lamp back on exit.
//
// Foreground only, on purpose. The deleted reactive layer felt haunted because it
// ran when nobody asked; this runs exactly as long as its terminal does.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Device, LampUnreachable } from "./miio";

// Calibration knobs. The right values depend on the room and the film, so they
// are named here rather than buried in the maths.
const INTERVAL_MS = 250; // one capture takes about 0.15 s, and the lamp took 30 commands in 0.76 s
const FADE_MS = 250; // fade as long as the gap, so the light glides instead of stepping
const MIN_BRIGHTNESS = 5; // a black frame dims the lamp, it never goes dark
const MAX_BRIGHTNESS = 100;
const MIN_CHANGE = 12; // skip updates smaller than this, so a still frame sends nothing
const VIVID_WEIGHT = 6; // how much more a saturated, bright pixel counts than a grey one

export type Rgb = [number, number, number];

/** Every pixel of an uncompressed 24- or 32-bit BMP, the format sips writes. */
export function bmpPixels(bmp: Buffer): Rgb[] {
  if (bmp.toString("ascii", 0, 2) !== "BM") throw new Error("not a BMP");
  const dataStart = bmp.readUInt32LE(10);
  const width = bmp.readInt32LE(18);
  const height = Math.abs(bmp.readInt32LE(22)); // negative means top-down, same pixels
  const bytesPerPixel = bmp.readUInt16LE(28) / 8;
  const rowSize = Math.ceil((width * bytesPerPixel) / 4) * 4; // rows are padded to 4 bytes

  const pixels: Rgb[] = [];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = dataStart + y * rowSize + x * bytesPerPixel;
      pixels.push([bmp[i + 2]!, bmp[i + 1]!, bmp[i]!]); // stored blue first
    }
  }
  return pixels;
}

/**
 * The colour the screen "feels" like. A plain average turns a red car on a grey
 * road into beige, so saturated, bright pixels count more than grey ones. A
 * grey screen still averages to grey, because every pixel keeps a weight of 1.
 */
export function dominantColour(pixels: Rgb[]): Rgb {
  let r = 0;
  let g = 0;
  let b = 0;
  let total = 0;
  for (const [pr, pg, pb] of pixels) {
    const max = Math.max(pr, pg, pb);
    const min = Math.min(pr, pg, pb);
    const saturation = max === 0 ? 0 : (max - min) / max;
    const weight = 1 + VIVID_WEIGHT * saturation * (max / 255);
    r += pr * weight;
    g += pg * weight;
    b += pb * weight;
    total += weight;
  }
  return [r / total, g / total, b / total];
}

/** Screen values are gamma-encoded; an LED mixes light linearly. */
function toLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Split a screen colour into what the lamp can show: a hue at full strength,
 * and a brightness. The hue is taken in linear light, which keeps an orange
 * orange on the LED instead of washing out to peach. Brightness follows the
 * brightest channel rather than luminance, so a deep blue scene lights the
 * room instead of nearly switching the lamp off.
 */
export function screenToLamp([r, g, b]: Rgb): { rgb: number; brightness: number } {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const max = Math.max(lr, lg, lb, 1e-6);
  const rgb = (Math.round((lr / max) * 255) << 16) | (Math.round((lg / max) * 255) << 8) | Math.round((lb / max) * 255);

  const value = Math.max(r, g, b) / 255; // 0 to 1, already perceptual
  const brightness = Math.round(MIN_BRIGHTNESS + value * (MAX_BRIGHTNESS - MIN_BRIGHTNESS));
  return { rgb: Math.max(1, rgb), brightness };
}

/** True when the new reading differs enough from the last one sent to be worth a packet. */
export function changedEnough(last: { rgb: number; brightness: number } | null, next: { rgb: number; brightness: number }): boolean {
  if (!last) return true;
  const channelDiff =
    Math.abs((last.rgb >> 16) - (next.rgb >> 16)) +
    Math.abs(((last.rgb >> 8) & 0xff) - ((next.rgb >> 8) & 0xff)) +
    Math.abs((last.rgb & 0xff) - (next.rgb & 0xff));
  return channelDiff >= MIN_CHANGE || Math.abs(last.brightness - next.brightness) >= 3;
}

/** Grab the screen and shrink it to 32x18. About 0.15 s. */
function sampleScreen(dir: string, display: number | undefined): Rgb[] {
  const jpg = join(dir, "screen.jpg");
  const bmp = join(dir, "screen.bmp");
  const shot = ["screencapture", "-x", "-t", "jpg"];
  if (display !== undefined) shot.push("-D", String(display));
  shot.push(jpg);

  if (!Bun.spawnSync(shot).success) {
    throw new Error("screencapture failed. Give your terminal Screen Recording permission in System Settings > Privacy & Security");
  }
  if (!Bun.spawnSync(["sips", "-z", "18", "32", "-s", "format", "bmp", jpg, "--out", bmp]).success) {
    throw new Error("sips could not shrink the screenshot");
  }
  return bmpPixels(readFileSync(bmp));
}

type Before = { power: string; brightness: number; kelvin: number; rgb: number; temperatureMode: boolean };

/** Remember how the lamp was, so stopping a sync puts it back exactly. */
async function snapshot(dev: Device): Promise<Before> {
  const props = (await dev.call("get_prop", ["power", "bright", "ct", "rgb", "color_mode"])) as (string | number)[];
  return {
    power: String(props[0]),
    brightness: Number(props[1]),
    kelvin: Number(props[2]),
    rgb: Number(props[3]),
    temperatureMode: String(props[4]) === "2",
  };
}

async function restore(dev: Device, before: Before): Promise<void> {
  console.log("\nPutting the lamp back.");
  if (before.power !== "on") {
    await dev.call("set_power", ["off", "smooth", 500]);
  } else if (before.temperatureMode) {
    await dev.call("set_ct_abx", [before.kelvin, "smooth", 500]);
    await dev.call("set_bright", [before.brightness, "smooth", 500]);
  } else {
    await dev.call("set_rgb", [Math.max(1, before.rgb), "smooth", 500]);
    await dev.call("set_bright", [before.brightness, "smooth", 500]);
  }
}

/** Ctrl-C or a closed tab flips the flag; a second Ctrl-C while restoring just quits. */
function stopSignal(): { stopping: boolean } {
  const flag = { stopping: false };
  const stop = () => {
    if (flag.stopping) process.exit(130);
    flag.stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  return flag;
}

export async function sync(dev: Device, display: number | undefined): Promise<void> {
  const before = await snapshot(dev);
  const flag = stopSignal();

  const dir = mkdtempSync(join(tmpdir(), "lamp-sync-"));
  console.log(`Syncing ${display === undefined ? "the main display" : `display ${display}`} to the lamp. Ctrl-C to stop.`);

  if (before.power !== "on") await dev.call("set_power", ["on", "smooth", 500]);

  let last: { rgb: number; brightness: number } | null = null;
  while (!flag.stopping) {
    const started = Date.now();
    try {
      const next = screenToLamp(dominantColour(sampleScreen(dir, display)));
      if (changedEnough(last, next)) {
        // Two packets rather than one set_scene: set_scene cannot fade, and
        // instant jumps four times a second read as flicker. Each call is ~25 ms.
        await dev.call("set_rgb", [next.rgb, "smooth", FADE_MS]);
        await dev.call("set_bright", [next.brightness, "smooth", FADE_MS]);
        last = next;
      }
    } catch (err) {
      // A dropped packet is normal on Wi-Fi; skip this frame and try the next.
      if (!(err instanceof LampUnreachable)) {
        rmSync(dir, { recursive: true, force: true });
        throw err;
      }
    }
    const wait = INTERVAL_MS - (Date.now() - started);
    if (wait > 0 && !flag.stopping) await Bun.sleep(wait);
  }

  rmSync(dir, { recursive: true, force: true });
  await restore(dev, before);
}

// ---- lamp sync album: follow the album cover of what Cider or Music.app is playing ----

const ALBUM_POLL_MS = 2000; // a song lasts minutes, so checking every 2 s is plenty
const ALBUM_FADE_MS = 1500; // a slow fade feels like a scene change, not a flash
const HUE_BINS = 12; // 30 degrees each: red, orange, yellow, ... wide enough to group shades
const VIVID_PIXEL = 0.25; // a pixel this vivid is clearly coloured, not grey
// Share of clearly coloured pixels below which a cover counts as black and white.
// Measured: a b&w cover 0%, a small red moth on black 3.8%, a dark blue cover 6.5%.
// An average would fail the moth: the black background drowns it.
const MIN_COLOURED_SHARE = 0.01;

/** Hue in degrees, plus how much a pixel counts: saturated and bright counts most. */
function hueAndVividness([r, g, b]: Rgb): { hue: number; vivid: number } {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const vivid = max === 0 ? 0 : ((max - min) / max) * (max / 255);
  if (max === min) return { hue: 0, vivid: 0 };
  let hue: number;
  if (max === r) hue = ((g - b) / (max - min)) % 6;
  else if (max === g) hue = (b - r) / (max - min) + 2;
  else hue = (r - g) / (max - min) + 4;
  hue = hue * 60;
  if (hue < 0) hue += 360;
  return { hue, vivid };
}

/**
 * The cover's strongest colour, or null for a black-and-white cover.
 * Averaging a red-and-blue cover gives purple, which is on neither, so pixels
 * are grouped by hue and only the heaviest group is averaged.
 */
export function coverColour(pixels: Rgb[]): Rgb | null {
  const bins = Array.from({ length: HUE_BINS }, () => ({ weight: 0, r: 0, g: 0, b: 0 }));
  let coloured = 0;
  for (const p of pixels) {
    const { hue, vivid } = hueAndVividness(p);
    if (vivid > VIVID_PIXEL) coloured++;
    const bin = bins[Math.floor(hue / (360 / HUE_BINS)) % HUE_BINS]!;
    bin.weight += vivid;
    bin.r += p[0] * vivid;
    bin.g += p[1] * vivid;
    bin.b += p[2] * vivid;
  }
  if (pixels.length === 0 || coloured / pixels.length < MIN_COLOURED_SHARE) return null;

  let best = bins[0]!;
  for (const bin of bins) if (bin.weight > best.weight) best = bin;
  return [best.r / best.weight, best.g / best.weight, best.b / best.weight];
}

/** The playing track's id, or "" when Music.app is closed, stopped or paused. */
function playingTrack(): string {
  // Checking "is running" first stops osascript from launching Music.app.
  const script = `
if application "Music" is running then
  tell application "Music"
    if player state is playing then return persistent ID of current track
  end tell
end if
return ""`;
  const out = Bun.spawnSync(["osascript", "-e", script]);
  return out.success ? out.stdout.toString().trim() : "";
}

/** Shrink any image file to 32x32 pixels. */
function shrink(image: string, dir: string): Rgb[] | null {
  const bmp = join(dir, "cover.bmp");
  if (!Bun.spawnSync(["sips", "-z", "32", "32", "-s", "format", "bmp", image, "--out", bmp]).success) return null;
  return bmpPixels(readFileSync(bmp));
}

/** Shrink Music.app's current cover to 32x32 pixels, or null if it has none. */
function coverPixels(dir: string): Rgb[] | null {
  const art = join(dir, "cover");
  const script = `
tell application "Music"
  if (count of artworks of current track) is 0 then return "none"
  set data_ to raw data of artwork 1 of current track
end tell
set f to open for access POSIX file "${art}" with write permission
set eof f to 0
write data_ to f
close access f
return "ok"`;
  const out = Bun.spawnSync(["osascript", "-e", script]);
  if (!out.success || out.stdout.toString().trim() !== "ok") return null;
  return shrink(art, dir);
}

const CIDER = "http://127.0.0.1:10767/api";

/**
 * What Cider is playing: a track id ("" when paused) and its cover URL.
 * Null when Cider is closed or the token is missing, so Music.app is used instead.
 * Throws on a rejected token, because silently falling back would hide it.
 */
async function ciderNowPlaying(token: string | undefined): Promise<{ track: string; artUrl: string; catalogId: string } | null> {
  if (!token) return null;
  const headers = { apptoken: token };
  let state: Response;
  try {
    state = await fetch(`${CIDER}/v2/playback/state`, { headers, signal: AbortSignal.timeout(1000) });
  } catch {
    return null; // Cider is not running
  }
  if (state.status === 401 || state.status === 403) {
    throw new Error("Cider rejected $JUKEBOX_CIDER_TOKEN. Make a new one in Cider > Settings > Connectivity");
  }
  const playing = ((await state.json()) as { data?: { state?: string } }).data?.state === "playing";
  if (!playing) return { track: "", artUrl: "", catalogId: "" };

  const now = (await (await fetch(`${CIDER}/v1/playback/now-playing`, { headers })).json()) as {
    info?: { playParams?: { id?: string; catalogId?: string }; artwork?: { url?: string } };
  };
  const track = now.info?.playParams?.id ?? "";
  // Apple serves any size: ask for a tiny one instead of the 600px default.
  const artUrl = (now.info?.artwork?.url ?? "").replace("{w}x{h}", "64x64").replace(/\d+x\d+bb/, "64x64bb");
  return { track, artUrl, catalogId: now.info?.playParams?.catalogId ?? "" };
}

/** sRGB 0-255 to hue 0-360, saturation and value 0-1. */
function rgbToHsv([r, g, b]: Rgb): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const { hue } = hueAndVividness([r, g, b]);
  return [hue, max === 0 ? 0 : (max - min) / max, max / 255];
}

function hsvToRgb(h: number, sat: number, val: number): Rgb {
  const c = val * sat;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = val - c;
  let rgb: Rgb;
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [(rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255];
}

/**
 * Lilt's highlight colour, so the lamp matches the lyrics on screen. Same rule as
 * AlbumPalette in lilt/Sources/Lilt/Theme.swift: the most vivid of Apple's swatches
 * (saturation x brightness), saturation capped at 0.85, brightness at least 0.8.
 * Keep the two in step if either changes.
 */
export function liltHighlight(hexes: string[]): number | null {
  let best: [number, number, number] | null = null;
  for (const hex of hexes) {
    if (!/^[0-9a-f]{6}$/i.test(hex)) continue;
    const n = parseInt(hex, 16);
    const hsv = rgbToHsv([n >> 16, (n >> 8) & 0xff, n & 0xff]);
    if (!best || hsv[1] * hsv[2] > best[1] * best[2]) best = hsv;
  }
  if (!best) return null;
  const [r, g, b] = hsvToRgb(best[0], Math.min(best[1], 0.85), Math.max(best[2], 0.8)).map(Math.round) as Rgb;
  return Math.max(1, (r << 16) | (g << 8) | b);
}

let storefront = "";

/** Apple's palette for a catalog song (bgColor, textColor1-4), through Cider's Apple Music proxy. */
async function applePalette(token: string, catalogId: string): Promise<string[]> {
  const amapi = async (path: string) => {
    const res = await fetch(`${CIDER}/v1/amapi/run-v3`, {
      method: "POST",
      headers: { apptoken: token, "content-type": "application/json" },
      body: JSON.stringify({ path }),
      signal: AbortSignal.timeout(5000),
    });
    return ((await res.json()) as { data?: { data?: any[] } }).data?.data?.[0];
  };
  try {
    if (!storefront) storefront = (await amapi("/v1/me/storefront"))?.id ?? "us";
    const artwork = (await amapi(`/v1/catalog/${storefront}/songs/${catalogId}`))?.attributes?.artwork ?? {};
    const keys = ["bgColor", "textColor1", "textColor2", "textColor3", "textColor4"];
    return keys.map((k) => artwork[k]).filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

/** Download a cover URL and shrink it, or null if it will not load. */
async function urlPixels(url: string, dir: string): Promise<Rgb[] | null> {
  if (!url) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const art = join(dir, "cover-download");
    await Bun.write(art, await res.arrayBuffer());
    return shrink(art, dir);
  } catch {
    return null;
  }
}

export async function syncAlbum(dev: Device): Promise<void> {
  const before = await snapshot(dev);
  const flag = stopSignal();
  const dir = mkdtempSync(join(tmpdir(), "lamp-album-"));
  const token = process.env.JUKEBOX_CIDER_TOKEN;
  console.log("Following the album cover in Cider or Music.app. Ctrl-C to stop.");

  // Brightness is left alone: the cover picks the colour, you keep the dimmer.
  if (before.power !== "on") await dev.call("set_power", ["on", "smooth", 500]);

  let lastTrack = "";
  while (!flag.stopping) {
    // Cider first when it is running, like juke; otherwise Music.app.
    const cider = await ciderNowPlaying(token);
    const track = cider ? cider.track : playingTrack();
    // Paused or stopped: keep the last colour rather than flickering back and forth.
    if (track !== "" && track !== lastTrack) {
      try {
        // Lilt's colour first, so lamp and lyrics agree. The cover's pixels only
        // when Apple has no palette (Music.app, or a song not in the catalog).
        const palette = cider && cider.catalogId ? await applePalette(token!, cider.catalogId) : [];
        const lilt = liltHighlight(palette);
        const pixels = lilt ? null : cider ? await urlPixels(cider.artUrl, dir) : coverPixels(dir);
        const colour = pixels ? coverColour(pixels) : null;
        if (lilt) {
          await dev.call("set_rgb", [lilt, "smooth", ALBUM_FADE_MS]);
        } else if (colour) {
          await dev.call("set_rgb", [screenToLamp(colour).rgb, "smooth", ALBUM_FADE_MS]);
        } else {
          await dev.call("set_ct_abx", [2700, "smooth", ALBUM_FADE_MS]); // grey or missing cover: warm white
        }
        lastTrack = track;
      } catch (err) {
        // A dropped packet leaves lastTrack unchanged, so the next poll retries.
        if (!(err instanceof LampUnreachable)) {
          rmSync(dir, { recursive: true, force: true });
          throw err;
        }
      }
    }
    if (!flag.stopping) await Bun.sleep(ALBUM_POLL_MS);
  }

  rmSync(dir, { recursive: true, force: true });
  await restore(dev, before);
}
