# Khonya Music

## Run with the SQLite database

The site now uses a built-in Node.js HTTP server and SQLite. Use Node.js 24 or newer; no npm packages are required.

```sh
KHONYA_ADMIN_SECRET='choose-a-private-admin-key' node server.js
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The admin login uses the secret supplied through `KHONYA_ADMIN_SECRET`.

The SQLite database is created at `data/khonya.sqlite`. Uploaded audio is stored under `uploads/`. Both locations are excluded from Git. Set `KHONYA_DATABASE_PATH` or `KHONYA_UPLOAD_DIR` to use alternate storage paths. Artist records are created from song uploads; song metadata, artist names, playlists, playlist membership, likes, timestamped comments, shared playlists/queues, listening events, advertisements, ad frequency, and user accounts are stored in SQLite. Audio uploads are limited to 500 MB each.

The media endpoint supports byte-range requests for seeking and streams FLAC as `audio/flac`. Track records can retain codec, bitrate, sample rate, channel count, genre, tempo, mood, instrumental/independent flags, cover art, lyrics, and timeline markers. Browser playback of FLAC depends on the browser and operating system; unsupported decoders display a playback error rather than silently failing.

Usernames and email addresses are unique. Passwords are stored as scrypt hashes, and browser sessions use HttpOnly cookies. Unpaid accounts have blank payment-method and card metadata. The database can store paid status, payment method, provider reference, card brand, and the card's last four digits only. It never stores full card numbers. The checkout page is currently a demo, not a payment processor; connect a PCI-compliant payment provider before enabling real payments, and only record paid status from a verified provider result.

Login attempts are limited to 10 per IP per 15 minutes, while signup and admin-key verification are each limited to 5 per IP per 15 minutes. Expired sessions are cleaned up at startup and hourly.

Visitors can explore without signing in and receive a 20-second preview per track. Signing in unlocks full playback, personal libraries, comments, and listening statistics. The home page includes mood/story mixes and independent-track discovery; users can switch themes and use keyboard shortcuts (Space, arrows, +/- volume, L like, Q queue, Y lyrics).

The server binds to `127.0.0.1` by default. Keep it on localhost; the write API is intended for this local app and is not configured for public exposure.

## Security and configuration

- `KHONYA_ADMIN_SECRET`: required only for admin-panel login.
- `KHONYA_DATABASE_PATH`: optional absolute SQLite database path.
- `KHONYA_UPLOAD_DIR`: optional absolute private audio-upload directory.
- `HOST`: defaults to `127.0.0.1`; change only behind an intentional, secured deployment.
- `PORT`: defaults to `4173`.

Keep `data/` and `uploads/` outside the public file tree. Never distribute them in a ZIP or source archive. The server automatically creates additive SQLite migrations and does not recreate or delete the existing database.

Before upgrading or deploying, stop the server and create a backup:

```sh
copy data\khonya.sqlite data\khonya.sqlite.backup
```

For a live server, also copy the WAL/SHM files when the database is running, or use a SQLite backup tool. Uploaded audio is validated by file signatures and stored outside the public static directory.

The checkout remains a demo until a real payment provider and verified webhook credentials are configured. Payment activation must only be performed by verified server-side webhook processing; the application never stores full card numbers.
