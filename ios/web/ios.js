/* WKWebView exposes this transport only to the bundled main frame. */
(function () {
  'use strict';
  const handler = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.ZNoteIOS;
  if (!handler || typeof handler.postMessage !== 'function') return;
  const bridge = { postMessage: raw => handler.postMessage(raw) };
  Object.defineProperty(window, 'ZNoteIOS', { value: bridge, configurable: false, writable: false });
  window.ZNoteMobileConfig = { platform: 'ios', bridge, redirectURI: 'io.github.zweeee.znote.ios://auth' };
})();
