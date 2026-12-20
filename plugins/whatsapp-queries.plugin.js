const { withAndroidManifest, withInfoPlist } = require('expo/config-plugins');

const WHATSAPP_SCHEMES = ['whatsapp', 'whatsapp-business'];
const WHATSAPP_ANDROID_PACKAGES = ['com.whatsapp', 'com.whatsapp.w4b'];

/**
 * Configures native iOS LSApplicationQueriesSchemes and Android 11+ <queries>
 * package visibility for WhatsApp & WhatsApp Business without manual native edits.
 */
module.exports = function withWhatsAppQueries(config) {
  let updated = withInfoPlist(config, (mod) => {
    const existing = Array.isArray(mod.modResults.LSApplicationQueriesSchemes)
      ? mod.modResults.LSApplicationQueriesSchemes
      : [];
    const next = new Set(existing);
    for (const scheme of WHATSAPP_SCHEMES) {
      next.add(scheme);
    }
    mod.modResults.LSApplicationQueriesSchemes = Array.from(next);
    return mod;
  });

  updated = withAndroidManifest(updated, (mod) => {
    const manifest = mod.modResults.manifest;
    if (!Array.isArray(manifest.queries)) {
      manifest.queries = [];
    }
    if (manifest.queries.length === 0) {
      manifest.queries.push({ package: [] });
    }
    const queryBlock = manifest.queries[0];
    if (!Array.isArray(queryBlock.package)) {
      queryBlock.package = [];
    }

    const existingNames = new Set(
      queryBlock.package.map((entry) => entry && entry.$ && entry.$['android:name']).filter(Boolean),
    );
    for (const pkg of WHATSAPP_ANDROID_PACKAGES) {
      if (!existingNames.has(pkg)) {
        queryBlock.package.push({
          $: {
            'android:name': pkg,
          },
        });
      }
    }

    return mod;
  });

  return updated;
};
