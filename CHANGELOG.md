# Changelog

## [v1.4.9] - 2026-12-31

### Fixed

- Cno: accept absolute variant playlist URLs from the site's master playlist instead of only `/screen/pl/` paths.
- MoviesDrive: expire the cached domain after 10 minutes and retry the search once with a fresh domain when no exact IMDb match is found.
- CineLite, MoanaTV: stop overriding the User-Agent in headful Chrome when minting tokens; the override dropped client hints and Cloudflare Turnstile rejected it (error 600010).

### Removed

- Castle and PopcornMovies providers, along with their dashboard setup requirement.
