<p align="center"><img src="docs/brand/hero.svg" width="100%" alt="Bambu Cloud MCP. Print with your assistant. Keep Bambu Handy."></p>

<p align="center">
  <a href="https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml"><img alt="Build" src="https://github.com/abdel-darwish-27/bambu-cloud-mcp/actions/workflows/build.yml/badge.svg"></a>
  <a href="https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp"><img alt="Bambu Cloud MCP on Glama" src="https://glama.ai/mcp/servers/abdel-darwish-27/bambu-cloud-mcp/badges/score.svg"></a>
</p>

# Bambu Cloud MCP

Find a model on MakerWorld, check how it will print, slice it with your Bambu Studio presets, and send it from your assistant. **Your printer stays in cloud mode, so Bambu Handy keeps working.** It reads every AMS tray and prints in one colour or several.

[What you can ask](#what-you-can-ask) · [Quick start](#quick-start) · [See the workflow](#from-model-to-print) · [AMS and multi-colour](#ams-and-multi-colour) · [Compatibility](docs/compatibility.md) · [Star history](#star-history)

<img src="docs/bed-inspection-photos.png" width="100%" alt="Real frames from an X1 in cloud mode: just homed, the toolhead hides the back of the plate; after lowering the bed 30 mm the plate is in clear view">

*Your assistant can look at the bed itself: it homes the printer, lowers the bed out of the toolhead's way and looks again. Real frames, cloud mode, no Bambu Studio. [How it works](#live-bed-inspection)*

**Built to replace Bambu Studio, not to drive it.** Nothing here needs the Studio app running: the server loads Bambu's own networking plugin from your Studio install and runs Studio's command-line slicer in the background. Contributions follow the same rule, see [CONTRIBUTING.md](CONTRIBUTING.md).

## What you can ask

Real requests this has handled on an X1 in cloud mode:

- **"Make an Oura Ring 5 sizing kit in white, and a box for it that says Merry Christmas Georgia in white letters, text face down. Send me pictures before printing."** It found the sizers on MakerWorld, sliced them with settings for the PLA in that slot, built a box with a pocket per size and the lettering inlaid in the lid, showed the previews, checked the plate with the camera and printed both.
- **"Print it in whatever black I have."** It reads every AMS tray, picks the matching one and uses filament settings for what that tray holds.
- **"Is the bed clear?"** It doesn't ask you. It raises the bed in steps, looks at each frame, compares it with a photo of the empty plate and decides.
- **"How's the print going?"** Progress, layer, local finish time, alerts in plain words and a live frame next to the last one, so it can spot spaghetti or a part knocked loose and pause the job.
- **"Print the remote cover again, but with the icons in white."** One STL per colour, kept in register, each on its own tray.
- **"Find a phone stand on MakerWorld or Printables and make it 10% bigger."** It searches both (Printables files are downloaded by hand: Printables asks for a browser check first), then scales, rotates, lays flat or thickens the base with `edit_model` before slicing.
- **"What went wrong?"** Printer error codes come back as Bambu's own wording, for example "Micro Lidar lens seems to be dirty".

## Quick start

On **Linux**, install Bambu Studio from Flathub and sign in ([tested versions](#compatibility)). You’ll also need Node.js 18+, `make`, `g++`, `curl`, `ffmpeg`, and Python 3 with Pillow.

A standalone Bambu Studio (AppImage or native install) also works: it is used when `bambu-studio` is on your `PATH` and either `flatpak` is absent or Bambu Studio is not installed as a Flatpak. Override detection with `BAMBU_STUDIO_BIN` (binary), `BAMBU_STUDIO_CONFIG` (config folder, default `~/.config/BambuStudio`) and `BAMBU_STUDIO_RESOURCES` (resources folder with `cert/slicer_base64.cer`; extracted automatically from an AppImage). `setup:signing` (pause, resume and stop in cloud mode) still needs the Flatpak.

On **Windows**, install Bambu Studio with the official installer and sign in once. The server finds `bambu-studio.exe` under `Program Files\Bambu Studio` (or `%LOCALAPPDATA%\Programs`, or on `PATH`) and uses `%APPDATA%\BambuStudio` for presets; the same `BAMBU_STUDIO_*` overrides apply. Install Node.js 18+, Python 3 from python.org with Pillow and shapely (or set `BAMBU_PYTHON` to the full path of `python.exe`), and `ffmpeg`. Run the preset export as `python scripts\export-presets.py`. `bambu-studio.exe` is a GUI program, so slicing reports through its exit code and `result.json` rather than console output.

```bash
git clone https://github.com/abdel-darwish-27/bambu-cloud-mcp.git
cd bambu-cloud-mcp
npm ci && npm run build && npm run build:agent
```

Add the server to your MCP client, replacing the path with your checkout:

```json
{ "mcpServers": { "bambu": { "command": "node", "args": ["/path/to/bambu-cloud-mcp/dist/index.js"] } } }
```

Use `add_printer` with the IP, LAN access code and serial from the printer screen, then ask for `get_status` to check the connection without starting a print.

**Printer TLS:** before it sends the access code, the server checks the printer's certificate against Bambu's printer CAs (Studio's `printer.cer` and the copy in `certs/bambu-printer-ca.pem`, which is used on its own when Studio isn't installed) and requires the certificate to name the printer's serial. `BAMBU_PRINTER_CA` uses another CA file in place of Studio's; the bundled copy is still trusted. `BAMBU_TLS_INSECURE=1` turns the check off and logs a warning on every connection; this is not recommended, because anyone on the network can then capture the access code.

- **Slice with your presets:** run `python3 scripts/export-presets.py --list` to see available presets, then export your machine, process and filament presets.
- **Download from MakerWorld:** run `npm run login` to sign in. Your token is stored locally.
- **Search and read Printables:** `printables_search`, `printables_model` and `printables_download` need no account. Printables only issues download links to a browser that passes its Cloudflare Turnstile check, so `printables_download` normally returns the model page link for a manual download instead of the files.
- **Pause, resume and stop in cloud mode:** see [command signing](signing/README.md) for the separate Linux setup and limitations. Handy and the printer screen still work independently.

### Checking a Mac installation

Close Studio first. After building, run `BAMBU_STUDIO_SLICE_SMOKE=1 node --test tests/studio-slice.test.mjs` with Python 3 and Pillow available. This opt-in test runs the actual Studio CLI via `slice_for_print`. It exports bundled X1 Carbon presets into a temporary home, slices a generated box, verifies the 3MF and toolpath preview, then removes the test files. No printer configuration is needed. To enforce offline operation, block network access for the test process and its children.

Run `./agent/bambu_agent --check-plugin` to load the installed Mac networking library and report its version. The check exits before creating the agent, signing in or starting printer discovery. For a custom configuration folder, pass `BAMBU_CFG` to this standalone helper. See [Mac preflight](docs/mac-preflight.md) for the separate sandboxed version probe and 3MF checks.

The Mac agent is experimental and disabled by default. Setting `BAMBU_MAC_AGENT=1` in the server environment opts in to the Studio networking plugin, which can contact Bambu's cloud and control printers. Leave it unset for discovery and slicing. The server still honours `BAMBU_TRANSPORT=lan`. A successful plugin check alone tells you nothing about live print submission or Handy notifications.

### Windows (experimental)

Build the helpers with `npm run build:agent:win` (instead of `build:agent`, which needs `make`). It uses MSVC (x64, `/MD`, Release, matching Bambu Studio) from the Visual Studio 2022 C++ build tools, found through `vswhere`. `agent\bambu_agent.exe --check-plugin` loads `%APPDATA%\BambuStudio\plugins\bambu_networking.dll` and prints its version without signing in.

Like the Mac agent, the Windows agent stays off until you set `BAMBU_WIN_AGENT=1`; it then uses Studio's own login for cloud features such as `print_history`. Cloud HTTPS works without `SSL_CERT_FILE` on Windows. The helpers load the plugin's DLLs only from the plugins folder and System32; `--check-plugin` also loads `BambuSource.dll` to confirm the camera's DLLs resolve. For camera stills on Windows use `source=preview` on the X2D: the Windows plugin answers this server's live-video request with "The specified resource is forbidden", so the live path falls back to LAN Only Liveview (RTSPS) or SD recordings. Pause, resume and stop in cloud mode aren't available on Windows (`setup:signing` is Linux-only); use LAN mode for those. Running npm test on Windows needs openssl on PATH. Git for Windows includes it, but a default install doesn't put it on PATH: add `C:\Program Files\Git\usr\bin` (or `C:\Program Files\Git\mingw64\bin`) to PATH first.

## Serving over HTTP

By default the server speaks MCP over stdio. To reach it from a remote MCP client (Composio, or any
client that takes a URL), run it as a streamable HTTP server with a bearer token:

```sh
MCP_TRANSPORT=http MCP_AUTH_TOKEN="$(cat /path/to/token)" node dist/index.js
```

- `MCP_HTTP_HOST` and `MCP_HTTP_PORT` choose the listener (default `127.0.0.1:8787`); `MCP_HTTP_PATH` the
  path (default `/mcp`).
- Every request must carry `Authorization: Bearer <token>`. The server refuses to start without a token of
  at least 32 characters, and answers 401 to anything else.
- It is stateless: every request gets its own MCP server, while printers, previews and other tool state are
  shared, so a `preview_id` from `preflight_print` is accepted by `print_file` in a later request.
- Keep the listener on loopback and publish it through an authenticated proxy or tunnel.

## From model to print

### 01 · Find a design

Search MakerWorld and view the model before downloading it.

<img src="docs/makerworld-search.png" width="100%" alt="MakerWorld search results for 3DBenchy in the assistant">

### 02 · Check and slice

**macOS slicing.** The slicer looks for `BambuStudio.app` in `/Applications` and then
`~/Applications`, before trying `bambu-studio` on the PATH. Set `BAMBU_STUDIO_BIN` to
the executable inside the bundle for a custom install. The preset exporter and
server use `~/Library/Application Support/BambuStudio` unless you set
`BAMBU_STUDIO_CONFIG`. Run `python3 scripts/export-presets.py --list` to check
your presets. For a separate CLI data directory, set `BAMBU_STUDIO_DATA_DIR` to
an absolute path. This passes `--datadir` to the native slicer and leaves preset
discovery unchanged. Close Studio before slicing. Mac print start remains unverified.
See the [offline Mac checks](docs/mac-preflight.md) for plugin and sliced file diagnostics.

See overhangs and suggested orientations, then slice with your own Bambu Studio settings. Check the toolpath preview for layout and brim before sending.

For raised lettering and other touching meshes, install Shapely 2 alongside Pillow.
It lets `analyze_model` exclude supported horizontal faces from overhang estimates.
Check `horizontal_contact_check` in the report. Sloped joins still count, and the
preview highlights partly supported triangles in full.

**Resize and orient a model.** `edit_model` edits a single-object STL or 3MF and
writes a new STL, without any CAD dependency (pure Python plus Pillow). It scales
(`scale_percent`, or `scale_to_mm` for a target size on one axis), rotates
(`rotate_deg`), lays the largest face flat on the bed (`lay_flat`), mirrors, and
thickens the base (`extend_base_mm`, which extrudes the bottom footprint down).
Operations run in that order, then the model is re-centred and dropped to Z=0.
It returns the new size, triangle count, and a before/after preview image.

<p align="center"><img src="docs/analyze.png" width="100%" alt="3DBenchy overhangs highlighted by angle"></p>

<p align="center"><img src="docs/slice.png" width="100%" alt="Sliced 3DBenchy plate preview coloured by height"></p>

### 03 · Confirm, print and watch

Run `preflight_print` to see the selected plate, the matched AMS tray and a filament check. `print_file` only accepts the `preview_id` that preview returns, for the same file, printer, plate and trays, once, within 10 minutes. Nothing prints that wasn't sliced and shown first, even if your client auto-approves tool calls. Confirm the printer, material, tray and a clear bed before sending. Once a job starts, `watch_print` gives progress, layer, time left with the local finish time, alerts in plain words and a live frame next to the frame from the previous check, so the assistant can spot spaghetti, parts knocked loose or a layer shift and pause the job. Or switch to Handy. `print_file` reports how far the job got in `structuredContent.print_outcome`: `not_sent`, `rejected`, `submitted`, `started` (it watches the printer for about 90 seconds) or `unknown` (it may have reached the printer, so check before sending again).

- **Check the spool:** `preflight_print` previews a sliced plate and suggests a tray only if the printer reports one matching material and colour. Supply `remaining_g` and an explicit tray to compare your estimate of net filament left with the slicer's estimate. Without both weights, sufficiency is unknown.
- **Print in several colours:** map each filament on the plate to an AMS tray with `ams_mapping`. See [AMS and multi-colour](#ams-and-multi-colour).
- **Many parts, one plate:** `slice_for_print` auto-arranges and says when parts spill onto a second plate. To keep them together, lay them out in one STL or 3MF and pass `arrange: false`.
- **Make another:** `save_print_recipe` keeps a local copy of the exact sliced 3MF, selected plate, printer and previous tray. `list_print_recipes` finds saved names. `prepare_reprint` checks the archived file and current AMS before showing a new preview. Keep separate names for different versions.

Spool weight checks (`remaining_g`) and recipes support single-filament plates. They never upload or start a print. Confirm the actual spool and a clear bed before sending.

> Find a cable organiser on MakerWorld, check the overhangs, slice it in PLA and show me the plate before printing.

<details>
<summary><b>Tool reference</b></summary>

| Area | Tools |
| --- | --- |
| Models | `makerworld_search`, `makerworld_model`, `makerworld_download`, `printables_search`, `printables_model`, `printables_download`, `analyze_model`, `edit_model` |
| Slicing and printing | `slice_for_print`, `preview_plate`, `preflight_print`, `print_file`; `start_print` and `start_prints` for SD files in LAN mode |
| Monitoring | [Direct X2D snapshots](#direct-x2d-snapshots), `get_status`, `get_version`, `print_history`, `camera_snapshot`, `check_bed_clear`, `bed_inspection_capabilities` |
| AMS | `get_status` (every unit and tray), `preflight_print` tray check, `print_file` with `ams_slot` or `ams_mapping`; `change_filament` and `unload_filament` in LAN mode |
| Control | `pause_print`, `resume_print`, `stop_print`, `set_light`; additional hardware and G-code controls in LAN mode |
| Files and fleet | `list_files`, `upload_file`, `download_file`, `delete_file`, `list_printers`, `add_printer`, `remove_printer`, `reconnect_printer` |

</details>

## AMS and multi-colour

The assistant knows what's loaded in every AMS and checks it against the slice before anything prints.

<img src="docs/ams.png" width="100%" alt="get_status lists AMS 1 trays A1 to A4 with material and colour; preflight_print maps filament 1 to tray A1 and warns that the colour differs from the slice">

- **See every tray:** `get_status` names each unit (AMS A to D, AMS HT) and lists every tray with material, colour, remaining % on RFID-tagged spools, plus the unit's temperature, humidity and drying status, the external spool and which tray is feeding.
- **X2D status:** In Markdown, `get_status` shows the side and diameter of the
  nozzle fed by each directly connected AMS (A to D) when the report is unambiguous.
  A missing label means the route or nozzle could not be confirmed. The eMMC line
  shows firmware support for printing from internal storage, not free space.
  These read-only details do not change print settings. See Studio’s
  [AMS routing](https://github.com/bambulab/BambuStudio/blob/v02.09.02.65/src/slic3r/GUI/DeviceCore/DevFilaSystem.cpp#L1442-L1466)
  and [storage flags](https://github.com/bambulab/BambuStudio/blob/v02.09.02.65/src/slic3r/GUI/DeviceManager.cpp#L4892-L4902).
- **Checked before printing:** `preflight_print` reads which filaments the plate uses, suggests a tray for each one only when exactly one matches material and colour, and warns when what's loaded differs from the slice. Pass `ams_slot` to `slice_for_print` as well and the slice takes that tray's live colour, so the check compares like with like.
- **One colour:** pass `ams_slot` (0 = A1, 1 = A2 ... 15 = D4).
- **Several colours:** pass `ams_mapping` from the project filament number, as Bambu Studio shows it, to a tray, one entry for each filament the plate uses. For example, `{"2": 9, "5": 3}` takes filament 2 from C2 and filament 5 from A4. `preflight_print` refuses a mapping with a missing or unused filament, and `print_file` must repeat the mapping it showed. The job goes out with the same `ams_mapping` and `ams_mapping2` arrays Bambu Studio sends.
- **Filament settings follow the tray:** with `ams_slot` or `parts`, a tray holding a different material from your saved filament preset is sliced with settings for what the tray says it holds. It picks your own preset for the filament chosen in that AMS slot first, then Bambu's preset for it, then Bambu's Generic one for the material. This reads the slot's material and filament setting, which you can set for any brand on the printer or in Studio, so it doesn't need Bambu RFID spools. Mixing materials the slicer considers too far apart in temperature (PLA with ABS, for example) is refused, as in Studio.
- **Make a model multi-colour:** export one STL per colour in register (same origin), for example a body and the inlay that fills its recessed logo, and pass them to `slice_for_print` as `parts`, each with the tray it prints from: `[{"file": ".../body.stl", "ams_slot": 0}, {"file": ".../logo.stl", "ams_slot": 1}]`. They stay aligned, are centred on the bed as one model, take each tray's live colour, and the result gives the `ams_mapping` for `preflight_print` and `print_file`.
- **Up to four AMS units** (16 trays) per printer.

**Tested so far**

- X1 with one AMS: status, tray checks, sending a job with a mapping, and a two-colour remote button cover (black body, white inlaid icons) from `parts`.
- H2C with four AMS 2 Pro units (community): status, and a real three-colour print through `print_file` (filaments 1, 8 and 16 from D1, B3 and D4, on both extruders) that finished cleanly.

**Not yet**

- Dual-nozzle printers: Bambu Studio also sends a `nozzle_mapping`. This server leaves it empty; on the H2C the printer picked the extruders itself, but other dual-nozzle models are untested.
- Setting a tray's filament type and colour from the assistant is [up for grabs](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/3).

## Direct X2D snapshots

**Get a 1080p chamber photo over your LAN, even with LAN Only Liveview off.** Studio can stay closed. You don’t need a Bambu Cloud login or an SD recording, and you can keep using Handy.

Call `camera_snapshot` with `{"printer":"your-printer-id","source":"preview"}`. It reads the X2D's preview JPEG directly, skipping video startup. The printer supplies no capture timestamp, so the result says “Age unknown”. Bed checks never use this image. Omit `source` for the usual live and recording paths.

- Build with `make -C agent bambu_preview` and `npm run build`. Use the printer's private IPv4 address, serial and LAN access code. Ports 8883 and 6000 must be reachable.
- On macOS the helper uses the standard Bambu Studio installation. On Linux it looks for the Flatpak user's networking plugin. Set `BAMBU_PREVIEW_CA` to the absolute path of Studio's `printer.cer` (under `files/share/BambuStudio/cert/` in the Flatpak installation). If needed set `BAMBU_PREVIEW_PLUGIN` to the absolute path of your trusted Studio networking library with its dependencies alongside.
- Tested on an X2D with networking plugin 02.09.02.50. The server checks the printer certificate and serial before the plugin opens a separate LAN connection. The helper uses a temporary empty profile and passes the JPEG in memory.

### Watch chamber photos from this computer

After building the direct snapshot helper and server above, use the ID from your printer configuration.

- **X2D** — `npm run preview -- your-printer-id`
- **Other models (experimental)** — `npm run preview -- your-printer-id --experimental`

Open the full private link in a browser on the same computer. Use that link for additional tabs. The viewer listens only on IPv4 loopback while the command runs.

Only the X2D has been verified. `--experimental` tries the same read-only request and certificate checks on another model for this session. It leaves `camera_snapshot` unchanged. If “No preview yet” persists, check the connection or press Ctrl-C to stop.

- The viewer requests up to **2 photos per second**. For 1 fps, put `1` after the printer ID and before any flag. Three slow reads or a reconnect also lower the target to 1 fps. The page shows the recent display rate and time since receipt. The camera supplies no capture time.
- Tabs share one printer connection and skip missed pictures. Identical JPEGs keep their original receipt time. After three seconds without a different photo the page marks it stale. The viewer retries a stalled feed with a new certificate check on each connection.
- Pause, hide or close all tabs to release the camera after three seconds. Resume or reopen the link to reconnect. The command exits after two minutes without a viewer. Press Ctrl-C to quit immediately.

This is an optional visual check. It does not feed `watch_print` or bed inspection, record video or control the printer.

## Live bed inspection

Use `bed_inspection_capabilities` to distinguish Y-moving beds from Z-moving platforms and see which camera source it will use. See the [model-by-model compatibility matrix](docs/bed-inspection-compatibility.md) for evidence and limits. Model recognition does not enable motion automatically.

<img src="docs/bed-inspection.svg" width="100%" alt="Live bed inspection: look, home if needed, lower the bed away from the nozzle, look again. Clearance stays unknown and no print is started.">

`check_bed_clear` returns a fresh frame from the chamber camera for a vision-capable client. It never uses SD recordings, moves the bed, changes settings, or starts a print. If no live frame is available or the image does not show the whole plate, the result is `unknown`: check the plate in person. Even with a live frame, the tool itself never declares the plate clear or authorizes a print.

**Live camera in cloud mode, no Bambu Studio running.** The bundled agent asks Bambu's networking plugin for the camera stream the same way Studio does, then reads a keyframe through Bambu's own `libBambuSource` stream library. Bambu Cloud and Handy stay on, and LAN Only Liveview is not needed. On an X1 this takes about 14 seconds for the first frame and 2 to 3 seconds after that. `camera_snapshot` uses the same path and only falls back to the SD recording when no live frame is available. It says which source each frame came from: native cloud video, the LAN Only Liveview stream, your capture command, or the SD recording; `check_bed_clear` reports it as `frame_source`. If the printer has LAN Only Liveview on, the direct RTSPS stream is used as a fallback.

Optional override: set `BAMBU_STUDIO_CAMERA_CAPTURE` to a trusted executable's absolute path and `BAMBU_STUDIO_CAMERA_PRINTER` to the printer ID to use your own capture command for that printer instead. It receives one argument, a private output path for a fresh JPEG, and must exit nonzero rather than return a cached image.

**Experimental macOS snapshots.** Set `BAMBU_STUDIO_CAMERA_PRINTER` to your printer ID and `BAMBU_STUDIO_CAMERA_CAPTURE` to the absolute path of the script below, restart the MCP server and try `check_bed_clear`. It needs Python and ffmpeg on PATH. The server passes the configured host and serial to the trusted command in `BAMBU_CAMERA_HOST` and `BAMBU_CAMERA_EXPECTED_SERIAL`.

- **LAN Only Liveview** · [scripts/mac_lan_camera.py](scripts/mac_lan_camera.py) uses the encrypted local stream on port 322. Use Python 3.10+ with OpenSSL 1.1.1+ and a printer address on the local network: a private, CGNAT or link-local IPv4 address, or a hostname that resolves only to such addresses. Studio must be installed in Applications with the printer access code saved. The script checks the serial against the printer certificate on port 8883, requires that same certificate for video and passes only H.264 data to ffmpeg. Tested on X2D and X1C with Studio closed. LAN Only Liveview can be used alongside Bambu Handy and cloud printing. This script does not change printer settings.

Remove the two settings to restore normal camera selection. The adapter only supplies live frames. If live capture fails, `camera_snapshot` may still offer a labelled SD recording. `check_bed_clear` never uses recordings.

**Supervised home, lower the bed, and look (X1).** On an X1 the toolhead hides the back of the plate, so a single frame is rarely enough. `home_and_inspect_bed` does what you would do at the printer. It homes the axes if needed, using Bambu's own signed homing command, and confirms X, Y and Z from fresh printer reports. Then it lowers the bed `lower_bed_mm` (default 30, max 60) so the toolhead stops hiding the plate, and returns a new live frame. No Studio and no extra setup are needed in cloud mode.

- **After a print.** A finished print leaves the bed at the bottom, out of the camera's view. Pass `view_height_mm` instead: the bed comes up in steps (150, then at most 50 mm closer per call, e.g. 100, 60, 40) with a live frame at each step, so the assistant sees anything tall before the bed gets near the nozzle and stops there. Each move is an absolute height, so an unacknowledged one is safely resent.
- **Otherwise lowers only.** The bed never moves toward the nozzle. The move is Studio's own jog: firmware soft limits on, one relative Z move, previous mode restored. It goes through Bambu's networking plugin, which encrypts it to the printer's certificate and signs it, as cloud-mode firmware requires.
- **Operator present.** Call with `operator_confirmed_safe_to_home: true` only after the person at the printer confirms the chamber and travel path are clear for that attempt. It only runs when the printer is idle, the heaters are off, there are no errors, and it advertises Bambu's MQTT homing.
- **Fails closed.** If the printer does not acknowledge a command or confirm homing within 60 s, the result is `unverified`. Further motion is then blocked until the MCP server is restarted after someone checks the printer.
- **Never a verdict.** `bed_clearance` is always `unknown`; the agent judges the image, and a clear-looking frame is not permission to print.
- **Allow time.** A cold call can take up to about two minutes (homing about 25 s, first camera frame about 14 s). Hermes allows 300 s by default; raise your client's tool timeout if it is lower.

- **Empty-plate references (advisory).** After the agent has judged the plate empty at a view height, `save_plate_reference` stores that frame. Later `home_and_inspect_bed` and `check_bed_clear` compare the live frame with it and box the blocks of the plate that changed. Keep two or more per height, taken at different times: what differs between them anyway (rods, reflections, where the toolhead parks) is ignored. On the X1, with two references, a finished box left on the plate was flagged at 60 mm with every flagged block on the box, and nothing was flagged at 150 mm, where the box is out of view. A small black part on the black plate can still slip through, so the agent always looks at the frame too.

**Tested on X1 in cloud mode, no Studio running:** MCP-sent homing (X/Y referenced after about 8 s, Z after about 22 s), MCP-sent bed lowering, and live frames after each. Other models stay read-only until tested on real hardware.

## Compatibility

- **Verified end to end:** X1 in cloud mode, firmware 01.12, with Bambu Studio 2.08.02 on Linux.
- **Community tested:** H2S status, AMS, history, lighting, SD files and camera script. No full H2S print has been confirmed through this MCP.
- **In progress:** [Apple Silicon/macOS](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/1) and [more printer models](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/2). See [compatibility notes](docs/compatibility.md) for exact configurations and limitations.

**Bambu Studio versions** (the server uses the networking plugin that your Studio installs):

| Studio | Status, slicing, printing, camera | Pause, resume and stop in cloud mode |
| --- | --- | --- |
| 2.08.02 (Linux, Flathub) | Verified | Verified |
| 2.09.02 (Linux, Flathub) | Status, slicing, previews and SD camera stills work (community, H2C); `print_file` and the live camera untested | `setup:signing` can't find the key yet ([#41](https://github.com/abdel-darwish-27/bambu-cloud-mcp/issues/41)) |
| 2.09.02 (Linux, standalone AppImage) | Status, slicing, previews, print history and live camera work (community, X2D); `print_file` untested | Not available: `setup:signing` needs the Flatpak |
| 2.09.02 (Windows 11, installer) | Status, slicing, previews, print history (with `BAMBU_WIN_AGENT=1`) and the X2D LAN preview work (X2D); the plugin refuses live video (403); `print_file` untested | Not available: `setup:signing` needs the Linux Flatpak |

If you rely on pause, resume and stop, hold Studio at 2.08.02 for now: `flatpak update --commit=68a634d4d733ce7acf79009095db6f7ca76625f0eb810eef1e92dc7adeba7852 com.bambulab.BambuStudio`, then `flatpak mask com.bambulab.BambuStudio`. Signing files you already made are kept in `~/.bambu-mcp/signing`, but haven't been tested with 2.09 yet.

<details>
<summary><b>How it compares and what to watch for</b></summary>

| Project | Documented workflow | Where it fits |
| --- | --- | --- |
| Bambu Cloud MCP | Print in normal cloud mode on the tested X1 | MakerWorld, presets, visual checks and Handy in one workflow |
| [griches/bambu-mcp](https://github.com/griches/bambu-mcp) | LAN Only + Developer Mode | One-line npm launch and more documented LAN-tested models |
| [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) | LAN by default; native helper on some configurations | Packaged installs and deeper AMS and nozzle preflight |
| [Kiln](https://github.com/codeofaxel/Kiln) | LAN Only + Developer Mode for Bambu printing and control | Mixed-brand fleets and design version history |

Cloud printing uses the networking plugin in your Bambu Studio installation. Cloud-mode pause, resume and stop have a separate local signing step, which can be affected by Studio or firmware changes. Live camera frames use Bambu's own camera tunnel and are verified on the X1 so far; when no live frame is available, camera stills fall back to the SD recording and may lag behind live video. If older exported presets are missing Bambu start G-code, export them again before slicing.

</details>

## Star history

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date&amp;theme=dark">
  <img width="640" alt="GitHub star history for Bambu Cloud MCP" src="https://api.star-history.com/svg?repos=abdel-darwish-27%2Fbambu-cloud-mcp&amp;type=date">
</picture>

## Credits

<img src="docs/brand/logo.svg" width="44" alt="Bambu Cloud MCP logo" align="left">

Built on [griches/bambu-mcp](https://github.com/griches/bambu-mcp). Server code is MIT; `agent/` and `signing/` are AGPL-3.0. The demonstration model is [3DBenchy](https://www.3dbenchy.com/) by Creative Tools (CC BY-ND 4.0). Not affiliated with Bambu Lab.
