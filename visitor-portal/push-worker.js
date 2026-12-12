self.addEventListener("push", event => {
  const notification = event.data?.json() || {};
  event.waitUntil(self.registration.showNotification(notification.title || "ASTERISK 出席確定", {
    body: notification.body || "出欠サイトで参加日程を確認してください。",
    tag: notification.tag, icon: self.location.origin + "/push-icon.png",
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const path = self.location.hostname === "asterisk-attendance-member.vercel.app" ? "/member.html" : "/";
  const url = new URL(path, self.location.origin).href;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type:"window", includeUncontrolled:true });
    const existing = windows.find(tab => new URL(tab.url).origin===self.location.origin && new URL(tab.url).pathname===path);
    if (existing) return existing.focus();
    return self.clients.openWindow(url);
  })());
});
