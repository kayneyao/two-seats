<img src="assets/icon.svg" width="64" height="64" alt="">

# Two Seats

A private room for two to watch YouTube and your own movies in sync, with chat
and reactions. This computer is the server; everything happens in the browser.

## Use it

```sh
docker compose up -d --build   # start, or apply changes
cat data/password.txt          # the room password
docker compose down            # stop
```

Open http://localhost:8080. It comes back by itself whenever Docker starts.

- **Change the password:** edit `data/password.txt`, then `docker compose restart`. This signs everyone out.
- **Add movies:** use the Movies tab, or copy files into `movies/`. Files that browsers can't play are converted first, and each one also gets a smaller Saver version for slow connections.
- **YouTube settings:** use the gear on the video. Speed changes for everyone; resolution and captions are your own.
- **Subtitles:** built-in text subtitles are picked up. You can also add `Film.srt` or `Film.en.srt` next to `Film.mkv`.
- **Delete:** the Delete button removes the original file as well as the converted copies.

## The public link

The `tunnel` service shares the room through Tailscale Funnel. Visitors only need
the link and the room password.

```sh
docker compose exec tunnel tailscale funnel status      # show the link
docker compose exec tunnel tailscale funnel reset       # take it offline
docker compose exec tunnel tailscale funnel --bg 8080   # put it back
```

If Tailscale ever signs out, run `docker compose exec tunnel tailscale up --hostname=two-seats`.

## How sync works

The server holds the one true position (`server/room.js`). Each device follows it
(`public/sync.js`), making small speed changes to stay aligned. When a device
stalls, the room holds until it's moving again, for up to 30 seconds (90 for
YouTube, because of ads).

## Tests

```sh
docker compose run --rm two-seats npm test
```
