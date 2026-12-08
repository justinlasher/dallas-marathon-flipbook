# Dallas Marathon course flipbook

Plays the BMW Dallas Marathon course (half or full) as a street-level flipbook from
[Mapillary](https://www.mapillary.com) imagery, at any pace from elite (4:45/mi) to a 20:00/mi walk.

## Run it

Serve the folder over HTTP (opening the file straight from disk also works, but map tiles may be refused):

    python3 -m http.server 8000      # then open http://localhost:8000

- Paste a Mapillary **client token** (`MLY|…`). Get one free at mapillary.com/dashboard/developers by registering an app.
  The token is stored only in the browser's localStorage.
- **Or set a site-wide token** so nobody gets prompted: put it in `config.js` (`mapillaryToken: 'MLY|…'`).
  It's public: every visitor's browser downloads it. Use a Mapillary app made just for this site so you can
  revoke it on its own. A visitor's own token (Token button) overrides it.
- `?demo` runs the player on generated placeholder frames, with no token.

Static files only, so it deploys to any static host (GitHub Pages, Netlify, S3…).
It can't run as a claude.ai artifact: artifacts block requests and images from other hosts.

## How it works

1. **Course.** `data/routes.js` comes from the 2024 marathon GPX published by goandrace.com
   (`data/marathon-2024.gpx`). `tools/build_routes.py` derives the half: it is the full course up to
   Greenville & Ross (mile 7.8), joined to the full course where it comes back to the same point (mile 20.9).
   Displayed distances are scaled to the certified 42.195 km / 21.0975 km. Swap in a 2026 GPX and rerun
   `python3 tools/build_routes.py course.gpx out.json` if the course changes.
2. **Coverage scan.** The browser downloads Mapillary's coverage vector tiles (z14, about 15 tiles for the
   full course, CDN-cached) from `tiles.mapillary.com`, and decodes them with a small built-in protobuf
   reader. Each tile lists every photo's position, heading, date and sequence. A tile that fails is skipped
   and reported; it doesn't abort the load.
3. **Frame selection.** The course is resampled every 8 m. Each point gets the best photo within 20 m:
   close to the line, within 55° of the running direction, recent, and from the same capture sequence as
   the previous pick (less flicker). Earlier photos are never reused (no A–B–A jitter). 360° panoramas are
   cropped to a 100° view facing the running direction.
4. **Photo URLs on demand.** For the stretch about to play, URLs are looked up 50 at a time
   (`/images?image_ids=…`), falling back to one-by-one lookups for any the batch call misses.
5. **Playback.** Speed = (1 mile / pace) × playback multiplier. Frames are shown at most 12 per second,
   and the 8 seconds ahead are prefetched. If the next frame hasn't arrived, the clock waits (*Buffering*)
   so the pace stays honest.

## Controls

Route toggle, pace chips plus a slider (4:30–20:00), playback 10–300×, click or drag on the elevation
profile, click the map, landmark jumps. Keys: Space, ←/→ (0.1 mi, Shift = 1 mi), [ / ] pace, H / F route.

## Licensing

Mapillary imagery is CC BY-SA 4.0. Every frame shows a credit linking to the photo; keep that if you
change the UI. Map tiles © OpenStreetMap contributors, © CARTO.

## Known limits / tuning (top of `app.js`)

- Coverage depends on what people have uploaded. Trail sections around White Rock Lake are the most likely
  gaps; they appear dashed on the map and grey on the profile.
- `PANO_YAW_OFFSET` assumes a panorama's centre column faces its compass angle. If 360° frames look
  sideways, adjust it.
- Thumbnail URLs from the API expire after a while. Reload the page if a long-open tab starts failing to
  load images.
