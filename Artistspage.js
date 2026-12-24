
/* =====================================
   Khonya Music - Artists System
===================================== */

let artists = [];
let artistsLoadError = "";

function formatTrackDuration(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "--:--";
    const minutes = Math.floor(value / 60);
    const remainder = Math.floor(value % 60);
    return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

async function loadArtists() {
    try {
        const response = await fetch("/api/artists");
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load artists.");
        artists = data.map(artist => ({
            ...artist,
            tracks: artist.tracks.map(track => ({
                ...track,
                duration: formatTrackDuration(track.duration)
            }))
        }));
        artistsLoadError = "";
    } catch (error) {
        artists = [];
        artistsLoadError = "ارتباط با پایگاه داده برقرار نشد.";
    }
    handleNavigation();
}


// =====================================
// DOM Elements
// =====================================

const artistsView = document.getElementById("artists-view");
const artistDetailView = document.getElementById("artist-detail-view");

const artistsGrid = document.getElementById("artists-grid");
const searchInput = document.getElementById("artist-search");

const artistsCount = document.getElementById("artists-count");
const emptyMessage = document.getElementById("empty-message");

const detailHeader = document.getElementById("artist-detail-header");
const detailTracks = document.getElementById("artist-detail-tracks");
const detailTrackCount = document.getElementById("artist-track-count");

const backButton = document.getElementById("back-button");


// =====================================
// Helper Functions
// =====================================

function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, character => {
        const entities = {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        };

        return entities[character];
    });
}


function normalizeText(value) {
    return String(value)
        .trim()
        .replace(/ي/g, "ی")
        .replace(/ك/g, "ک")
        .toLowerCase();
}


// =====================================
// Render Artists
// =====================================

function renderArtists(list = artists) {

    artistsGrid.innerHTML = "";

    artistsCount.textContent = `${list.length} هنرمند`;

    emptyMessage.hidden = list.length !== 0 && !artistsLoadError;
    if (artistsLoadError) {
        emptyMessage.querySelector("h3").textContent = "خطا در دریافت اطلاعات";
        emptyMessage.querySelector("p").textContent = artistsLoadError;
    } else {
        emptyMessage.querySelector("h3").textContent = list.length ? "هنرمندی پیدا نشد!" : "هنرمندی ثبت نشده است";
        emptyMessage.querySelector("p").textContent = list.length ? "نام دیگری رو برای جست‌وجو امتحان کن." : "هنرمندان پس از افزودن آهنگ نمایش داده می‌شوند.";
    }

    list.forEach(artist => {

        const card = document.createElement("article");

        card.className = "artist-card";
        card.dataset.artistId = artist.id;
        card.tabIndex = 0;
        card.setAttribute("role", "button");
        card.setAttribute("aria-label", `مشاهده آثار ${artist.name}`);

        card.innerHTML = `
            <img
                class="artist-image"
                src="${escapeHTML(artist.image)}"
                alt="${escapeHTML(artist.name)}"
                loading="lazy"
            >

            <h3>${escapeHTML(artist.name)}</h3>

            <p>${artist.tracks.length} آهنگ</p>
        `;

        card.addEventListener("click", () => {
            openArtistPage(artist.id);
        });

        card.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                openArtistPage(artist.id);
            }
        });

        artistsGrid.appendChild(card);
    });
}


// =====================================
// Search Artists
// =====================================

searchInput.addEventListener("input", () => {

    const searchValue = normalizeText(searchInput.value);

    const filteredArtists = artists.filter(artist =>
        normalizeText(artist.name).includes(searchValue)
    );

    renderArtists(filteredArtists);
});


// =====================================
// Open Artist Page
// =====================================

function openArtistPage(artistId) {

    const artist = artists.find(item => item.id === Number(artistId));

    if (!artist) return;

    location.hash = `artist/${artist.id}`;
}


// =====================================
// Render Artist Details
// =====================================

function renderArtistDetails(artistId) {

    const artist = artists.find(item => item.id === Number(artistId));

    if (!artist) {
        location.hash = "";
        return;
    }

    artistsView.hidden = true;
    artistDetailView.hidden = false;

    detailHeader.innerHTML = `
        <div class="artist-detail-header">

            <img
                class="artist-detail-image"
                src="${escapeHTML(artist.image)}"
                alt="${escapeHTML(artist.name)}"
            >

            <div class="artist-detail-info">

                <span class="eyebrow">ARTIST PROFILE</span>

                <h1>${escapeHTML(artist.name)}</h1>

                <p>آثار و آهنگ‌های ${escapeHTML(artist.name)}</p>

                <span class="track-number">
                    ${artist.tracks.length} آهنگ
                </span>

            </div>

        </div>
    `;

    detailTrackCount.textContent = `${artist.tracks.length} آهنگ منتشر شده`;

    detailTracks.innerHTML = "";

    artist.tracks.forEach((track, index) => {

        const trackElement = document.createElement("div");

        trackElement.className = "artist-track";

        trackElement.innerHTML = `
            <img
                class="track-cover"
                src="${escapeHTML(artist.image)}"
                alt=""
            >

            <div class="track-info">

                <h3>${escapeHTML(track.title)}</h3>

                <p>${escapeHTML(artist.name)}</p>

            </div>

            <span class="track-duration">
                ${escapeHTML(track.duration)}
            </span>
        `;

        detailTracks.appendChild(trackElement);
    });

    window.scrollTo({
        top: 0,
        behavior: "smooth"
    });
}


// =====================================
// Navigation
// =====================================

function handleNavigation() {

    const hash = location.hash;

    if (hash.startsWith("#artist/")) {

        const artistId = hash.split("/")[1];

        renderArtistDetails(artistId);

    } else {

        artistDetailView.hidden = true;
        artistsView.hidden = false;

        renderArtists();

    }
}


// Back Button
backButton.addEventListener("click", () => {
    location.hash = "";
});


// Browser Back / Forward
window.addEventListener("hashchange", handleNavigation);
if ("EventSource" in window) {
    const updates = new EventSource("/api/events");
    updates.addEventListener("changed", loadArtists);
}


// =====================================
// Initialize Page
// =====================================

loadArtists();
