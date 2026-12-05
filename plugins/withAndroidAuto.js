const { AndroidConfig, withAndroidManifest, withDangerousMod } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

const CAR_APPLICATION_META = 'com.google.android.gms.car.application';
const CAR_DESCRIPTOR_RESOURCE = '@xml/automotive_app_desc';
const CAR_DESCRIPTOR_FILE = 'automotive_app_desc.xml';
const CAR_DESCRIPTOR_XML = `<?xml version="1.0" encoding="utf-8"?>
<automotiveApp>
    <uses name="notification" />
</automotiveApp>
`;

function applyAndroidAutoMetadata(androidManifest) {
  const application = AndroidConfig.Manifest.getMainApplicationOrThrow(androidManifest);
  AndroidConfig.Manifest.addMetaDataItemToMainApplication(
    application,
    CAR_APPLICATION_META,
    CAR_DESCRIPTOR_RESOURCE,
    'resource',
  );
  return androidManifest;
}

/**
 * Tell Android Auto that Gator's message notifications may be shown in the car.
 *
 * Auto ignores an app without this declaration. It then reads a conversation notification aloud
 * and offers voice reply and mark-as-read from the two actions notifeeService tags for it. The
 * descriptor is written at prebuild because `android/` is regenerated on every build.
 */
function withAndroidAuto(config) {
  const withMetadata = withAndroidManifest(config, (cfg) => {
    cfg.modResults = applyAndroidAutoMetadata(cfg.modResults);
    return cfg;
  });
  return withDangerousMod(withMetadata, [
    'android',
    (cfg) => {
      const xmlDir = path.join(
        cfg.modRequest.platformProjectRoot,
        'app',
        'src',
        'main',
        'res',
        'xml',
      );
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, CAR_DESCRIPTOR_FILE), CAR_DESCRIPTOR_XML);
      return cfg;
    },
  ]);
}

module.exports = withAndroidAuto;
module.exports.applyAndroidAutoMetadata = applyAndroidAutoMetadata;
module.exports.CAR_APPLICATION_META = CAR_APPLICATION_META;
module.exports.CAR_DESCRIPTOR_RESOURCE = CAR_DESCRIPTOR_RESOURCE;
module.exports.CAR_DESCRIPTOR_XML = CAR_DESCRIPTOR_XML;
