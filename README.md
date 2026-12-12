# Firefly

A private media hub for **movies** that you run on your own PC. Point it at your film folders or upload films, and everyone you invite gets a cinema-style library: posters, plots, cast and crew, collections, "continue watching", a personal list, and a good player with subtitles.

Firefly is built on the foundations of [Lantern](https://github.com/qw-il/lantern): the same zero-dependency Node.js server, resumable uploads, range-streaming playback, ffmpeg handling and `.srt` / `.ass` subtitle conversion (`subs.js` and `ass.js` come straight from Lantern). Everything else is new and made for films only. There are no adult-content shelves, catalogue-number scrapers, model or creator pages, or disguise cover page. Movie details come from TMDB with adult titles excluded.

## Start it

1. Install **Node.js 18 or newer** from https://nodejs.org (Windows: `winget install OpenJS.NodeJS.LTS`).
2. Optional but recommended: install **ffmpeg** (`winget install ffmpeg`, `brew install ffmpeg`, `apt install ffmpeg`).
3. Windows: double-click **`start.bat`**. macOS / Linux: run `./start.sh`. Either way you can also run `node server.js`.
4. Open http://localhost:9000. The server window prints a **setup code**. Enter it to create the first account, which becomes the **admin**.

No `npm install` is needed.

## Fill your library

- **Library folders (best for big collections):** go to **Admin → Library folders** and add a folder such as `D:\Movies`. Firefly finds every film inside it, including subfolders, and leaves the files where they are. It checks for new and removed files on a schedule you choose. Removing a film in Firefly only hides it; nothing is ever deleted from disk.
- **Upload:** click **＋ Add movies** or drop files anywhere on the home page. Large files upload in pieces, and a dropped connection carries on where it stopped.
- **Naming:** `Heat (1995).mkv`, `The.Matrix.1999.1080p.BluRay.x264-GRP.mkv`, or a folder `Heat (1995)/movie.mkv` are all understood. Release clutter like `1080p`, `BluRay` and group names is ignored.

## Posters, plots and cast (TMDB)

Make a free account at [themoviedb.org](https://www.themoviedb.org/), open **Settings → API**, and paste the API key or the API Read Access Token into **Admin → Movie details from TMDB**. New films are then matched automatically. Each match brings:

- poster and backdrop, tagline, plot, genres, rating, certification, running time and trailer link
- directors, writers and cast with photos
- the film's collection, so for example *The Matrix Collection* appears on each of its films' pages

If a match is wrong, open **Wrong movie? Find on TMDB** on the film's page and pick the right one. **Edit details** lets you change anything by hand, and **Change poster** uses your own picture.

*This product uses the TMDB API but is not endorsed or certified by TMDB.*

## Watching

- **Home:** a featured film, **Continue watching**, **My List**, **Recently added**, **Highly rated**, rows for your biggest genres, and the full library with genre filters and sorting. Press `/` to search titles, people, genres, tags and collections.
- **Movie page:** Play or Resume, Start over, add to My List, Mark watched, cast & crew, the rest of its collection, and **More like this** (films that share genres, cast or directors).
- **People:** everyone in the cast and crew. Each person's page shows their photo and biography from TMDB, plus every film of theirs in your library.
- **Progress** is saved per account and follows you between devices. Reaching the credits marks a film as watched.
- **Player keys:** `Space`/`K` play or pause, `←`/`→` skip 5 s, `J`/`L` skip 10 s, `↑`/`↓` change volume, `F` full screen, `M` mute, `C` cycle subtitles, `[` / `]` shift subtitle timing (remembered per film), and `0`–`9` jump to that tenth of the film.
- **Subtitles:** `.srt`, `.vtt`, `.ass` and `.ssa` files are converted for the browser. `Movie.en.srt` next to a film in a library folder is picked up automatically. Text subtitles inside MKV files are extracted when ffmpeg is installed. You can change their size and timing in the player.

## With ffmpeg

Firefly reads each film's running time, resolution and codecs, grabs a still, and extracts embedded subtitles. It also makes a browser-playable MP4 of MKV, AVI and MOV files. When the video is already H.264, that only repackages the file and takes seconds. Without ffmpeg, MP4 (H.264 + AAC) and WebM still play fine. Set `TRANSCODE=0` to skip the browser copies.

## Settings

Change these at the top of `start.bat`, or set them as environment variables:

| Setting | Default | What it does |
|---|---|---|
| `PORT` | 9000 | Port the site runs on |
| `DATA_DIR` | `./data` | Where the database, uploads, posters and subtitles live |
| `MAX_UPLOAD_GB` | 0 | Largest upload, in GB; `0` means no limit (free disk space is still checked) |
| `TRANSCODE` | 1 | `0` to skip making browser copies |

Back up the `data` folder to back up everything. Films in library folders stay where they are.

## Let others watch

- **On the same network:** share the `http://192.168.x.x:9000` address the server window shows, and allow Node.js through the firewall on private networks.
- **Over the internet:** use Tailscale or Cloudflare Tunnel. The built-in server uses plain HTTP.

Admins can add accounts, reset passwords and open sign-ups in **Admin → People**.

## Tests

```
npm test
```
