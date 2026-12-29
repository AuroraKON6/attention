// Notifications only.
self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const app = windows.find((client) => new URL(client.url).pathname === '/')
    if (!app) return self.clients.openWindow('/#/today')
    app.postMessage('open-today')
    return app.focus()
  })())
})
