const { getDefaultConfig } = require('expo/metro-config');

/** @type {import('expo/metro-config').MetroConfig} */
const config = getDefaultConfig(__dirname);

// Required by expo-sqlite on Web (wa-sqlite.wasm + SharedArrayBuffer)
if (!config.resolver.assetExts.includes('wasm')) {
  config.resolver.assetExts.push('wasm');
}

const crossOriginIsolationMiddleware = (_req, res, next) => {
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
};

config.server = config.server || {};

// In Expo SDK 58+, Expo Router's HTML/manifest/static handlers run ahead of `enhanceMiddleware`
// in Connect's middleware stack. `unstable_priorityMiddleware` runs BEFORE all of them so
// the document response (`index.html`), JS bundles, workers, and `.wasm` assets are all
// cross-origin isolated, enabling `SharedArrayBuffer` in browsers.
config.server.unstable_priorityMiddleware = [
  ...(config.server.unstable_priorityMiddleware || []),
  crossOriginIsolationMiddleware,
];

// Keep enhanceMiddleware fallback for compatibility with older/custom Metro runners
const prevEnhanceMiddleware = config.server.enhanceMiddleware;
config.server.enhanceMiddleware = (middleware, server) => {
  const baseMiddleware = prevEnhanceMiddleware
    ? prevEnhanceMiddleware(middleware, server)
    : middleware;

  return (req, res, next) => {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    baseMiddleware(req, res, next);
  };
};

module.exports = config;
