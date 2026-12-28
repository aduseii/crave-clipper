# Crave Clipper

Sitcom Crave's in-house YouTube clipper, in two parts:

- **The web app** (`docs/`, on GitHub Pages: https://aduseii.github.io/crave-clipper/): open it on any
  device, paste a link, preview it, set the clip and thumbnail times, press Clip. It is a plain static
  page with no server: it talks straight to an Upstash Redis database.
- **The PC app** (`CraveClipper.ps1`): runs in the Windows tray and does the actual downloading and
  cutting with [yt-dlp](https://github.com/yt-dlp/yt-dlp) and FFmpeg. YouTube blocks downloads from
  cloud servers ("Sign in to confirm you're not a bot") but allows them from a home connection, so
  this part has to run at home. Finished clips go to `Videos\Sitcom Crave Clips` and, when Google
  Drive for desktop is installed, to `My Drive\Crave Clipper\Clips` (so they reach the phone).

## Web app setup (once)
1. Open https://aduseii.github.io/crave-clipper/ and paste the Upstash database's
   `UPSTASH_REDIS_REST_TOKEN`. It is kept in that browser only (localStorage) and works as the password.
2. On the PC running Crave Clipper 1.2.0+, open the web app, then **Settings → Connect this PC**.

How it works: the database URL is set at the top of `docs/app.js` (`DB_URL`). Keys, shared by
`docs/app.js` and `CraveClipper.ps1`: `cc:job:<id>` (job JSON, 8-day expiry), `cc:jobs` (list of ids,
newest first), `cc:queue` (ids waiting for the PC), `cc:worker` (PC heartbeat). The page adds jobs with
SET + LPUSH + RPUSH. The PC (`Poll-Remote`) runs a Lua script that writes its heartbeat and LPOPs the
next job, and reports progress with a Lua script that merges fields into the job (`$LuaPatch`; it
answers `cancel` if the page cancelled it). When done it copies the files to Drive and sends the file
list plus a small base64 preview picture. Anyone (or any AI) with the token can also add a job
directly with the same three Redis commands.

The PC app also has its own local page at **http://localhost:8765** (PC settings, and a plain clip form that
works without the web app). Once the PC is linked, opening Crave Clipper from the Start menu goes to the web app;
the tray menu's **PC settings** opens the local page.

## Install the PC app
1. Download this repo as a ZIP (Code → Download ZIP), unzip it, double-click **Install.bat**.
   If Windows says "Windows protected your PC", click **More info → Run anyway**.
2. It starts in the tray (pink-purple play icon), opens the page in your browser, and is in the
   Start menu as **Crave Clipper**.
   It doesn't start with Windows: open it from the Start menu before clipping, or tick **Start with
   Windows** in the PC page's Settings.
3. The first time, it downloads yt-dlp, FFmpeg and Deno (yt-dlp needs Deno for YouTube) into
   `%LOCALAPPDATA%\CraveClipper\bin`. That takes a few minutes; a banner on the page shows progress.

## Making a clip
- Paste a YouTube link (or the path of a video on the PC). The preview and the timeline open by themselves.
- Drag the red edges on the timeline, type **Start** and **End**, or press **Start here** / **End here**.
- **Play the clip** plays just the part you picked. Press **Clip it** when it's right.
- Shape: **16:9**, **4:5 (1080x1350)** and/or **9:16 reel**. Only 16:9 is on to begin with. With a tall shape on,
  choose **Fit** (whole frame over a blurred copy, nobody cut off) or **Fill** (crop, with a left/right slider).
- Thumbnail and quality are folded away under **Thumbnail and quality**.
- The PC downloads an untouched copy of YouTube's video and encodes it once. A 4:5 or 9:16 **crop** at 1080p starts
  from the 1440p version when there is one. A copy already on the PC is only used if it is as sharp as the quality chosen.
- Clips save to `Videos\Sitcom Crave Clips` as H.264 MP4s that Instagram, X and TikTok accept.

## The timeline
The timeline (web app) shows the video as frames, to pick exact scenes. It needs version 1.6.0 or newer on the
PC. If Crave Clipper isn't running there, the page waits and loads the timeline once it is.
- The top strip is the whole video. Click it, or drag the white box, to go to another part (up to 10 minutes);
  it loads by itself. Videos under 10 minutes load whole. With Start and End filled in, it opens there.
- The timeline below it shows that part's frames and sound. Yellow lines mark where the picture cuts to a
  new shot. Zoom with Ctrl + scroll, + and -, or the slider under **...**.
- **Start** and **End**, next to the picture, show the clip's exact first and last frames. Click one to play just
  that end (3 seconds). In the time boxes, the up and down arrow keys move that end one frame. With several
  scenes, this is for the selected one.
- The **...** button under the picture holds the rest: split, add or remove a scene, undo, one frame back or
  forward, previous or next shot, zoom.
- **Add a scene here** makes a scene from the shot under the playhead. Drag its edges, or use **Start here**
  and **End here**. To cut out a middle, **Split here** before and after it and remove that piece.
- Scenes play in the order of the list (up to 12). They can come from different parts of the video.
- 4:5 and 9:16 framing is per scene: **Fit**, or **Fill** with the crop moved left or right.
- **Play the clip** shows the joined clip with its framing before you press **Clip it**.
- Under the picture: play/pause, a seek bar for the loaded part, sound and full screen. Clicking the picture also plays and pauses.
- Keys: Space play and pause, J/L back and forward 5 seconds, arrows one frame (Shift: one second), up/down previous/next shot, A add shot, I/O start
  and end, [ and ] play the start and the end, S split, + and - zoom, Delete remove, Ctrl+Z undo.
- For other AIs: the page is `docs/timeline.js`. The PC supplies the pictures (`Start-Prep`, `Update-Preps`)
  and cuts scene jobs in `Start-SceneClip`. Jobs from any source can carry scenes in place of `start` and
  `end`: `"scenes":[{"start":"17:20","end":"17:41","mode":"crop","x":0.4},{"start":"18:02","end":"18:20"}]`
  (`x` is the middle of the crop, 0 = left, 1 = right). 

## Videos already on your PC
- **Choose from this PC** (or drop a file anywhere on the page) opens a saved video straight away. The browser
  plays the file itself, so there's no download and no preview to render. Meanwhile the PC looks the file up by name
  and size, so it can cut from it, and adds the shot changes and the sound wave. Needs 1.8.0 on the PC. The button is
  hidden on phones. Files a browser can't play (some HEVC, MKV and AVI) still get a small preview made by the PC.
- Paste a YouTube link as usual. Before downloading, the PC looks for the same video in your
  **Downloads**, **Videos** and **Desktop** folders (and their subfolders). It matches by the video's
  11-letter id in the file name (yt-dlp saves files as `Title [id].mp4`) or by its title. A title
  match also has to be within 3 seconds of the YouTube video's length.
- If it finds one, FFmpeg cuts straight from that file: no download, and the clip ends exactly on time.
  The web app then says "Cut from your copy on the PC: ...". If not, it downloads as before.
- You can also paste a file path instead of a link (`C:\Users\you\Downloads\video.mp4`), also from a phone. The PC
  makes the preview for these.
- Turn it off, or change the folders, on the PC page (http://localhost:8765) under **Settings**.
- For other AIs: `Begin-Job` (id match, then a `yt-dlp --skip-download --print-to-file` title lookup in
  `Update-Lookup`), `Find-LocalById` / `Find-LocalByTitle`, `Test-LocalFits` (ffprobe length check) and
  `Start-LocalClip`. Jobs can carry `"file": "C:\\path\\video.mp4"` in place of `url` (web app, Drive queue
  and local page alike). Settings: `UseLocal`, `LocalDirs`.

## Thumbnails
- Under **Thumbnail and quality**, type a time or press **Use this moment** for the frame you're on.
- The thumbnail can be any moment in the video, not only inside the clip.
- It saves a JPG for each chosen format (`Name thumb.jpg`, `Name thumb 4x5.jpg`…), framed the same way as the clip.
- Tick **Thumbnail only** to grab just the image.

## Links from Claude
Claude gives you ready links like:

```
https://aduseii.github.io/crave-clipper/?url=https://youtu.be/VIDEO&start=17:20&end=18:45&name=Denise%20Richards%20plane%20search&formats=16x9
```

Clicking one fills everything in and opens the preview and the timeline. Nothing is cut until **Clip it** is
pressed. (Older links with `go=1` do the same: since 1.7.0 it no longer cuts straight away.) Links to
`localhost:8765` go to the web app when the PC is linked.
Other options: `thumb=17:45`, `thumbOnly=1`, `formats=9x16`, `mode=crop`, `quality=best`.

## Google Drive queue (clips while you're away)
With Google Drive for desktop installed, Crave Clipper makes `My Drive\Crave Clipper` with
`Queue`, `Working`, `Clips`, `Done` and `Failed` folders. Any `.json` (or `.txt`) file dropped in
`Queue` becomes a clip:

```json
{"url":"https://www.youtube.com/watch?v=VIDEO","start":"17:20","end":"18:45","thumb":"17:45",
 "name":"Denise Richards plane search","formats":["16x9","4x5"],"mode":"fit"}
```

Finished clips and thumbnails are copied to `Crave Clipper\Clips` (so they're on your phone too) and
the job file moves to `Done`. If something goes wrong it moves to `Failed` with a `.error.txt`
next to it saying why. The PC has to be on with Crave Clipper running.

## When a download fails
The PC updates yt-dlp and tries once more by itself. If that fails too, the clip says why in plain words, with the
tool's own message under **Details**, and **Try again**. Clips that failed over an hour ago fold away under the list.

## If YouTube blocks it
If a clip fails with "Sign in to confirm you're not a bot", open **Settings → Use browser sign-in**,
choose **Edge** (sign in to YouTube in Edge once), Save, and press **Retry**.
yt-dlp updates itself daily; **Update yt-dlp now** (tray menu or Settings) forces it.

## Updates
Crave Clipper updates itself from this repo: it checks 20 seconds after starting and every 30 minutes.
To ship an update, push a new `CraveClipper.ps1` with a higher `$Version`.

Settings, job history and `error.log`: `%APPDATA%\CraveClipper`. Uninstall with **Uninstall.bat**
in `%LOCALAPPDATA%\CraveClipper` (your clips are kept).

## For other AIs editing this
Everything is in `CraveClipper.ps1` (Windows PowerShell 5.1, no installs needed):
the web page is the `$Html` here-string, the HTTP API is `Handle-Request`, the clip pipeline is
`Start-Clip` (it writes a `.cmd` per job that runs yt-dlp then FFmpeg, logged to
`%LOCALAPPDATA%\CraveClipper\work`), and the Drive queue is `Poll-Queue`.
