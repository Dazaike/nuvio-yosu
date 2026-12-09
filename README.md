# nuvio-yosu

Twenty streaming providers, one Nuvio repository, zero excuses. Each provider is its own entry in `manifest.json` and its own
file in `providers/`, so you toggle them individually instead of living with someone else's idea of a "unified experience".
They run on the playing device, so IP-locked links work. Revolutionary, we know.

Add it in Nuvio as a plugin repository. One URL. You can manage it.

    https://raw.githubusercontent.com/Dazaike/nuvio-yosu/main/manifest.json

## Providers

| Provider | Setup | Notes |
|---|---|---|
| 4KHDHub, UHDMovies, Vidlink, Castle, MovieBlast, MoviesDrive, Movy, frameXTV | none | idiot-proof |
| 7Movies | none | |
| Cno | none | option: list every quality as its own entry |
| MoanaTV | none | subtitles, extra servers, other-language audio |
| Nepu | **cookie** | needs `cf_clearance` and User-Agent |
| PopcornMovies | **cookie** | needs `cf_clearance` and User-Agent; option: check servers before listing |
| Vivarium | none | fast path for titles nobody opened before |
| fprime | none | Artemis, Aurora, Astra; option: check the first segment |
| Plyx | none | extra and dubbed servers |
| SweetFox | none | MP4 audio language, HEVC files |
| AniCine | none | movies, TV and anime; per-server toggles, audio languages |
| SnugTV | none | per-server toggles, last-resort Nimbus, subtitles |
| Ghostflix | none | per-server toggles, including Luna, Quantum, Callisto |

Two providers want a cookie because Cloudflare decided your TV box is a threat. The other eighteen just work.

## Settings (gear on each provider)

Settings are stored per provider, so yes, you set them one provider at a time. Nobody is building you a global switch.

1. The provider's own options come first. Only Nepu and PopcornMovies have cookie fields. Cookies never live in this repo,
   and they only work with the connection and User-Agent that earned them, so copy them on the network you actually play on.
2. Every provider also gets resolutions to show, min and max size (GB), blocked words, hide subtitles and sort order.

Streams with no readable resolution or size are kept. "Auto (Best)" stays first under every sort. Size only filters
providers that report it in the stream name or title; HLS providers mostly do not, and that is not our fault.

## Getting a cookie (Nepu, PopcornMovies)

Load `tools/cf-cookie-copier` as an unpacked extension (`chrome://extensions` > Developer mode > Load unpacked). Open the
site in that browser, pass the Cloudflare check, click the extension, paste the cookie and User-Agent into the gear.
Nothing is sent anywhere. It is a clipboard button, not a startup.

## Developing

- Edit `src/<id>.js`, never `providers/`. `node build.js` writes each `providers/<id>.js` as `src/<id>.js` plus `tail.js`
  (the shared settings code). Commit `providers/` too, because that is what Nuvio fetches.
- Bump the provider's `version` and the repo `version` in `manifest.json`, or Nuvio will cheerfully keep the old file.
- Vivarium returns nothing after a site deploy? Its signing constants went stale:
  `node tools/refresh-vivarium.js && node build.js`, then bump its version.

## Self-host (optional)

    node serve.js          # port 8787, or: node serve.js 9000

Prints a `http://<ip>:8787/manifest.json` URL for devices on your Wi-Fi. Nuvio must allow plain `http://`.
If this fails, the problem is between your chair and your router.
