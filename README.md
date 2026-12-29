# Bloodblocks

A falling-block puzzle game written in [Blood](https://github.com/anomalyco/blood), on a dark
theme: crimson and blood-red pieces on near-black, a 10x20 well, a next-piece preview and a live
score panel. It is one Blood package that builds two ways from the same UI code:

- **Windows x86-64** with Blood's `pkg/ui` (Direct3D 12 + DirectWrite, one 480x760 window that
  scales with the display DPI). The whole game scales with the window: resizing, maximising or
  pressing F11 to go fullscreen fills the window with the game at the largest size that fits.
- **Browser** as WebAssembly (`ui.web`, Canvas 2D) behind a thin `web/index.html`.

![Title screen](screenshots/06-title-1280.png)
![Line clear](screenshots/03-line-clear-480.png)

## How to play

| Key | Action |
| --- | --- |
| Enter | Start the game, or restart after game over |
| Left / Right | Move the piece left or right |
| Up | Rotate the piece clockwise (with wall kicks) |
| Down | Soft drop, one row at a time (1 point per row) |
| Space | Hard drop to the floor (2 points per row) |
| P | Pause, and resume |
| F11 | Toggle fullscreen (Windows) |

Clicking the window gives it focus; the mouse is never needed to play. F11 is handled by Blood's
`pkg/ui` Windows shell; the game leaves it enabled.

Pieces lock as soon as they land on the stack or the floor, or when the next gravity tick cannot
move them down. Full rows clear and score 100, 300, 500 or 800 points times the current level (one
to four rows). The level goes up every ten cleared rows, and gravity speeds up with each level
(800 ms per row at level 1, down to 100 ms from level 13). The game ends when a new piece cannot
enter the well, and the best score of the session is kept until the window closes.

Three small extras beyond the core rules: a ghost outline shows where the piece will land (a tinted
cell with a bright rim, lighter than a real block but clearly visible on the dark well), pieces
come from a seven-bag randomizer (every shape once per bag), and the sidebar tracks the best score
of the session.

## Repository layout

| Path | What it is |
| --- | --- |
| `dist/bloodblocks.exe` | The prebuilt Windows x86-64 executable (single window, no console). The previous build ran on the owner's Windows PC; this build adds window scaling and F11 and is **not yet run on Windows**; see below. |
| `src/game.blood` | The rules: well, pieces, rotation and kicks, drops, locking, line clears, score, level speed, the seven-bag randomizer. No UI imports. |
| `src/game_tests.blood` | Eleven tests for the rules (`blood test --engine vm`). |
| `src/app.blood` | The UI in `pkg/ui`: window, board, preview, score panel, overlays, key handling, gravity timer, and the window-fit scale that grows the whole 480x760 game with the window. Also the WebAssembly surface exports. |
| `web/` | The browser build: `index.html`, the vendored runtime scripts (`host.js`, `render.js` and their `host_*.js` / `render_*.js` modules, split from Blood v0.0.26 `pkg/ui/web/js`, with the local patches marked "Bloodblocks patch") and `build.sh`. The WebGPU/WGSL path is disabled, so `ui.wgsl` is not shipped. `build.sh` writes the built `surface.wasm` here; it is a build output and is not committed. |
| `screenshots/` | Browser screenshots taken during verification at 1920x1080, 1280x800 and 480x760; the list is under "What was verified". |

## Build for Windows

Needs, on the Windows machine that builds:

- Blood 0.0.26 (`curl -fsSL https://blood-lang.org/install.sh | sh`, then open a new terminal; the
  installer puts `blood` in `~/.blood/bin`).
- Clang 16 or newer with the MSVC linker `lld-link` (the LLVM Windows installer ships both), and
  the MSVC Build Tools plus a Windows 10/11 SDK (Visual Studio Build Tools with the "Desktop
  development with C++" workload), because `pkg/ui` compiles its C sources and links
  `d3d12.lib`, `dwrite.lib`, `dcomp.lib`, `user32.lib` and the C runtime.
- Make sure `clang`, `lld-link` and `blood` are on `PATH` from a "x64 Native Tools" or Developer
  Command Prompt. If Clang is not found through `PATH`, point `BLOOD_CC` at `clang.exe`.

From the repository root:

```sh
blood pkg fetch
blood build bloodblocks.main --target x86_64-pc-windows-msvc -o dist/bloodblocks.exe
```

`package.blood` asks for the Windows GUI subsystem, so the game runs as a normal window without a
console. `dist/` is ignored by git except `dist/bloodblocks.exe`, which is committed so the
executable can be attached to the release on the GitHub Releases page.

### Notes on the cross-build, and what is untested

There have been three builds of `dist/bloodblocks.exe`:

1. The first build was attached to `v0.1.0` and never ran anywhere.
2. The second build was run by the owner on a Windows PC. It opened and played, but when the
   window was maximised the game stayed a small fixed column in the middle of the window.
3. The committed build (1,366,016 bytes, sha256
   `5a9dcb69c51b74d23a946c90ca79420d71673eaf08f7a78439b8701c8be1b003`) adds window scaling and
   F11 fullscreen. **It has not been run on Windows yet.**

All three were cross-compiled on Linux x86-64 (not on Windows) with Blood 0.0.26, Clang/LLVM 18
and `lld-link`, using the MSVC CRT and Windows SDK headers and import libraries fetched by
[xwin](https://github.com/Jake-Shadle/xwin) (`--accept-license --cache-dir <dir> splat --output
<dir>`). The `BLOOD_CC` wrapper added `-isystem` for `crt/include`,
`sdk/Include/<ver>/{ucrt,um,shared,winrt}` and `-Wl,/libpath:` for `crt/lib/x86_64`,
`sdk/lib/um/x86_64`, `sdk/lib/ucrt/x86_64` when the arguments contained `windows-msvc`, and
`INCLUDE` listed the same include directories so Blood's external-package header check admitted
them. The result is a PE32+ x86-64 GUI executable importing `d3d12.dll`, `dxgi.dll`, `DWrite.dll`,
`dcomp.dll`, `dwmapi.dll`, `USER32.dll`, `GDI32.dll`, `KERNEL32.dll`, `VCRUNTIME140.dll` and the
UCRT. The committed build was inspected (`file`, `objdump -p`) only; its rendering, the new
scaling, F11 and the keyboard handling on a real machine are untested until the owner runs it.

## Build for the browser (WebAssembly)

Needs Blood 0.0.26 with Clang/LLVM for `wasm32-unknown-unknown` and `wasm-ld` (the same LLVM
install). If `wasm-ld` is not found, set `BLOOD_WASM_LD` to its path.

```sh
sh web/build.sh
```

This runs `blood pkg fetch` and

```sh
blood build --cdylib --target wasm32-unknown-unknown -o web/surface.wasm
```

(about 900 KB). The browser version needs this build step first, because `surface.wasm` is not
committed. Then serve the `web/` folder with any static file server, for example
`python3 -m http.server 3000` from inside `web/`, and open `http://localhost:3000/`.

The page fills the window with the near-black background. The game is laid out in a 480x760 design
frame (the original window shape) and `src/app.blood` scales that whole frame — play column, well,
blocks, HUD, text and overlays — by the largest uniform factor that fits the window, centred. The
same code drives the Windows build and the browser build. The scale is the exact fit ratio, for
example 1.0 at 480x760, 1.053 at 1280x800 and 1.421 at 1920x1080; it is not an integer step,
because integer steps would leave the game at 480x760 on a 1080p screen. Shapes and glyphs are
drawn at the final size on every frame rather than stretched, so blocks stay crisp. A window
smaller than 480x760 shrinks the frame by the same ratio, so nothing is clipped and there is no
horizontal overflow at any size. `web/host_start.js` reports the window size to the Wasm layout in
CSS pixels at the device pixel ratio and redraws on every resize. The page uses Canvas 2D
(`render.js` is patched to skip WebGPU); the status line at the bottom left reads
`Blood / Wasm / Canvas 2D`. A rebuild needs a reload of the page.

Run the rules tests with:

```sh
blood check
blood test --engine vm
```

## What was verified, and where

Everything below was run on Linux x86-64:

- `blood check` passes; `blood test --engine vm` runs 11 tests, all pass. (The native test engine
  could not link in the build container; the VM engine runs the same tests.)
- The WebAssembly build was loaded in Chromium (Canvas 2D), served over HTTP, and played with the
  keyboard at 480x760, 1280x800 and 1920x1080 viewports: the title screen, Enter to start, Left,
  Right and Up to move and rotate, Down to soft drop, Space to hard drop, gravity ticks, P to pause
  and resume, line clears (the LINES counter and score rose after the first, second and third
  cleared rows), the game-over overlay, and Enter to restart with the session best kept. No script
  errors were shown and `document.documentElement.scrollWidth` equalled the window width at each
  size (no horizontal overflow). The surface and its canvas filled the whole window at each size
  (backing stores 480x760, 1280x800 and 1920x1080 at a device pixel ratio of 1). The game now grows
  with the window: at 1920x1080 the 480x760 design frame is scaled by about 1.42 and fills the
  height (well about 440 px wide, blocks about 40 px, centred at x 960), at 1280x800 by about 1.05,
  and at 480x760 it is 1.0 (play column x 16-462, unchanged from the original look). Living-resize
  was also tried on one running page (480x760, 1920x1080, 1280x800, 480x760, 360x700): the game
  kept its board and keys kept working after each resize, and at 360x700 the column shrank to fit
  (x 12-346) with nothing cut. Frame rate was not measured instrumentally (the page redraws from
  the host's animation-frame loop).
  Screenshots taken in that run are in `screenshots/` as palette PNGs of 48 colours (to keep the
  repository small): `01-title-480.png`, `02-playing-480.png`, `03-line-clear-480.png`,
  `04-gameover-480.png`, `05-restart-480.png` (480x760); `06-title-1280.png`,
  `07-playing-1280.png`, `08-paused-1280.png`, `09-line-clear-1280.png`, `10-gameover-1280.png`
  (1280x800); `11-title-1920.png`, `12-playing-1920.png`, `13-line-clear-1920.png`,
  `14-paused-1920.png`, `15-gameover-1920.png`, `16-restart-1920.png` (1920x1080).
- The Windows executable: the previous build ran on the owner's Windows PC (it opened and played,
  but stayed a small column when maximised). The committed build that adds window scaling and F11
  was cross-compiled and inspected (`file`, `objdump -p`), but **it has not been run on Windows**.
  Its scaling, F11 fullscreen, Direct3D 12/DirectWrite rendering and keyboard handling on Windows
  are untested until the owner runs it.

## License

MIT. See [LICENSE](LICENSE).
