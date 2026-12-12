import { test, expect } from "bun:test";
import { plan, hexToInt, buildScene, upsertScene, sceneJson, NAMED_COLOURS, type Scenes } from "./lamp";
import { buildPacket, parsePacket } from "./miio";

const scenes: Scenes = {
  read: { brightness: 80, kelvin: 4000 },
  sleep: { brightness: 5, rgb: "#ff3000" },
};

const methods = (arg: string | undefined, power: string) => plan(arg, scenes, power).map((c) => c.method);

test("bare lamp toggles both ways", () => {
  expect(methods(undefined, "on")).toEqual(["set_power"]);
  expect(plan(undefined, scenes, "on")[0]!.params[0]).toBe("off");
  expect(plan(undefined, scenes, "off")[0]!.params[0]).toBe("on");
});

test("brightness on an off lamp turns it on first", () => {
  expect(methods("20", "off")).toEqual(["set_power", "set_bright"]);
  expect(methods("20", "on")).toEqual(["set_bright"]);
});

test("zero brightness means off, not a dim lamp", () => {
  expect(plan("0", scenes, "on")).toEqual([{ method: "set_power", params: ["off", "smooth", 500] }]);
});

test("kelvin needs the k suffix, and a bare big number says so", () => {
  expect(methods("2700k", "on")).toEqual(["set_ct_abx"]);
  expect(() => plan("2700", scenes, "on")).toThrow(/2700k/);
});

test("values are clamped to what the device accepts", () => {
  expect(plan("9000k", scenes, "on")[0]!.params[0]).toBe(6500);
  expect(plan("1000k", scenes, "on")[0]!.params[0]).toBe(1700);
  expect(hexToInt("#000000")).toBe(1); // set_rgb rejects 0
  expect(hexToInt("#ffb300")).toBe(0xffb300);
});

test("scenes apply every dimension they set", () => {
  expect(methods("@read", "on")).toEqual(["set_bright", "set_ct_abx"]);
  expect(methods("@sleep", "on")).toEqual(["set_bright", "set_rgb"]);
});

test("an unknown scene lists the ones that exist", () => {
  expect(() => plan("@nope", scenes, "on")).toThrow(/@read, @sleep/);
});

test("colour is accepted with or without the hash", () => {
  expect(methods("#ffb300", "on")).toEqual(["set_rgb"]);
  expect(methods("ffb300", "on")).toEqual(["set_rgb"]);
});

test("garbage is rejected rather than silently doing nothing", () => {
  expect(() => plan("chartreuse", scenes, "on")).toThrow();
});

test("named colours resolve to a set_rgb", () => {
  expect(plan("red", scenes, "on")).toEqual([{ method: "set_rgb", params: [0xff0000, "smooth", 500] }]);
  expect(plan("magenta", scenes, "on")[0]!.params[0]).toBe(0xff00ff);
});

test("colour names are case-insensitive", () => {
  expect(plan("Blue", scenes, "on")).toEqual(plan("blue", scenes, "on"));
});

test("a named colour on an off lamp turns it on first", () => {
  expect(plan("green", scenes, "off").map((c) => c.method)).toEqual(["set_power", "set_rgb"]);
});

test("config colours override the built-ins one at a time", () => {
  const custom = plan("blue", scenes, "on", { ...NAMED_COLOURS, blue: "#001188" });
  expect(custom[0]!.params[0]).toBe(0x001188);
  // Overriding blue must not remove the others.
  expect(plan("red", scenes, "on", { ...NAMED_COLOURS, blue: "#001188" })[0]!.params[0]).toBe(0xff0000);
});

test("a six-letter hex word is read as hex, not shadowed by a config colour", () => {
  // "abcdef" is both a valid hex colour and a legal config key.
  const shadowed = plan("abcdef", scenes, "on", { ...NAMED_COLOURS, abcdef: "#111111" });
  expect(shadowed[0]!.params[0]).toBe(0xabcdef);
});

test("a near miss suggests the colours it could have meant", () => {
  expect(() => plan("blu", scenes, "on")).toThrow(/blue/);
});

const CONFIG = `# lamp: keep this comment
ip = "192.168.1.4"

[scenes.read]
brightness = 80
kelvin = 4000

[scenes.sleep]
brightness = 5
rgb = "#ff3000"
`;

test("scene values merge across words", () => {
  expect(buildScene(["80", "4000k"])).toEqual({ brightness: 80, kelvin: 4000 });
  expect(buildScene(["60", "red"])).toEqual({ brightness: 60, rgb: "#ff0000" });
  expect(buildScene(["warm"])).toEqual({ kelvin: 2700 });
});

test("colour and temperature are one dimension, so the last one named wins", () => {
  expect(buildScene(["80", "red", "2700k"])).toEqual({ brightness: 80, kelvin: 2700 });
  expect(buildScene(["80", "2700k", "red"])).toEqual({ brightness: 80, rgb: "#ff0000" });
});

test("a scene must say something", () => {
  expect(() => buildScene([])).toThrow();
  expect(() => buildScene(["nonsense"])).toThrow(/nonsense/);
});

test("adding a scene leaves every other line, comments included, untouched", () => {
  const out = upsertScene(CONFIG, "focus", { brightness: 60, kelvin: 5000 });
  expect(out).toContain("# lamp: keep this comment");
  expect(out).toContain('ip = "192.168.1.4"');
  expect(out).toContain("[scenes.read]");
  expect(out).toContain("[scenes.sleep]");
  expect(out).toContain("[scenes.focus]\nbrightness = 60\nkelvin = 5000\n");
});

test("overwriting a scene replaces it rather than duplicating it", () => {
  const out = upsertScene(CONFIG, "read", { brightness: 90, rgb: "#ffffff" });
  expect(out.match(/\[scenes\.read\]/g)).toHaveLength(1);
  expect(out).toContain('rgb = "#ffffff"');
  expect(out).not.toContain("kelvin = 4000");
  // The scene that was not touched must survive intact.
  expect(out).toContain("[scenes.sleep]\nbrightness = 5\nrgb = \"#ff3000\"");
});

test("removing a scene removes only that scene", () => {
  const out = upsertScene(CONFIG, "read", null);
  expect(out).not.toContain("[scenes.read]");
  expect(out).toContain("[scenes.sleep]");
  expect(out).toContain('ip = "192.168.1.4"');
});

test("a rewritten config still parses back to the same scenes", async () => {
  const out = upsertScene(CONFIG, "focus", { brightness: 60, kelvin: 5000 });
  const path = `${process.env.TMPDIR ?? "/tmp"}/lamp-test-${Date.now()}.toml`;
  await Bun.write(path, out);
  const parsed = (await import(path)).default;
  expect(Object.keys(parsed.scenes).sort()).toEqual(["focus", "read", "sleep"]);
  expect(parsed.scenes.focus).toEqual({ brightness: 60, kelvin: 5000 });
  expect(parsed.scenes.read).toEqual({ brightness: 80, kelvin: 4000 });
  expect(parsed.ip).toBe("192.168.1.4");
});

test("scene names that would corrupt the file are rejected", () => {
  expect(() => upsertScene(CONFIG, "my scene", { brightness: 10 })).toThrow();
  expect(() => upsertScene(CONFIG, "a]b", { brightness: 10 })).toThrow();
  expect(() => upsertScene(CONFIG, "night-2", { brightness: 10 })).not.toThrow();
});

test("a packet survives a build/parse round trip", () => {
  const token = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
  const json = JSON.stringify({ id: 1, method: "get_prop", params: ["power"] });
  const parsed = parsePacket(buildPacket(0x158df9f4, 1234, token, json), token);
  expect(parsed.deviceId).toBe(0x158df9f4);
  expect(parsed.stamp).toBe(1234);
  expect(parsed.body).toBe(json);
});

test("the checksum covers the body, so tampering is detectable", () => {
  const token = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
  const a = buildPacket(1, 1, token, '{"id":1}');
  const b = buildPacket(1, 1, token, '{"id":2}');
  expect(a.subarray(16, 32).equals(b.subarray(16, 32))).toBe(false);
});

test("scene JSON keeps every key, nulling what the scene does not set", () => {
  expect(sceneJson("read", scenes.read!)).toEqual({
    name: "read",
    brightness: 80,
    kelvin: 4000,
    rgb: null,
  });
  expect(sceneJson("sleep", scenes.sleep!)).toEqual({
    name: "sleep",
    brightness: 5,
    kelvin: null,
    rgb: "#ff3000",
  });
});

import { bmpPixels, dominantColour, screenToLamp, changedEnough, coverColour, liltHighlight } from "./sync";

test("sync averages a BMP and maps it to a pure hue plus brightness", () => {
  // 2x1 top-down 24-bit BMP: one red pixel, one black pixel, row padded to 8 bytes.
  const bmp = Buffer.alloc(54 + 8);
  bmp.write("BM", 0, "ascii");
  bmp.writeUInt32LE(54, 10);
  bmp.writeInt32LE(2, 18);
  bmp.writeInt32LE(-1, 22);
  bmp.writeUInt16LE(24, 28);
  bmp[54 + 2] = 200; // first pixel is B,G,R = 0,0,200
  expect(bmpPixels(bmp)).toEqual([[200, 0, 0], [0, 0, 0]]);

  // A vivid red pixel outweighs a grey one, so the mix stays red, not beige.
  const [r, g, b] = dominantColour([[255, 0, 0], [128, 128, 128]]);
  expect(r).toBeGreaterThan(200);
  expect(g).toBeLessThan(40);
  expect(dominantColour([[128, 128, 128]])).toEqual([128, 128, 128]);

  const lamp = screenToLamp([100, 0, 0]);
  expect(lamp.rgb).toBe(0xff0000); // dark red becomes pure red, dimmed
  expect(screenToLamp([255, 128, 0]).rgb >> 8 & 0xff).toBeLessThan(80); // orange stays orange in linear light
  expect(screenToLamp([0, 0, 0]).brightness).toBe(5);
  expect(screenToLamp([0, 0, 255]).brightness).toBe(100); // deep blue is not dim
  expect(changedEnough(lamp, lamp)).toBe(false);
  expect(changedEnough(null, lamp)).toBe(true);
});

test("album cover picks its strongest hue, not the average of two", () => {
  // Mostly red with some blue: the answer is red, not purple.
  const cover: [number, number, number][] = [
    ...Array(6).fill([220, 30, 30]),
    ...Array(3).fill([30, 30, 220]),
    ...Array(3).fill([20, 20, 20]),
  ];
  const [r, g, b] = coverColour(cover)!;
  expect(r).toBeGreaterThan(200);
  expect(b).toBeLessThan(40);
  // A small red subject on a black cover still counts as red.
  const moth: [number, number, number][] = [...Array(4).fill([200, 20, 20]), ...Array(96).fill([5, 5, 5])];
  expect(coverColour(moth)![0]).toBeGreaterThan(150);
  // A black-and-white cover has no colour to show.
  expect(coverColour([[0, 0, 0], [255, 255, 255], [128, 128, 128]])).toBeNull();
});

test("album colour matches Lilt's highlight pick from Apple's palette", () => {
  // Spider-Verse: black background, pale text colours. Lilt picks d3e4ff and lifts it.
  const rgb = liltHighlight(["000000", "d3e4ff", "e1c8ed", "a8b6cb", "b4a0be"])!;
  expect(rgb >> 16).toBeLessThan(rgb & 0xff); // blue-ish, not the red rim
  expect(rgb & 0xff).toBe(255);
  // A dull colour is lifted to at least 80% brightness: 0x404080 becomes 0x6666cc.
  expect(liltHighlight(["404080"])).toBe(0x6666cc);
  expect(liltHighlight([])).toBeNull();
});
