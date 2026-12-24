const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID, randomBytes, createHash, scryptSync, timingSafeEqual } = require("node:crypto");
const { once } = require("node:events");
const { DatabaseSync } = require("node:sqlite");

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, "data");
const UPLOAD_DIR = path.resolve(process.env.KHONYA_UPLOAD_DIR || path.join(ROOT, "uploads"));
const DATABASE_PATH = path.resolve(process.env.KHONYA_DATABASE_PATH || path.join(DATA_DIR, "khonya.sqlite"));
const PORT = Number(process.env.PORT || 4173);
const HOST = process.env.HOST || "127.0.0.1";
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 500 * 1024 * 1024;
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000;
const MAX_AUTH_RATE_BUCKETS = 10000;

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.dirname(DATABASE_PATH), { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const db = new DatabaseSync(DATABASE_PATH);
db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS artists (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        image TEXT NOT NULL DEFAULT '',
        bio TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS songs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        artist_id INTEGER NOT NULL REFERENCES artists(id),
        album TEXT NOT NULL DEFAULT '',
        cover TEXT NOT NULL DEFAULT '',
        audio_path TEXT,
        duration REAL NOT NULL DEFAULT 45,
        lyrics_json TEXT NOT NULL DEFAULT '[]',
        synth_freqs_json TEXT NOT NULL DEFAULT '[261.63,329.63,392]',
        codec TEXT,
        bitrate INTEGER,
        sample_rate INTEGER,
        channels INTEGER,
        genre TEXT NOT NULL DEFAULT '',
        energy REAL NOT NULL DEFAULT 0.5,
        darkness REAL NOT NULL DEFAULT 0.5,
        tempo REAL NOT NULL DEFAULT 120,
        instrumental INTEGER NOT NULL DEFAULT 0,
        independent INTEGER NOT NULL DEFAULT 0,
        markers_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS playlists (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        share_token TEXT UNIQUE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS playlist_songs (
        playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
        song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        PRIMARY KEY (playlist_id, song_id)
    );

    CREATE TABLE IF NOT EXISTS liked_songs (
        user_id TEXT NOT NULL,
        song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        PRIMARY KEY (user_id, song_id)
    );

    CREATE TABLE IF NOT EXISTS track_comments (
        id TEXT PRIMARY KEY,
        track_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        timestamp REAL NOT NULL,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS listening_events (
        id INTEGER PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        track_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        played_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shared_queues (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS shared_queue_tracks (
        queue_id TEXT NOT NULL REFERENCES shared_queues(id) ON DELETE CASCADE,
        song_id TEXT NOT NULL REFERENCES songs(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        added_by TEXT NOT NULL,
        PRIMARY KEY (queue_id, song_id)
    );

    CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_salt TEXT,
        password_hash TEXT,
        provider TEXT NOT NULL DEFAULT 'local',
        payment_status TEXT NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'pending', 'paid')),
        payment_method TEXT,
        card_brand TEXT,
        card_last4 TEXT,
        payment_reference TEXT,
        paid_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user', 'admin')),
        display_name TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS ads (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        sponsor TEXT NOT NULL,
        duration REAL NOT NULL DEFAULT 10,
        audio_path TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    INSERT OR IGNORE INTO settings (key, value) VALUES ('ad_frequency', '2');
    INSERT OR IGNORE INTO settings (key, value) VALUES ('legacy_import_complete', '0');
`);

const songColumns = new Set(db.prepare("PRAGMA table_info(songs)").all().map(column => column.name));
const songColumnMigrations = {
    codec: "TEXT",
    bitrate: "INTEGER",
    sample_rate: "INTEGER",
    channels: "INTEGER",
    genre: "TEXT NOT NULL DEFAULT ''",
    energy: "REAL NOT NULL DEFAULT 0.5",
    darkness: "REAL NOT NULL DEFAULT 0.5",
    tempo: "REAL NOT NULL DEFAULT 120",
    instrumental: "INTEGER NOT NULL DEFAULT 0",
    independent: "INTEGER NOT NULL DEFAULT 0",
    markers_json: "TEXT NOT NULL DEFAULT '[]'",
    premium: "INTEGER NOT NULL DEFAULT 0"
};
for (const [column, definition] of Object.entries(songColumnMigrations)) {
    if (!songColumns.has(column)) db.exec(`ALTER TABLE songs ADD COLUMN ${column} ${definition}`);
}
const playlistColumns = new Set(db.prepare("PRAGMA table_info(playlists)").all().map(column => column.name));
if (!playlistColumns.has("share_token")) db.exec("ALTER TABLE playlists ADD COLUMN share_token TEXT");
const userColumns = new Set(db.prepare("PRAGMA table_info(users)").all().map(column => column.name));
const userColumnMigrations = {
    bio: "TEXT NOT NULL DEFAULT ''",
    profile_image: "TEXT NOT NULL DEFAULT ''",
    last_login_at: "TEXT"
};
for (const [column, definition] of Object.entries(userColumnMigrations)) {
    if (!userColumns.has(column)) db.exec(`ALTER TABLE users ADD COLUMN ${column} ${definition}`);
}
db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS playlists_share_token_idx ON playlists(share_token);
    CREATE INDEX IF NOT EXISTS track_comments_track_time_idx ON track_comments(track_id, timestamp);
    CREATE INDEX IF NOT EXISTS listening_events_user_time_idx ON listening_events(user_id, played_at);
    CREATE INDEX IF NOT EXISTS shared_queue_tracks_order_idx ON shared_queue_tracks(queue_id, position);
`);

const statements = {
    songList: db.prepare(`
        SELECT songs.*, artists.name AS artist
        FROM songs JOIN artists ON artists.id = songs.artist_id
        ORDER BY songs.created_at DESC, songs.rowid DESC
    `),
    songById: db.prepare(`
        SELECT songs.*, artists.name AS artist
        FROM songs JOIN artists ON artists.id = songs.artist_id
        WHERE songs.id = ?
    `),
    playlistList: db.prepare("SELECT * FROM playlists ORDER BY created_at DESC"),
    adList: db.prepare("SELECT * FROM ads ORDER BY created_at DESC"),
    artistList: db.prepare("SELECT id, name, image, bio FROM artists ORDER BY name COLLATE NOCASE"),
    adFrequency: db.prepare("SELECT value FROM settings WHERE key = 'ad_frequency'"),
    insertArtist: db.prepare(`
        INSERT INTO artists (name, image) VALUES (?, ?)
        ON CONFLICT(name) DO UPDATE SET image = CASE
            WHEN excluded.image != '' THEN excluded.image ELSE artists.image END
    `),
    artistIdByName: db.prepare("SELECT id FROM artists WHERE name = ?"),
    insertSong: db.prepare(`
        INSERT INTO songs (
            id, title, artist_id, album, cover, audio_path, duration, lyrics_json, synth_freqs_json,
            codec, bitrate, sample_rate, channels, genre, energy, darkness, tempo, instrumental, independent, markers_json, premium
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            artist_id = excluded.artist_id,
            album = excluded.album,
            cover = excluded.cover,
            duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE songs.duration END,
            lyrics_json = excluded.lyrics_json,
            synth_freqs_json = excluded.synth_freqs_json,
            codec = excluded.codec,
            bitrate = excluded.bitrate,
            sample_rate = excluded.sample_rate,
            channels = excluded.channels,
            genre = excluded.genre,
            energy = excluded.energy,
            darkness = excluded.darkness,
            tempo = excluded.tempo,
            instrumental = excluded.instrumental,
            independent = excluded.independent,
            markers_json = excluded.markers_json,
            premium = excluded.premium
    `)
};

const eventClients = new Set();
const authRateLimits = new Map();
db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date().toISOString());
const sessionCleanupTimer = setInterval(() => {
    db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(new Date().toISOString());
}, 60 * 60 * 1000);
sessionCleanupTimer.unref();

const mimeTypes = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".aac": "audio/aac",
    ".webm": "audio/webm",
    ".flac": "audio/flac"
};
const audioExtensions = new Map([
    ["audio/mpeg", ".mp3"],
    ["audio/mp3", ".mp3"],
    ["audio/wav", ".wav"],
    ["audio/x-wav", ".wav"],
    ["audio/ogg", ".ogg"],
    ["audio/mp4", ".m4a"],
    ["audio/aac", ".aac"],
    ["audio/webm", ".webm"],
    ["audio/flac", ".flac"],
    ["audio/x-flac", ".flac"]
]);

function jsonResponse(res, status, value) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
    });
    res.end(JSON.stringify(value));
}

function allowAuthAttempt(req, res, action, limit) {
    const now = Date.now();
    const key = `${req.socket.remoteAddress || "unknown"}:${action}`;
    let bucket = authRateLimits.get(key);
    if (!bucket || bucket.resetAt <= now) {
        bucket = { count: 0, resetAt: now + AUTH_RATE_WINDOW_MS };
        authRateLimits.set(key, bucket);
    }

    if (bucket.count >= limit) {
        res.setHeader("Retry-After", String(Math.ceil((bucket.resetAt - now) / 1000)));
        jsonResponse(res, 429, { error: "Too many attempts. Please try again later." });
        return false;
    }

    bucket.count += 1;
    if (authRateLimits.size > MAX_AUTH_RATE_BUCKETS) {
        for (const [bucketKey, entry] of authRateLimits) {
            if (entry.resetAt <= now || authRateLimits.size > MAX_AUTH_RATE_BUCKETS) {
                authRateLimits.delete(bucketKey);
            }
        }
    }
    return true;
}

async function readJson(req) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req) {
        length += chunk.length;
        if (length > MAX_JSON_BYTES) {
            const error = new Error("Request body is too large.");
            error.status = 413;
            throw error;
        }
        chunks.push(chunk);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
        const error = new Error("Request body must be valid JSON.");
        error.status = 400;
        throw error;
    }
}

function requiredText(value, field, maxLength = 200) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || text.length > maxLength) {
        const error = new Error(`${field} is required and must be at most ${maxLength} characters.`);
        error.status = 400;
        throw error;
    }
    return text;
}

function optionalText(value, maxLength = 2000) {
    return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function optionalBoundedNumber(value, field, min, max) {
    if (value === undefined || value === null || value === "") return null;
    const number = Number(value);
    if (!Number.isFinite(number) || number < min || number > max) {
        const error = new Error(`${field} must be between ${min} and ${max}.`);
        error.status = 400;
        throw error;
    }
    return number;
}

function optionalInteger(value, field, min, max) {
    const number = optionalBoundedNumber(value, field, min, max);
    if (number !== null && !Number.isInteger(number)) {
        const error = new Error(`${field} must be a whole number.`);
        error.status = 400;
        throw error;
    }
    return number;
}

function requiredBoundedNumber(value, field, min, max) {
    const number = optionalBoundedNumber(value, field, min, max);
    if (number === null) {
        const error = new Error(`${field} is required.`);
        error.status = 400;
        throw error;
    }
    return number;
}

function parseJson(value, fallback) {
    try {
        return JSON.parse(value);
    } catch {
        return fallback;
    }
}

function serializeSong(row) {
    return {
        id: row.id,
        title: row.title,
        artist: row.artist,
        artistId: row.artist_id,
        album: row.album,
        cover: row.cover,
        audioUrl: row.audio_path ? `/media/${encodeURIComponent(row.audio_path)}` : null,
        duration: row.duration,
        lyrics: parseJson(row.lyrics_json, []),
        synthFreqs: parseJson(row.synth_freqs_json, [261.63, 329.63, 392]),
        codec: row.codec || "",
        bitrate: row.bitrate,
        sampleRate: row.sample_rate,
        channels: row.channels,
        genre: row.genre || "",
        energy: row.energy,
        darkness: row.darkness,
        tempo: row.tempo,
        instrumental: Boolean(row.instrumental),
        independent: Boolean(row.independent),
        markers: parseJson(row.markers_json, []),
        premium: Boolean(row.premium)
    };
}

function serializeAd(row) {
    return {
        id: row.id,
        title: row.title,
        sponsor: row.sponsor,
        duration: row.duration,
        audioUrl: row.audio_path ? `/media/${encodeURIComponent(row.audio_path)}` : null
    };
}

function serializePlaylist(row) {
    const songs = db.prepare(`
        SELECT song_id FROM playlist_songs WHERE playlist_id = ? ORDER BY position
    `).all(row.id);
    return {
        id: row.id,
        name: row.name,
        ownerId: row.owner_id,
        trackIds: songs.map(song => song.song_id)
    };
}

function currentState(userId = "", role = "guest") {
    const likedTracks = userId
        ? db.prepare("SELECT song_id FROM liked_songs WHERE user_id = ?").all(userId).map(row => row.song_id)
        : [];
    const playlists = role === "admin"
        ? statements.playlistList.all()
        : userId
            ? db.prepare("SELECT * FROM playlists WHERE owner_id = ? ORDER BY created_at DESC").all(userId)
            : [];
    return {
        tracks: statements.songList.all().map(serializeSong),
        ads: statements.adList.all().map(serializeAd),
        playlists: playlists.map(serializePlaylist),
        likedTracks,
        adFrequency: Number(statements.adFrequency.get()?.value || 2)
    };
}

function broadcastChange() {
    for (const client of eventClients) {
        client.write("event: changed\ndata: {}\n\n");
    }
}

function upsertSong(song) {
    const title = requiredText(song.title, "Song title");
    const artist = requiredText(song.artist, "Artist name");
    const id = requiredText(song.id || randomUUID(), "Song ID", 100);
    const cover = optionalText(song.cover, 2048);
    const duration = Number.isFinite(Number(song.duration)) && Number(song.duration) > 0 ? Number(song.duration) : 45;
    const energy = song.energy === undefined || song.energy === null || song.energy === "" ? 0.5 : optionalBoundedNumber(song.energy, "Energy", 0, 1);
    const darkness = song.darkness === undefined || song.darkness === null || song.darkness === "" ? 0.5 : optionalBoundedNumber(song.darkness, "Darkness", 0, 1);
    const tempo = song.tempo === undefined || song.tempo === null || song.tempo === "" ? 120 : optionalBoundedNumber(song.tempo, "Tempo", 20, 300);
    const markers = Array.isArray(song.markers) ? song.markers.slice(0, 100).map(marker => {
        const timestamp = requiredBoundedNumber(marker?.timestamp, "Marker timestamp", 0, 86400);
        return {
            timestamp,
            label: requiredText(marker?.label, "Marker label", 60)
        };
    }) : [];
    statements.insertArtist.run(artist, cover);
    const artistId = statements.artistIdByName.get(artist).id;
    statements.insertSong.run(
        id,
        title,
        artistId,
        optionalText(song.album, 200),
        cover,
        typeof song.audioPath === "string" ? path.basename(song.audioPath) : null,
        duration,
        JSON.stringify(Array.isArray(song.lyrics) ? song.lyrics.filter(line => typeof line === "string").slice(0, 500) : []),
        JSON.stringify(Array.isArray(song.synthFreqs) ? song.synthFreqs.slice(0, 16) : [261.63, 329.63, 392]),
        optionalText(song.codec, 20) || null,
        optionalInteger(song.bitrate, "Bitrate", 8000, 1000000),
        optionalInteger(song.sampleRate, "Sample rate", 8000, 768000),
        optionalInteger(song.channels, "Channels", 1, 8),
        optionalText(song.genre, 80),
        energy,
        darkness,
        tempo,
        song.instrumental ? 1 : 0,
        song.independent ? 1 : 0,
        JSON.stringify(markers),
        song.premium ? 1 : 0
    );
    return serializeSong(statements.songById.get(id));
}

function importLegacyData(data) {
    const shouldImportSongs = db.prepare("SELECT COUNT(*) AS count FROM songs").get().count === 0;
    const shouldImportAds = db.prepare("SELECT COUNT(*) AS count FROM ads").get().count === 0;
    const shouldImportPlaylists = db.prepare("SELECT COUNT(*) AS count FROM playlists").get().count === 0;
    const shouldImportLikes = db.prepare("SELECT COUNT(*) AS count FROM liked_songs").get().count === 0;
    const shouldImportUsers = db.prepare("SELECT COUNT(*) AS count FROM users").get().count === 0;
    if (!shouldImportSongs && !shouldImportAds && !shouldImportPlaylists && !shouldImportLikes && !shouldImportUsers) return false;

    db.exec("BEGIN");
    try {
        for (const song of shouldImportSongs && Array.isArray(data.tracks) ? data.tracks : []) {
            if (["trk-1", "trk-2", "trk-3", "trk-4"].includes(song.id)) continue;
            try {
                upsertSong({ ...song, audioPath: null });
            } catch (error) {
                if (!String(error.message).includes("UNIQUE constraint failed")) throw error;
            }
        }

        for (const legacyUser of shouldImportUsers && Array.isArray(data.users) ? data.users : []) {
            if (!legacyUser?.password || !legacyUser?.email || !legacyUser?.name) continue;
            const base = String(legacyUser.email).split("@")[0].toLowerCase()
                .replace(/[^\p{L}\p{N}._-]/gu, "").slice(0, 21);
            const username = legacyUser.username || `${base || "listener"}-${randomBytes(3).toString("hex")}`;
            try {
                createUser({
                    id: requiredText(legacyUser.id || randomUUID(), "User ID", 100),
                    name: legacyUser.name,
                    username,
                    email: legacyUser.email,
                    password: legacyUser.password,
                    provider: "local",
                    minimumPasswordLength: 1
                });
            } catch (error) {
                if (!String(error.message).includes("UNIQUE constraint failed")) {
                    console.warn("Skipping invalid legacy user:", error.message);
                }
            }
        }

        for (const ad of shouldImportAds && Array.isArray(data.ads) ? data.ads : []) {
            if (["ad-1", "ad-2"].includes(ad.id)) continue;
            db.prepare(`
                INSERT OR IGNORE INTO ads (id, title, sponsor, duration)
                VALUES (?, ?, ?, ?)
            `).run(
                requiredText(ad.id || randomUUID(), "Ad ID", 100),
                requiredText(ad.title, "Ad title"),
                requiredText(ad.sponsor, "Ad sponsor"),
                Number(ad.duration) || 10
            );
        }

        for (const playlist of shouldImportPlaylists && Array.isArray(data.playlists) ? data.playlists : []) {
            if (!playlist?.id || !playlist?.ownerId || !playlist?.name) continue;
            db.prepare("INSERT OR IGNORE INTO playlists (id, name, owner_id) VALUES (?, ?, ?)")
                .run(String(playlist.id), requiredText(playlist.name, "Playlist name"), String(playlist.ownerId));
            const exists = db.prepare("SELECT id FROM playlists WHERE id = ?").get(String(playlist.id));
            if (!exists) continue;
            for (const [position, songId] of (Array.isArray(playlist.trackIds) ? playlist.trackIds : []).entries()) {
                db.prepare("INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) SELECT ?, id, ? FROM songs WHERE id = ?")
                    .run(String(playlist.id), position, String(songId));
            }
        }

        if (shouldImportLikes && data.liked && typeof data.liked === "object") {
            const insertLiked = db.prepare(`
                INSERT OR IGNORE INTO liked_songs (user_id, song_id)
                SELECT ?, id FROM songs WHERE id = ?
            `);
            for (const [userId, songIds] of Object.entries(data.liked)) {
                if (!Array.isArray(songIds)) continue;
                for (const songId of songIds) insertLiked.run(userId, String(songId));
            }
        }

        if (data.adFrequency !== undefined && data.adFrequency !== null) {
            db.prepare("UPDATE settings SET value = ? WHERE key = 'ad_frequency'")
                .run(String(Math.max(1, Math.min(20, Number(data.adFrequency) || 2))));
        }
        db.exec("COMMIT");
        return true;
    } catch (error) {
        db.exec("ROLLBACK");
        throw error;
    }
}

function removeUpload(audioPath) {
    if (!audioPath) return;
    const filePath = path.join(UPLOAD_DIR, path.basename(audioPath));
    fs.promises.unlink(filePath).catch(error => {
        if (error.code !== "ENOENT") console.error("Could not remove media file:", error);
    });
}

function detectAudioExtension(buffer) {
    if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "fLaC") return ".flac";
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WAVE") return ".wav";
    if (buffer.length >= 4 && buffer.subarray(0, 4).toString("ascii") === "OggS") return ".ogg";
    if (buffer.length >= 10 && buffer.subarray(0, 3).toString("ascii") === "ID3") return ".mp3";
    if (buffer.length >= 12 && buffer.subarray(4, 8).toString("ascii") === "ftyp") return ".m4a";
    if (buffer.length >= 4 && buffer.subarray(0, 4).toString("hex") === "1a45dfa3") return ".webm";
    if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xf6) === 0xf0) return ".aac";
    if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return ".mp3";
    return null;
}

async function saveAudio(req, res, entity, id) {
    const row = entity === "tracks" ? statements.songById.get(id) : db.prepare("SELECT * FROM ads WHERE id = ?").get(id);
    if (!row) {
        jsonResponse(res, 404, { error: entity === "tracks" ? "Song not found." : "Ad not found." });
        return;
    }
    const fileName = `${randomUUID()}.part`;
    const filePath = path.join(UPLOAD_DIR, fileName);
    const output = fs.createWriteStream(filePath, { flags: "wx" });
    let size = 0;
    try {
        for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_AUDIO_BYTES) {
                const error = new Error("Audio file is larger than 500 MB.");
                error.status = 413;
                throw error;
            }
            if (!output.write(chunk)) await once(output, "drain");
        }
        if (size === 0) {
            const error = new Error("Audio file is empty.");
            error.status = 400;
            throw error;
        }
        output.end();
        await once(output, "finish");

        const fileHandle = await fs.promises.open(filePath, "r");
        const signature = Buffer.alloc(4096);
        const { bytesRead } = await fileHandle.read(signature, 0, signature.length, 0);
        await fileHandle.close();
        const extension = detectAudioExtension(signature.subarray(0, bytesRead));
        if (!extension) {
            await fs.promises.unlink(filePath).catch(() => {});
            jsonResponse(res, 415, { error: "Unsupported or corrupted audio file." });
            return;
        }
        const finalFileName = `${randomUUID()}${extension}`;
        const finalPath = path.join(UPLOAD_DIR, finalFileName);
        await fs.promises.rename(filePath, finalPath);

        const previous = row.audio_path;
        if (entity === "tracks") {
            db.prepare("UPDATE songs SET audio_path = ?, codec = COALESCE(codec, ?) WHERE id = ?")
                .run(finalFileName, extension.slice(1), id);
        } else {
            db.prepare("UPDATE ads SET audio_path = ? WHERE id = ?").run(finalFileName, id);
        }
        removeUpload(previous);
        broadcastChange();
        const updated = entity === "tracks" ? serializeSong(statements.songById.get(id)) : serializeAd(db.prepare("SELECT * FROM ads WHERE id = ?").get(id));
        jsonResponse(res, 200, updated);
    } catch (error) {
        output.destroy();
        await fs.promises.unlink(filePath).catch(() => {});
        throw error;
    }
}

function safeEqual(left, right) {
    const a = Buffer.from(left);
    const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
}

function hashSessionToken(token) {
    return createHash("sha256").update(token).digest("hex");
}

function publicUser(user) {
    return {
        id: user.id,
        name: user.name,
        username: user.username,
        email: user.email,
        bio: user.bio || "",
        profileImage: user.profile_image || "",
        role: "user",
        provider: user.provider,
        paymentStatus: user.payment_status,
        paymentMethod: user.payment_method || "",
        cardBrand: user.card_brand || "",
        cardLast4: user.card_last4 || "",
        createdAt: user.created_at
    };
}

function getAuthSession(req) {
    const cookieHeader = String(req.headers.cookie || "");
    const cookie = cookieHeader.split(";").map(part => part.trim())
        .find(part => part.startsWith("khonya_session="));
    if (!cookie) return null;

    const token = cookie.slice("khonya_session=".length);
    if (!token) return null;
    const tokenHash = hashSessionToken(decodeURIComponent(token));
    const session = db.prepare(`
        SELECT sessions.*, users.name, users.username, users.email, users.provider,
               users.payment_status, users.payment_method, users.card_brand,
               users.card_last4, users.bio, users.profile_image,
               users.created_at AS user_created_at
        FROM sessions LEFT JOIN users ON users.id = sessions.user_id
        WHERE sessions.token_hash = ?
    `).get(tokenHash);
    if (!session) return null;
    if (Date.parse(session.expires_at) <= Date.now()) {
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
        return null;
    }

    return {
        ...session,
        user: session.user_id ? publicUser({
            ...session,
            created_at: session.user_created_at
        }) : null
    };
}

function issueSession(req, res, userId, role, displayName) {
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashSessionToken(token);
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare(`
        INSERT INTO sessions (token_hash, user_id, role, display_name, expires_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(tokenHash, userId, role, displayName, expiresAt);
    const secure = req.socket.encrypted ? "; Secure" : "";
    res.setHeader("Set-Cookie", `khonya_session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`);
}

function clearSession(req, res) {
    const cookieHeader = String(req.headers.cookie || "");
    const cookie = cookieHeader.split(";").map(part => part.trim())
        .find(part => part.startsWith("khonya_session="));
    if (cookie) {
        const token = decodeURIComponent(cookie.slice("khonya_session=".length));
        db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(hashSessionToken(token));
    }
    const secure = req.socket.encrypted ? "; Secure" : "";
    res.setHeader("Set-Cookie", `khonya_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
}

function requireUser(req) {
    const session = getAuthSession(req);
    if (!session || session.role !== "user" || !session.user_id) {
        const error = new Error("Please sign in to continue.");
        error.status = 401;
        throw error;
    }
    return session;
}

function requireAdmin(req) {
    const session = getAuthSession(req);
    if (!session || session.role !== "admin") {
        const error = new Error("Admin access is required.");
        error.status = 403;
        throw error;
    }
    return session;
}

function validateUsername(value) {
    const username = requiredText(value, "Username", 30).toLowerCase();
    if (!/^[\p{L}\p{N}._-]{3,30}$/u.test(username)) {
        const error = new Error("Username must be 3–30 letters, numbers, dots, underscores, or hyphens.");
        error.status = 400;
        throw error;
    }
    return username;
}

function validateEmail(value) {
    const email = requiredText(value, "Email", 254).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        const error = new Error("Enter a valid email address.");
        error.status = 400;
        throw error;
    }
    return email;
}

function createUser({ id = randomUUID(), name, username, email, password, provider = "local", minimumPasswordLength = 8 }) {
    const userName = requiredText(name, "Full name", 120);
    const userHandle = validateUsername(username);
    const userEmail = validateEmail(email);
    if (typeof password !== "string" || password.length < minimumPasswordLength || password.length > 200) {
        const error = new Error(`Password must be at least ${minimumPasswordLength} characters.`);
        error.status = 400;
        throw error;
    }
    const salt = randomBytes(16);
    const hash = scryptSync(password, salt, 64);
    db.prepare(`
        INSERT INTO users (id, name, username, email, password_salt, password_hash, provider)
        VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, userName, userHandle, userEmail, salt.toString("hex"), hash.toString("hex"), provider);
    return db.prepare("SELECT * FROM users WHERE id = ?").get(id);
}

async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;

    if (method === "POST" && pathname === "/api/auth/signup") {
        if (!allowAuthAttempt(req, res, "signup", 5)) return;
        const data = await readJson(req);
        let user;
        try {
            user = createUser(data);
        } catch (error) {
            if (String(error.message).includes("UNIQUE constraint failed")) {
                error.status = 409;
                error.message = "That username or email is already registered.";
            }
            throw error;
        }
        issueSession(req, res, user.id, "user", user.name);
        jsonResponse(res, 201, publicUser(user));
        return;
    }

    if (method === "POST" && pathname === "/api/auth/login") {
        if (!allowAuthAttempt(req, res, "login", 10)) return;
        const data = await readJson(req);
        const identifier = requiredText(data.identifier, "Username or email", 254).toLowerCase();
        const user = db.prepare(`
            SELECT * FROM users
            WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE
        `).get(identifier, identifier);
        const supplied = typeof data.password === "string" ? data.password : "";
        let valid = false;
        if (supplied.length <= 200 && user?.password_salt && user.password_hash) {
            const hash = scryptSync(supplied, Buffer.from(user.password_salt, "hex"), 64);
            valid = safeEqual(hash.toString("hex"), user.password_hash);
        }
        if (!valid) {
            const error = new Error("Username/email or password is incorrect.");
            error.status = 401;
            throw error;
        }
        issueSession(req, res, user.id, "user", user.name);
        jsonResponse(res, 200, publicUser(user));
        return;
    }

    if (method === "GET" && pathname === "/api/auth/me") {
        const session = getAuthSession(req);
        if (!session) {
            jsonResponse(res, 401, { error: "No active session." });
            return;
        }
        jsonResponse(res, 200, session.role === "admin"
            ? { id: null, name: session.display_name, username: "", email: "", role: "admin", provider: "admin-key" }
            : session.user);
        return;
    }

    if (method === "POST" && pathname === "/api/auth/logout") {
        clearSession(req, res);
        jsonResponse(res, 200, { loggedOut: true });
        return;
    }

    if (method === "GET" && pathname === "/api/state") {
        const session = getAuthSession(req);
        jsonResponse(res, 200, currentState(session?.user_id || "", session?.role || "guest"));
        return;
    }

    if (method === "GET" && pathname === "/api/admin/users") {
        requireAdmin(req);
        const users = db.prepare("SELECT * FROM users ORDER BY created_at DESC").all().map(publicUser);
        jsonResponse(res, 200, users);
        return;
    }

    if (method === "GET" && pathname === "/api/account") {
        const session = requireUser(req);
        jsonResponse(res, 200, session.user);
        return;
    }

    if (method === "PUT" && pathname === "/api/account") {
        const session = requireUser(req);
        const data = await readJson(req);
        const name = requiredText(data.name, "Full name", 120);
        const username = validateUsername(data.username);
        const email = validateEmail(data.email);
        const bio = optionalText(data.bio, 500);
        const profileImage = optionalText(data.profileImage, 2048);
        if (Object.hasOwn(data, "paymentStatus") || Object.hasOwn(data, "role") || Object.hasOwn(data, "passwordHash")) {
            jsonResponse(res, 400, { error: "Protected account fields cannot be changed." });
            return;
        }
        try {
            db.prepare(`
                UPDATE users SET name = ?, username = ?, email = ?, bio = ?, profile_image = ?
                WHERE id = ?
            `).run(name, username, email, bio, profileImage, session.user_id);
        } catch (error) {
            if (String(error.message).includes("UNIQUE constraint failed")) {
                jsonResponse(res, 409, { error: "That username or email is already in use." });
                return;
            }
            throw error;
        }
        broadcastChange();
        jsonResponse(res, 200, publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id)));
        return;
    }

    if (method === "GET" && pathname === "/api/account/sessions") {
        const session = requireUser(req);
        const sessions = db.prepare(`
            SELECT substr(token_hash, 1, 12) AS id, expires_at, created_at
            FROM sessions WHERE user_id = ? ORDER BY created_at DESC
        `).all(session.user_id);
        jsonResponse(res, 200, sessions);
        return;
    }

    if (method === "POST" && pathname === "/api/subscriptions/checkout") {
        requireUser(req);
        jsonResponse(res, 501, {
            error: "Demo checkout is active. No payment provider is configured.",
            demo: true
        });
        return;
    }

    if (method === "PUT" && pathname === "/api/account/password") {
        const session = requireUser(req);
        const data = await readJson(req);
        const currentPassword = typeof data.currentPassword === "string" ? data.currentPassword : "";
        const user = db.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id);
        if (!user?.password_salt || !user.password_hash) {
            jsonResponse(res, 400, { error: "Password change is unavailable for this account." });
            return;
        }
        const currentHash = scryptSync(currentPassword, Buffer.from(user.password_salt, "hex"), 64);
        if (!safeEqual(currentHash.toString("hex"), user.password_hash)) {
            jsonResponse(res, 401, { error: "Current password is incorrect." });
            return;
        }
        const newPassword = typeof data.newPassword === "string" ? data.newPassword : "";
        if (newPassword.length < 8 || newPassword.length > 200) {
            jsonResponse(res, 400, { error: "New password must be 8 to 200 characters." });
            return;
        }
        const salt = randomBytes(16);
        const hash = scryptSync(newPassword, salt, 64);
        db.prepare("UPDATE users SET password_salt = ?, password_hash = ? WHERE id = ?")
            .run(salt.toString("hex"), hash.toString("hex"), session.user_id);
        db.prepare("DELETE FROM sessions WHERE user_id = ?").run(session.user_id);
        clearSession(req, res);
        jsonResponse(res, 200, { changed: true });
        return;
    }

    const userPaymentMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/payment$/);
    if (method === "PUT" && userPaymentMatch) {
        requireAdmin(req);
        const userId = decodeURIComponent(userPaymentMatch[1]);
        const data = await readJson(req);
        if (Object.hasOwn(data, "cardNumber") || Object.hasOwn(data, "pan")) {
            jsonResponse(res, 400, { error: "Full card numbers must not be sent to or stored by Khonya." });
            return;
        }
        const status = data.paymentStatus;
        if (!["unpaid", "pending", "paid"].includes(status)) {
            jsonResponse(res, 400, { error: "Invalid payment status." });
            return;
        }
        const methodValue = status === "paid" ? requiredText(data.paymentMethod, "Payment method", 40) : null;
        const cardLast4 = status === "paid" && methodValue.toLowerCase() === "card"
            ? requiredText(data.cardLast4, "Last four card digits", 4)
            : null;
        if (cardLast4 && !/^\d{4}$/.test(cardLast4)) {
            jsonResponse(res, 400, { error: "Only the last four digits may be stored." });
            return;
        }
        const paidAt = status === "paid" ? new Date().toISOString() : null;
        const result = db.prepare(`
            UPDATE users SET payment_status = ?, payment_method = ?, card_brand = ?,
                card_last4 = ?, payment_reference = ?, paid_at = ?
            WHERE id = ?
        `).run(
            status,
            methodValue,
            status === "paid" ? optionalText(data.cardBrand, 30) || null : null,
            cardLast4,
            status === "paid" ? optionalText(data.paymentReference, 200) || null : null,
            paidAt,
            userId
        );
        if (!result.changes) {
            jsonResponse(res, 404, { error: "User not found." });
            return;
        }
        broadcastChange();
        jsonResponse(res, 200, publicUser(db.prepare("SELECT * FROM users WHERE id = ?").get(userId)));
        return;
    }

    if (method === "GET" && pathname === "/api/artists") {
        const artists = statements.artistList.all().map(artist => ({
            ...artist,
            tracks: db.prepare(`
                SELECT id, title, duration, cover FROM songs
                WHERE artist_id = ? ORDER BY created_at DESC, rowid DESC
            `).all(artist.id)
        }));
        jsonResponse(res, 200, artists);
        return;
    }

    const trackCommentsMatch = pathname.match(/^\/api\/tracks\/([^/]+)\/comments$/);
    if (trackCommentsMatch && method === "GET") {
        const trackId = decodeURIComponent(trackCommentsMatch[1]);
        if (!statements.songById.get(trackId)) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        const comments = db.prepare(`
            SELECT track_comments.id, track_comments.timestamp, track_comments.body,
                   track_comments.created_at, users.username AS author
            FROM track_comments JOIN users ON users.id = track_comments.user_id
            WHERE track_comments.track_id = ?
            ORDER BY track_comments.timestamp, track_comments.created_at
        `).all(trackId);
        jsonResponse(res, 200, comments);
        return;
    }

    if (trackCommentsMatch && method === "POST") {
        const session = requireUser(req);
        const trackId = decodeURIComponent(trackCommentsMatch[1]);
        const track = statements.songById.get(trackId);
        if (!track) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        const data = await readJson(req);
        const timestamp = requiredBoundedNumber(data.timestamp, "Comment timestamp", 0, 86400);
        const body = requiredText(data.body, "Comment", 280);
        const comment = {
            id: randomUUID(),
            trackId,
            timestamp,
            body,
            author: session.user.username,
            createdAt: new Date().toISOString()
        };
        db.prepare(`
            INSERT INTO track_comments (id, track_id, user_id, timestamp, body)
            VALUES (?, ?, ?, ?, ?)
        `).run(comment.id, trackId, session.user_id, timestamp, body);
        broadcastChange();
        jsonResponse(res, 201, comment);
        return;
    }

    if (method === "POST" && pathname === "/api/listening-events") {
        const session = requireUser(req);
        const data = await readJson(req);
        const trackId = requiredText(data.trackId, "Track ID", 100);
        if (!statements.songById.get(trackId)) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        db.prepare("INSERT INTO listening_events (user_id, track_id) VALUES (?, ?)")
            .run(session.user_id, trackId);
        jsonResponse(res, 201, { recorded: true });
        return;
    }

    if (method === "GET" && pathname === "/api/stats/me") {
        const session = requireUser(req);
        const topArtists = db.prepare(`
            SELECT artists.name, COUNT(*) AS plays
            FROM listening_events JOIN songs ON songs.id = listening_events.track_id
            JOIN artists ON artists.id = songs.artist_id
            WHERE listening_events.user_id = ?
            GROUP BY artists.id ORDER BY plays DESC, artists.name LIMIT 5
        `).all(session.user_id);
        const topGenres = db.prepare(`
            SELECT COALESCE(NULLIF(songs.genre, ''), 'بدون سبک') AS name, COUNT(*) AS plays
            FROM listening_events JOIN songs ON songs.id = listening_events.track_id
            WHERE listening_events.user_id = ?
            GROUP BY name ORDER BY plays DESC, name LIMIT 5
        `).all(session.user_id);
        const peakHours = db.prepare(`
            SELECT strftime('%H', listening_events.played_at) AS hour, COUNT(*) AS plays
            FROM listening_events WHERE listening_events.user_id = ?
            GROUP BY hour ORDER BY plays DESC, hour LIMIT 5
        `).all(session.user_id);
        const totalPlays = db.prepare("SELECT COUNT(*) AS count FROM listening_events WHERE user_id = ?")
            .get(session.user_id).count;
        jsonResponse(res, 200, { totalPlays, topArtists, topGenres, peakHours });
        return;
    }

    if (method === "POST" && pathname === "/api/queues/share") {
        const session = requireUser(req);
        const data = await readJson(req);
        const trackIds = Array.isArray(data.trackIds) ? [...new Set(data.trackIds.map(id => requiredText(id, "Track ID", 100)))] : [];
        if (trackIds.length > 100) {
            jsonResponse(res, 400, { error: "A shared queue can contain at most 100 tracks." });
            return;
        }
        for (const trackId of trackIds) {
            if (!statements.songById.get(trackId)) {
                jsonResponse(res, 404, { error: `Track not found: ${trackId}` });
                return;
            }
        }
        const queueId = randomBytes(18).toString("base64url");
        db.exec("BEGIN");
        try {
            db.prepare("INSERT INTO shared_queues (id, owner_id) VALUES (?, ?)").run(queueId, session.user_id);
            const addTrack = db.prepare(`
                INSERT INTO shared_queue_tracks (queue_id, song_id, position, added_by)
                VALUES (?, ?, ?, ?)
            `);
            trackIds.forEach((trackId, position) => addTrack.run(queueId, trackId, position, session.user_id));
            db.exec("COMMIT");
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
        broadcastChange();
        jsonResponse(res, 201, { queueId, shareUrl: `${url.origin}/?queue=${encodeURIComponent(queueId)}` });
        return;
    }

    const sharedQueueMatch = pathname.match(/^\/api\/shared-queues\/([^/]+)$/);
    if (sharedQueueMatch && (method === "GET" || method === "POST")) {
        const queueId = decodeURIComponent(sharedQueueMatch[1]);
        const queue = db.prepare("SELECT id FROM shared_queues WHERE id = ?").get(queueId);
        if (!queue) {
            jsonResponse(res, 404, { error: "Shared queue not found." });
            return;
        }
        if (method === "POST") {
            const data = await readJson(req);
            const trackId = requiredText(data.trackId, "Track ID", 100);
            if (!statements.songById.get(trackId)) {
                jsonResponse(res, 404, { error: "Track not found." });
                return;
            }
            const count = db.prepare("SELECT COUNT(*) AS count FROM shared_queue_tracks WHERE queue_id = ?").get(queueId).count;
            if (count >= 100) {
                jsonResponse(res, 409, { error: "This shared queue is full." });
                return;
            }
            const position = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM shared_queue_tracks WHERE queue_id = ?")
                .get(queueId).position;
            db.prepare(`
                INSERT OR IGNORE INTO shared_queue_tracks (queue_id, song_id, position, added_by)
                VALUES (?, ?, ?, 'collaborator')
            `).run(queueId, trackId, position);
            broadcastChange();
        }
        const tracks = db.prepare(`
            SELECT songs.*, artists.name AS artist
            FROM shared_queue_tracks JOIN songs ON songs.id = shared_queue_tracks.song_id
            JOIN artists ON artists.id = songs.artist_id
            WHERE shared_queue_tracks.queue_id = ?
            ORDER BY shared_queue_tracks.position
        `).all(queueId).map(serializeSong);
        jsonResponse(res, 200, { queueId, tracks });
        return;
    }

    const sharePlaylistMatch = pathname.match(/^\/api\/playlists\/([^/]+)\/share$/);
    if (sharePlaylistMatch && method === "PUT") {
        const session = requireUser(req);
        const playlistId = decodeURIComponent(sharePlaylistMatch[1]);
        const data = await readJson(req);
        if (typeof data.enabled !== "boolean") {
            jsonResponse(res, 400, { error: "Share state must be true or false." });
            return;
        }
        const playlist = db.prepare("SELECT share_token FROM playlists WHERE id = ? AND owner_id = ?")
            .get(playlistId, session.user_id);
        if (!playlist) {
            jsonResponse(res, 404, { error: "Playlist not found." });
            return;
        }
        const token = data.enabled ? (playlist.share_token || randomBytes(18).toString("base64url")) : null;
        db.prepare("UPDATE playlists SET share_token = ? WHERE id = ?").run(token, playlistId);
        const shareUrl = token ? `${url.origin}/?playlist=${encodeURIComponent(token)}` : null;
        jsonResponse(res, 200, { enabled: Boolean(token), shareUrl });
        return;
    }

    const sharedPlaylistMatch = pathname.match(/^\/api\/shared-playlists\/([^/]+)$/);
    if (sharedPlaylistMatch && method === "GET") {
        const token = decodeURIComponent(sharedPlaylistMatch[1]);
        const playlist = db.prepare("SELECT id, name FROM playlists WHERE share_token = ?").get(token);
        if (!playlist) {
            jsonResponse(res, 404, { error: "Shared playlist not found." });
            return;
        }
        const tracks = db.prepare(`
            SELECT songs.*, artists.name AS artist
            FROM playlist_songs JOIN songs ON songs.id = playlist_songs.song_id
            JOIN artists ON artists.id = songs.artist_id
            WHERE playlist_songs.playlist_id = ?
            ORDER BY playlist_songs.position
        `).all(playlist.id).map(serializeSong);
        jsonResponse(res, 200, { playlist: { ...playlist, trackIds: tracks.map(track => track.id) }, tracks });
        return;
    }

    if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive"
        });
        res.write("retry: 5000\n\n");
        eventClients.add(res);
        req.on("close", () => eventClients.delete(res));
        return;
    }

    if (method === "POST" && pathname === "/api/import") {
        requireAdmin(req);
        const importCompleted = db.prepare("SELECT value FROM settings WHERE key = 'legacy_import_complete'").get()?.value === "1";
        if (importCompleted) {
            jsonResponse(res, 200, { imported: false });
            return;
        }
        const imported = importLegacyData(await readJson(req));
        db.prepare("UPDATE settings SET value = '1' WHERE key = 'legacy_import_complete'").run();
        jsonResponse(res, 200, { imported });
        return;
    }

    if (method === "POST" && pathname === "/api/tracks") {
        requireAdmin(req);
        const data = await readJson(req);
        const song = upsertSong({ ...data, id: data.id || randomUUID() });
        broadcastChange();
        jsonResponse(res, 201, song);
        return;
    }

    const audioMatch = pathname.match(/^\/api\/(tracks|ads)\/([^/]+)\/audio$/);
    if (method === "PUT" && audioMatch) {
        requireAdmin(req);
        await saveAudio(req, res, audioMatch[1], decodeURIComponent(audioMatch[2]));
        return;
    }

    const songMatch = pathname.match(/^\/api\/tracks\/([^/]+)$/);
    const durationMatch = pathname.match(/^\/api\/tracks\/([^/]+)\/duration$/);
    if (method === "PUT" && songMatch) {
        requireAdmin(req);
        const songId = decodeURIComponent(songMatch[1]);
        if (!statements.songById.get(songId)) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        const data = await readJson(req);
        const song = upsertSong({ ...data, id: songId });
        broadcastChange();
        jsonResponse(res, 200, song);
        return;
    }
    if (method === "PUT" && durationMatch) {
        requireAdmin(req);
        const songId = decodeURIComponent(durationMatch[1]);
        const data = await readJson(req);
        const duration = Number(data.value);
        if (!Number.isFinite(duration) || duration <= 0 || duration > 86400) {
            jsonResponse(res, 400, { error: "Song duration must be between 0 and 86400 seconds." });
            return;
        }
        const result = db.prepare("UPDATE songs SET duration = ? WHERE id = ?").run(duration, songId);
        if (!result.changes) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        broadcastChange();
        jsonResponse(res, 200, serializeSong(statements.songById.get(songId)));
        return;
    }

    if (method === "DELETE" && songMatch) {
        requireAdmin(req);
        const songId = decodeURIComponent(songMatch[1]);
        const song = statements.songById.get(songId);
        if (!song) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        db.prepare("DELETE FROM songs WHERE id = ?").run(songId);
        removeUpload(song.audio_path);
        db.prepare("DELETE FROM artists WHERE id NOT IN (SELECT DISTINCT artist_id FROM songs)").run();
        broadcastChange();
        jsonResponse(res, 200, { deleted: true });
        return;
    }

    if (method === "POST" && pathname === "/api/playlists") {
        const session = requireUser(req);
        const data = await readJson(req);
        const playlist = {
            id: randomUUID(),
            name: requiredText(data.name, "Playlist name"),
            ownerId: session.user_id,
            trackIds: []
        };
        db.prepare("INSERT INTO playlists (id, name, owner_id) VALUES (?, ?, ?)")
            .run(playlist.id, playlist.name, playlist.ownerId);
        broadcastChange();
        jsonResponse(res, 201, playlist);
        return;
    }

    const playlistSongMatch = pathname.match(/^\/api\/playlists\/([^/]+)\/tracks$/);
    if (method === "POST" && playlistSongMatch) {
        const session = requireUser(req);
        const playlistId = decodeURIComponent(playlistSongMatch[1]);
        const data = await readJson(req);
        const songId = requiredText(data.songId, "Song ID", 100);
        const playlist = db.prepare("SELECT id FROM playlists WHERE id = ? AND owner_id = ?").get(playlistId, session.user_id);
        const song = statements.songById.get(songId);
        if (!playlist || !song) {
            jsonResponse(res, 404, { error: "Playlist or song not found." });
            return;
        }
        const position = db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM playlist_songs WHERE playlist_id = ?")
            .get(playlistId).position;
        db.prepare("INSERT OR IGNORE INTO playlist_songs (playlist_id, song_id, position) VALUES (?, ?, ?)")
            .run(playlistId, songId, position);
        broadcastChange();
        jsonResponse(res, 200, serializePlaylist(db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId)));
        return;
    }

    if (method === "DELETE" && playlistSongMatch) {
        const session = requireUser(req);
        const playlistId = decodeURIComponent(playlistSongMatch[1]);
        const data = await readJson(req);
        const songId = requiredText(data.songId, "Song ID", 100);
        const result = db.prepare(`
            DELETE FROM playlist_songs
            WHERE playlist_id = ? AND song_id = ?
              AND playlist_id IN (SELECT id FROM playlists WHERE owner_id = ?)
        `).run(playlistId, songId, session.user_id);
        if (!result.changes) {
            jsonResponse(res, 404, { error: "Playlist or song not found." });
            return;
        }
        broadcastChange();
        jsonResponse(res, 200, serializePlaylist(db.prepare("SELECT * FROM playlists WHERE id = ?").get(playlistId)));
        return;
    }

    const playlistMatch = pathname.match(/^\/api\/playlists\/([^/]+)$/);
    if (method === "DELETE" && playlistMatch) {
        const session = requireUser(req);
        const playlistId = decodeURIComponent(playlistMatch[1]);
        const result = db.prepare("DELETE FROM playlists WHERE id = ? AND owner_id = ?").run(playlistId, session.user_id);
        if (!result.changes) {
            jsonResponse(res, 404, { error: "Playlist not found." });
            return;
        }
        broadcastChange();
        jsonResponse(res, 200, { deleted: true });
        return;
    }

    const likedMatch = pathname.match(/^\/api\/likes\/([^/]+)$/);
    if ((method === "PUT" || method === "DELETE") && likedMatch) {
        const session = requireUser(req);
        const songId = decodeURIComponent(likedMatch[1]);
        const data = await readJson(req);
        const userId = session.user_id;
        if (!statements.songById.get(songId)) {
            jsonResponse(res, 404, { error: "Song not found." });
            return;
        }
        if (method === "PUT") {
            db.prepare("INSERT OR IGNORE INTO liked_songs (user_id, song_id) VALUES (?, ?)")
                .run(userId, songId);
        } else {
            db.prepare("DELETE FROM liked_songs WHERE user_id = ? AND song_id = ?")
                .run(userId, songId);
        }
        broadcastChange();
        jsonResponse(res, 200, { likedTracks: currentState(userId).likedTracks });
        return;
    }

    if (method === "POST" && pathname === "/api/ads") {
        requireAdmin(req);
        const data = await readJson(req);
        const ad = {
            id: randomUUID(),
            title: requiredText(data.title, "Ad title"),
            sponsor: requiredText(data.sponsor, "Sponsor name"),
            duration: Number(data.duration) > 0 ? Number(data.duration) : 10,
            audioUrl: null
        };
        db.prepare("INSERT INTO ads (id, title, sponsor, duration) VALUES (?, ?, ?, ?)")
            .run(ad.id, ad.title, ad.sponsor, ad.duration);
        broadcastChange();
        jsonResponse(res, 201, ad);
        return;
    }

    const adMatch = pathname.match(/^\/api\/ads\/([^/]+)$/);
    if (method === "PUT" && adMatch) {
        requireAdmin(req);
        const adId = decodeURIComponent(adMatch[1]);
        const data = await readJson(req);
        const title = requiredText(data.title, "Ad title");
        const sponsor = requiredText(data.sponsor, "Sponsor name");
        const duration = requiredBoundedNumber(data.duration, "Ad duration", 1, 3600);
        const result = db.prepare("UPDATE ads SET title = ?, sponsor = ?, duration = ? WHERE id = ?")
            .run(title, sponsor, duration, adId);
        if (!result.changes) {
            jsonResponse(res, 404, { error: "Ad not found." });
            return;
        }
        broadcastChange();
        jsonResponse(res, 200, serializeAd(db.prepare("SELECT * FROM ads WHERE id = ?").get(adId)));
        return;
    }
    if (method === "DELETE" && adMatch) {
        requireAdmin(req);
        const adId = decodeURIComponent(adMatch[1]);
        const ad = db.prepare("SELECT audio_path FROM ads WHERE id = ?").get(adId);
        if (!ad) {
            jsonResponse(res, 404, { error: "Ad not found." });
            return;
        }
        db.prepare("DELETE FROM ads WHERE id = ?").run(adId);
        removeUpload(ad.audio_path);
        broadcastChange();
        jsonResponse(res, 200, { deleted: true });
        return;
    }

    if (method === "PUT" && pathname === "/api/settings/ad-frequency") {
        requireAdmin(req);
        const data = await readJson(req);
        const value = Number(data.value);
        if (!Number.isInteger(value) || value < 1 || value > 20) {
            jsonResponse(res, 400, { error: "Ad frequency must be an integer from 1 to 20." });
            return;
        }
        db.prepare("UPDATE settings SET value = ? WHERE key = 'ad_frequency'").run(String(value));
        broadcastChange();
        jsonResponse(res, 200, { value });
        return;
    }

    if (method === "POST" && pathname === "/api/admin/verify") {
        if (!allowAuthAttempt(req, res, "admin-verify", 5)) return;
        const secret = process.env.KHONYA_ADMIN_SECRET;
        if (!secret) {
            jsonResponse(res, 503, { error: "Set KHONYA_ADMIN_SECRET on the server to enable admin login." });
            return;
        }
        const data = await readJson(req);
        if (!safeEqual(String(data.secret || ""), secret)) {
            jsonResponse(res, 401, { error: "Invalid admin key." });
            return;
        }
        const displayName = requiredText(data.name || "مدیر سیستم", "Admin name", 120);
        issueSession(req, res, null, "admin", displayName);
        jsonResponse(res, 200, { valid: true });
        return;
    }

    jsonResponse(res, 404, { error: "API endpoint not found." });
}

async function serveStatic(req, res, url) {
    let pathname;
    try {
        pathname = decodeURIComponent(url.pathname);
    } catch {
        jsonResponse(res, 400, { error: "Invalid URL." });
        return;
    }

    if (pathname.startsWith("/media/")) {
        const fileName = path.basename(pathname.slice("/media/".length));
        if (!fileName) {
            jsonResponse(res, 404, { error: "Media not found." });
            return;
        }
        const track = db.prepare("SELECT id, duration, premium, audio_path FROM songs WHERE audio_path = ?").get(fileName);
        const ad = db.prepare("SELECT id, audio_path FROM ads WHERE audio_path = ?").get(fileName);
        if (!track && !ad) {
            jsonResponse(res, 404, { error: "Media not found." });
            return;
        }
        const session = getAuthSession(req);
        if (track && !session) {
            // Guests receive a server-enforced preview. The byte range is capped to the
            // estimated first 20 seconds so direct URLs cannot expose the full source.
        } else if (track && track.premium && session.role === "user" &&
            (!session.user || session.user.paymentStatus !== "paid")) {
            jsonResponse(res, 403, { error: "A paid subscription is required for this track." });
            return;
        } else if (track && session.role !== "user" && session.role !== "admin") {
            jsonResponse(res, 401, { error: "Authentication is required." });
            return;
        }
        const mediaPath = path.join(UPLOAD_DIR, fileName);
        if (!fs.existsSync(mediaPath) || !fs.statSync(mediaPath).isFile()) {
            jsonResponse(res, 404, { error: "Media not found." });
            return;
        }
        const fileSize = fs.statSync(mediaPath).size;
        let guestPreviewLimit = null;
        if (track && !session) {
            const duration = Number(track.duration) > 0 ? Number(track.duration) : 45;
            guestPreviewLimit = Math.min(fileSize - 1, Math.max(0,
                Math.floor(fileSize * Math.min(20, duration) / duration)));
        }
        if (fileSize === 0) {
            res.writeHead(200, {
                "Content-Type": mimeTypes[path.extname(mediaPath).toLowerCase()] || "application/octet-stream",
                "Content-Length": 0,
                "Accept-Ranges": "bytes",
                "X-Content-Type-Options": "nosniff"
            });
            res.end();
            return;
        }
        const rangeHeader = req.headers.range;
        let start = 0;
        let end = guestPreviewLimit !== null ? guestPreviewLimit : fileSize - 1;
        let status = 200;
        if (rangeHeader) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
            if (!match || (!match[1] && !match[2])) {
                res.writeHead(416, { "Content-Range": `bytes */${fileSize}`, "Accept-Ranges": "bytes" });
                res.end();
                return;
            }
            if (!match[1]) {
                const suffixLength = Number(match[2]);
                start = Math.max(0, fileSize - suffixLength);
            } else {
                start = Number(match[1]);
                end = match[2] ? Math.min(Number(match[2]), fileSize - 1) : fileSize - 1;
            }
            if (start >= fileSize || start > end) {
                res.writeHead(416, { "Content-Range": `bytes */${fileSize}`, "Accept-Ranges": "bytes" });
                res.end();
                return;
            }
            if (guestPreviewLimit !== null) {
                end = Math.min(end, guestPreviewLimit);
                if (start > end) {
                    res.writeHead(416, { "Content-Range": `bytes */${fileSize}`, "Accept-Ranges": "bytes" });
                    res.end();
                    return;
                }
            }
            status = 206;
        }
        res.writeHead(status, {
            "Content-Type": mimeTypes[path.extname(mediaPath).toLowerCase()] || "application/octet-stream",
            "Content-Length": end - start + 1,
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
            ...(status === 206 ? { "Content-Range": `bytes ${start}-${end}/${fileSize}` } : {})
        });
        if (req.method === "HEAD") {
            res.end();
            return;
        }
        const stream = fs.createReadStream(mediaPath, { start, end });
        stream.on("error", error => {
            if (!res.headersSent) jsonResponse(res, 500, { error: "Media could not be read." });
            else res.destroy(error);
        });
        stream.pipe(res);
        return;
    }

    const requestedPath = pathname === "/" ? "/khonya_music_web_app.html" : pathname;
    const filePath = path.resolve(ROOT, `.${requestedPath}`);
    if (filePath !== ROOT && !filePath.startsWith(`${ROOT}${path.sep}`)) {
        jsonResponse(res, 403, { error: "Forbidden." });
        return;
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
        jsonResponse(res, 404, { error: "File not found." });
        return;
    }

    res.writeHead(200, {
        "Content-Type": mimeTypes[path.extname(filePath).toLowerCase()] || "application/octet-stream",
        "X-Content-Type-Options": "nosniff"
    });
    fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
        if (url.pathname.startsWith("/api/")) {
            await handleApi(req, res, url);
        } else if (req.method === "GET" || req.method === "HEAD") {
            await serveStatic(req, res, url);
        } else {
            jsonResponse(res, 405, { error: "Method not allowed." });
        }
    } catch (error) {
        console.error("Request failed:", error);
        if (!res.headersSent) {
            jsonResponse(res, error.status || 500, {
                error: error.status ? error.message : "The server could not complete the request."
            });
        } else {
            res.destroy(error);
        }
    }
});

server.requestTimeout = 30 * 60 * 1000;
server.listen(PORT, HOST, () => {
    console.log(`Khonya is listening at http://${HOST}:${PORT}`);
    console.log(`SQLite database: ${DATABASE_PATH}`);
});

function closeServer() {
    clearInterval(sessionCleanupTimer);
    for (const client of eventClients) client.end();
    db.close();
    server.close(() => process.exit(0));
}

process.on("SIGINT", closeServer);
process.on("SIGTERM", closeServer);
