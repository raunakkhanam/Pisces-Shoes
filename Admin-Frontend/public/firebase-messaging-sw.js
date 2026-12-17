// Import the Firebase scripts inside the service worker
importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/9.23.0/firebase-messaging-compat.js");

// Initialize Firebase App in the Admin service worker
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
  console.log('[Admin firebase-messaging-sw.js] Received background message ', payload);
  
  const notificationTitle = payload.notification?.title || payload.data?.title || "Pisces Admin";
  const notificationOptions = {
    body: payload.notification?.body || payload.data?.body || "New update in Admin Panel",
    icon: payload.notification?.icon || payload.data?.image || "/pisces-logo.png",
    badge: "/favicon.svg",
    vibrate: [300, 100, 300, 100, 300],
    requireInteraction: true,
    data: {
      url: payload.data?.url || payload.fcmOptions?.link || "/orders"
    }
  };

  // Messages with a `notification` block are already displayed by the Firebase SDK —
  // showing them here too produced every push twice. Only data-only messages need it.
  if (!payload.notification) {
    self.registration.showNotification(notificationTitle, notificationOptions);
  }
});

// Handle clicking on notification banner in phone tray or desktop
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/orders';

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
