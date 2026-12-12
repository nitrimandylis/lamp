# lamp

Terminal control for the Mi Bedside Lamp 2 (MJCTD02YL), spoken directly over
miIO on the local network.

## What it is

A single Bun-compiled binary that puts the bedside lamp one word away from the
keyboard. It exists because the Home app on the Mac is crippled without a home
hub, and buying a HomePod to dim a lamp on the same Wi-Fi is absurd.

## Why miIO

Three local paths were probed on the device itself:

| Path | Result |
| --- | --- |
| Yeelight LAN control, tcp/55443 | Closed. Disabled at the factory on the Mi-branded SKU; no firmware or app setting restores it. |
| HomeKit HAP, tcp/80 | Open, but a second controller pairing means unpairing from the Home app first. |
| miIO, udp/54321 | Open. Needs a per-device token, and leaves the HomeKit pairing alone. |

miIO wins on the last point: the phone keeps working through the Home app
exactly as it did before, and nothing had to be factory reset.

## Shape

- One argument, one intent: `lamp 20`, `lamp 2700k`, `lamp @read`.
- Scenes are captured from the lamp, not typed: `lamp scene desk` saves what you
  are looking at. Explicit values are there too, but they are the fallback, not
  the main path. The values worth keeping are ones arrived at by eye.
- Scenes are namespaced behind `@` so they can never collide with a built-in.
- Colour temperature requires a `k` suffix, so `20` and `2700` can't be confused.
- Setting brightness or colour on a lamp that is off also turns it on. Typing a
  command is an unambiguous statement of intent.
- Named colours are tuned for an LED rather than a screen, and every one is
  overridable in config. Hardware never matches the ideal on paper, so the
  calibration knob stays.
- An agent skill ships in `lamp-cli/`, installed by `bun run compile`. Its real
  payload is the split between commands safe to run unattended and `lamp setup`,
  which reads a password in raw mode and hangs a tool call.
- The device token lives in `$LAMP_TOKEN`, never in a file. That split is the
  point: `config.toml` then contains nothing secret, so it can be read, synced
  and committed freely, and there is no file whose permissions have to be right
  for the tool to be safe.

## Deliberately not automated

An earlier version had a reconciler on a 30 second launch agent: time-of-day
brightness, dimming while audio played, colour following the active swatch
theme. It worked, and it was removed.

The reason is that a lamp is not a system that benefits from converging on a
desired state. Every rule needed a guard to stop it feeling haunted: never
power on, hold off for two hours after a manual command, hand back control on
`lamp off`. The guards existed entirely to make automation stop doing things.
When the guards are the interesting part, the feature is arguing with its user.
Typing `lamp red` is already fast.

What the attempt did establish, for anyone tempted again:

- The lamp has a single colour *mode*, so kelvin and RGB cannot both apply.
  "Colour and brightness are separate dimensions" is only half true.
- `pmset -g assertions | grep coreaudiod` is a zero-config "is audio playing"
  signal on macOS, covering Cider, Music.app and the browser at once.
- The active swatch theme is readable without modifying swatch: the theme name
  from the Ghostty config it generates, the accent from the palette beside it.

## lamp sync

The one exception to "not automated", added 2026-11-18 for the bedroom TV:
the lamp follows the screen while a film plays. It is not the reconciler come
back, because it runs in the foreground, only when typed, and puts the lamp back
exactly as it was on exit. Nothing runs when nobody asked.

`lamp sync album` (2026-12-12) is the same contract with a different colour
source: the cover of whatever is playing, one packet per track change. Cider
first (its local API, `$JUKEBOX_CIDER_TOKEN`) when it is running, Music.app over
AppleScript otherwise, the same rule juke uses. On Cider the colour is Lilt's
highlight, not the pixels: Apple's catalog palette (bgColor, textColor1-4) through
Cider's amapi proxy, picked with Lilt's AlbumPalette rule, so lamp and lyrics show
the same colour. Pixels are the fallback when Apple has no palette. Pixels are grouped by hue and the heaviest group wins,
so a red-and-blue cover lights red, not purple. Black-and-white covers fall
back to 2700K, judged by the share of clearly coloured pixels, not an average,
so a small red subject on black still lights red. Brightness is never touched.

## Not doing

- Remote control from outside the network. That needs a home hub; same-Wi-Fi is
  enough.
- A menu bar app. The terminal is the surface.
- Multiple lamps. There is one lamp.
