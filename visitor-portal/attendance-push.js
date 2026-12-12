(() => {
  const endpoint = "https://ymppbgyjulrkvjtlfval.supabase.co/functions/v1/attendance-push";
  const panel = document.getElementById("attendance-push");
  const button = panel.querySelector("button");
  const message = panel.querySelector("[role=status]");
  const member = panel.dataset.audience === "member";
  const key = "asterisk_attendance_push_device";
  const enabled = "asterisk_attendance_push_enabled";
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const home = window.matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  let active = false;
  let busy = false;
  let ready;
  let publicKey;

  function label(text, note, disabled = false) {
    button.textContent = text;
    button.disabled = disabled;
    message.textContent = note;
  }
  function storedTokens() {
    try { return JSON.parse(localStorage.getItem("asterisk_visitor_tokens") || "[]").map(item => item.token); }
    catch { return []; }
  }
  function device() {
    let value = localStorage.getItem(key);
    if (!value) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      value = Array.from(bytes, n => n.toString(16).padStart(2, "0")).join("");
      localStorage.setItem(key, value);
    }
    return value;
  }
  async function api(path, body) {
    const res = await fetch(endpoint + "/" + path, body ? {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    } : {cache:"no-store"});
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "通信に失敗しました");
    return data;
  }
  async function register(sub) {
    const payload = { device: device(), subscription: sub.toJSON() };
    if (member) payload.member_token = localStorage.getItem("asterisk_member_token");
    else payload.visitor_tokens = storedTokens();
    await api("register", payload);
  }
  function labels() {
    const denied = Notification.permission === "denied";
    label(active ? "この端末の通知をオフにする" : "出席確定通知をオンにする",
      active ? "この端末で出席確定通知を受け取ります。" :
      denied ? "端末またはブラウザのサイト設定で通知を許可してください。" :
      "即時確定・承認・繰り上がりの際に、日時と会場をお知らせします。", !active && denied);
  }
  async function init() {
    if (ios && !home) {
      label("ホーム画面から設定してください", "iPhoneはSafariの共有メニューで「ホーム画面に追加」し、追加したアイコンから開いてください。", true);
      return;
    }
    if (!supported) {
      label("このブラウザでは通知を設定できません", "AndroidはChrome、iPhoneはiOS 16.4以降のホーム画面から開いてください。", true);
      return;
    }
    label("通知設定を読み込み中…", "", true);
    try {
      await navigator.serviceWorker.register("/push-worker.js", {scope:"/"});
      ready = await navigator.serviceWorker.ready;
      const result = await api("key");
      publicKey = Uint8Array.from(atob(result.publicKey.replace(/-/g,"+").replace(/_/g,"/")), c => c.charCodeAt(0));
      if (localStorage.getItem(enabled) && Notification.permission === "granted") {
        const sub = await ready.pushManager.getSubscription();
        if (sub) {
          await register(sub);
          active = true;
        }
      }
      labels();
    } catch {
      label("通知設定を再読み込み", "通信状況を確認して、もう一度お試しください。");
      ready = null;
    }
  }
  button.addEventListener("click", async () => {
    if (busy) return;
    if (!ready) { await init(); return; }
    busy = true;
    button.disabled = true;
    try {
      if (active) {
        await api("remove", { device: device() });
        active = false;
        localStorage.removeItem(enabled);
        const sub = await ready.pushManager.getSubscription();
        if (sub) await sub.unsubscribe();
      } else {
        // Request permission while the click still carries user activation on iOS.
        if (await Notification.requestPermission() !== "granted") { labels(); return; }
        let sub = await ready.pushManager.getSubscription();
        if (sub && !localStorage.getItem(key)) { await sub.unsubscribe(); sub = null; }
        if (!sub) sub = await ready.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:publicKey});
        await register(sub);
        active = true;
        localStorage.setItem(enabled, "1");
      }
      labels();
    } catch (err) {
      labels();
      message.textContent = "設定を完了できませんでした。" + (err.message || "もう一度お試しください。");
    } finally { busy = false; }
  });

  window.attendancePush = {
    deviceForApplication: () => supported && localStorage.getItem(enabled) && Notification.permission === "granted" ? localStorage.getItem(key) : null,
    async sync() {
      if (!active || !ready) return;
      try {
        const sub = await ready.pushManager.getSubscription();
        if (sub) await register(sub);
      } catch {
        message.textContent = "通知の連携を確認できませんでした。ページを再読み込みしてください。";
      }
    },
  };
  init();
})();
