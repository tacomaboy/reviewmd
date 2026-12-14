// Milkdown's timers signal through the global addEventListener/dispatchEvent. Browsers and Web Workers have them;
// plain Node (the app tests) does not, so the test setup gives it an EventTarget. Production code never does this.
if (typeof globalThis.dispatchEvent !== 'function') {
  const target = new EventTarget();
  Object.assign(globalThis, {
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
  });
}
