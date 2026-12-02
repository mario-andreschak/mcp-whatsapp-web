// Loaded with --import ahead of the server. Three seconds after start it leaves a
// promise rejection unhandled, the way a library's event handler does when the
// page it works on goes away (web.js: "Attempted to use detached Frame").
import { setTimeout } from 'node:timers';

setTimeout(() => {
  Promise.reject(new Error('stray rejection from a library event handler'));
}, 3000).unref();
