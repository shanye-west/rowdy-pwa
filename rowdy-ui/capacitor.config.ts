import type { CapacitorConfig } from '@capacitor/cli';
const config: CapacitorConfig = {
  appId: 'com.rowdycup.app', appName: 'Rowdy Cup', webDir: 'dist-native',
  // Navy behind the web view so launch and dark mode never flash white/black.
  backgroundColor: '#132448',
  ios: { scheme: 'App', contentInset: 'never' },
};
export default config;
