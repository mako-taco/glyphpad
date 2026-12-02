import noColdApiInHot from './rules/no-cold-api-in-hot.js';
import noHotAlloc from './rules/no-hot-alloc.js';
import readonlyPluginSurface from './rules/readonly-plugin-surface.js';

const plugin = {
  meta: { name: 'mem', version: '0.0.0' },
  rules: {
    'no-hot-alloc': noHotAlloc,
    'no-cold-api-in-hot': noColdApiInHot,
    'readonly-plugin-surface': readonlyPluginSurface,
  },
};

export default plugin;
