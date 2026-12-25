# Yosu dashboard

Tests every provider from one page: which ones answer, which are empty, what quality they return, and whether the stream URLs actually play.

You need Node.js 22 or newer.

    git clone https://github.com/Dazaike/nuvio-yosu
    cd nuvio-yosu/box
    npm install
    npm start              # the box: all providers on port 7861

In a second terminal, in the same folder:

    npm run dashboard      # then open http://127.0.0.1:7900

Click **Test all providers**, or pick one. The buttons under the title field fill in sample titles.

## Testing a box on another device

Type its address (`http://<ip>:7861`) in **Box URL**, or start the dashboard with `YOSU_BASE=http://<ip>:7861`. That address is then the default, with its own button.

## Cookies and provider settings

Some providers need a cookie or a token (see the table in the [main README](../../README.md)). The **Settings** view shows each provider's own settings and saves them to `box/config.json`, which git ignores. It applies from the next test, no restart.

- The box only accepts settings changes from the machine it runs on.
- Secret values are never sent back to the browser in full, only a short preview.
- CineLite, Koddo and MoanaTV mint their own tokens if Google Chrome or Edge is installed (set `CHROME_PATH` if it is somewhere unusual). A Chrome window may run off screen while they do.

## Reference

- Env: `DASH_PORT` (7900), `DASH_HOST` (127.0.0.1), `YOSU_BASE` (http://127.0.0.1:7861). For the box: `PORT` (7861), `HOST` (0.0.0.0).
- The box listens on your whole home network by default so other devices can use it. `HOST=127.0.0.1 npm start` keeps it to this machine. Never expose it to the internet.
- Keys on the Providers view: `j`/`k` or arrows move, `Enter` opens, `t` tests, `/` searches.
- API: `/api/providers`, `/api/test?id=&type=&imdb=&season=&episode=`, `POST /api/probe {url, headers}`; all take `base=`.
- The page is prebuilt in `public/`. To change it: `cd ui && npm install && npm run build`.
