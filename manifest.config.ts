import { defineManifest } from '@crxjs/vite-plugin';

const manifest = defineManifest({
  manifest_version: 3,
  name: 'Viclance的无敌学习助手',
  version: '0.1.0',
  description: '学习通与U校园全自动托管扩展，支持多模态答题与双模态视觉自愈',
  icons: {
    '16': 'icons/icon-16.png',
    '48': 'icons/icon-48.png',
    '128': 'icons/icon-128.png',
  },
  action: {
    default_title: 'Viclance的无敌学习助手',
    default_popup: 'src/ui/popup.html',
    default_icon: {
      '16': 'icons/icon-16.png',
      '48': 'icons/icon-48.png',
      '128': 'icons/icon-128.png',
    },
  },
  side_panel: {
    default_path: 'src/ui/sidepanel.html',
  },
  permissions: ['storage', 'tabs', 'activeTab', 'scripting', 'sidePanel', 'alarms'],
  host_permissions: [
    '<all_urls>',
    'https://mooc1.chaoxing.com/*',
    'https://*.chaoxing.com/*',
    'https://uai.unipus.cn/*',
    'https://*.unipus.cn/*',
    'https://api.deepseek.com/*',
    'https://generativelanguage.googleapis.com/*',
    'https://ark.cn-beijing.volces.com/*',
    'https://open.bigmodel.cn/*',
  ],
  optional_host_permissions: ['https://*/*', 'http://localhost/*', 'http://127.0.0.1/*'],
  background: {
    service_worker: 'src/background/service-worker.ts',
    type: 'module',
  },
  content_scripts: [
    {
      matches: [
        'https://mooc1.chaoxing.com/*',
        'https://*.chaoxing.com/*',
        'https://uai.unipus.cn/*',
        'https://*.unipus.cn/*',
      ],
      js: ['src/inject/antiDetect.ts'],
      run_at: 'document_start',
      all_frames: true,
      world: 'MAIN',
    },
    {
      matches: [
        'https://mooc1.chaoxing.com/*',
        'https://*.chaoxing.com/*',
        'https://uai.unipus.cn/*',
        'https://*.unipus.cn/*',
      ],
      js: ['src/content/index.ts'],
      run_at: 'document_idle',
      all_frames: true,
    },
  ],
  web_accessible_resources: [
    {
      resources: ['assets/font_ref_cx.bin'],
      matches: ['https://*.chaoxing.com/*', 'https://mooc1.chaoxing.com/*'],
    },
  ],
});

export default manifest;
