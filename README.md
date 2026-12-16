<img src="assets/icon.svg" width="64" height="64" alt="">

# label-pwa

Design labels on your phone and print them on a CUPS label printer. It is built for a
Brother P-touch PT-2430PC using the `printer-driver-ptouch` driver.

- **PWA** (`static/`): plain HTML, CSS and JS with no build step and no npm.
  - The label is drawn on a canvas at 180 dpi and thresholded to 1-bit. The preview is
    exactly what gets printed.
  - Multi-line text with automatic sizing, several fonts, bold and italic, alignment,
    a frame, and white-on-black.
  - QR codes for URLs or text (UTF-8), placed left or right.
  - Auto or fixed label length, and copies.
  - `{date}`, `{time}` and `{n}` placeholders. `{n}` prints a numbered series (from–to,
    and leading zeros are kept: `001`…).
  - Favourites and print history, stored on the device in `localStorage`. Favourites can
    be exported and imported as JSON.
  - Share target: on Android, share a link or text from another app to *Labels* and it
    becomes a QR label.
  - Works offline: the app shell is cached by a service worker. Printing needs the server.
- **Gateway** (`server.py`): Python 3 standard library only. It serves the PWA and
  forwards print jobs to `lp`, and keeps no state.

## Why Python with only the standard library

There are no third-party dependencies at all. Security fixes arrive with the
distribution's `python3` package (for example through `unattended-upgrades`), so there is
nothing in this repository to bump or rebuild. The only vendored code is the browser-side
QR encoder [`qrcode-generator`](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4
(MIT), in `static/vendor/`. It never runs on the server.

## Running

```sh
LABEL_PRINTER=PT_2430PC LABEL_LISTEN=127.0.0.1:8080 python3 server.py
```

| Variable            | Default          | Meaning                                       |
|---------------------|------------------|-----------------------------------------------|
| `LABEL_PRINTER`     | `PT_2430PC`      | CUPS queue                                    |
| `LABEL_LISTEN`      | `127.0.0.1:8080` | Bind address (`[::]:8080` for IPv6)           |
| `LABEL_CUPS_SERVER` | *(local)*        | Passed as `lp -h`, e.g. `printer.local:631`   |

Requirements: `python3` (3.9 or newer) and the CUPS client tools (`lp`, `lpoptions`,
`lpstat`). It logs to stderr and runs as any user that is allowed to print.

### Deployment notes for the infrastructure side

- Put it behind an HTTPS reverse proxy, because service workers and installing the PWA
  require HTTPS. The app has **no authentication**, so restrict access at the proxy or
  network level if needed.
- No state, no writable directories, no database. Example systemd unit:

  ```ini
  [Service]
  ExecStart=/usr/bin/python3 /opt/label-pwa/server.py
  Environment=LABEL_PRINTER=PT_2430PC LABEL_LISTEN=127.0.0.1:8080
  DynamicUser=yes
  ProtectSystem=strict
  ProtectHome=yes
  PrivateTmp=yes
  NoNewPrivileges=yes
  Restart=on-failure
  ```

## API

| Method | Path          | Description |
|--------|---------------|-------------|
| GET    | `/api/config` | Printer name and state, tape widths (from the PPD via `lpoptions`), dpi and limits |
| POST   | `/api/jobs`   | Print a label → `202 {"job": "PT_2430PC-17"}` |
| GET    | `/healthz`    | `ok` |

`POST /api/jobs?tape=12&width=300&copies=1` with `Content-Type: application/x-label-bitmap`.
The body is a packed 1-bit bitmap: `width × tape dots` (85 dots for 12 mm), 1 = black,
MSB first, and each row padded to a full byte.
- `width` is the label length in dots at 180 dpi. It must be a multiple of 5, so the
  length is a whole number of points.
- The server wraps the bitmap in a one-page PDF sized exactly to the label (portrait,
  tape width × length), then runs
  `lp -d $LABEL_PRINTER -n copies -o PageSize=Custom.<tape pt>x<length pt> -`.

Print jobs are a POST because each request creates a new CUPS job. The request isn't
idempotent, so it can't be a PUT.

The custom content type also protects against CSRF. Browsers only send it cross-site
after a CORS preflight, which this server never answers.

## Development

```sh
python3 -m unittest discover -s tests   # fake lp/lpoptions/lpstat, no printer needed
python3 tools/make_icons.py             # regenerate PNG icons
```

## License

Apache-2.0, see [LICENSE](LICENSE). `static/vendor/qrcode-generator.mjs` is MIT licensed,
© Kazuhiko Arase.
