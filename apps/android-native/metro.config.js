const path = require('node:path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

const projectRoot = __dirname;
const repositoryRoot = path.resolve(projectRoot, '../..');

module.exports = mergeConfig(getDefaultConfig(projectRoot), {
  watchFolders: [path.join(repositoryRoot, 'src')],
  resolver: {
    disableHierarchicalLookup: true,
    nodeModulesPaths: [
      path.join(projectRoot, 'node_modules'),
      path.join(repositoryRoot, 'node_modules'),
    ],
  },
});
