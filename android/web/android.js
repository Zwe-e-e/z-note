/* Android native transport; shared behavior lives in app/js/mobile.js. */
(function () {
  'use strict';
  if (!window.ZNoteAndroid || typeof window.ZNoteAndroid.postMessage !== 'function') return;
  window.ZNoteMobileConfig = { platform: 'android', bridge: window.ZNoteAndroid, redirectURI: 'io.github.zweeee.znote://auth' };
})();
