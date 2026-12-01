self.addEventListener('push', event => {
  event.waitUntil(self.registration.showNotification('Мессенджер', {
    body: 'Новое сообщение', icon: './icon-192.png', tag: 'new-message',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const url = new URL('./', self.location.href).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const target = windows.find(client => client.url.startsWith(url));
    if (target) return target.focus();
    return self.clients.openWindow(url);
  })());
});
