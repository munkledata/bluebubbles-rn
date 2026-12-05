import config from '../../app.config';

type MetaData = { $: Record<string, string> };
type AndroidManifest = {
  manifest: {
    $: Record<string, string>;
    application?: { $: Record<string, string>; 'meta-data'?: MetaData[] }[];
  };
};

const {
  applyAndroidAutoMetadata,
  CAR_APPLICATION_META,
  CAR_DESCRIPTOR_RESOURCE,
  CAR_DESCRIPTOR_XML,
} = require('../../plugins/withAndroidAuto') as {
  applyAndroidAutoMetadata: (manifest: AndroidManifest) => AndroidManifest;
  CAR_APPLICATION_META: string;
  CAR_DESCRIPTOR_RESOURCE: string;
  CAR_DESCRIPTOR_XML: string;
};

function emptyManifest(): AndroidManifest {
  return {
    manifest: {
      $: { 'xmlns:android': 'http://schemas.android.com/apk/res/android' },
      application: [{ $: { 'android:name': '.MainApplication' } }],
    },
  };
}

describe('Android Auto declaration', () => {
  it('registers the managed-project config plugin', () => {
    expect(config.plugins).toContain('./plugins/withAndroidAuto');
  });

  it('points the car application metadata at the descriptor, once', () => {
    const manifest = applyAndroidAutoMetadata(applyAndroidAutoMetadata(emptyManifest()));

    expect(manifest.manifest.application?.[0]?.['meta-data']).toEqual([
      {
        $: {
          'android:name': 'com.google.android.gms.car.application',
          'android:resource': '@xml/automotive_app_desc',
        },
      },
    ]);
    expect(CAR_APPLICATION_META).toBe('com.google.android.gms.car.application');
    expect(CAR_DESCRIPTOR_RESOURCE).toBe('@xml/automotive_app_desc');
  });

  it('asks the car for notifications only', () => {
    expect(CAR_DESCRIPTOR_XML.match(/<uses /g)).toHaveLength(1);
    expect(CAR_DESCRIPTOR_XML).toContain('<uses name="notification" />');
  });
});
