// Import the Firebase scripts inside the service worker
importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging-compat.js");

// Initialize Firebase App in the service worker
firebase.initializeApp({
  apiKey: "AIzaSyB7VQxq0HKKAa3WjuTvV1f8GnyEvbewtbc",
  authDomain: "pisces-4a897.firebaseapp.com",
  projectId: "pisces-4a897",
  storageBucket: "pisces-4a897.firebasestorage.app",
  messagingSenderId: "703737132362",
  appId: "1:703737132362:web:808ec87e61f471a3cafdb3",
  measurementId: "G-L1KRCQ0T16"
});

// Retrieve an instance of Firebase Messaging so that it can handle background messages
const messaging = firebase.messaging();

messaging.onBackgroundMessage((payload) => {
  console.log('[firebase-messaging-sw.js] Received background message ', payload);
  
  const notificationTitle = payload.notification?.title || payload.data?.title || "Pisces Shoes";
  const notificationOptions = {
    body: payload.notification?.body || payload.data?.body || "You have a new update from Pisces!",
    icon: payload.notification?.icon || payload.data?.image || "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    vibrate: [200, 100, 200],
    data: {
      url: payload.data?.url || payload.fcmOptions?.link || "/"
    }
  };

  // Messages with a `notification` block are already displayed by the Firebase SDK —
  // showing them here too produced every push twice. Only data-only messages need it.
  if (!payload.notification) {
    self.registration.showNotification(notificationTitle, notificationOptions);
  }

  if (payload.data?.type === 'FORCE_LOGOUT') {
    self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(clients => {
      clients.forEach(client => {
        client.postMessage({ type: 'FORCE_LOGOUT' });
      });
    });
  }
});

// Handle clicking on notification banner in phone tray or desktop
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';

  event.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (let client of windowClients) {
        if ('focus' in client && client.url.includes(self.location.origin)) {
          if ('navigate' in client) {
            client.navigate(targetUrl);
          }
          return client.focus();
        }
      }
      if (clients.openWindow) {
        return clients.openWindow(targetUrl);
      }
    })
  );
});
