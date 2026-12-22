export const kinds = {
  server: { platform: 'node' },
  worker: { platform: 'node' },
  web: { platform: 'browser' },
};
export const api = (kind, exports) => ({
  name: '@troutline/app',
  versions: ['v1'],
  modules: { '@troutline/app/v1': {}, ['@troutline/app/v1/' + kind]: exports },
});
