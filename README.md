# MyaStudio

> A local-first studio for making interactive, choose-your-own-adventure movies from your own footage, like the interactive specials on Netflix.

Upload your videos, cut them into scenes, connect the scenes with choices, preview every path, and publish a self-contained player.

**[Interactive moments](#interactive-moments)** turn marked frames into moving notes, collectible clues and bonus videos. Try finding all three clues in *Last Signal*.

**[Connect your AI agent](docs/agents.md)** to inspect footage, cut an independent draft and check every reachable ending using local MCP tools or the CLI.

![Last Signal in MyaStudio with seven scenes, four endings and a live story check](docs/screenshots/studio.png)

[Browse the movie library](docs/screenshots/movies.png) · [Trim a scene on a phone](docs/screenshots/cutter-mobile.png) · [See a viewer decision](docs/screenshots/choice-mobile.png)

---

## ✨ What you can do

- **Movie library.** Start by dropping footage onto the home screen, or search and sort existing projects in grid or list view.
- **One editing screen.** Media and scenes on the left, a visual story map in the middle, settings for whatever you select on the right. No tab-hopping.
- **Reusable clips.** Save a take to Clips, tag it, mark it as a favorite and make independent scenes from it. Each placement has its own choices.
- **Sequence editing.** Split, trim and reorder shots from several videos. Use the waveform, frame stepping, markers and shot detection to find cuts. Change framing, color, sound or speed per shot. Preview the assembled edit with fades or dissolves.
- **Interactive moments.** Mark a frame while cutting or pin a detail in a finished scene. Viewers can open a note, collect a clue or watch a bonus clip and return to the same frame. Press **J** to revisit discoveries.
- **Timed captions.** Write captions against the playhead, edit cue times, download WebVTT or import an SRT or VTT file.
- **Drag to connect.** Drag from a choice's dot to another scene. Every scene ends one of three ways: **Choices**, **Continue** to another scene, or an **Ending** with a name.
- **On-screen choices.** Centered text, an optional question, a countdown, a default pick when time runs out, shuffle, and pause-while-choosing. Moments during a scene can offer quick detours that come back ("Come back here afterwards") or a "Keep watching" option.
- **Remember & unlock.** Choices can set a flag (`has_key`) and later choices can appear only if it's set, or not set (`!has_key`).
- **Live story check.** Dead ends, choices that go nowhere, unreachable scenes, endless loops and flags that are never set are flagged as you work, with a "Show me" link to each one.
- **Test a decision.** Select a scene and use **Test choice** to jump directly to a decision with fresh flags. Use **Paths** to jump in with earlier answers, flags and detours in place.
- **Export a path.** Render a route as an MP4 with music and optional captions. Add it to Media to make a trailer or cut new scenes.
- **A player viewers enjoy.** Choices appear over the playing video, scenes switch without black gaps (the next possible scenes are preloaded), viewers can go back to their last choice, resume where they left off, and the end screen shows which ending they found and how many are left.
- **Publish anywhere.** One click builds a folder with `index.html`, `story.json`, the player and only the footage viewers can reach. Copy the link, copy an embed `<iframe>`, or download a `.zip` for any static host or a USB stick. Viewer choice stats show up in the publish panel.
- **Local & private.** Everything lives in SQLite and on your disk. No accounts, no cloud.

The previous editor is still available at `/classic.html` (GIF export, batch tools, the AI story agent) and works on the same projects.

---

## 🚀 Getting started

Use Node.js 22.9 or newer and a modern browser. CI runs on Node 22. The app bundles FFmpeg and FFprobe through `ffmpeg-static` and `ffprobe-static`.

```bash
git clone https://github.com/instafire/MyaStudio.git
cd MyaStudio
npm ci
npm start            # or: node server.js
```

On Windows you can also run `.\start-mya-studio.ps1 -Detach`.

- **Studio:** http://127.0.0.1:3000
- **Feed of published movies:** http://127.0.0.1:3001

Choose **Play sample** for *Last Signal*. Seven years after your sister vanishes, you pick up a signal from her ship. Two decisions on each route lead to four endings. The seven animated clips include an original stereo score and on-screen narration. **Edit a copy** adds independent sources and a connected story map to your library. The shorter *The Two Doors* sample is also available from the movie picker.

![Clip previews with centered labels on a transparent background in Last Signal](docs/screenshots/decision.png)

### Design a decision

In a scene's **Choices** panel or a moment during the scene, set **Menu style** and **Position** under the question. Use **Test choice** to jump to the decision.

- **Video thumbnails** is the default. A small preview of each destination appears above its centered label. Hover or use the arrow keys to preview the clip silently. Move away to stop it. Select the picture or its label to start the branch at the chosen time.
- The menu stays transparent around each picture. The accent color marks the automatic choice on timed decisions.
- On touchscreens or with reduced motion enabled, use the small play button to preview. Tap the rest of the card to choose. The countdown continues during previews unless you pause it.
- Choose **Still thumbnails** for a fixed poster or **Text only** to hide the previews. Choices that end the story or continue the current scene have no separate clip to preview.
- **Auto** puts the menu at the bottom and moves it to the top when captions are enabled on a subtitled scene. Use **Top** or **Bottom** to keep a particular area clear.
- Click the countdown to pause or resume. Number keys select an answer. Press Enter to choose the focused answer.

Older movies using the original glass style show video thumbnails automatically. If a decision is saved as **Text only**, switch its menu style to **Video thumbnails** to show the clips. Republish to update previously exported ZIPs.

### Place choices on a shot

Open **Design interaction** in a scene's Choices panel or in any decision during a scene. Pick **On-screen hotspots** to let viewers select an object in the frame. For a quick example, edit a new copy of *The Two Doors* and choose that style on The Hallway. The pins are already aligned with the doors.

![Positioning choices on the two doors in the interaction designer](docs/screenshots/interaction.png)

- Scrub **Show at** to find the frame. Choosing hotspots turns on **Freeze frame while choosing**. Pins have fixed positions within the picture, so leave this on if the object moves. A countdown can still run while the shot is frozen.
- Drag a pin or select a choice and click the shot. Arrow keys move a focused pin by half a percent. Hold Shift for larger steps. **Space evenly** resets the layout. Viewers can use **Show list** to see full thumbnail choices without restarting the timer.
- Use the up and down arrows to reorder a selected choice. Links, remembered flags, timer defaults and placed pins travel with the choice. Turn off shuffle to keep the order fixed.
- Use **Cancel** to discard the draft, **Apply** to save, or **Apply & test** to open the player at this decision.

### Control what each choice reveals

In **Design interaction**, select a choice linked to a scene and open **Clip timing**. You can give two choices that share a clip different thumbnails, preview ranges and starting times.

![Choosing a thumbnail and setting a preview and branch start](docs/screenshots/clip-timing.png)

- Scrub to a frame and click **Use this frame**. **Use scene thumbnail** restores the scene's cover.
- Use **Set in** and **Set out** to limit the silent hover preview. Press play to check the loop. These times also work when viewers tap the preview icon.
- **Start here** sets where the movie continues after the choice. Earlier decisions in the destination are skipped. Paths and MP4 exports use the same starting time. **Reset timing** restores the whole preview and starts the branch at zero.
- Changing the linked scene resets its choice thumbnail and timing. Recutting a destination scales the preview range and branch start with its new duration. Check the picture, pins and timing again if you replace or rearrange shots.

## Interactive moments

![A moving story note and collectible on the opening shot of Last Signal](docs/screenshots/moments.png)

1. While cutting, press **M** to mark a frame. Name the marker and select **Open Interactive moments after saving**. You can also select **Interactive moments** on a scene or **Moments** in the Clips library.
2. Import your source markers as notes or add a moment at the playhead. Markers stay in this browser until you import and save them. The editor uses shot order, trims, playback speed and dissolves to find the output times.
3. Pick **Note**, **Collectible** or **Bonus clip**. A bonus plays a separate saved clip from this movie, including its soundtrack and available captions. Save the extra to **Clips** first.
4. Set the in and out times, then drag the marker or use the arrow keys. For motion, enable **Move marker over time** and place both endpoints. **Always show title** keeps the title visible beside the icon.
5. Select **Save moments** and **Preview**. Up to 24 moments can live on a scene or saved clip. **Copy moments from…** adds another clip’s markers and scales their times. Recutting also scales times, so check placement after changing the picture.

Hints use centered text on a transparent background. On wide screens the text opens opposite the marker. Portrait phones use the space below the picture when it fits. Scroll longer notes, then tap the picture or press **Esc** to resume.

[See a desktop hint](docs/screenshots/hint-desktop.png) · [See a phone hint](docs/screenshots/hint-phone.png)

A decision hides markers until the viewer makes a choice. Opening a marker pauses the movie and preserves the viewer’s route. **Discoveries** (bookmark icon or **J**) shows items available now and those already opened. Viewers can hide the markers there and revisit the journal at the end. Published movies remember finds in browser storage across replays. Studio previews start fresh.

Interactive exports include the linked bonus media. A linear MP4 follows the chosen route without markers or side trips. To replace a bonus, change its link and republish the movie.

## 🎬 Making a movie

1. Drop footage on the home screen or choose **New movie** and add videos in the Media tab.
2. Use **Cut** to set a start and end. **Save clip** puts a reusable cut in Clips. **Add scene** sends it directly to the story map.
3. On the story map, pick what happens when each scene ends: **Choices**, **Continue** or **Ending**. Drag from a choice's dot to the scene it leads to.
4. Fine-tune in the right panel: choice text, when choices appear, countdown and default, music, captions.
5. Open **Paths** to rehearse each route and test individual decisions. Use **Preview** to try the movie as a viewer.
6. **Publish** builds a local folder. The default link works on this computer while the studio runs. To share elsewhere, download and unzip the movie, then open `index.html` or put the folder on a static host.

The studio shows **Saving…** until the server acknowledges your edits. If you see **Retry save**, leave that tab open, restore the connection and retry. Preview and publishing wait for changes to save. Republishing the same title builds a replacement first so a failed build leaves the previous movie playable.

---

## Test paths and export a video

Open **Paths** beside Preview. Select an ending to see the shots, times, decisions and flags for that route. Multiple paths can reach the same ending. With more than four paths, search by scene, answer, flag or ending.

![Reviewing a route in Last Signal](docs/screenshots/paths.png)

- **Play path** highlights and selects the planned answer after two seconds at each decision. Choose another answer or go back to take over. This rehearsal leaves the published countdown and default choices unchanged.
- **Test** opens a single decision with the earlier answers already in place. Click a scene thumbnail to edit it on the map.
- **Mark reviewed** saves progress in this browser for the current story. Changing the playable story resets the checklist. Uploading unused footage has no effect.
- **Render MP4** makes a video without menus. **Cut at choice** switches at the prompt. **Wait until deadline** lets moving footage continue until the countdown or scene ends. Paused menus and returning detours cut at the prompt. For *Last Signal*, these settings give 20 and 35 seconds respectively.
- Choose the original frame or a landscape, portrait, square or 4:5 frame. The video fits inside the chosen frame without cropping. The export mixes scene audio and music. When included, captions are selectable in compatible players and available separately as a timed VTT file.
- **Download MP4** saves the result to your device. **Add to Media** imports a copy up to 5 GB into the current project. Use Cut to edit it again. **Publish** still creates the interactive movie.

The explorer follows choices available at each prompt, including remembered flags, automatic links and detours. It reports repeated loops and choices or endings it could not reach. Large projects may show partial results. The limits are 128 paths, 512 choice sequences and 96 steps per path. MP4 export supports 32 video segments per route. The player itself has no route search limit.

## AI agents

Open **AI agents** on the home screen. Choose a movie and select **Read only** or **Create drafts**. Copy the one-time connection configuration into a trusted local MCP client. The editor can also generate a PowerShell setup command.

![Connection controls for a local agent working on a draft](docs/screenshots/agents.png)

Try asking your agent to cut a branching trailer, review captions or find unreachable endings. You can review its work under **Drafts**, take over editing and decide when to publish. Agents can receive movie content and frames. See the [setup instructions, 24 tools, examples and access limits](docs/agents.md).

## Uploading large files

![Media panel showing a 5 GB upload, transfer speed, estimated time and source video sizes](docs/screenshots/transfers.png)

Drop video or music into **Media** or start a movie with your footage. Each file can be up to **5 GB** (5,368,709,120 bytes). The studio checks available disk space before a large transfer. Allow extra room for rendered clips, editing previews and published copies.

- Follow progress, transfer speed and estimated time in **Media**. Files over 90 MiB use 5 MiB chunks. Pause at the next chunk, resume or cancel to discard the partial upload. A dropped connection triggers automatic retries.
- After a reload, open the same movie in the same browser and select **Choose file**. Pick the original unchanged file within 24 hours. The studio verifies saved chunks before sending the rest. Recovery across reloads needs browser storage and HTTPS or localhost.
- Search source videos by filename, sort by size or duration, and see their total size. **Video actions → Download original** saves a copy of the source.
- Published ZIPs use ZIP64 when necessary. Use a ZIP64-capable extractor and a drive that supports large files.

## Editing footage

![Clip editor showing a three-shot sequence, its source waveform and transition controls](docs/screenshots/sequence.png)

**Cut** lets you scrub the source, drag the blue handles and enter timecodes down to milliseconds. Click a marker to return to it. **Find shot changes** marks possible cuts and lets you save shots of at least half a second as separate clips. If the browser cannot decode your footage, **Create editing preview** builds a temporary MP4. Final renders always use the original sources.

**Sequence** combines up to 16 shots. To remove a pause, split at each end and delete the middle shot. Use **Append** to add footage from a different source, then trim the new shot. Drag thumbnails to reorder them or use the arrows. Dissolves overlap adjacent shots, shortening the result slightly.

**Adjust** controls the frame for the entire sequence and the look of the selected shot. Choose Fit to preserve the picture or Fill to crop it, then pan, rotate or mirror. Shot speed and volume affect the saved clip. The playback speed control under the video affects monitoring only. Use **Preview edit** to check the rendered color, sound and transitions at a reduced resolution.

**Clips** keeps footage outside the story until you place it. Drag a clip to the map or choose **Use as scene**. **Make interactive** creates a new scene with two blank choices. On a scene, **Choice at** places a decision at the current playhead. A saved clip and its placements can each be edited without changing the others. **Scene actions → Save to Clips** makes a reusable copy without its branching logic.

**Captions** opens a timing editor. The Sound & captions section also provides music level, mute and subtitle import. A scene recut scales existing decisions in proportion to the new duration. Review captions and decision timing after changing the order or duration of shots.

**Storage and export**. A saved edit stores its source references, settings and rendered footage in the project. Markers and the latest unfinished cut for a source or scene stay in this browser. A clip download contains the rendered footage. Publish the interactive movie to include branching, separate music tracks and captions. For backups, keep the SQLite file and media folders together.

## ⌨️ Keyboard shortcuts

| Where | Keys | Action |
|---|---|---|
| Story map | `Delete` | Delete the selected scene |
| | `F` | Fit everything on screen |
| | `Esc` | Deselect |
| | `Ctrl` + `Enter` | Preview from the selected scene |
| | `Ctrl` + `S` | Save pending edits immediately |
| | `Ctrl` + scroll | Zoom |
| | `?` | Help |
| Cutter | `Space` | Play / pause |
| | `I` / `O` | Set scene start / end at the playhead |
| | `←` / `→` | Move 1 s (`Shift`: 5 s) |
| | `,` / `.` | Move one frame |
| | `L` | Loop the selection |
| | `S` / `M` | Split at the playhead / mark a source time |
| | `Ctrl` + `Z` / `Ctrl` + `Shift` + `Z` | Undo / redo a clip edit |
| | `Enter` | Add a scene or save changes to an existing edit |
| Player | `Space` / `K` | Play / pause |
| | `J` / `Esc` | Open Discoveries / return to the movie |
| | `1` – `9` | Pick a choice |
| | `B` | Back to the previous choice |
| | `M`, `C`, `F` | Mute, captions, full screen |

---

## 🔒 Security & deployment

The editor and its ordinary API are intended for a trusted local computer. They have no account authentication. Connection tokens cover the agent tools only. Keep the studio private and block the entire `/api/agents` path on proxies.

- **Loopback only.** `HOST` / `FEED_HOST` default to `127.0.0.1` and the server refuses any other bind address. `PORT` / `FEED_PORT` must be decimal ports 1–65535.
- **Reverse proxy, not a public bind.** To reach the studio from outside the machine, put a reverse proxy (nginx, an SSH `-R` tunnel) in front of the loopback ports and set `TRUSTED_ORIGINS` to the public origin(s), e.g. `TRUSTED_ORIGINS=https://myastudio.example.com`. Browser requests from other origins are rejected, and state-changing API requests must use JSON or multipart media bodies.
- **Embedding.** Published movies under `/exports/` may be framed by other sites (so the embed code works); the studio itself stays same-origin only.
- **Uploads.** Media uploads accept video/audio files only (`.mp4`, `.mov`, `.webm`, `.mkv`, `.avi`, `.m4v`, `.mp3`, `.wav`, `.ogg`, `.m4a`, `.flac`, `.aac`), up to 5 GB per file. Allow at least 90 MiB plus multipart overhead on the proxy for single-request uploads. Larger files use individually verified 5 MiB chunks. Subtitles accept `.vtt` / `.srt`. Stored media paths are confined to `public/`; project imports whitelist their SQL columns and remap references.
- **Errors.** Unexpected server errors return a generic message; detail stays in the server log.
- **Database location.** `database.sqlite` in the working directory, or set `MYA_DB_PATH`.

---

## 📁 Project structure

```
├── server.js                  # Express API, SQLite schema, ffmpeg rendering, publishing
├── agent.js                   # Local MCP server and JSON CLI
├── lib/
│   ├── agent-access.js        # Connection permissions, handoff and history
│   ├── agent-actions.js       # Movie operations for paired agents
│   ├── agent-contract.js      # Shared tool schemas
│   ├── story.js               # Builds the shared story format from database rows
│   ├── published-player.js    # HTML page that hosts the player (published + preview)
│   ├── chunk-uploads.js       # Resumable media storage and cleanup
│   ├── zip.js                 # Streaming ZIP and ZIP64 downloads
│   ├── security.js            # Host/port/origin checks, headers, upload validation
│   ├── movie-agent.js         # AI / offline story planner (classic editor)
│   └── subtitles.js           # SRT → WebVTT
├── public/
│   ├── index.html             # Studio shell
│   ├── studio/                # Studio app (Vue 3, no build step)
│   │   ├── main.js, store.js, api.js, util.js, icons.js, studio.css
│   │   └── components/        # hub, editor, library, storymap, inspector, cutter, preview, publish, help
│   ├── player/                # The viewer: copied into every published movie
│   │   ├── story-core.js      # Story format, playback engine and story check (also used by the server)
│   │   ├── mya-player.js      # Player UI
│   │   └── mya-player.css
│   ├── classic.html           # Previous editor
│   ├── feed/                  # Feed of published movies (port 3001)
│   └── videos/ clips/ audio/ thumbnails/ subtitles/ exports/   # your media (git-ignored)
└── tests/                     # node:test suites, including an end-to-end API test
```

### Story format

Published movies ship a `story.json` (version 2): `scenes` (video, poster, duration, `next`, `ending`), and `choicePoints` (scene, time, prompt, countdown, shuffle, pause, `menuStyle`, `menuPosition`, and `choices` with `action` of `scene`, `end`, `dismiss` or the legacy `next`). See the header of `public/player/story-core.js` for the full shape.

---

## 🧪 Tests

```bash
npm test
npx playwright install chromium
npm run test:browser
```

The browser tests run a separate copy of the app with temporary media and a fresh database. If your Chromium build lacks H.264 or AAC, install Google Chrome and set `MYA_TEST_BROWSER=chrome` as in CI. They exercise sequence editing, reuse, captions, proxy playback, draft restoration, desktop and phone layouts, branching in both samples, menu placement, transparent menus, hotspot placement, custom thumbnails, timed hover and touch previews, branch start times, text-only choices, countdown pause, dragging a connection, editing choices, upload and cutting, autosave recovery, publishing, ZIP download, resume and playback in the feed.

The agent tests launch a real MCP client and an isolated Studio to check permissions, frame inspection, cutting, branching, rendering, handoff and revocation. The Node suite covers the playback engine and story check, story building, the published page, security helpers, the zip writer, and an end-to-end run against a real server (sample story, scene settings, choices, preview, publish, zip, upload, cut, re-trim and shot detection) on a temporary database.

---

## 📄 License

[MIT](LICENSE)
