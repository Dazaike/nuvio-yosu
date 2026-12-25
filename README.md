# nuvio-yosu

Twenty-five streaming providers, one Nuvio repository, zero excuses. Each provider is its own entry in `manifest.json` and its own
file in `providers/`, so you toggle them individually instead of living with someone else's idea of a "unified experience".
They run on the playing device, so IP-locked links work. Revolutionary, we know.

Add it in Nuvio as a plugin repository. One URL. You can manage it.

    https://raw.githubusercontent.com/Dazaike/nuvio-yosu/main/manifest.json

## Providers

`(off)` = off by default, `(exp)` = experimental. Server toggles live in each provider's gear.

| Provider | Site | Setup | Servers |
|---|---|---|---|
| 4KHDHub | 4khdhub.click | none | HubCloud 10Gbps, Direct R2, ZipDisk Server, FSL |
| UHDMovies (disabled) | uhdmovies.forum | none | Driveseed (Instant, Cloud), VideoSeed |
| Vidlink | vidlink.pro | none | HLS and DASH variants by quality |
| Castle | api.hlowb.com | none | one entry per audio track and quality |
| MovieBlast | app.cloud-mb.xyz | none | whatever the API names (`server (lang)`) |
| MoviesDrive | moviesdrives.my | none | HubCloud (FSL, S3, FSLv2, Mega), Direct R2, ZipDisk, Google Drive |
| Movy | movy.sx | none | Miami, Boise, Reno, Oakland, Vegas, Phoenix, Atlanta, Chicago, Seattle, Austin, Dallas, Portland, Nashville (DASH, ranked last) |
| frameXTV | framextv.cc | none | giant, bowler, executioner, battle_copter, plus up to 5 the API offers |
| 7Movies | 7movies.ac | none | BigBang, Evion, Vexon, Orion (HEVC) |
| Cno | beta.cno.to | none | Auto (Best) plus per-quality entries (toggle); anime Library |
| MoanaTV | moanatv.live | bot-check pass (about 2 h): set "Pass server" to your yosu-box `/moanatv/pass` (it mints one in Chrome and renews it), or paste one from `tools/moanatv-pass.js` | Mikasa, Armin, Erwin, Reiner, Jean, Historia, Bertholdt, Connie, Sasha, Eren, Levi (Citadel), Hange 4K (off), Zeke (off); anime: Jotaro, Jonathan, Jodio |
| Nepu | nepu.is | **cookie** | Full HD, 4K (the page's own source names) |
| PopcornMovies | popcornmovies.st | **cookie** | names come from the site (e.g. Lyra); dead ones dropped (toggle) |
| fprime | fprime.at | none | Artemis, Aurora (4K), Astra |
| Plyx | plyx.cc | none | Miami, Boise, Phoenix, Reno, Nashville; extra (off): Seattle, Chicago, Oakland, Vegas; dubs (off): Munich, Paris, Delhi |
| SweetFox | sweetfox.st | none | PunkFlix (4K), VidBolt (Orion, Stray, Vega, Atlas, Comet, Dracula), VidQueen (Obsidian, Nightshade (off)) |
| AniCine | anicine.live | none | Vidbolt (Orion, Callisto), VaPlayer, Vidrift, Vidstuck (Ursa), Zxcstream (Alatreon), Vumeto (Astra); anime: Zoko, Megaplay, TryEmbed, AnimeTVPlus; slow hosts (off): Vumeto Flux (exp), Filmu (exp); other audio (off): Mikaza |
| SnugTV | snugtv.one | none | Zephyr, Orbit, Edge, Ember, Comet, Flux, Citadel, Prism (HEVC), Nimbus (last resort) |
| Ghostflix | ghostflix.st | none | Orion, Stray, Dracula, Vega, Atlas, Comet, Quantum (exp, off) |
| CineLite | cinelite.st | **token** (24 h, tied to the User-Agent): set "Token server" to your yosu-box `/cinelite/clearance` (it mints one in Chrome and renews it), or paste the clearance and User-Agent | Oscar Vault, Neb, Cinemate, VM, Castle, ThugTV (1080p HLS and MP4, up to 120 requests a minute) |
| Cuebox | cuebox.tv | none | Vidrock (Atlas, Nova, Lyra, Elara, Vega), VidSrc (gated per IP when over its cap) |
| Cinejoy | cinejoy.pk | none | Light (up to 2160p), Nebula (1080p); Polaris (off). Signs requests with a ported wasm; if every title starts failing, run `npm install` then `node build.js --refresh` in `tools/cinejoy`, then `node build.js` in the repo root |
| ArrowTV | arrowtv.net | none | Jennifer 4K (HLS, up to 2160p), Sadie (HLS), Zendaya (HEVC DASH, off) |
| ThugTV | thugtv.cc | none | Citadel (720p), Velvet (HEVC, up to 2160p), Knight (1080p, flaky), Prime (up to 2160p, often busy). The API rate-limits bursts (429) |
| Reelby (disabled) | reelby.st | **cookie** (about 6 h, tied to the User-Agent, needs a human tick of a visible Cloudflare checkbox): paste the `__Host-vesper-entry` value and User-Agent, or set "Token server" to your yosu-box `/reelby/entry`, which the `reelby-cookie-push` extension (in `tools/reelby-cookie-push/`) feeds from your own browser | orion, relax, elara, light, cedar, cedar-s2 (HLS up to 2160p), sable (MKV); anime: hoshi, sora, kumo, akari. Many others are dead or decoys and are filtered out |
| Koddo | koddo.to | **session** (24 h, tied to the browser's client hints): set "Token server" to your yosu-box `/koddo/session` (it mints one in Chrome, no click), or paste the `sid`, User-Agent and `sec-ch-ua` | Main (1080p), Main 4K (HEVC), Vertex, Larch, Coral, Kelp and a dozen more; the set that works varies per title |

Five providers want a cookie, a token or a session because Cloudflare decided your TV box is a threat (Nepu, PopcornMovies, CineLite, Reelby, Koddo). The other twenty-one need nothing from you (UHDMovies among them is disabled, see below). Server lists come from each provider's source and change whenever the sites do, because the sites never ask us first.

Reelby is disabled for now (`"enabled": false` in `manifest.json`): reelby.st asks a human to tick a Cloudflare checkbox about every 6 hours, so it cannot stay signed in unattended. The code stays in the repo.

UHDMovies is disabled for now (`"enabled": false` in `manifest.json`): the site and its download gate sit behind a Cloudflare check that only a real browser passes, including a human-verification checkbox. The code stays in the repo.

## Settings (gear on each provider)

Settings are stored per provider, so yes, you set them one provider at a time. Nobody is building you a global switch.

1. The provider's own options come first. Only Nepu and PopcornMovies have cookie fields. Cookies never live in this repo,
   and they only work with the connection and User-Agent that earned them, so copy them on the network you actually play on.
2. Every provider also gets resolutions to show, min and max size (GB), blocked words, hide subtitles and sort order.

Streams with no readable resolution or size are kept. "Auto (Best)" stays first under every sort. Size only filters
providers that report it in the stream name or title; HLS providers mostly do not, and that is not our fault.

## Getting a cookie (Nepu, PopcornMovies)

Grab the zip from the [releases page](https://github.com/Dazaike/nuvio-yosu/releases/tag/cf-cookie-copier-v1.0.0), unzip it, and load the folder (or `tools/cf-cookie-copier`) as an unpacked extension (`chrome://extensions` > Developer mode > Load unpacked). Open the
site in that browser, pass the Cloudflare check, click the extension, paste the cookie and User-Agent into the gear.
Nothing is sent anywhere. It is a clipboard button, not a startup.

## Developing

- Edit `src/<id>.js`, never `providers/`. `node build.js` writes each `providers/<id>.js` as `src/<id>.js` plus `tail.js`
  (the shared settings code). Commit `providers/` too, because that is what Nuvio fetches.
- Bump the provider's `version` and the repo `version` in `manifest.json`, or Nuvio will cheerfully keep the old file.

## Test the servers yourself

`box/` holds a small server that runs every provider on your own machine, plus a dashboard that tests them all and shows
which ones answer. You need Node.js 22 or newer. Setup is in [box/dashboard/README.md](box/dashboard/README.md).

## Self-host (optional)

    node serve.js          # port 8787, or: node serve.js 9000

Prints a `http://<ip>:8787/manifest.json` URL for devices on your Wi-Fi. Nuvio must allow plain `http://`.
If this fails, the problem is between your chair and your router.
