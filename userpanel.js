let currentUser = null;

const profileImage = document.getElementById("profileImage");
const profilePreview = document.getElementById("profilePreview");

profileImage.addEventListener("change", function () {
    const file = this.files[0];
    if (!file) return;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024) {
        document.getElementById("profile-result").textContent = "فایل تصویر نامعتبر است.";
        this.value = "";
        return;
    }
    const reader = new FileReader();
    reader.onload = () => {
        profilePreview.src = reader.result;
    };
    reader.readAsDataURL(file);
});

async function api(path, options = {}) {
    const response = await fetch(path, {
        ...options,
        headers: {
            ...(options.body ? { "Content-Type": "application/json" } : {}),
            ...options.headers
        }
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error || "درخواست ناموفق بود.");
    return data;
}

async function loadCurrentUser() {
    try {
        const user = await api("/api/auth/me");
        if (user.role !== "user") throw new Error("برای پنل کاربری وارد حساب عادی شوید.");
        currentUser = user;
        document.getElementById("panel-user-name").textContent = `نام کاربر : ${user.name}`;
        document.getElementById("panel-user-username").textContent = `نام کاربری : ${user.username}`;
        document.getElementById("panel-user-email").textContent = `ایمیل : ${user.email}`;
        document.getElementById("panel-user-status").textContent =
            `وضعیت پرداخت : ${user.paymentStatus === "paid" ? "پرداخت‌شده" : user.paymentStatus === "pending" ? "در انتظار پرداخت" : "پرداخت‌نشده"}`;
        document.getElementById("panel-payment-method").textContent =
            user.paymentStatus === "paid" ? `روش پرداخت : ${user.paymentMethod || ""}` : "روش پرداخت :";
        document.getElementById("panel-card-details").textContent =
            user.paymentStatus === "paid" && user.cardLast4
                ? `کارت : ${user.cardBrand ? `${user.cardBrand} ` : ""}•••• ${user.cardLast4}`
                : "کارت :";
        document.getElementById("edit-name").value = user.name || "";
        document.getElementById("edit-username").value = user.username || "";
        document.getElementById("edit-email").value = user.email || "";
        document.getElementById("edit-bio").value = user.bio || "";
        if (user.profileImage) profilePreview.src = user.profileImage;
        const sessions = await api("/api/account/sessions");
        const sessionList = document.getElementById("panel-sessions");
        sessionList.replaceChildren();
        for (const session of sessions) {
            const item = document.createElement("p");
            item.textContent = `نشست ${session.id} — تا ${new Date(session.expires_at).toLocaleString("fa-IR")}`;
            sessionList.appendChild(item);
        }
    } catch (error) {
        document.getElementById("panel-user-status").textContent = "وضعیت پرداخت : برای مشاهده وارد شوید";
        alert(error.message);
    }
}

document.querySelectorAll("[data-panel]").forEach(button => {
    button.addEventListener("click", () => {
        const name = button.dataset.panel;
        document.querySelectorAll("[data-section]").forEach(section => {
            section.hidden = section.dataset.section !== name;
        });
        document.getElementById("panel-title").textContent =
            name === "profile" ? "پروفایل من" :
            name === "settings" ? "تنظیمات" :
            name === "security" ? "امنیت حساب" : "خوش آمدید";
    });
});

document.getElementById("profile-form").addEventListener("submit", async event => {
    event.preventDefault();
    const result = document.getElementById("profile-result");
    try {
        const updated = await api("/api/account", {
            method: "PUT",
            body: JSON.stringify({
                name: document.getElementById("edit-name").value,
                username: document.getElementById("edit-username").value,
                email: document.getElementById("edit-email").value,
                bio: document.getElementById("edit-bio").value,
                profileImage: currentUser?.profileImage || ""
            })
        });
        currentUser = updated;
        result.textContent = "تغییرات با موفقیت ذخیره شد.";
    } catch (error) {
        result.textContent = error.message;
    }
});

document.getElementById("panel-logout").addEventListener("click", async () => {
    try {
        await api("/api/auth/logout", { method: "POST" });
        location.href = "/khonya_music_web_app.html";
    } catch (error) {
        alert(error.message);
    }
});

document.getElementById("password-form").addEventListener("submit", async event => {
    event.preventDefault();
    const result = document.getElementById("password-result");
    try {
        await api("/api/account/password", {
            method: "PUT",
            body: JSON.stringify({
                currentPassword: document.getElementById("current-password").value,
                newPassword: document.getElementById("new-password").value
            })
        });
        result.textContent = "رمز تغییر کرد. در حال انتقال به صفحه ورود...";
        setTimeout(() => { location.href = "/khonya_music_web_app.html"; }, 800);
    } catch (error) {
        result.textContent = error.message;
    }
});

loadCurrentUser();
